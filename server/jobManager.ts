import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.ts';
import { logger } from './logger.ts';
import {
  objectStorage,
  projectKeys,
  projectStore,
  storageRuntime,
  uploadKeys,
  type ProjectManifest,
} from '../storage/index.ts';
import {
  assertConfinedPath,
  computeSha256,
  hardenPermissions,
  safeExtractZip,
  sanitizeFilename,
  scanUploadedFile,
} from './security.ts';
import { AnalyzerRegistry } from './engine/base.ts';
import { identifyFileFormat } from './engine/identifier.ts';
import { APKAnalyzer } from './engine/apkAnalyzer.ts';
import { JarZipAnalyzer } from './engine/jarZipAnalyzer.ts';
import { DEXAnalyzer } from './engine/dexParser.ts';
import { ClassAnalyzer } from './engine/classParser.ts';
import { ELFAnalyzer, extractPrintableStrings } from './engine/elfAnalyzer.ts';
import { decodeBinaryAndroidXml, isBinaryAndroidXml } from './engine/axmlDecoder.ts';
import type { AnalysisMetrics, JobRecord, JobStage } from '../src/types.ts';

const JOB_ID_RE = /^[a-f0-9]{12}$/;
const MAX_JOB_ATTEMPTS = 3;

interface PersistedJobRecord extends JobRecord {
  attempts?: number;
  updated_at?: number;
  source_storage_key?: string;
}

function emptyMetrics(): AnalysisMetrics {
  return {
    detected_format: 'Pending',
    format_confidence: 'Queued',
    languages_detected: [],
    recovered_files: 0,
    class_count: 0,
    library_count: 0,
    libraries: [],
    warnings: [],
    security_findings: [],
    reconstruction_notes: [],
  };
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export class JobManager {
  private readonly jobs = new Map<string, PersistedJobRecord>();
  private readonly registry = new AnalyzerRegistry();
  private readonly queue: Array<{ jobId: string; inputFile: string }> = [];
  private readonly queuedIds = new Set<string>();
  private readonly runningIds = new Set<string>();
  private readonly pendingMetaWrites = new Map<string, Promise<void>>();
  private readonly restoreInFlight = new Map<
    string,
    Promise<{ ready: boolean; outputDir: string; manifest: ProjectManifest | null }>
  >();
  private activeWorkers = 0;
  private readonly maxWorkers = 2;

  constructor() {
    this.registry.register(new APKAnalyzer());
    this.registry.register(new JarZipAnalyzer());
    this.registry.register(new DEXAnalyzer());
    this.registry.register(new ClassAnalyzer());
    this.registry.register(new ELFAnalyzer());
    this.recoverExistingJobs();
  }

  public isValidJobId(jobId: string): boolean {
    return JOB_ID_RE.test(jobId);
  }

  private jobDir(jobId: string): string {
    if (!this.isValidJobId(jobId)) {
      throw new Error('Invalid job identifier.');
    }
    return path.join(config.workspaceDir, jobId);
  }

  private lockPath(jobId: string): string {
    return path.join(this.jobDir(jobId), 'job.lock');
  }

  public getOutputDir(jobId: string): string {
    return path.join(this.jobDir(jobId), 'output');
  }

  private toPublicRecord(rec: PersistedJobRecord): JobRecord {
    return {
      job_id: rec.job_id,
      filename: rec.filename,
      file_size: rec.file_size,
      sha256: rec.sha256,
      authorized_attested: rec.authorized_attested,
      stage: rec.stage,
      stage_detail: rec.stage_detail,
      progress: rec.progress,
      eta_seconds: rec.eta_seconds,
      created_at: rec.created_at,
      started_at: rec.started_at,
      finished_at: rec.finished_at,
      error: rec.error,
      metrics: rec.metrics,
    };
  }

  private canSyncObjectStorage(): boolean {
    return !(storageRuntime.requirePersistent && !storageRuntime.configured);
  }

  private queueMetaSync(jobId: string, op: () => Promise<void>): void {
    const prev = this.pendingMetaWrites.get(jobId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(op).finally(() => {
      if (this.pendingMetaWrites.get(jobId) === next) {
        this.pendingMetaWrites.delete(jobId);
      }
    });
    this.pendingMetaWrites.set(jobId, next);
  }

  public async flushMetadata(jobId?: string): Promise<void> {
    if (jobId) {
      const pending = this.pendingMetaWrites.get(jobId);
      if (pending) await pending.catch(() => {});
      return;
    }
    await Promise.all(Array.from(this.pendingMetaWrites.values()).map((p) => p.catch(() => {})));
  }

  private hasNonEmptyDir(dir: string): boolean {
    if (!fs.existsSync(dir)) return false;
    try {
      return fs.readdirSync(dir).length > 0;
    } catch {
      return false;
    }
  }

  private saveJob(job: PersistedJobRecord): void {
    const dir = this.jobDir(job.job_id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    job.updated_at = Date.now();
    const target = path.join(dir, 'job.json');
    const tmp = `${target}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const serialized = JSON.stringify(job, null, 2);
    try {
      fs.writeFileSync(tmp, serialized, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, target);
    } catch (err) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        // ignore
      }
      throw err;
    }

    // Mirror job metadata asynchronously (serialized per jobId) to object storage whenever storage is writable,
    // so both local cross-directory setups and GCS survive workspace resets.
    if (this.canSyncObjectStorage()) {
      const snapshot: PersistedJobRecord = {
        ...job,
        metrics: { ...job.metrics },
      };
      this.queueMetaSync(job.job_id, async () => {
        try {
          await projectStore.saveJobMetadata(snapshot);
        } catch (err) {
          logger.warn('job.storage_metadata_sync_failed', { jobId: snapshot.job_id, error: err });
        }
      });
    }
  }

  private acquireLock(jobId: string): boolean {
    const lp = this.lockPath(jobId);
    const lockStaleMs = config.analysisTimeoutSec * 1000 + 60_000;

    if (fs.existsSync(lp)) {
      try {
        const raw = JSON.parse(fs.readFileSync(lp, 'utf8')) as { pid?: number; startedAt?: number };
        const age = Date.now() - (raw.startedAt || 0);
        const alive = raw.pid ? isProcessAlive(raw.pid) : false;
        if (alive && age < lockStaleMs) {
          return false;
        }
        // Stale lock from crashed/restarted process
        fs.unlinkSync(lp);
      } catch {
        try {
          fs.unlinkSync(lp);
        } catch {
          return false;
        }
      }
    }

    try {
      const fd = fs.openSync(lp, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }), 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        return false;
      }
      throw err;
    }
  }

  private releaseLock(jobId: string): void {
    const lp = this.lockPath(jobId);
    try {
      if (fs.existsSync(lp)) fs.unlinkSync(lp);
    } catch {
      // ignore
    }
  }

  private enqueue(jobId: string, inputFile: string): boolean {
    if (this.queuedIds.has(jobId) || this.runningIds.has(jobId)) {
      logger.warn('job.duplicate_enqueue_skipped', { jobId });
      return false;
    }
    this.queuedIds.add(jobId);
    this.queue.push({ jobId, inputFile });
    this.pumpQueue();
    return true;
  }

  private recoverExistingJobs(): void {
    if (!fs.existsSync(config.workspaceDir)) return;
    let loaded = 0;
    let recovered = 0;

    for (const entry of fs.readdirSync(config.workspaceDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !this.isValidJobId(entry.name)) continue;
      const metaFile = path.join(config.workspaceDir, entry.name, 'job.json');
      if (!fs.existsSync(metaFile)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(metaFile, 'utf8')) as PersistedJobRecord;
        if (!this.isValidJobId(parsed.job_id)) continue;
        this.jobs.set(parsed.job_id, parsed);
        loaded++;

        const isIncomplete = parsed.stage !== 'completed' && parsed.stage !== 'failed';
        if (!isIncomplete) continue;

        const inputFile = path.join(
          config.workspaceDir,
          parsed.job_id,
          'input',
          sanitizeFilename(parsed.filename)
        );
        const attempts = parsed.attempts ?? 1;

        // Clean any leftover partial output/work from interrupted run
        const workDir = path.join(config.workspaceDir, parsed.job_id, 'work');
        const outputDir = path.join(config.workspaceDir, parsed.job_id, 'output');
        fs.rmSync(workDir, { recursive: true, force: true });

        const hasInput = fs.existsSync(inputFile) || Boolean(parsed.source_storage_key);
        if (hasInput && attempts < MAX_JOB_ATTEMPTS) {
          fs.rmSync(outputDir, { recursive: true, force: true });
          fs.mkdirSync(path.dirname(inputFile), { recursive: true, mode: 0o755 });
          fs.mkdirSync(outputDir, { recursive: true, mode: 0o755 });
          fs.mkdirSync(workDir, { recursive: true, mode: 0o755 });
          this.releaseLock(parsed.job_id);

          parsed.stage = 'queued';
          parsed.stage_detail = `Recovering interrupted job after server restart (attempt ${attempts + 1}/${MAX_JOB_ATTEMPTS})`;
          parsed.progress = 0;
          parsed.eta_seconds = null;
          parsed.error = null;
          parsed.attempts = attempts + 1;
          this.saveJob(parsed);
          this.enqueue(parsed.job_id, inputFile);
          recovered++;
          logger.info('job.recovered_after_restart', {
            jobId: parsed.job_id,
            filename: parsed.filename,
            attempt: parsed.attempts,
            viaStorageKey: !fs.existsSync(inputFile) && Boolean(parsed.source_storage_key),
          });
        } else {
          this.releaseLock(parsed.job_id);
          parsed.stage = 'failed';
          parsed.stage_detail = 'Interrupted by server restart';
          parsed.error = !hasInput
            ? 'Server restarted and the original input artifact is no longer available. Please re-upload the file.'
            : `Job was interrupted ${attempts} times and exceeded the automatic recovery limit (${MAX_JOB_ATTEMPTS}).`;
          parsed.eta_seconds = null;
          parsed.finished_at = Date.now();
          this.saveJob(parsed);
          logger.warn('job.recovery_abandoned', {
            jobId: parsed.job_id,
            reason: !hasInput ? 'missing_input' : 'max_attempts',
          });
        }
      } catch (err) {
        logger.warn('job.metadata_load_failed', { dir: entry.name, error: err });
      }
    }

    if (loaded > 0 || recovered > 0) {
      logger.info('job.startup_scan_complete', { loaded, recovered });
    }
  }

  /**
   * Hydrates persisted job metadata from ObjectStorage (`metadata/jobs/<id>.json`) after a restart
   * where local `workspaceDir` was wiped or differs from `uploadDir`. Re-queues incomplete jobs whose
   * source artifact is still present in persistent/object storage, and restores completed job records.
   */
  public async hydrateFromStorage(): Promise<{ hydrated: number; recovered: number }> {
    let hydrated = 0;
    let recovered = 0;
    let records: JobRecord[];
    try {
      records = await projectStore.loadAllJobMetadata();
    } catch (err) {
      logger.warn('job.storage_hydrate_failed', { error: err });
      return { hydrated: 0, recovered: 0 };
    }

    for (const raw of records) {
      const parsed = raw as PersistedJobRecord;
      if (!this.isValidJobId(parsed.job_id) || this.jobs.has(parsed.job_id)) continue;

      const isIncomplete = parsed.stage !== 'completed' && parsed.stage !== 'failed';
      this.jobs.set(parsed.job_id, parsed);
      hydrated++;

      if (!isIncomplete) continue;

      const safeName = sanitizeFilename(parsed.filename);
      const inputFile = path.join(
        config.workspaceDir,
        parsed.job_id,
        'input',
        safeName
      );
      const attempts = parsed.attempts ?? 1;
      let keyPresent = parsed.source_storage_key
        ? Boolean(await objectStorage.getMetadata(parsed.source_storage_key).catch(() => null))
        : false;
      if (!keyPresent && !fs.existsSync(inputFile)) {
        const candidateKeys = [
          uploadKeys(parsed.job_id).directObject(safeName),
          projectKeys(parsed.job_id).original(safeName),
        ];
        for (const ck of candidateKeys) {
          const meta = await objectStorage.getMetadata(ck).catch(() => null);
          if (meta) {
            parsed.source_storage_key = ck;
            keyPresent = true;
            break;
          }
        }
      }

      if ((fs.existsSync(inputFile) || keyPresent) && attempts < MAX_JOB_ATTEMPTS) {
        fs.mkdirSync(path.dirname(inputFile), { recursive: true, mode: 0o755 });
        fs.mkdirSync(this.getOutputDir(parsed.job_id), { recursive: true, mode: 0o755 });
        fs.mkdirSync(path.join(this.jobDir(parsed.job_id), 'work'), { recursive: true, mode: 0o755 });
        parsed.stage = 'queued';
        parsed.stage_detail = `Recovering job from persistent storage after restart (attempt ${attempts + 1}/${MAX_JOB_ATTEMPTS})`;
        parsed.progress = 0;
        parsed.eta_seconds = null;
        parsed.error = null;
        parsed.attempts = attempts + 1;
        this.saveJob(parsed);
        this.enqueue(parsed.job_id, inputFile);
        recovered++;
        logger.info('job.recovered_from_storage', {
          jobId: parsed.job_id,
          filename: parsed.filename,
          attempt: parsed.attempts,
        });
      } else {
        parsed.stage = 'failed';
        parsed.stage_detail = 'Interrupted by server restart';
        parsed.error = !keyPresent
          ? 'Server restarted and the original input artifact was no longer present in storage.'
          : `Job was interrupted ${attempts} times and exceeded the automatic recovery limit (${MAX_JOB_ATTEMPTS}).`;
        parsed.finished_at = Date.now();
        parsed.eta_seconds = null;
        this.saveJob(parsed);
      }
    }

    await this.flushMetadata();

    if (hydrated > 0 || recovered > 0) {
      logger.info('job.storage_hydrate_complete', { hydrated, recovered });
    }
    return { hydrated, recovered };
  }

  /**
   * Ensures a completed/restored job has its local `outputDir` populated on disk when queried
   * after a container restart or workspace wipe, restoring from `ProjectStore` (`complete.zip`,
   * `reports/*`, or re-extracting `original_key`) while deduplicating concurrent requests per job.
   */
  public async ensureJobOutputAvailable(
    jobId: string
  ): Promise<{ ready: boolean; outputDir: string; manifest: ProjectManifest | null }> {
    if (!this.isValidJobId(jobId)) {
      throw new Error('Invalid job identifier.');
    }
    const outputDir = this.getOutputDir(jobId);
    if (this.hasNonEmptyDir(outputDir)) {
      return { ready: true, outputDir, manifest: null };
    }

    const existing = this.restoreInFlight.get(jobId);
    if (existing) {
      return existing;
    }

    const task = (async (): Promise<{
      ready: boolean;
      outputDir: string;
      manifest: ProjectManifest | null;
    }> => {
      const manifest = await projectStore.getProject(jobId);
      if (!manifest) {
        return { ready: this.hasNonEmptyDir(outputDir), outputDir, manifest: null };
      }

      fs.mkdirSync(outputDir, { recursive: true, mode: 0o755 });

      // 1. Prefer complete.zip bundle from ProjectStore if stored (e.g. GCS mode)
      const completeArtifact = manifest.artifacts.find((a) => a.category === 'complete');
      if (completeArtifact) {
        const tmpZip = path.join(
          this.jobDir(jobId),
          `restore_${crypto.randomBytes(4).toString('hex')}.zip`
        );
        try {
          const downloaded = await objectStorage.downloadToFile(completeArtifact.key, tmpZip);
          if (downloaded) {
            await safeExtractZip(tmpZip, outputDir, {
              maxArchiveBytes: Math.max(config.maxArchiveMb, config.maxExtractedMb * 2, 2048) * 1024 * 1024,
              maxExtractedBytes: Math.max(config.maxExtractedMb * 2, 2048) * 1024 * 1024,
              maxSingleFileBytes: Math.max(config.maxSingleFileMb, config.maxUploadMb, 512) * 1024 * 1024,
            });
            hardenPermissions(outputDir);
            if (this.hasNonEmptyDir(outputDir)) {
              return { ready: true, outputDir, manifest };
            }
          }
        } catch (err) {
          logger.warn('job.restore_complete_zip_failed', { jobId, error: err });
        } finally {
          try {
            if (fs.existsSync(tmpZip)) fs.unlinkSync(tmpZip);
          } catch {
            // ignore
          }
        }
      }

      // 2. Local-first / sparse-artifact fallback: re-extract original_key if available
      if (manifest.original_key) {
        const origMeta = await objectStorage.getMetadata(manifest.original_key).catch(() => null);
        if (origMeta) {
          const safeName = sanitizeFilename(manifest.filename);
          const inputDir = path.join(this.jobDir(jobId), 'input');
          const restoreInput = path.join(inputDir, safeName);
          const restoreWorkDir = path.join(
            this.jobDir(jobId),
            `restore_work_${crypto.randomBytes(4).toString('hex')}`
          );
          try {
            fs.mkdirSync(inputDir, { recursive: true, mode: 0o755 });
            fs.mkdirSync(restoreWorkDir, { recursive: true, mode: 0o755 });
            if (!fs.existsSync(restoreInput)) {
              await objectStorage.downloadToFile(manifest.original_key, restoreInput);
            }
            if (fs.existsSync(restoreInput)) {
              const { format } = await identifyFileFormat(restoreInput);
              const analyzer = this.registry.resolve(restoreInput, format);
              if (analyzer) {
                await analyzer.analyze(restoreInput, outputDir, restoreWorkDir, format, () => {});
              } else if (format.includes('Android Binary XML')) {
                const buf = fs.readFileSync(restoreInput);
                const { xml } = decodeBinaryAndroidXml(buf);
                const outName = safeName.endsWith('.xml') ? safeName : `${safeName}.xml`;
                fs.writeFileSync(path.join(outputDir, outName), xml, { encoding: 'utf8', mode: 0o644 });
              }
            }
          } catch (err) {
            logger.warn('job.restore_from_original_failed', { jobId, error: err });
          } finally {
            fs.rmSync(restoreWorkDir, { recursive: true, force: true });
          }
        }
      }

      // 3. Always restore preserved reports (RECONSTRUCTION_REPORT.md, reports/*)
      for (const rep of manifest.reports) {
        try {
          const relOut =
            rep.name === 'RECONSTRUCTION_REPORT.md'
              ? 'RECONSTRUCTION_REPORT.md'
              : `reports/${rep.key.replace(/^projects\/[^/]+\/reports\//, '')}`;
          const destPath = assertConfinedPath(outputDir, relOut);
          await objectStorage.downloadToFile(rep.key, destPath);
        } catch (err) {
          logger.warn('job.restore_report_failed', { jobId, key: rep.key, error: err });
        }
      }

      hardenPermissions(outputDir);
      return { ready: this.hasNonEmptyDir(outputDir), outputDir, manifest };
    })().finally(() => {
      if (this.restoreInFlight.get(jobId) === task) {
        this.restoreInFlight.delete(jobId);
      }
    });

    this.restoreInFlight.set(jobId, task);
    return task;
  }

  public cleanupExpiredJobs(): number {
    const cutoff = Date.now() - config.autoCleanupHours * 3600 * 1000;
    let removed = 0;
    for (const [id, rec] of this.jobs.entries()) {
      if (rec.created_at < cutoff && (rec.stage === 'completed' || rec.stage === 'failed')) {
        this.deleteJob(id);
        removed++;
      }
    }
    if (removed > 0) {
      logger.info('job.expired_cleaned', { removed });
    }
    return removed;
  }

  public async createJob(
    tempUploadPath: string,
    originalFilename: string,
    authorized: boolean
  ): Promise<JobRecord> {
    const jobId = crypto.randomBytes(6).toString('hex');
    const dir = this.jobDir(jobId);
    const inputDir = path.join(dir, 'input');
    const outputDir = path.join(dir, 'output');
    const workDir = path.join(dir, 'work');

    fs.mkdirSync(inputDir, { recursive: true, mode: 0o755 });
    fs.mkdirSync(outputDir, { recursive: true, mode: 0o755 });
    fs.mkdirSync(workDir, { recursive: true, mode: 0o755 });

    const safeName = sanitizeFilename(originalFilename);
    const destFile = path.join(inputDir, safeName);
    try {
      fs.renameSync(tempUploadPath, destFile);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EXDEV') {
        fs.copyFileSync(tempUploadPath, destFile);
        fs.unlinkSync(tempUploadPath);
      } else {
        throw err;
      }
    }
    fs.chmodSync(destFile, 0o644);

    const stat = fs.statSync(destFile);

    const rec: PersistedJobRecord = {
      job_id: jobId,
      filename: safeName,
      file_size: stat.size,
      sha256: 'pending',
      authorized_attested: authorized,
      stage: 'queued',
      stage_detail: 'Waiting for isolated analysis worker',
      progress: 0,
      eta_seconds: null,
      created_at: Date.now(),
      started_at: null,
      finished_at: null,
      error: null,
      metrics: emptyMetrics(),
      attempts: 1,
      updated_at: Date.now(),
    };

    if (this.canSyncObjectStorage()) {
      const recoveryKey = uploadKeys(jobId).directObject(safeName);
      await objectStorage.linkOrPutFile(recoveryKey, destFile, 'application/octet-stream');
      rec.source_storage_key = recoveryKey;
    }

    this.jobs.set(jobId, rec);
    this.saveJob(rec);
    await this.flushMetadata(jobId);
    logger.info('job.created', { jobId, filename: safeName, fileSize: stat.size });
    this.enqueue(jobId, destFile);
    return this.toPublicRecord(rec);
  }

  /**
   * Queues an analysis job from an object already persisted in GCS (e.g. direct resumable upload).
   * The object is streamed to disk only when a background worker begins processing it.
   */
  public async createJobFromStorageObject(
    storageKey: string,
    originalFilename: string,
    fileSize: number,
    authorized: boolean
  ): Promise<JobRecord> {
    const jobId = crypto.randomBytes(6).toString('hex');
    const dir = this.jobDir(jobId);
    const inputDir = path.join(dir, 'input');
    const outputDir = path.join(dir, 'output');
    const workDir = path.join(dir, 'work');

    fs.mkdirSync(inputDir, { recursive: true, mode: 0o755 });
    fs.mkdirSync(outputDir, { recursive: true, mode: 0o755 });
    fs.mkdirSync(workDir, { recursive: true, mode: 0o755 });

    const safeName = sanitizeFilename(originalFilename);
    const destFile = path.join(inputDir, safeName);

    const rec: PersistedJobRecord = {
      job_id: jobId,
      filename: safeName,
      file_size: fileSize,
      sha256: 'pending',
      authorized_attested: authorized,
      stage: 'queued',
      stage_detail: 'Queued from persistent cloud storage',
      progress: 0,
      eta_seconds: null,
      created_at: Date.now(),
      started_at: null,
      finished_at: null,
      error: null,
      metrics: emptyMetrics(),
      attempts: 1,
      updated_at: Date.now(),
      source_storage_key: storageKey,
    };

    this.jobs.set(jobId, rec);
    this.saveJob(rec);
    await this.flushMetadata(jobId);
    logger.info('job.created_from_storage', { jobId, filename: safeName, fileSize, storageKey });
    this.enqueue(jobId, destFile);
    return this.toPublicRecord(rec);
  }

  private pumpQueue(): void {
    while (this.activeWorkers < this.maxWorkers && this.queue.length > 0) {
      const next = this.queue.shift()!;
      this.queuedIds.delete(next.jobId);

      if (this.runningIds.has(next.jobId)) {
        logger.warn('job.duplicate_execution_blocked', { jobId: next.jobId });
        continue;
      }

      if (!this.acquireLock(next.jobId)) {
        logger.warn('job.lock_held_skipping', { jobId: next.jobId });
        continue;
      }

      this.runningIds.add(next.jobId);
      this.activeWorkers++;

      setImmediate(() => {
        this.runPipeline(next.jobId, next.inputFile)
          .catch((err) => {
            logger.error('job.unhandled_worker_error', { jobId: next.jobId, error: err });
          })
          .finally(() => {
            this.runningIds.delete(next.jobId);
            this.releaseLock(next.jobId);
            this.activeWorkers--;
            this.pumpQueue();
          });
      });
    }
  }

  private updateProgress(jobId: string, progress: number, stage: JobStage, detail: string): void {
    const job = this.jobs.get(jobId);
    if (!job) return;
    job.progress = Math.max(0, Math.min(100, progress));
    job.stage = stage;
    job.stage_detail = detail;

    if (job.started_at && progress >= 10 && progress < 100) {
      const elapsedSec = (Date.now() - job.started_at) / 1000;
      const estimatedTotal = elapsedSec / (progress / 100);
      job.eta_seconds = Math.max(1, Math.round(estimatedTotal - elapsedSec));
    } else if (progress >= 100) {
      job.eta_seconds = 0;
    }
    this.saveJob(job);
  }

  private async runPipeline(jobId: string, inputFile: string): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job) return;

    const dir = this.jobDir(jobId);
    const outputDir = path.join(dir, 'output');
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(outputDir, { recursive: true, mode: 0o755 });
    fs.mkdirSync(workDir, { recursive: true, mode: 0o755 });
    job.started_at = Date.now();

    logger.info('job.started', { jobId, filename: job.filename, attempt: job.attempts ?? 1 });

    try {
      // If queued from a direct resumable GCS upload, stream it to inputFile inside the worker.
      // Keep source_storage_key intact until projectStore.persistCompletedJob() succeeds so a
      // mid-analysis container crash can cleanly recover and re-download the original artifact.
      if (job.source_storage_key && !fs.existsSync(inputFile)) {
        this.updateProgress(
          jobId,
          2,
          'security_scanning',
          'Streaming uploaded artifact from persistent storage'
        );
        const ok = await objectStorage.downloadToFile(job.source_storage_key, inputFile);
        if (!ok) {
          throw new Error('Uploaded object could not be retrieved from persistent storage.');
        }
      }

      this.updateProgress(jobId, 5, 'security_scanning', 'Computing SHA-256 integrity hash');
      job.sha256 = await computeSha256(inputFile);
      this.saveJob(job);

      this.updateProgress(jobId, 12, 'security_scanning', 'Running non-executing static safety scan');
      const secFindings = scanUploadedFile(inputFile);

      this.updateProgress(jobId, 20, 'identifying_format', 'Inspecting magic bytes and structure');
      const { format, confidence } = await identifyFileFormat(inputFile);
      job.metrics.detected_format = format;
      job.metrics.format_confidence = confidence;

      if (format === 'Corrupted ZIP Archive') {
        job.metrics.security_findings = secFindings;
        throw new Error(
          'Malformed or corrupted ZIP/APK/JAR archive: central directory could not be parsed.'
        );
      }

      const analyzer = this.registry.resolve(inputFile, format);

      if (analyzer) {
        const metrics = await analyzer.analyze(
          inputFile,
          outputDir,
          workDir,
          format,
          (pct, detail) => {
            const stage: JobStage = pct < 48 ? 'extracting_contents' : 'decompiling_binaries';
            this.updateProgress(jobId, pct, stage, detail);
          }
        );
        metrics.security_findings = [...secFindings, ...metrics.security_findings];
        job.metrics = metrics;
      } else if (format.includes('Android Binary XML')) {
        this.updateProgress(jobId, 60, 'decompiling_binaries', 'Decoding standalone Android Binary XML');
        const buf = fs.readFileSync(inputFile);
        const { xml } = decodeBinaryAndroidXml(buf);
        const outName = job.filename.endsWith('.xml') ? job.filename : `${job.filename}.xml`;
        fs.writeFileSync(path.join(outputDir, outName), xml, { encoding: 'utf8', mode: 0o644 });
        job.metrics = {
          detected_format: format,
          format_confidence: confidence,
          languages_detected: ['Android XML'],
          recovered_files: 1,
          class_count: 0,
          library_count: 0,
          libraries: [],
          warnings: [],
          security_findings: secFindings,
          reconstruction_notes: ['Decoded from compiled Android Binary XML (AXML).'],
        };
      } else {
        this.updateProgress(jobId, 60, 'extracting_contents', 'Capturing safe static metadata and strings');
        const stat = fs.statSync(inputFile);
        const sampleLen = Math.min(stat.size, 2 * 1024 * 1024);
        const sample = Buffer.alloc(sampleLen);
        const fd = fs.openSync(inputFile, 'r');
        try {
          fs.readSync(fd, sample, 0, sampleLen, 0);
        } finally {
          fs.closeSync(fd);
        }

        const isText = !sample.subarray(0, 4096).includes(0) && !isBinaryAndroidXml(sample);
        let recovered = 0;

        if (isText && stat.size <= 2 * 1024 * 1024) {
          fs.copyFileSync(inputFile, path.join(outputDir, job.filename));
          fs.chmodSync(path.join(outputDir, job.filename), 0o644);
          recovered++;
        }

        const strings = extractPrintableStrings(sample, 5, 250);
        const report = [
          '========================================================================',
          `ReCode AI Static Inspection Report: ${job.filename}`,
          `Detected Format : ${format}`,
          `Confidence      : ${confidence}`,
          `File Size       : ${job.file_size} bytes`,
          `SHA-256         : ${job.sha256}`,
          '========================================================================',
          '',
          'No dedicated decompiler plugin is registered for this format.',
          'The file was inspected statically without execution.',
          '',
          `--- Extracted Printable Strings (${strings.length}) ---`,
          ...strings.map((s) => `  ${s}`),
          '',
        ].join('\n');
        fs.writeFileSync(
          path.join(outputDir, `${job.filename}.inspection_report.txt`),
          report,
          { encoding: 'utf8', mode: 0o644 }
        );
        recovered++;

        job.metrics = {
          detected_format: format,
          format_confidence: confidence,
          languages_detected: isText ? ['Plain Text / Source'] : ['Unrecognized Binary'],
          recovered_files: recovered,
          class_count: 0,
          library_count: 0,
          libraries: [],
          warnings: [
            'This format is not supported for full decompilation. A safe static inspection and printable strings report was generated instead.',
          ],
          security_findings: secFindings,
          reconstruction_notes: [
            'Unsupported format: no speculative source code reconstruction was attempted.',
          ],
        };
      }

      this.updateProgress(jobId, 94, 'indexing_workspace', 'Hardening permissions and persisting project');
      hardenPermissions(outputDir);

      job.finished_at = Date.now();
      job.stage = 'completed';
      try {
        await projectStore.persistCompletedJob(this.toPublicRecord(job), outputDir, inputFile);
        if (job.source_storage_key) {
          await objectStorage.delete(job.source_storage_key).catch(() => {});
          job.source_storage_key = undefined;
        }
      } catch (persistErr) {
        logger.warn('job.project_persist_failed', { jobId, error: persistErr });
        job.metrics.warnings.push(
          'Project artifacts completed locally, but persistent storage mirroring encountered an error.'
        );
      }

      this.updateProgress(jobId, 100, 'completed', 'Analysis complete');
      logger.info('job.completed', {
        jobId,
        format: job.metrics.detected_format,
        recoveredFiles: job.metrics.recovered_files,
        durationMs: job.finished_at - (job.started_at || job.created_at),
      });
    } catch (err) {
      // Job may have been deleted while running
      if (!this.jobs.has(jobId)) return;
      job.stage = 'failed';
      job.stage_detail = 'Analysis halted with error';
      job.error = err instanceof Error ? err.message : String(err);
      job.finished_at = Date.now();
      job.eta_seconds = null;
      this.saveJob(job);
      logger.warn('job.failed', { jobId, filename: job.filename, error: job.error });
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }

  public listJobs(): JobRecord[] {
    return Array.from(this.jobs.values())
      .sort((a, b) => b.created_at - a.created_at)
      .map((rec) => this.toPublicRecord(rec));
  }

  public getJob(jobId: string): JobRecord | undefined {
    if (!this.isValidJobId(jobId)) return undefined;
    const rec = this.jobs.get(jobId);
    return rec ? this.toPublicRecord(rec) : undefined;
  }

  public deleteJob(jobId: string): boolean {
    if (!this.isValidJobId(jobId)) return false;
    const existed = this.jobs.delete(jobId);
    this.queuedIds.delete(jobId);
    const dir = path.join(config.workspaceDir, jobId);
    let removedDir = false;
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      removedDir = true;
    }
    if (this.canSyncObjectStorage()) {
      this.queueMetaSync(jobId, async () => {
        await projectStore.deleteJobMetadata(jobId);
      });
    }
    if (existed || removedDir) {
      logger.info('job.deleted', { jobId });
      return true;
    }
    return false;
  }

  public wipeAll(): number {
    const ids = Array.from(this.jobs.keys());
    for (const id of ids) {
      this.deleteJob(id);
    }
    logger.info('job.workspace_wiped', { count: ids.length });
    return ids.length;
  }
}

export const jobManager = new JobManager();
