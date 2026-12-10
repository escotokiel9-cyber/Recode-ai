import fs from 'node:fs';
import path from 'node:path';
import type { JobRecord } from '../src/types.ts';
import { logger } from '../server/logger.ts';
import {
  countCategoryFiles,
  streamCategoryZip,
  type DownloadCategory,
} from '../server/services/packager.ts';
import {
  backupKeys,
  metadataKeys,
  projectKeys,
  STORAGE_LAYOUT,
} from './paths.ts';
import type { ObjectStorage, StorageDriver } from './providers.ts';

export interface ProjectArtifactEntry {
  name: string;
  category: DownloadCategory | 'original';
  key: string;
  sizeBytes: number;
  contentType: string;
}

export interface ProjectReportEntry {
  name: string;
  key: string;
  sizeBytes: number;
}

export interface ProjectManifest {
  project_id: string;
  job_id: string;
  filename: string;
  file_size: number;
  sha256: string;
  detected_format: string;
  languages_detected: string[];
  class_count: number;
  recovered_files: number;
  library_count: number;
  storage_driver: StorageDriver;
  persistent: boolean;
  status: 'completed' | 'failed';
  created_at: number;
  completed_at: number;
  updated_at: number;
  original_key: string | null;
  category_counts: Record<string, number>;
  artifacts: ProjectArtifactEntry[];
  reports: ProjectReportEntry[];
  warnings_count: number;
  has_android_studio_project: boolean;
}

export interface ProjectIndexEntry {
  project_id: string;
  job_id: string;
  filename: string;
  file_size: number;
  sha256: string;
  detected_format: string;
  languages_detected: string[];
  recovered_files: number;
  class_count: number;
  storage_driver: StorageDriver;
  persistent: boolean;
  status: 'completed' | 'failed';
  has_android_studio_project: boolean;
  created_at: number;
  completed_at: number;
  artifact_count: number;
}

export interface PersistedRuntimeSettings {
  max_upload_mb: number;
  max_archive_mb: number;
  max_extracted_mb: number;
  max_entry_count: number;
  max_single_file_mb: number;
  max_nesting_depth: number;
  max_zip_ratio: number;
  analysis_timeout_sec: number;
  auto_cleanup_hours: number;
  updated_at: number;
}

const GCS_PERSIST_CATEGORIES: DownloadCategory[] = [
  'android_project',
  'java',
  'kotlin',
  'xml',
  'resources',
  'assets',
  'native_libs',
  'reports',
  'complete',
];

const REPORT_CANDIDATES = [
  'RECONSTRUCTION_REPORT.md',
  'reports/reconstruction_report.json',
  'reports/android_project_report.md',
  'reports/android_project_report.json',
  'reports/gradle_build_validation.md',
  'reports/gradle_build_validation.json',
  'reports/gradle_build_validation.txt',
  'reports/resources_arsc_summary.txt',
];

export class ProjectStore {
  private readonly store: ObjectStorage;

  constructor(store: ObjectStorage) {
    this.store = store;
  }

  /**
   * Persists a completed analysis job into `projects/<job_id>/`, writes a metadata backup
   * under `backups/projects/<job_id>/`, and updates `metadata/projects/index.json`.
   *
   * - On GCS: streams original archive, reports, and category ZIP bundles straight to GCS
   *   without buffering large files in RAM.
   * - On Local: hardlinks original archive (zero extra disk duplication) and copies small
   *   reports + manifest metadata, keeping existing workspace ZIP streaming intact.
   */
  async persistCompletedJob(
    job: JobRecord,
    outputDir: string,
    inputFile: string | null
  ): Promise<ProjectManifest> {
    const projectId = job.job_id;
    const keys = projectKeys(projectId);
    const now = Date.now();
    const categoryCounts = fs.existsSync(outputDir)
      ? countCategoryFiles(outputDir)
      : ({} as Record<DownloadCategory, number>);
    const artifacts: ProjectArtifactEntry[] = [];
    const reports: ProjectReportEntry[] = [];
    let originalKey: string | null = null;

    // 1. Preserve original APK / ZIP / JAR / DEX / SO without buffering in RAM
    if (inputFile && fs.existsSync(inputFile)) {
      const stat = fs.statSync(inputFile);
      const origKey = keys.original(job.filename);
      await this.store.linkOrPutFile(origKey, inputFile, 'application/octet-stream');
      originalKey = origKey;
      artifacts.push({
        name: job.filename,
        category: 'original',
        key: origKey,
        sizeBytes: stat.size,
        contentType: 'application/octet-stream',
      });
    }

    // 2. Preserve reconstruction, Android Studio, and Gradle validation reports
    if (fs.existsSync(outputDir)) {
      for (const rel of REPORT_CANDIDATES) {
        const abs = path.join(outputDir, rel);
        if (!fs.existsSync(abs) || fs.lstatSync(abs).isSymbolicLink()) continue;
        const st = fs.statSync(abs);
        if (!st.isFile()) continue;
        const rKey = keys.report(rel);
        const ct = rel.endsWith('.json')
          ? 'application/json'
          : rel.endsWith('.md')
            ? 'text/markdown'
            : 'text/plain';
        await this.store.linkOrPutFile(rKey, abs, ct);
        reports.push({
          name: path.posix.basename(rel),
          key: rKey,
          sizeBytes: st.size,
        });
      }
    }

    // 3. On persistent GCS driver, stream generated ZIP packages directly to GCS
    if (this.store.driver === 'gcs' && fs.existsSync(outputDir)) {
      for (const cat of GCS_PERSIST_CATEGORIES) {
        if ((categoryCounts[cat] ?? 0) <= 0) continue;
        const zipName = `${cat}.zip`;
        const aKey = keys.artifact(zipName);
        try {
          const ws = this.store.createWriteStream(aKey, 'application/zip');
          await streamCategoryZip(outputDir, cat, ws);
          const meta = await this.store.getMetadata(aKey);
          artifacts.push({
            name: zipName,
            category: cat,
            key: aKey,
            sizeBytes: meta?.size ?? 0,
            contentType: 'application/zip',
          });
        } catch (err) {
          logger.warn('project_store.artifact_upload_failed', {
            projectId,
            category: cat,
            error: err,
          });
        }
      }
    }

    const manifest: ProjectManifest = {
      project_id: projectId,
      job_id: job.job_id,
      filename: job.filename,
      file_size: job.file_size,
      sha256: job.sha256,
      detected_format: job.metrics.detected_format,
      languages_detected: job.metrics.languages_detected,
      class_count: job.metrics.class_count,
      recovered_files: job.metrics.recovered_files,
      library_count: job.metrics.library_count,
      storage_driver: this.store.driver,
      persistent: this.store.isPersistent,
      status: job.stage === 'failed' ? 'failed' : 'completed',
      created_at: job.created_at,
      completed_at: job.finished_at ?? now,
      updated_at: now,
      original_key: originalKey,
      category_counts: categoryCounts,
      artifacts,
      reports,
      warnings_count: job.metrics.warnings.length,
      has_android_studio_project: (categoryCounts.android_project ?? 0) > 0,
    };

    const payload = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    await this.store.putBuffer(keys.manifest, payload, 'application/json');
    await this.store.putBuffer(
      backupKeys().projectManifest(projectId, 'completed'),
      payload,
      'application/json'
    );
    await this.upsertIndexEntry(manifest);

    logger.info('project_store.persisted', {
      projectId,
      driver: this.store.driver,
      artifacts: artifacts.length,
      reports: reports.length,
    });

    return manifest;
  }

  private toIndexEntry(m: ProjectManifest): ProjectIndexEntry {
    return {
      project_id: m.project_id,
      job_id: m.job_id,
      filename: m.filename,
      file_size: m.file_size,
      sha256: m.sha256,
      detected_format: m.detected_format,
      languages_detected: m.languages_detected,
      recovered_files: m.recovered_files,
      class_count: m.class_count,
      storage_driver: m.storage_driver,
      persistent: m.persistent,
      status: m.status,
      has_android_studio_project: m.has_android_studio_project,
      created_at: m.created_at,
      completed_at: m.completed_at,
      artifact_count: m.artifacts.length,
    };
  }

  private async upsertIndexEntry(manifest: ProjectManifest): Promise<void> {
    const idxKey = metadataKeys().projectsIndex;
    const existing = await this.listProjects();
    const filtered = existing.filter((e) => e.project_id !== manifest.project_id);
    filtered.unshift(this.toIndexEntry(manifest));
    filtered.sort((a, b) => b.created_at - a.created_at);
    await this.store.putBuffer(
      idxKey,
      Buffer.from(JSON.stringify({ updated_at: Date.now(), projects: filtered }, null, 2) + '\n', 'utf8'),
      'application/json'
    );
  }

  async listProjects(): Promise<ProjectIndexEntry[]> {
    const idxKey = metadataKeys().projectsIndex;
    const raw = await this.store.getBuffer(idxKey);
    if (raw) {
      try {
        const parsed = JSON.parse(raw.toString('utf8')) as { projects?: ProjectIndexEntry[] };
        if (Array.isArray(parsed.projects)) {
          return parsed.projects;
        }
      } catch {
        // Rebuild index from project manifests below
      }
    }
    return this.rebuildProjectsIndex();
  }

  async rebuildProjectsIndex(): Promise<ProjectIndexEntry[]> {
    const objects = await this.store.list(`${STORAGE_LAYOUT.projects}/`);
    const manifests = objects.filter((o) => /^projects\/[^/]+\/manifest\.json$/.test(o.key));
    const entries: ProjectIndexEntry[] = [];
    for (const mo of manifests) {
      const buf = await this.store.getBuffer(mo.key);
      if (!buf) continue;
      try {
        const m = JSON.parse(buf.toString('utf8')) as ProjectManifest;
        entries.push(this.toIndexEntry(m));
      } catch {
        // ignore corrupted manifest
      }
    }
    entries.sort((a, b) => b.created_at - a.created_at);
    if (entries.length > 0) {
      await this.store.putBuffer(
        metadataKeys().projectsIndex,
        Buffer.from(JSON.stringify({ updated_at: Date.now(), projects: entries }, null, 2) + '\n', 'utf8'),
        'application/json'
      );
    }
    return entries;
  }

  async getProject(projectId: string): Promise<ProjectManifest | null> {
    const buf = await this.store.getBuffer(projectKeys(projectId).manifest);
    if (!buf) return null;
    try {
      return JSON.parse(buf.toString('utf8')) as ProjectManifest;
    } catch {
      return null;
    }
  }

  async deleteProject(projectId: string, createBackup = true): Promise<boolean> {
    const keys = projectKeys(projectId);
    const existing = await this.getProject(projectId);
    if (existing && createBackup) {
      await this.store
        .putBuffer(
          backupKeys().projectManifest(projectId, 'pre_delete'),
          Buffer.from(JSON.stringify(existing, null, 2) + '\n', 'utf8'),
          'application/json'
        )
        .catch(() => {});
    }
    const deleted = await this.store.deletePrefix(keys.root);
    const current = await this.listProjects();
    const next = current.filter((p) => p.project_id !== projectId);
    if (next.length !== current.length) {
      await this.store.putBuffer(
        metadataKeys().projectsIndex,
        Buffer.from(JSON.stringify({ updated_at: Date.now(), projects: next }, null, 2) + '\n', 'utf8'),
        'application/json'
      );
    }
    return deleted > 0 || existing !== null;
  }

  async saveJobMetadata(job: JobRecord): Promise<void> {
    await this.store.putBuffer(
      metadataKeys().job(job.job_id),
      Buffer.from(JSON.stringify(job, null, 2) + '\n', 'utf8'),
      'application/json'
    );
  }

  async loadAllJobMetadata(): Promise<JobRecord[]> {
    const objs = await this.store.list(`${STORAGE_LAYOUT.metadata}/jobs/`);
    const out: JobRecord[] = [];
    for (const obj of objs) {
      if (!obj.key.endsWith('.json')) continue;
      const buf = await this.store.getBuffer(obj.key);
      if (!buf) continue;
      try {
        out.push(JSON.parse(buf.toString('utf8')) as JobRecord);
      } catch {
        // ignore invalid json
      }
    }
    return out;
  }

  async deleteJobMetadata(jobId: string): Promise<void> {
    await this.store.delete(metadataKeys().job(jobId)).catch(() => {});
  }

  async persistSettings(settings: PersistedRuntimeSettings): Promise<void> {
    const buf = Buffer.from(JSON.stringify(settings, null, 2) + '\n', 'utf8');
    await this.store.putBuffer(metadataKeys().settings, buf, 'application/json');
    await this.store.putBuffer(backupKeys().settings(), buf, 'application/json').catch(() => {});
  }

  async loadPersistedSettings(): Promise<PersistedRuntimeSettings | null> {
    const buf = await this.store.getBuffer(metadataKeys().settings);
    if (!buf) return null;
    try {
      return JSON.parse(buf.toString('utf8')) as PersistedRuntimeSettings;
    } catch {
      return null;
    }
  }
}
