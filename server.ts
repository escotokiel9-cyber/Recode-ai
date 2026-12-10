import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import { config, MAX_CONFIGURABLE_UPLOAD_MB } from './server/config.ts';
import { logger } from './server/logger.ts';
import { jobManager } from './server/jobManager.ts';
import { sanitizeFilename } from './server/security.ts';
import { MAX_CHUNK_BYTES, UploadError, uploadManager } from './server/uploadManager.ts';
import {
  assertSafeId,
  assertStorageWriteAllowed,
  checkDiskSpace,
  getStorageHealthStatus,
  objectStorage,
  projectStore,
  STORAGE_LAYOUT,
  StorageConfigurationError,
  storageRuntime,
} from './storage/index.ts';
import {
  buildFileTree,
  readWorkspaceFile,
  resolveOutputFile,
  searchWorkspaceFiles,
} from './server/services/explorer.ts';
import {
  collectSelectedRelativeFiles,
  countCategoryFiles,
  isValidCategory,
  streamCategoryZip,
  streamSelectedPathsZip,
} from './server/services/packager.ts';
import { generateCodeExplanation } from './server/services/aiAssistant.ts';
import { validateAndroidProjectBuild } from './server/engine/androidProjectBuilder.ts';
import { detectToolchainStatus } from './server/engine/toolchains.ts';

const PORT = Number(process.env.PORT) || 3000;
const app = express();

app.use(express.json({ limit: '1mb' }));

// Temporary staging dir for legacy multipart uploads + startup orphan cleanup
const multerTmpDir = path.join(config.uploadDir, 'multer');
fs.mkdirSync(multerTmpDir, { recursive: true, mode: 0o700 });
for (const ent of fs.readdirSync(multerTmpDir, { withFileTypes: true })) {
  const full = path.join(multerTmpDir, ent.name);
  try {
    const stat = fs.statSync(full);
    if (Date.now() - stat.mtimeMs > 60 * 60 * 1000) {
      fs.rmSync(full, { recursive: true, force: true });
    }
  } catch {
    // ignore
  }
}

function createUploader() {
  return multer({
    dest: multerTmpDir,
    limits: {
      fileSize: config.maxUploadMb * 1024 * 1024,
      files: 12,
    },
  }).array('files', 12);
}

function buildSettingsPayload() {
  return {
    max_upload_mb: config.maxUploadMb,
    max_archive_mb: config.maxArchiveMb,
    max_extracted_mb: config.maxExtractedMb,
    max_entry_count: config.maxEntryCount,
    max_single_file_mb: config.maxSingleFileMb,
    max_nesting_depth: config.maxNestingDepth,
    max_zip_ratio: config.maxZipRatio,
    analysis_timeout_sec: config.analysisTimeoutSec,
    auto_cleanup_hours: config.autoCleanupHours,
    storage_driver: objectStorage.driver,
    storage_persistent: objectStorage.isPersistent,
    storage_configured: storageRuntime.configured,
    storage_fallback_active: storageRuntime.fallbackActive,
    direct_resumable_enabled: objectStorage.supportsDirectResumable && storageRuntime.configured,
    max_configurable_upload_mb: MAX_CONFIGURABLE_UPLOAD_MB,
    ai_available: Boolean(
      process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'
    ),
    available_tools: config.availableTools,
    toolchains: {
      jadx: {
        installed: config.toolchains.jadx.installed,
        version: config.toolchains.jadx.version,
        reason: config.toolchains.jadx.reason,
      },
      apktool: {
        installed: config.toolchains.apktool.installed,
        version: config.toolchains.apktool.version,
        reason: config.toolchains.apktool.reason,
      },
      java: {
        installed: config.toolchains.java.installed,
        version: config.toolchains.java.version,
        reason: config.toolchains.java.reason,
      },
      javac: {
        installed: config.toolchains.javac.installed,
        version: config.toolchains.javac.version,
        reason: config.toolchains.javac.reason,
      },
      gradle: {
        installed: config.toolchains.gradle.installed,
        version: config.toolchains.gradle.version,
        reason: config.toolchains.gradle.reason,
      },
      android_sdk: {
        installed: config.toolchains.androidSdk.installed,
        version: config.toolchains.androidSdk.version,
        platforms: config.toolchains.androidSdkDetails.platforms,
        build_tools: config.toolchains.androidSdkDetails.buildTools,
        sdkmanager_installed: Boolean(config.toolchains.androidSdkDetails.sdkManagerPath),
        reason: config.toolchains.androidSdk.reason,
      },
    },
  };
}

// Health check
app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    max_upload_mb: config.maxUploadMb,
    max_configurable_upload_mb: MAX_CONFIGURABLE_UPLOAD_MB,
    chunked_uploads: true,
    direct_resumable_uploads: objectStorage.supportsDirectResumable && storageRuntime.configured,
    storage_driver: objectStorage.driver,
    storage_persistent: objectStorage.isPersistent,
    storage_configured: storageRuntime.configured,
    storage_fallback_active: storageRuntime.fallbackActive,
    toolchains: {
      jadx: config.toolchains.jadx.installed ? config.toolchains.jadx.version || true : false,
      apktool: config.toolchains.apktool.installed ? config.toolchains.apktool.version || true : false,
      java: config.toolchains.java.installed,
      javac: config.toolchains.javac.installed,
      gradle: config.toolchains.gradle.installed ? config.toolchains.gradle.version || true : false,
      android_sdk: config.toolchains.androidSdk.installed,
      android_platforms: config.toolchains.androidSdkDetails.platforms,
      android_build_tools: config.toolchains.androidSdkDetails.buildTools,
    },
  });
});

// Cloud Run Gen 2 liveness probe (zero external dependency calls)
app.get('/api/health/live', (_req, res) => {
  res.status(200).json({
    status: 'alive',
    uptime_seconds: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

// Cloud Run Gen 2 startup / readiness probe (verifies persistent storage & toolchain availability)
app.get('/api/health/ready', async (req, res) => {
  try {
    const storage = await getStorageHealthStatus();
    const requireToolchains = req.query.require_toolchains === 'true';

    const toolchains = {
      java: { installed: config.toolchains.java.installed, version: config.toolchains.java.version },
      javac: { installed: config.toolchains.javac.installed, version: config.toolchains.javac.version },
      jadx: { installed: config.toolchains.jadx.installed, version: config.toolchains.jadx.version },
      apktool: { installed: config.toolchains.apktool.installed, version: config.toolchains.apktool.version },
      gradle: { installed: config.toolchains.gradle.installed, version: config.toolchains.gradle.version },
      android_sdk: {
        installed: config.toolchains.androidSdk.installed,
        platforms: config.toolchains.androidSdkDetails.platforms,
        build_tools: config.toolchains.androidSdkDetails.buildTools,
      },
    };
    const missingToolchains = Object.entries(toolchains)
      .filter(([, v]) => !v.installed)
      .map(([k]) => k);

    const storageReady = storage.healthy && (!storage.required || (storage.persistent && storage.configured));
    const toolchainsReady = !requireToolchains || missingToolchains.length === 0;
    const ready = storageReady && toolchainsReady;

    res.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'not_ready',
      storage: {
        healthy: storage.healthy,
        driver: storage.driver,
        persistent: storage.persistent,
        required: storage.required,
        configured: storage.configured,
        fallback_active: storage.fallbackActive,
        direct_resumable_supported: storage.directResumableSupported,
        location: storage.location,
        error: storage.error,
      },
      toolchains,
      toolchains_complete: missingToolchains.length === 0,
      missing_toolchains: missingToolchains,
      max_upload_mb: config.maxUploadMb,
      max_configurable_upload_mb: MAX_CONFIGURABLE_UPLOAD_MB,
      checked_at: storage.checkedAt,
    });
  } catch (err) {
    logger.error('api.health_ready_failed', { error: err });
    res.status(503).json({
      status: 'not_ready',
      error: err instanceof Error ? err.message : 'Readiness probe failed.',
    });
  }
});

// --- Chunked Resumable Upload API (backed by ObjectStorage: local or GCS) ---

// 1. Initialize or resume an upload session
app.post('/api/jobs/upload/init', async (req, res) => {
  try {
    const body = req.body ?? {};
    const status = await uploadManager.initSession({
      filename: typeof body.filename === 'string' ? body.filename : 'upload.bin',
      fileSize: Number(body.file_size),
      chunkSize: body.chunk_size !== undefined ? Number(body.chunk_size) : undefined,
      authorized: body.authorized === true || body.authorized === 'true',
      fingerprint: typeof body.fingerprint === 'string' ? body.fingerprint : undefined,
      resumeUploadId: typeof body.upload_id === 'string' ? body.upload_id : undefined,
    });
    res.status(200).json(status);
  } catch (err) {
    if (err instanceof StorageConfigurationError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    if (err instanceof UploadError) {
      res.status(err.status).json({ error: err.message, ...(err.details ?? {}) });
      return;
    }
    logger.error('api.upload_init_failed', { error: err });
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to initialize upload session.',
    });
  }
});

// 2. Query received chunks for resumability
app.get('/api/jobs/upload/:uploadId/status', async (req, res) => {
  try {
    const status = await uploadManager.getStatus(req.params.uploadId);
    res.json(status);
  } catch (err) {
    if (err instanceof UploadError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    logger.error('api.upload_status_failed', { error: err });
    res.status(500).json({ error: 'Unable to read upload session status.' });
  }
});

// 3. Receive a single binary chunk (application/octet-stream)
app.post(
  '/api/jobs/upload/chunk',
  express.raw({
    type: ['application/octet-stream', 'application/octet-stream;*'],
    limit: MAX_CHUNK_BYTES,
  }),
  async (req, res) => {
    try {
      const uploadId =
        typeof req.query.uploadId === 'string'
          ? req.query.uploadId
          : String(req.headers['x-upload-id'] ?? '');
      const rawIndex =
        typeof req.query.chunkIndex === 'string'
          ? req.query.chunkIndex
          : String(req.headers['x-chunk-index'] ?? '');
      const chunkIndex = Number(rawIndex);

      if (!Buffer.isBuffer(req.body)) {
        res.status(400).json({
          error: 'Chunk payload must be sent as raw binary (application/octet-stream).',
        });
        return;
      }

      const result = await uploadManager.saveChunk(uploadId, chunkIndex, req.body);
      res.status(200).json(result);
    } catch (err) {
      if (err instanceof StorageConfigurationError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      if (err instanceof UploadError) {
        res.status(err.status).json({ error: err.message, ...(err.details ?? {}) });
        return;
      }
      logger.error('api.upload_chunk_failed', { error: err });
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to store upload chunk.',
      });
    }
  }
);

// 4. Assemble verified chunks and enqueue background analysis job
app.post('/api/jobs/upload/complete', async (req, res) => {
  let assembledPath: string | null = null;
  try {
    const uploadId = typeof req.body?.upload_id === 'string' ? req.body.upload_id : '';
    const assembled = await uploadManager.assembleSession(uploadId);
    assembledPath = assembled.filePath;
    const record = await jobManager.createJob(
      assembled.filePath,
      assembled.filename,
      assembled.authorized
    );
    assembledPath = null;
    res.status(201).json(record);
  } catch (err) {
    if (assembledPath) {
      try {
        if (fs.existsSync(assembledPath)) fs.unlinkSync(assembledPath);
      } catch {
        // ignore
      }
    }
    if (err instanceof StorageConfigurationError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    if (err instanceof UploadError) {
      res.status(err.status).json({ error: err.message, ...(err.details ?? {}) });
      return;
    }
    logger.error('api.upload_complete_failed', { error: err });
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to finalize upload.',
    });
  }
});

// 4b. Direct-to-GCS resumable upload initialization (supports up to 2 GB without buffering in server RAM)
app.post('/api/jobs/upload/direct/init', async (req, res) => {
  try {
    const body = req.body ?? {};
    const session = await uploadManager.initDirectResumableUpload({
      filename: typeof body.filename === 'string' ? body.filename : 'upload.bin',
      fileSize: Number(body.file_size),
      contentType: typeof body.content_type === 'string' ? body.content_type : undefined,
      authorized: body.authorized === true || body.authorized === 'true',
      origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
    });
    res.status(200).json(session);
  } catch (err) {
    if (err instanceof StorageConfigurationError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    if (err instanceof UploadError) {
      res.status(err.status).json({ error: err.message, ...(err.details ?? {}) });
      return;
    }
    logger.error('api.direct_upload_init_failed', { error: err });
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to initialize direct resumable upload.',
    });
  }
});

// 4c. Complete direct-to-GCS resumable upload and enqueue analysis job
app.post('/api/jobs/upload/direct/complete', async (req, res) => {
  try {
    const uploadId = typeof req.body?.upload_id === 'string' ? req.body.upload_id : '';
    const verified = await uploadManager.verifyDirectResumableUpload(uploadId);
    const record = await jobManager.createJobFromStorageObject(
      verified.objectKey,
      verified.filename,
      verified.fileSize,
      verified.authorized
    );
    res.status(201).json(record);
  } catch (err) {
    if (err instanceof StorageConfigurationError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    if (err instanceof UploadError) {
      res.status(err.status).json({ error: err.message, ...(err.details ?? {}) });
      return;
    }
    logger.error('api.direct_upload_complete_failed', { error: err });
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to finalize direct resumable upload.',
    });
  }
});

// 5. Abort / clean up an incomplete upload session
app.delete('/api/jobs/upload/:uploadId', async (req, res) => {
  try {
    const removed = await uploadManager.abortSession(req.params.uploadId);
    if (!removed) {
      res.status(404).json({ error: 'Upload session not found.' });
      return;
    }
    res.json({ aborted: req.params.uploadId });
  } catch (err) {
    logger.error('api.upload_abort_failed', { error: err });
    res.status(500).json({ error: 'Failed to abort upload session.' });
  }
});

// Legacy single-request multipart upload (kept for backwards compatibility)
app.post('/api/jobs/upload', (req, res) => {
  try {
    assertStorageWriteAllowed();
  } catch (err) {
    if (err instanceof StorageConfigurationError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    res.status(503).json({ error: 'Persistent storage is not configured.' });
    return;
  }
  const upload = createUploader();
  upload(req, res, async (err) => {
    const uploadedFiles = (req.files as Express.Multer.File[] | undefined) ?? [];

    const cleanupTemp = () => {
      for (const f of uploadedFiles) {
        try {
          if (fs.existsSync(f.path)) fs.unlinkSync(f.path);
        } catch {
          // ignore
        }
      }
    };

    if (err) {
      cleanupTemp();
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({
          error: `File exceeds the configured maximum upload limit of ${config.maxUploadMb} MB.`,
        });
        return;
      }
      res.status(400).json({ error: err.message || 'Upload failed.' });
      return;
    }

    const authorized = req.body?.authorized === 'true' || req.body?.authorized === true;
    if (!authorized) {
      cleanupTemp();
      res.status(403).json({
        error:
          'Authorization attestation is required. Only upload files you own or have permission to inspect.',
      });
      return;
    }

    if (uploadedFiles.length === 0) {
      res.status(400).json({ error: 'No files were uploaded.' });
      return;
    }

    try {
      const created = [];
      for (const file of uploadedFiles) {
        const record = await jobManager.createJob(file.path, file.originalname, true);
        created.push(record);
      }
      res.status(201).json(created);
    } catch (createErr) {
      cleanupTemp();
      logger.error('api.legacy_upload_failed', { error: createErr });
      res.status(500).json({
        error: createErr instanceof Error ? createErr.message : 'Failed to queue analysis job.',
      });
    }
  });
});

// List all jobs
app.get('/api/jobs', (_req, res) => {
  jobManager.cleanupExpiredJobs();
  res.json(jobManager.listJobs());
});

// Get single job
app.get('/api/jobs/:jobId', (req, res) => {
  const job = jobManager.getJob(req.params.jobId);
  if (!job) {
    res.status(404).json({ error: 'Analysis job not found.' });
    return;
  }
  res.json(job);
});

// Delete job and isolated workspace
app.delete('/api/jobs/:jobId', async (req, res) => {
  const deleted = jobManager.deleteJob(req.params.jobId);
  await jobManager.flushMetadata(req.params.jobId);
  if (!deleted) {
    res.status(404).json({ error: 'Analysis job not found.' });
    return;
  }
  res.json({ deleted: req.params.jobId });
});

// Get extracted folder tree
app.get('/api/jobs/:jobId/tree', async (req, res) => {
  const job = jobManager.getJob(req.params.jobId);
  if (!job) {
    res.status(404).json({ error: 'Analysis job not found.' });
    return;
  }
  const { outputDir } = await jobManager.ensureJobOutputAvailable(job.job_id);
  const tree = buildFileTree(outputDir);
  res.json(tree);
});

// Read single file contents
app.get('/api/jobs/:jobId/file', async (req, res) => {
  const job = jobManager.getJob(req.params.jobId);
  if (!job) {
    res.status(404).json({ error: 'Analysis job not found.' });
    return;
  }
  const relPath = typeof req.query.path === 'string' ? req.query.path : '';
  if (!relPath) {
    res.status(400).json({ error: 'Missing file path parameter.' });
    return;
  }
  try {
    const { outputDir } = await jobManager.ensureJobOutputAvailable(job.job_id);
    const data = readWorkspaceFile(outputDir, relPath);
    res.json(data);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unable to read file.';
    const status = msg.includes('traversal') ? 403 : 404;
    res.status(status).json({ error: msg });
  }
});

// Download single file
app.get('/api/jobs/:jobId/file/download', async (req, res) => {
  const job = jobManager.getJob(req.params.jobId);
  if (!job) {
    res.status(404).json({ error: 'Analysis job not found.' });
    return;
  }
  const relPath = typeof req.query.path === 'string' ? req.query.path : '';
  if (!relPath) {
    res.status(400).json({ error: 'Missing file path parameter.' });
    return;
  }
  try {
    const { outputDir } = await jobManager.ensureJobOutputAvailable(job.job_id);
    const target = resolveOutputFile(outputDir, relPath);
    res.download(target, sanitizeFilename(path.basename(target)));
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unable to download file.';
    const status = msg.includes('traversal') ? 403 : 404;
    res.status(status).json({ error: msg });
  }
});

// Search workspace classes, methods, strings, and filenames
app.get('/api/jobs/:jobId/search', async (req, res) => {
  const job = jobManager.getJob(req.params.jobId);
  if (!job) {
    res.status(404).json({ error: 'Analysis job not found.' });
    return;
  }
  const q = typeof req.query.q === 'string' ? req.query.q : '';
  if (!q.trim()) {
    res.json([]);
    return;
  }
  const { outputDir } = await jobManager.ensureJobOutputAvailable(job.job_id);
  const results = searchWorkspaceFiles(outputDir, q);
  res.json(results);
});

// Download center file counts
app.get('/api/jobs/:jobId/downloads/summary', async (req, res) => {
  const job = jobManager.getJob(req.params.jobId);
  if (!job) {
    res.status(404).json({ error: 'Analysis job not found.' });
    return;
  }
  const { ready, outputDir, manifest } = await jobManager.ensureJobOutputAvailable(job.job_id);
  if (ready) {
    res.json(countCategoryFiles(outputDir));
    return;
  }
  if (manifest?.category_counts) {
    res.json(manifest.category_counts);
    return;
  }
  res.json(countCategoryFiles(outputDir));
});

// Stream categorized ZIP archive (never buffers full archive in memory)
app.get('/api/jobs/:jobId/downloads/:category', async (req, res) => {
  const job = jobManager.getJob(req.params.jobId);
  if (!job) {
    res.status(404).json({ error: 'Analysis job not found.' });
    return;
  }
  const { category } = req.params;
  if (!isValidCategory(category)) {
    res.status(400).json({ error: 'Unsupported download category.' });
    return;
  }

  const stem = sanitizeFilename(path.parse(job.filename).name);
  const localOutputDir = jobManager.getOutputDir(job.job_id);
  const hasLocalOutput =
    fs.existsSync(localOutputDir) && fs.readdirSync(localOutputDir).length > 0;

  try {
    // Fast-path: if local outputDir was wiped after restart and ProjectStore already holds
    // a pre-packaged category bundle (e.g. GCS artifacts), stream it directly from ObjectStorage.
    if (!hasLocalOutput) {
      const manifest = await projectStore.getProject(job.job_id);
      const storedArtifact = manifest?.artifacts.find((a) => a.category === category);
      if (storedArtifact) {
        const meta = await objectStorage.getMetadata(storedArtifact.key).catch(() => null);
        if (meta) {
          res.setHeader('Content-Type', 'application/zip');
          res.setHeader('Content-Disposition', `attachment; filename="${stem}_${category}.zip"`);
          res.setHeader('Content-Length', String(meta.size));
          const rs = objectStorage.createReadStream(storedArtifact.key);
          await new Promise<void>((resolve, reject) => {
            let settled = false;
            const cleanupAndFinish = (err?: unknown) => {
              if (!rs.destroyed) rs.destroy();
              if (settled) return;
              settled = true;
              if (err) reject(err);
              else resolve();
            };
            res.on('close', () => cleanupAndFinish());
            res.on('error', cleanupAndFinish);
            res.on('finish', () => {
              if (!settled) {
                settled = true;
                resolve();
              }
            });
            rs.on('error', cleanupAndFinish);
            rs.pipe(res);
          });
          return;
        }
      }
      // Otherwise restore outputDir from ProjectStore (complete.zip / original_key / reports)
      await jobManager.ensureJobOutputAvailable(job.job_id);
    }

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${stem}_${category}.zip"`);
    await streamCategoryZip(localOutputDir, category, res);
  } catch (err) {
    logger.error('api.download_stream_failed', { jobId: job.job_id, category, error: err });
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to stream ZIP archive.' });
    } else {
      res.end();
    }
  }
});

// Stream a ZIP archive of user-selected workspace files and folders preserving directory structure
app.post('/api/jobs/:jobId/downloads/selected', async (req, res) => {
  const job = jobManager.getJob(req.params.jobId);
  if (!job) {
    res.status(404).json({ error: 'Analysis job not found.' });
    return;
  }

  const rawPaths = req.body?.paths;
  if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
    res.status(400).json({ error: 'Select at least one file or folder to download.' });
    return;
  }
  if (rawPaths.length > 5000) {
    res.status(400).json({ error: 'Too many individual paths selected (maximum 5,000).' });
    return;
  }

  try {
    const { outputDir } = await jobManager.ensureJobOutputAvailable(job.job_id);
    const resolvedFiles = collectSelectedRelativeFiles(
      outputDir,
      rawPaths.filter((p): p is string => typeof p === 'string')
    );
    if (resolvedFiles.length === 0) {
      res.status(404).json({ error: 'None of the selected files or folders were found in the workspace.' });
      return;
    }

    const stem = sanitizeFilename(path.parse(job.filename).name);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${stem}_selected.zip"`);
    await streamSelectedPathsZip(outputDir, resolvedFiles, res);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Failed to stream selected ZIP archive.';
    logger.error('api.selected_download_stream_failed', { jobId: job.job_id, error: err });
    if (!res.headersSent) {
      const status = msg.includes('traversal') ? 403 : 500;
      res.status(status).json({ error: msg });
    } else {
      res.end();
    }
  }
});

// Optional on-demand Gradle build validation for reconstructed Android Studio projects
app.post('/api/jobs/:jobId/validate-build', async (req, res) => {
  const job = jobManager.getJob(req.params.jobId);
  if (!job) {
    res.status(404).json({ error: 'Analysis job not found.' });
    return;
  }
  if (job.stage !== 'completed') {
    res.status(409).json({
      error: `Job must be completed before running Gradle build validation (current stage: ${job.stage}).`,
    });
    return;
  }
  try {
    // Re-probe toolchains dynamically if Gradle/SDK/javac were recently installed
    if (
      !config.toolchains.gradle.installed ||
      !config.toolchains.androidSdk.installed ||
      !config.toolchains.javac.installed
    ) {
      const fresh = detectToolchainStatus();
      config.toolchains = fresh;
      config.availableTools = fresh.availableTools;
    }

    const { outputDir } = await jobManager.ensureJobOutputAvailable(job.job_id);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
      allow_network?: unknown;
      auto_install_sdk?: unknown;
    };
    const result = await validateAndroidProjectBuild(
      outputDir,
      config.toolchains,
      config.analysisTimeoutSec,
      {
        allowNetwork: typeof body.allow_network === 'boolean' ? body.allow_network : undefined,
        autoInstallSdk:
          typeof body.auto_install_sdk === 'boolean' ? body.auto_install_sdk : undefined,
      }
    );
    res.status(200).json(result);
  } catch (err) {
    logger.error('api.validate_build_failed', { jobId: job.job_id, error: err });
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to run Gradle build validation.',
    });
  }
});

// AI code explanation endpoint (server-side Gemini SDK)
app.post('/api/ai/explain', async (req, res) => {
  const jobId = typeof req.body?.job_id === 'string' ? req.body.job_id : '';
  const job = jobManager.getJob(jobId);
  if (!job) {
    res.status(404).json({ error: 'Analysis job not found.' });
    return;
  }

  const allowedModes = new Set(['explain_file', 'architecture', 'report', 'question']);
  const mode = allowedModes.has(req.body?.mode) ? req.body.mode : 'explain_file';
  const filePath = typeof req.body?.file_path === 'string' ? req.body.file_path : undefined;
  const question =
    typeof req.body?.question === 'string' ? req.body.question.slice(0, 1000) : undefined;

  try {
    const { outputDir } = await jobManager.ensureJobOutputAvailable(job.job_id);
    const result = await generateCodeExplanation({
      job,
      outputDir,
      mode,
      filePath,
      question,
    });
    res.json(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'AI analysis failed.';
    const status = msg.includes('not configured') ? 503 : 500;
    logger.warn('api.ai_explain_failed', { jobId: job.job_id, mode, status });
    res.status(status).json({ error: msg });
  }
});

// --- Persistent Storage Status, Safe Cleanup & Project Library API ---

app.get('/api/storage/status', async (_req, res) => {
  try {
    const [status, disk] = await Promise.all([
      getStorageHealthStatus(),
      checkDiskSpace(config.uploadDir, 0),
    ]);
    res.json({
      ...status,
      cloud_backup_optional: true,
      max_upload_mb: config.maxUploadMb,
      max_configurable_upload_mb: MAX_CONFIGURABLE_UPLOAD_MB,
      disk: {
        available_bytes: disk.availableBytes,
        total_bytes: disk.totalBytes,
        headroom_bytes: disk.headroomBytes,
      },
      layout: STORAGE_LAYOUT,
    });
  } catch (err) {
    logger.error('api.storage_status_failed', { error: err });
    res.status(500).json({ error: 'Failed to inspect storage health.' });
  }
});

app.post('/api/storage/verify', async (_req, res) => {
  const probeKey = `${STORAGE_LAYOUT.tmp}/healthcheck/probe_${crypto.randomBytes(6).toString('hex')}.bin`;
  const payload = crypto.randomBytes(256);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
  try {
    assertStorageWriteAllowed();
    const health = await getStorageHealthStatus();
    if (!health.healthy) {
      res.status(503).json({
        ok: false,
        driver: health.driver,
        persistent: health.persistent,
        configured: health.configured,
        error: health.error || 'Storage health check failed.',
      });
      return;
    }

    const t0 = Date.now();
    await objectStorage.putBuffer(probeKey, payload, 'application/octet-stream');
    const meta = await objectStorage.getMetadata(probeKey);
    const readBack = await objectStorage.getBuffer(probeKey);
    const deleted = await objectStorage.delete(probeKey);

    const actualSha = readBack
      ? crypto.createHash('sha256').update(readBack).digest('hex')
      : null;
    const integrityOk = Boolean(meta && meta.size === payload.length && actualSha === expectedSha);

    res.status(integrityOk ? 200 : 500).json({
      ok: integrityOk && deleted,
      driver: objectStorage.driver,
      persistent: objectStorage.isPersistent,
      location: objectStorage.locationLabel,
      direct_resumable_supported: objectStorage.supportsDirectResumable,
      write_read_delete_ms: Date.now() - t0,
      integrity_verified: integrityOk,
      cleanup_verified: deleted,
      checked_at: new Date().toISOString(),
    });
  } catch (err) {
    await objectStorage.delete(probeKey).catch(() => {});
    if (err instanceof StorageConfigurationError) {
      res.status(err.status).json({
        ok: false,
        code: err.code,
        error: err.message,
        driver: storageRuntime.requestedDriver,
        persistent: false,
        configured: false,
      });
      return;
    }
    logger.error('api.storage_verify_failed', { error: err });
    res.status(503).json({
      ok: false,
      driver: objectStorage.driver,
      persistent: objectStorage.isPersistent,
      error: err instanceof Error ? err.message : 'Storage verification probe failed.',
    });
  }
});

app.post('/api/storage/cleanup', async (_req, res) => {
  try {
    const report = await uploadManager.runSafeCleanup();
    res.json(report);
  } catch (err) {
    logger.error('api.storage_cleanup_failed', { error: err });
    res.status(500).json({ error: 'Failed to execute safe storage cleanup.' });
  }
});

// List persisted projects (prepared for Project Library browsing)
app.get('/api/projects', async (_req, res) => {
  try {
    const projects = await projectStore.listProjects();
    res.json({
      storage_driver: objectStorage.driver,
      persistent: objectStorage.isPersistent,
      projects,
    });
  } catch (err) {
    logger.error('api.projects_list_failed', { error: err });
    res.status(500).json({ error: 'Failed to list stored projects.' });
  }
});

// Get single persisted project manifest
app.get('/api/projects/:projectId', async (req, res) => {
  let projectId: string;
  try {
    projectId = assertSafeId(req.params.projectId, 'project_id');
  } catch {
    res.status(400).json({ error: 'Invalid project identifier.' });
    return;
  }
  try {
    const manifest = await projectStore.getProject(projectId);
    if (!manifest) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    res.json(manifest);
  } catch (err) {
    logger.error('api.project_get_failed', { projectId, error: err });
    res.status(500).json({ error: 'Failed to read project manifest.' });
  }
});

function parseSingleByteRange(
  header: string | undefined,
  totalSize: number
): { start: number; end: number } | 'unsatisfiable' | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed.startsWith('bytes=')) return 'unsatisfiable';
  const spec = trimmed.slice(6).trim();
  if (!spec || spec.includes(',')) return 'unsatisfiable'; // Single-range only
  const dashIdx = spec.indexOf('-');
  if (dashIdx === -1) return 'unsatisfiable';

  const startStr = spec.slice(0, dashIdx).trim();
  const endStr = spec.slice(dashIdx + 1).trim();

  if (totalSize === 0) return 'unsatisfiable';

  if (startStr === '') {
    const suffixLen = Number(endStr);
    if (!Number.isInteger(suffixLen) || suffixLen <= 0) return 'unsatisfiable';
    const start = Math.max(0, totalSize - suffixLen);
    return { start, end: totalSize - 1 };
  }

  const start = Number(startStr);
  const end = endStr === '' ? totalSize - 1 : Math.min(totalSize - 1, Number(endStr));
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    start >= totalSize ||
    end < start
  ) {
    return 'unsatisfiable';
  }
  return { start, end };
}

async function handleProjectArtifactRequest(
  req: express.Request,
  res: express.Response,
  headOnly: boolean
): Promise<void> {
  let projectId: string;
  try {
    projectId = assertSafeId(req.params.projectId, 'project_id');
  } catch {
    res.status(400).json({ error: 'Invalid project identifier.' });
    return;
  }
  const requestedName = req.params.name;
  try {
    const manifest = await projectStore.getProject(projectId);
    if (!manifest) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    const artifact = manifest.artifacts.find((a) => a.name === requestedName);
    const report = !artifact
      ? manifest.reports.find((r) => r.name === requestedName || path.basename(r.name) === requestedName)
      : undefined;

    const targetKey = artifact?.key ?? report?.key;
    const downloadName = sanitizeFilename(path.basename(artifact?.name ?? report?.name ?? ''));
    const contentType =
      artifact?.contentType ??
      (downloadName.endsWith('.json')
        ? 'application/json; charset=utf-8'
        : downloadName.endsWith('.md')
          ? 'text/markdown; charset=utf-8'
          : 'text/plain; charset=utf-8');

    if (!targetKey) {
      res.status(404).json({ error: 'Requested project artifact not found.' });
      return;
    }

    if (!headOnly && req.query.signed === 'true') {
      const signedUrl = await objectStorage.getSignedDownloadUrl(targetKey, downloadName, 15 * 60);
      if (signedUrl) {
        res.json({ url: signedUrl, filename: downloadName, expires_in_seconds: 900 });
        return;
      }
    }

    const meta = await objectStorage.getMetadata(targetKey);
    if (!meta) {
      res.status(404).json({ error: 'Artifact object is no longer present in storage.' });
      return;
    }

    const etag = `"${meta.size}-${Math.floor(meta.updatedAt)}"`;
    res.setHeader('Content-Type', contentType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('ETag', etag);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);

    const range = parseSingleByteRange(req.headers.range, meta.size);
    if (range === 'unsatisfiable') {
      res.setHeader('Content-Range', `bytes */${meta.size}`);
      res.status(416).json({ error: 'Requested byte range is not satisfiable.' });
      return;
    }

    if (range) {
      const length = range.end - range.start + 1;
      res.status(206);
      res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${meta.size}`);
      res.setHeader('Content-Length', String(length));
    } else {
      res.status(200);
      res.setHeader('Content-Length', String(meta.size));
    }

    if (headOnly) {
      res.end();
      return;
    }

    const stream = range
      ? objectStorage.createReadStream(targetKey, { start: range.start, end: range.end })
      : objectStorage.createReadStream(targetKey);

    const cleanupStream = () => {
      if (!stream.destroyed) {
        stream.destroy();
      }
    };
    res.on('close', cleanupStream);
    res.on('error', cleanupStream);

    stream.on('error', (streamErr) => {
      logger.error('api.project_artifact_stream_failed', { projectId, targetKey, error: streamErr });
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to stream project artifact.' });
      } else {
        res.destroy(streamErr);
      }
    });
    stream.pipe(res);
  } catch (err) {
    logger.error('api.project_artifact_failed', { projectId, requestedName, error: err });
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to retrieve project artifact.' });
    }
  }
}

// Stream or probe a stored project artifact/report with HTTP Range (206) support or V4 signed URL
app.head('/api/projects/:projectId/artifacts/:name', (req, res) => {
  void handleProjectArtifactRequest(req, res, true);
});
app.get('/api/projects/:projectId/artifacts/:name', (req, res) => {
  void handleProjectArtifactRequest(req, res, false);
});

// Delete a persisted project (creates a pre_delete manifest backup snapshot first)
app.delete('/api/projects/:projectId', async (req, res) => {
  let projectId: string;
  try {
    projectId = assertSafeId(req.params.projectId, 'project_id');
  } catch {
    res.status(400).json({ error: 'Invalid project identifier.' });
    return;
  }
  try {
    const deleted = await projectStore.deleteProject(projectId, true);
    const jobDeleted = jobManager.deleteJob(projectId);
    if (!deleted && !jobDeleted) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    res.json({ deleted: projectId, backup_created: deleted });
  } catch (err) {
    logger.error('api.project_delete_failed', { projectId, error: err });
    res.status(500).json({ error: 'Failed to delete project.' });
  }
});

// Runtime settings (sandbox & extraction limits; API key is managed externally via Secrets)
app.get('/api/settings', (_req, res) => {
  res.json(buildSettingsPayload());
});

app.put('/api/settings', async (req, res) => {
  const body = req.body ?? {};
  const clamp = (val: unknown, min: number, max: number): number | null => {
    if (typeof val !== 'number' || !Number.isFinite(val)) return null;
    return Math.min(max, Math.max(min, Math.round(val)));
  };

  const vUpload = clamp(body.max_upload_mb, 1, MAX_CONFIGURABLE_UPLOAD_MB);
  if (vUpload !== null) config.maxUploadMb = vUpload;

  const vArchive = clamp(body.max_archive_mb, 1, MAX_CONFIGURABLE_UPLOAD_MB);
  if (vArchive !== null) config.maxArchiveMb = vArchive;

  const vExtracted = clamp(body.max_extracted_mb, 10, 16384);
  if (vExtracted !== null) config.maxExtractedMb = vExtracted;

  const vEntries = clamp(body.max_entry_count, 10, 100000);
  if (vEntries !== null) config.maxEntryCount = vEntries;

  const vSingle = clamp(body.max_single_file_mb, 1, MAX_CONFIGURABLE_UPLOAD_MB);
  if (vSingle !== null) config.maxSingleFileMb = vSingle;

  const vDepth = clamp(body.max_nesting_depth, 0, 5);
  if (vDepth !== null) config.maxNestingDepth = vDepth;

  const vRatio = clamp(body.max_zip_ratio, 10, 1000);
  if (vRatio !== null) config.maxZipRatio = vRatio;

  const vTimeout = clamp(body.analysis_timeout_sec, 30, 1800);
  if (vTimeout !== null) config.analysisTimeoutSec = vTimeout;

  const vCleanup = clamp(body.auto_cleanup_hours, 1, 720);
  if (vCleanup !== null) config.autoCleanupHours = vCleanup;

  if (storageRuntime.configured || !storageRuntime.requirePersistent) {
    await projectStore
      .persistSettings({
        max_upload_mb: config.maxUploadMb,
        max_archive_mb: config.maxArchiveMb,
        max_extracted_mb: config.maxExtractedMb,
        max_entry_count: config.maxEntryCount,
        max_single_file_mb: config.maxSingleFileMb,
        max_nesting_depth: config.maxNestingDepth,
        max_zip_ratio: config.maxZipRatio,
        analysis_timeout_sec: config.analysisTimeoutSec,
        auto_cleanup_hours: config.autoCleanupHours,
        updated_at: Date.now(),
      })
      .catch((err) => {
        logger.warn('settings.persist_failed', { error: err });
      });
  }

  logger.info('settings.updated', {
    maxUploadMb: config.maxUploadMb,
    maxArchiveMb: config.maxArchiveMb,
    maxExtractedMb: config.maxExtractedMb,
    maxEntryCount: config.maxEntryCount,
    maxSingleFileMb: config.maxSingleFileMb,
    maxNestingDepth: config.maxNestingDepth,
  });

  res.json(buildSettingsPayload());
});

// Wipe all jobs and uploaded files
app.delete('/api/workspace/wipe', (_req, res) => {
  const wiped = jobManager.wipeAll();
  res.json({ wiped_jobs: wiped });
});

// Ensure unmatched /api/* requests always return JSON 404 (never fall through to HTML SPA fallback)
app.use('/api', (req, res) => {
  res.status(404).json({
    error: `API route not found: ${req.method} ${req.originalUrl}`,
  });
});

// JSON error handler for body-parser limits (e.g., 413 on oversized chunk) and unexpected API errors
app.use(
  '/api',
  (
    err: { status?: number; statusCode?: number; type?: string; message?: string },
    _req: express.Request,
    res: express.Response,
    _next: express.NextFunction
  ) => {
    if (err?.type === 'entity.too.large') {
      res.status(413).json({
        error: `Request payload exceeds the ${Math.round(MAX_CHUNK_BYTES / (1024 * 1024))} MB per-chunk limit.`,
      });
      return;
    }
    const status = err?.status || err?.statusCode || 500;
    res.status(status).json({
      error: err?.message || 'Internal server error.',
    });
  }
);

async function hydratePersistedSettings(): Promise<void> {
  if (storageRuntime.requirePersistent && !storageRuntime.configured) return;
  try {
    const saved = await projectStore.loadPersistedSettings();
    if (!saved) return;
    const clamp = (val: unknown, min: number, max: number): number | null =>
      typeof val === 'number' && Number.isFinite(val)
        ? Math.min(max, Math.max(min, Math.round(val)))
        : null;
    const u = clamp(saved.max_upload_mb, 1, MAX_CONFIGURABLE_UPLOAD_MB);
    if (u !== null) config.maxUploadMb = u;
    const a = clamp(saved.max_archive_mb, 1, MAX_CONFIGURABLE_UPLOAD_MB);
    if (a !== null) config.maxArchiveMb = a;
    const e = clamp(saved.max_extracted_mb, 10, 16384);
    if (e !== null) config.maxExtractedMb = e;
    const c = clamp(saved.max_entry_count, 10, 100000);
    if (c !== null) config.maxEntryCount = c;
    const s = clamp(saved.max_single_file_mb, 1, MAX_CONFIGURABLE_UPLOAD_MB);
    if (s !== null) config.maxSingleFileMb = s;
    const d = clamp(saved.max_nesting_depth, 0, 5);
    if (d !== null) config.maxNestingDepth = d;
    const r = clamp(saved.max_zip_ratio, 10, 1000);
    if (r !== null) config.maxZipRatio = r;
    const t = clamp(saved.analysis_timeout_sec, 30, 1800);
    if (t !== null) config.analysisTimeoutSec = t;
    const h = clamp(saved.auto_cleanup_hours, 1, 720);
    if (h !== null) config.autoCleanupHours = h;
    logger.info('settings.hydrated_from_storage', { driver: objectStorage.driver });
  } catch (err) {
    logger.warn('settings.hydrate_failed', { error: err });
  }
}

// Serve frontend (Vite middleware in development, static dist in production)
async function startServer() {
  await hydratePersistedSettings();
  if (!(storageRuntime.requirePersistent && !storageRuntime.configured)) {
    await jobManager.hydrateFromStorage();
  }

  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const { createServer } = await import('vite');
    const vite = await createServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    logger.info('server.listening', {
      port: PORT,
      storageDriver: objectStorage.driver,
      storagePersistent: objectStorage.isPersistent,
      storageConfigured: storageRuntime.configured,
      maxUploadMb: config.maxUploadMb,
    });
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.requestTimeout = 0;

  // Graceful shutdown for Cloud Run Gen 2 SIGTERM (10s drain window)
  const shutdown = (signal: string) => {
    logger.info('server.shutdown_signal', { signal });
    server.close(() => {
      logger.info('server.closed', { signal });
      process.exit(0);
    });
    setTimeout(() => {
      logger.warn('server.force_exit', { signal });
      process.exit(0);
    }, 9_000).unref();
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

startServer().catch((err) => {
  logger.error('server.startup_failed', { error: err });
  process.exit(1);
});
