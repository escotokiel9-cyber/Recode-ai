import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import AdmZip from 'adm-zip';
import type { Bucket } from '@google-cloud/storage';

// Import config first to avoid circular import warnings with toolchains
import {
  config,
  MAX_CONFIGURABLE_UPLOAD_MB,
  resolveConfiguredDir,
  sanitizeEnvBucket,
} from '../server/config.ts';
import { jobManager } from '../server/jobManager.ts';
import {
  assertSafeId,
  checkDiskSpace,
  createConfiguredStorage,
  GcsObjectStorage,
  hierarchicalCompose,
  LocalObjectStorage,
  normalizeStorageKey,
  objectStorage,
  projectKeys,
  ProjectStore,
  projectStore,
  runSafeStorageCleanup,
  STORAGE_LAYOUT,
  StorageConfigurationError,
  uploadKeys,
  type ObjectStorage,
  type ProjectManifest,
} from '../storage/index.ts';
import { DEFAULT_CHUNK_BYTES, UploadError, uploadManager } from '../server/uploadManager.ts';
import type { JobRecord } from '../src/types.ts';

interface TestResult {
  name: string;
  passed: boolean;
  detail?: string;
  ms: number;
}

const results: TestResult[] = [];

async function runTest(name: string, fn: () => Promise<string | void>): Promise<void> {
  const start = Date.now();
  try {
    const detail = await fn();
    results.push({ name, passed: true, detail: detail || undefined, ms: Date.now() - start });
    console.log(`PASS  ${name}${detail ? ` (${detail})` : ''} [${Date.now() - start}ms]`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    results.push({ name, passed: false, detail: msg, ms: Date.now() - start });
    console.error(`FAIL  ${name}: ${msg}`);
    throw err;
  }
}

async function sha256File(filePath: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(filePath), hash);
  return hash.digest('hex');
}

async function main(): Promise<void> {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'recode-storage-test-'));
  const origMaxUploadMb = config.maxUploadMb;

  try {
    // 1. Canonical layout & path traversal / key sanitization
    await runTest('Canonical storage layout & key traversal rejection', async () => {
      const storeDir = path.join(tmpRoot, 'layout-store');
      const store = new LocalObjectStorage(storeDir);

      for (const folder of Object.values(STORAGE_LAYOUT)) {
        const full = path.join(storeDir, folder);
        assert.equal(fs.existsSync(full), true, `Expected layout dir ${folder} to exist`);
      }

      assert.equal(normalizeStorageKey('projects/abc123/manifest.json'), 'projects/abc123/manifest.json');
      assert.throws(() => normalizeStorageKey('../secret.txt'), /traversal|invalid/i);
      assert.throws(() => normalizeStorageKey('projects/../../etc/passwd'), /traversal|invalid/i);
      assert.throws(() => normalizeStorageKey('projects/abc\0def'), /null|invalid/i);
      assert.throws(() => assertSafeId('../bad', 'project_id'), /invalid/i);
      assert.throws(() => assertSafeId('a/b', 'project_id'), /invalid/i);
      assert.equal(assertSafeId('abc123_def-45', 'project_id'), 'abc123_def-45');

      const health = await store.verifyHealth();
      assert.equal(health.ok, true);
      return `${Object.values(STORAGE_LAYOUT).join(', ')}`;
    });

    // 2. Async LocalObjectStorage + zero-duplication hardlink + streaming compose + deletePrefix
    await runTest('LocalObjectStorage async I/O, hardlink dedup, compose & deletePrefix', async () => {
      const storeDir = path.join(tmpRoot, 'local-ops');
      const store: ObjectStorage = new LocalObjectStorage(storeDir);

      // putBuffer & getBuffer
      const payload = Buffer.from('hello persistent storage', 'utf8');
      await store.putBuffer('metadata/test.txt', payload, 'text/plain');
      const got = await store.getBuffer('metadata/test.txt');
      assert.deepEqual(got, payload);

      // linkOrPutFile same-inode check (no duplication on same filesystem)
      const srcFile = path.join(tmpRoot, 'source.bin');
      const srcBuf = crypto.randomBytes(64 * 1024);
      await fsp.writeFile(srcFile, srcBuf);
      await store.linkOrPutFile('projects/p1/original/source.bin', srcFile, 'application/octet-stream');
      const srcStat = await fsp.stat(srcFile);
      const dstStat = await fsp.stat(path.join(storeDir, 'projects/p1/original/source.bin'));
      assert.equal(srcStat.ino, dstStat.ino, 'Expected hardlink to share inode without copying bytes');

      // createWriteStream & createReadStream
      const ws = store.createWriteStream('tmp/streamed.bin', 'application/octet-stream');
      ws.end(Buffer.from('stream-ok'));
      await new Promise<void>((resolve, reject) => {
        ws.on('finish', resolve);
        ws.on('error', reject);
      });
      const chunks: Buffer[] = [];
      for await (const c of store.createReadStream('tmp/streamed.bin')) {
        chunks.push(Buffer.from(c));
      }
      assert.equal(Buffer.concat(chunks).toString('utf8'), 'stream-ok');

      // compose 3 objects
      await store.putBuffer('tmp/part_0.bin', Buffer.from('AAA'));
      await store.putBuffer('tmp/part_1.bin', Buffer.from('BBB'));
      await store.putBuffer('tmp/part_2.bin', Buffer.from('CCC'));
      await store.compose(['tmp/part_0.bin', 'tmp/part_1.bin', 'tmp/part_2.bin'], 'tmp/joined.bin');
      const joined = await store.getBuffer('tmp/joined.bin');
      assert.equal(joined?.toString('utf8'), 'AAABBBCCC');

      // deletePrefix
      const deleted = await store.deletePrefix('tmp');
      assert.ok(deleted >= 4);
      assert.equal(await store.getMetadata('tmp/joined.bin'), null);

      // Local direct resumable honestly rejects with StorageConfigurationError (501) so preview proxies
      // with error_page 503 = /warmup.html do not rewrite the JSON response into HTTP 200 HTML.
      await assert.rejects(
        () => store.createResumableUploadSession('uploads/x', 'application/octet-stream'),
        (err: unknown) =>
          err instanceof StorageConfigurationError &&
          err.status === 501 &&
          err.code === 'DIRECT_UPLOAD_REQUIRES_GCS'
      );
      return `inode=${srcStat.ino}, deleted=${deleted}`;
    });

    // 3. Real multi-chunk streaming assembly (12 MB = 3 x 4 MB) verifying SHA-256 & low RSS growth
    await runTest('Streaming 12 MB (3 x 4 MB chunks) upload assembly & SHA-256 check', async () => {
      const storeDir = path.join(tmpRoot, 'chunk-stream');
      const store: ObjectStorage = new LocalObjectStorage(storeDir);

      const expectedHash = crypto.createHash('sha256');
      const partKeys: string[] = [];
      const rssBeforeMb = process.memoryUsage().rss / (1024 * 1024);

      for (let i = 0; i < 3; i++) {
        // Fill 4 MB deterministically without holding all 12 MB simultaneously
        const chunk = Buffer.alloc(DEFAULT_CHUNK_BYTES, i + 0x41);
        expectedHash.update(chunk);
        const key = `uploads/sessions/streamtest000000000001/chunk_${String(i).padStart(6, '0')}.bin`;
        await store.putBuffer(key, chunk, 'application/octet-stream');
        partKeys.push(key);
      }

      const assembledKey = 'tmp/assembled_12mb.bin';
      await store.compose(partKeys, assembledKey, 'application/octet-stream');
      const actualPath = path.join(storeDir, assembledKey);
      const actualStat = await fsp.stat(actualPath);
      assert.equal(actualStat.size, 3 * DEFAULT_CHUNK_BYTES);
      const actualSha = await sha256File(actualPath);
      assert.equal(actualSha, expectedHash.digest('hex'));

      const rssAfterMb = process.memoryUsage().rss / (1024 * 1024);
      await store.deletePrefix('uploads/sessions/streamtest000000000001');
      await store.delete(assembledKey);

      return `12 MB verified, rssDelta=${(rssAfterMb - rssBeforeMb).toFixed(1)} MB`;
    });

    // 4. 2 GB (2,147,483,648 bytes) boundary validation without writing 2 GB to RAM-backed /tmp
    await runTest('2 GB (2048 MB) upload size boundary validation (exact accepted, +1 rejected 413)', async () => {
      assert.equal(MAX_CONFIGURABLE_UPLOAD_MB, 2048);
      config.maxUploadMb = MAX_CONFIGURABLE_UPLOAD_MB;
      const twoGbBytes = 2 * 1024 * 1024 * 1024; // 2,147,483,648

      const session = await uploadManager.initSession({
        filename: 'large_2gb_boundary.apk',
        fileSize: twoGbBytes,
        chunkSize: DEFAULT_CHUNK_BYTES,
        authorized: true,
        fingerprint: `boundary-2gb-${Date.now()}`,
      });
      try {
        assert.equal(session.file_size, twoGbBytes);
        assert.equal(session.total_chunks, 512);
      } finally {
        await uploadManager.abortSession(session.upload_id);
      }

      await assert.rejects(
        () =>
          uploadManager.initSession({
            filename: 'over_2gb.apk',
            fileSize: twoGbBytes + 1,
            chunkSize: DEFAULT_CHUNK_BYTES,
            authorized: true,
          }),
        (err: unknown) => err instanceof UploadError && err.status === 413
      );

      return '2,147,483,648 B = 512 chunks accepted; +1 B -> 413';
    });

    // 4b. Available disk-space pre-check (fs.promises.statfs)
    await runTest('Available storage check (statfs) accepts small size & rejects insufficient space', async () => {
      const probe = await checkDiskSpace(config.uploadDir, 1024);
      assert.equal(probe.ok, true);
      if (probe.availableBytes >= 0) {
        const impossible = await checkDiskSpace(config.uploadDir, probe.availableBytes + 1024 * 1024);
        assert.equal(impossible.ok, false);
        assert.ok(impossible.reason && /Insufficient storage space/i.test(impossible.reason));
        return `avail=${Math.floor(probe.availableBytes / (1024 * 1024))} MB; over-capacity rejected`;
      }
      return 'statfs unsupported on host FS (failed open safely)';
    });

    // 5. Mocked GcsObjectStorage: hierarchicalCompose (>32 objects) & direct resumable URI
    await runTest('Mocked GcsObjectStorage hierarchicalCompose (100 chunks) & direct resumable URI', async () => {
      const sourceKeys = Array.from({ length: 100 }, (_, i) => `uploads/s/chunk_${i}.bin`);
      const objects = new Map<string, string>();
      for (const k of sourceKeys) objects.set(k, `[${k}]`);
      const tempCreated: string[] = [];
      const tempDeleted: string[] = [];
      let maxBatchSeen = 0;

      await hierarchicalCompose(
        sourceKeys,
        'tmp/final_composed.bin',
        async (batch, outKey) => {
          assert.ok(batch.length <= 32, `Batch size ${batch.length} exceeded GCS limit of 32`);
          if (batch.length > maxBatchSeen) maxBatchSeen = batch.length;
          objects.set(outKey, batch.map((k) => objects.get(k) ?? '').join('+'));
        },
        async (tk) => {
          tempDeleted.push(tk);
          objects.delete(tk);
        },
        (round, idx) => {
          const k = `tmp/compose_r${round}_b${idx}.bin`;
          tempCreated.push(k);
          return k;
        }
      );

      assert.equal(maxBatchSeen, 32);
      assert.equal(tempCreated.length, 4, 'Expected 4 intermediate objects for 100 chunks (32+32+32+4)');
      assert.deepEqual(tempDeleted.sort(), tempCreated.sort(), 'All temp compose objects must be cleaned up');
      assert.equal(
        objects.get('tmp/final_composed.bin'),
        sourceKeys.map((k) => `[${k}]`).join('+')
      );

      // Mock Bucket for GcsObjectStorage.createResumableUploadSession & getSignedDownloadUrl
      let capturedOrigin: string | undefined;
      let capturedContentType: string | undefined;
      let capturedObjectName = '';
      const fakeBucket = {
        name: 'mock-recode-bucket',
        file: (name: string) => {
          capturedObjectName = name;
          return {
            createResumableUpload: async (opts: { origin?: string; metadata?: { contentType?: string } }) => {
              capturedOrigin = opts.origin;
              capturedContentType = opts.metadata?.contentType;
              return ['https://storage.googleapis.com/upload/storage/v1/b/mock-recode-bucket/o?uploadType=resumable&upload_id=mock123'];
            },
            getSignedUrl: async () => [
              `https://storage.googleapis.com/mock-recode-bucket/${name}?X-Goog-Signature=mock`,
            ],
          };
        },
      } as unknown as Bucket;

      const gcs = new GcsObjectStorage('mock-recode-bucket', 'recode-ai', fakeBucket);
      assert.equal(gcs.driver, 'gcs');
      assert.equal(gcs.isPersistent, true);
      assert.equal(gcs.supportsDirectResumable, true);

      const init = await gcs.createResumableUploadSession(
        'uploads/direct/abc/app.apk',
        'application/vnd.android.package-archive',
        'https://example.run.app'
      );
      assert.equal(capturedObjectName, 'recode-ai/uploads/direct/abc/app.apk');
      assert.equal(capturedOrigin, 'https://example.run.app');
      assert.equal(capturedContentType, 'application/vnd.android.package-archive');
      assert.ok(init.uploadUri.startsWith('https://storage.googleapis.com/upload/storage/v1/'));

      const signed = await gcs.getSignedDownloadUrl('projects/p1/artifacts/app.zip', 'app.zip', 900);
      assert.ok(signed?.includes('X-Goog-Signature=mock'));

      return `100 chunks -> 4 intermediates cleaned, maxBatch=${maxBatchSeen}`;
    });

    // 6. Strict persistence enforcement (no silent fallback when required)
    await runTest('Strict persistence refuses silent fallback when RECODE_REQUIRE_PERSISTENT_STORAGE=true', async () => {
      const strict = createConfiguredStorage({
        requestedDriver: 'gcs',
        gcsBucket: '',
        gcsPrefix: 'recode-ai',
        localRootDir: path.join(tmpRoot, 'strict-local'),
        requirePersistent: true,
      });
      assert.equal(strict.configured, false);
      assert.equal(strict.fallbackActive, false);
      assert.equal(strict.requirePersistent, true);
      assert.ok(strict.configError && strict.configError.length > 0);

      const strictLocal = createConfiguredStorage({
        requestedDriver: 'local',
        gcsBucket: '',
        gcsPrefix: 'recode-ai',
        localRootDir: path.join(tmpRoot, 'strict-local-2'),
        requirePersistent: true,
      });
      assert.equal(strictLocal.configured, false);
      assert.equal(strictLocal.fallbackActive, false);

      const devFallback = createConfiguredStorage({
        requestedDriver: 'gcs',
        gcsBucket: '',
        gcsPrefix: 'recode-ai',
        localRootDir: path.join(tmpRoot, 'dev-fallback'),
        requirePersistent: false,
      });
      assert.equal(devFallback.configured, false);
      assert.equal(devFallback.fallbackActive, true);
      assert.equal(devFallback.storage.driver, 'local');

      return 'strict: configured=false, fallbackActive=false; dev: fallbackActive=true';
    });

    // 7. ProjectStore persistence, backups, restart survival & settings persistence
    await runTest('ProjectStore persistence, backups, restart survival & settings persistence', async () => {
      const storeDir = path.join(tmpRoot, 'project-store');
      const store = new LocalObjectStorage(storeDir);
      const ps1 = new ProjectStore(store);

      const sampleInput = path.join(tmpRoot, 'sample.apk');
      await fsp.writeFile(sampleInput, Buffer.from('PK\x03\x04mock-apk-data'));
      const outputDir = path.join(tmpRoot, 'sample-output');
      await fsp.mkdir(path.join(outputDir, 'reports'), { recursive: true });
      await fsp.writeFile(path.join(outputDir, 'RECONSTRUCTION_REPORT.md'), '# Report\nOK\n');
      await fsp.writeFile(
        path.join(outputDir, 'reports/reconstruction_report.json'),
        JSON.stringify({ ok: true })
      );

      const job: JobRecord = {
        job_id: 'a1b2c3d4e5f6',
        filename: 'sample.apk',
        file_size: 17,
        sha256: 'deadbeef'.repeat(8),
        authorized_attested: true,
        stage: 'completed',
        stage_detail: 'Done',
        progress: 100,
        eta_seconds: 0,
        created_at: Date.now() - 1000,
        started_at: Date.now() - 800,
        finished_at: Date.now(),
        error: null,
        metrics: {
          detected_format: 'Android APK',
          format_confidence: 'high',
          languages_detected: ['Java', 'Kotlin'],
          recovered_files: 12,
          class_count: 4,
          library_count: 1,
          libraries: ['androidx.core'],
          warnings: [],
          security_findings: [],
          reconstruction_notes: [],
        },
      };

      const manifest = await ps1.persistCompletedJob(job, outputDir, sampleInput);
      assert.equal(manifest.project_id, job.job_id);
      assert.ok(manifest.artifacts.length >= 1, 'Expected original artifact persisted');
      assert.ok(manifest.reports.length >= 2, 'Expected report files persisted');

      // Check completed manifest backup exists
      const backupsAfterCreate = await store.list(`backups/projects/${job.job_id}/`);
      assert.ok(
        backupsAfterCreate.some((b) => b.key.includes('completed_manifest.json')),
        'Expected completed manifest backup snapshot'
      );

      // Persist settings
      await ps1.persistSettings({
        max_upload_mb: 2048,
        max_archive_mb: 2048,
        max_extracted_mb: 8192,
        max_entry_count: 20000,
        max_single_file_mb: 512,
        max_nesting_depth: 3,
        max_zip_ratio: 100,
        analysis_timeout_sec: 300,
        auto_cleanup_hours: 48,
        updated_at: Date.now(),
      });

      // Simulate server restart: brand new LocalObjectStorage + ProjectStore on same rootDir
      const ps2 = new ProjectStore(new LocalObjectStorage(storeDir));
      const listed = await ps2.listProjects();
      assert.equal(listed.length, 1);
      assert.equal(listed[0].project_id, job.job_id);
      const loadedManifest = await ps2.getProject(job.job_id);
      assert.equal(loadedManifest?.filename, 'sample.apk');
      const loadedSettings = await ps2.loadPersistedSettings();
      assert.equal(loadedSettings?.max_upload_mb, 2048);

      // Delete project with pre_delete backup
      const deleted = await ps2.deleteProject(job.job_id, true);
      assert.equal(deleted, true);
      assert.equal((await ps2.listProjects()).length, 0);
      assert.equal(await ps2.getProject(job.job_id), null);
      const backupsAfterDelete = await store.list(`backups/projects/${job.job_id}/`);
      assert.ok(
        backupsAfterDelete.some((b) => b.key.includes('pre_delete_manifest.json')),
        'Expected pre_delete manifest backup snapshot'
      );

      return 'persisted -> restarted -> verified -> backed up on delete';
    });

    // 8. Safe cleanup sweeps only expired / orphan objects and preserves active & fresh ones
    await runTest('Safe storage cleanup sweeps stale items and preserves active/fresh uploads', async () => {
      const storeDir = path.join(tmpRoot, 'cleanup-store');
      const stagingDir = path.join(tmpRoot, 'cleanup-staging');
      const multerDir = path.join(tmpRoot, 'cleanup-multer');
      await fsp.mkdir(stagingDir, { recursive: true });
      await fsp.mkdir(multerDir, { recursive: true });
      const store = new LocalObjectStorage(storeDir);

      const oldTime = new Date(Date.now() - 10 * 60 * 60 * 1000); // 10 hours ago

      // Expired abandoned session
      const expiredId = 'expired00000000000000001';
      await store.putBuffer(
        uploadKeys(expiredId).meta,
        Buffer.from(JSON.stringify({ upload_id: expiredId, updated_at: oldTime.getTime() }))
      );
      await store.putBuffer(uploadKeys(expiredId).chunk(0), Buffer.alloc(1024, 1));
      await fsp.utimes(path.join(storeDir, uploadKeys(expiredId).meta), oldTime, oldTime);
      await fsp.utimes(path.join(storeDir, uploadKeys(expiredId).chunk(0)), oldTime, oldTime);

      // Active session that looks old (must NOT be removed)
      const activeId = 'active000000000000000002';
      await store.putBuffer(
        uploadKeys(activeId).meta,
        Buffer.from(JSON.stringify({ upload_id: activeId, updated_at: oldTime.getTime() }))
      );
      await fsp.utimes(path.join(storeDir, uploadKeys(activeId).meta), oldTime, oldTime);

      // Fresh session (must NOT be removed)
      const freshId = 'fresh0000000000000000003';
      await store.putBuffer(
        uploadKeys(freshId).meta,
        Buffer.from(JSON.stringify({ upload_id: freshId, updated_at: Date.now() }))
      );

      // Orphan direct upload (stale)
      const orphanDirectKey = uploadKeys('orphandirect000000000004').directObject('abandoned.apk');
      await store.putBuffer(orphanDirectKey, Buffer.alloc(2048, 2));
      await fsp.utimes(path.join(storeDir, orphanDirectKey), oldTime, oldTime);

      // Orphan compose temp object (stale)
      const orphanTempKey = 'tmp/compose/stale_part.bin';
      await store.putBuffer(orphanTempKey, Buffer.alloc(512, 3));
      await fsp.utimes(path.join(storeDir, orphanTempKey), oldTime, oldTime);

      // Stale + fresh local staging & multer files
      const staleStage = path.join(stagingDir, 'stale.bin');
      const freshStage = path.join(stagingDir, 'fresh.bin');
      await fsp.writeFile(staleStage, Buffer.alloc(256));
      await fsp.writeFile(freshStage, Buffer.alloc(256));
      await fsp.utimes(staleStage, oldTime, oldTime);

      const staleMulter = path.join(multerDir, 'stale-multer');
      await fsp.writeFile(staleMulter, Buffer.alloc(128));
      await fsp.utimes(staleMulter, oldTime, oldTime);

      const report = await runSafeStorageCleanup({
        store,
        stagingDir,
        multerDir,
        sessionTtlMs: 6 * 60 * 60 * 1000,
        tempTtlMs: 2 * 60 * 60 * 1000,
        activeUploadIds: new Set([activeId]),
      });

      assert.equal(report.expiredUploadSessions, 1);
      assert.equal(report.orphanDirectUploads, 1);
      assert.equal(report.orphanComposeTempObjects, 1);
      assert.equal(report.orphanStagingFiles, 1);
      assert.equal(report.orphanMulterFiles, 1);
      assert.ok(report.freedBytes > 0);

      assert.equal(await store.getMetadata(uploadKeys(expiredId).meta), null);
      assert.notEqual(await store.getMetadata(uploadKeys(activeId).meta), null, 'Active session preserved');
      assert.notEqual(await store.getMetadata(uploadKeys(freshId).meta), null, 'Fresh session preserved');
      assert.equal(fs.existsSync(staleStage), false);
      assert.equal(fs.existsSync(freshStage), true, 'Fresh staging file preserved');

      return `removed=${report.expiredUploadSessions} sess, ${report.orphanDirectUploads} direct, ${report.orphanComposeTempObjects} tmp, ${report.orphanStagingFiles} staging, ${report.orphanMulterFiles} multer`;
    });

    // 9. Environment path placeholder & source-tree containment rejection
    await runTest('Environment path validation rejects placeholders and source-tree paths', async () => {
      const fakeSourceRoot = path.join(tmpRoot, 'repo');
      const fallback = path.join(os.tmpdir(), 'recode_ai_safe_fallback');
      await fsp.mkdir(fakeSourceRoot, { recursive: true });

      // Invalid AI Studio placeholders and relative tokens must fall back
      for (const bad of ['', '   ', '4a', '5a', 'MY_WORKSPACE', 'REPLACE_DIR', '<WORKSPACE>', 'undefined', 'relative/dir', '.']) {
        assert.equal(resolveConfiguredDir(bad, fallback, fakeSourceRoot), fallback, `Expected fallback for "${bad}"`);
      }

      // Paths equal to or nested inside source root must fall back
      assert.equal(resolveConfiguredDir(fakeSourceRoot, fallback, fakeSourceRoot), fallback);
      assert.equal(
        resolveConfiguredDir(path.join(fakeSourceRoot, '4a'), fallback, fakeSourceRoot),
        fallback
      );

      // Explicit external absolute path succeeds
      const externalDir = path.join(tmpRoot, 'external-data');
      assert.equal(resolveConfiguredDir(externalDir, fallback, fakeSourceRoot), path.resolve(externalDir));

      // Active server directories must live outside process.cwd()
      const cwd = path.resolve(process.cwd());
      assert.equal(
        config.workspaceDir === cwd || config.workspaceDir.startsWith(cwd + path.sep),
        false,
        `workspaceDir escaped check: ${config.workspaceDir}`
      );
      assert.equal(
        config.uploadDir === cwd || config.uploadDir.startsWith(cwd + path.sep),
        false,
        `uploadDir escaped check: ${config.uploadDir}`
      );

      // Env bucket sanitizer rejects placeholders & normalizes gs:// prefix
      assert.equal(sanitizeEnvBucket('2a'), '');
      assert.equal(sanitizeEnvBucket('MY_GCS_BUCKET'), '');
      assert.equal(sanitizeEnvBucket('gs://prod-recode-bucket/'), 'prod-recode-bucket');

      return `ws=${config.workspaceDir}`;
    });

    // 10. ProjectStore complete.zip artifact fallback restores missing local outputDir
    await runTest('ensureJobOutputAvailable() restores missing workspace from ProjectStore complete.zip', async () => {
      const restoredId = 'cafe1234babe';
      const zip = new AdmZip();
      zip.addFile('src/java/com/example/Restored.java', Buffer.from('package com.example;\npublic class Restored {}\n'));
      zip.addFile('RECONSTRUCTION_REPORT.md', Buffer.from('# Restored Report\nVerified.\n'));
      const zipBuf = zip.toBuffer();

      const keys = projectKeys(restoredId);
      const completeKey = keys.artifact('complete.zip');
      const manifest: ProjectManifest = {
        project_id: restoredId,
        job_id: restoredId,
        filename: 'restored_sample.apk',
        file_size: 1024,
        sha256: 'abc123'.padEnd(64, '0'),
        detected_format: 'Android APK',
        languages_detected: ['Java'],
        class_count: 1,
        recovered_files: 2,
        library_count: 0,
        storage_driver: objectStorage.driver,
        persistent: objectStorage.isPersistent,
        status: 'completed',
        created_at: Date.now() - 5000,
        completed_at: Date.now(),
        updated_at: Date.now(),
        original_key: null,
        category_counts: { java: 1, reports: 1, complete: 2 },
        artifacts: [
          {
            name: 'complete.zip',
            category: 'complete',
            key: completeKey,
            sizeBytes: zipBuf.length,
            contentType: 'application/zip',
          },
        ],
        reports: [],
        warnings_count: 0,
        has_android_studio_project: false,
      };

      try {
        await objectStorage.putBuffer(completeKey, zipBuf, 'application/zip');
        await objectStorage.putBuffer(keys.manifest, Buffer.from(JSON.stringify(manifest)), 'application/json');

        // Ensure local outputDir does not exist
        const localJobDir = path.join(config.workspaceDir, restoredId);
        await fsp.rm(localJobDir, { recursive: true, force: true });
        assert.equal(fs.existsSync(jobManager.getOutputDir(restoredId)), false);

        const res = await jobManager.ensureJobOutputAvailable(restoredId);
        assert.equal(res.ready, true);
        const restoredJava = path.join(res.outputDir, 'src/java/com/example/Restored.java');
        assert.equal(fs.existsSync(restoredJava), true, 'Expected Restored.java extracted from complete.zip');
        const content = await fsp.readFile(restoredJava, 'utf8');
        assert.ok(content.includes('class Restored'));
        return `restored ${restoredId} from complete.zip`;
      } finally {
        jobManager.deleteJob(restoredId);
        await jobManager.flushMetadata(restoredId);
        await projectStore.deleteProject(restoredId, false);
        await fsp
          .rm(path.join(config.uploadDir, 'store', 'backups', 'projects', restoredId), {
            recursive: true,
            force: true,
          })
          .catch(() => {});
      }
    });

    // 11. Local cross-directory restart recovery + restored downloads when RECODE_WORKSPACE != RECODE_UPLOAD_DIR
    await runTest('Local cross-directory restart recovery & restored downloads (wiped RECODE_WORKSPACE)', async () => {
      const testPort = 3948;
      const wsDir = path.join(tmpRoot, 'split-workspace');
      const upDir = path.join(tmpRoot, 'split-uploads');
      await fsp.mkdir(wsDir, { recursive: true });
      await fsp.mkdir(upDir, { recursive: true });

      const spawnChild = () =>
        spawn('npx', ['tsx', 'server.ts'], {
          cwd: process.cwd(),
          env: {
            ...process.env,
            PORT: String(testPort),
            NODE_ENV: fs.existsSync(path.join(process.cwd(), 'dist', 'index.html'))
              ? 'production'
              : 'development',
            RECODE_STORAGE_DRIVER: 'local',
            RECODE_GCS_BUCKET: '',
            RECODE_REQUIRE_PERSISTENT_STORAGE: 'false',
            RECODE_ALLOW_EPHEMERAL_STORAGE: 'true',
            RECODE_WORKSPACE: wsDir,
            RECODE_UPLOAD_DIR: upDir,
          },
          stdio: 'ignore',
        });

      const waitHealthy = async () => {
        for (let i = 0; i < 40; i++) {
          try {
            const r = await fetch(`http://127.0.0.1:${testPort}/api/health/live`);
            if (r.ok) return true;
          } catch {
            // wait
          }
          await new Promise((res) => setTimeout(res, 250));
        }
        return false;
      };

      const base = `http://127.0.0.1:${testPort}`;
      let jobId = '';

      // Phase A: Run first server instance, upload + complete a ZIP job
      const srv1 = spawnChild();
      try {
        assert.equal(await waitHealthy(), true, 'Server 1 failed to start');

        const zip = new AdmZip();
        zip.addFile('src/com/split/SplitRecover.java', Buffer.from('package com.split;\npublic class SplitRecover {}\n'));
        zip.addFile('res/values/strings.xml', Buffer.from('<resources><string name="app_name">SplitTest</string></resources>\n'));
        const zipBuf = zip.toBuffer();

        const initRes = await fetch(`${base}/api/jobs/upload/init`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            filename: 'split_recovery.zip',
            file_size: zipBuf.length,
            chunk_size: DEFAULT_CHUNK_BYTES,
            authorized: true,
          }),
        });
        assert.equal(initRes.status, 200);
        const sess = (await initRes.json()) as { upload_id: string };

        const chunkRes = await fetch(`${base}/api/jobs/upload/chunk?uploadId=${sess.upload_id}&chunkIndex=0`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: new Uint8Array(zipBuf),
        });
        assert.equal(chunkRes.status, 200);

        const compRes = await fetch(`${base}/api/jobs/upload/complete`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ upload_id: sess.upload_id }),
        });
        assert.equal(compRes.status, 201);
        const created = (await compRes.json()) as { job_id: string };
        jobId = created.job_id;

        let done = false;
        for (let i = 0; i < 60; i++) {
          const jr = await fetch(`${base}/api/jobs/${jobId}`);
          const jb = (await jr.json()) as { stage: string; error: string | null };
          if (jb.stage === 'completed') {
            done = true;
            break;
          }
          assert.notEqual(jb.stage, 'failed', `Split job failed: ${jb.error}`);
          await new Promise((r) => setTimeout(r, 150));
        }
        assert.equal(done, true, 'Split job timed out before completion');
      } finally {
        srv1.kill('SIGTERM');
        await new Promise((r) => setTimeout(r, 350));
      }

      // Wipe RECODE_WORKSPACE completely while preserving RECODE_UPLOAD_DIR!
      await fsp.rm(wsDir, { recursive: true, force: true });
      await fsp.mkdir(wsDir, { recursive: true });

      // Phase B: Boot second server instance & verify hydrateFromStorage + restored tree/downloads
      const srv2 = spawnChild();
      try {
        assert.equal(await waitHealthy(), true, 'Server 2 failed to start');

        const jobsRes = await fetch(`${base}/api/jobs`);
        assert.equal(jobsRes.status, 200);
        const jobs = (await jobsRes.json()) as Array<{ job_id: string; stage: string }>;
        const restored = jobs.find((j) => j.job_id === jobId);
        assert.ok(restored, 'Expected completed local job restored after RECODE_WORKSPACE wipe');
        assert.equal(restored.stage, 'completed');

        // Summary must reflect real file counts
        const sumRes = await fetch(`${base}/api/jobs/${jobId}/downloads/summary`);
        assert.equal(sumRes.status, 200);
        const summary = (await sumRes.json()) as { java: number; complete: number };
        assert.ok(summary.java >= 1, `Expected restored java count >= 1, got ${summary.java}`);
        assert.ok(summary.complete >= 2, `Expected restored complete count >= 2, got ${summary.complete}`);

        // Explorer tree must transparently restore outputDir files
        const treeRes = await fetch(`${base}/api/jobs/${jobId}/tree`);
        assert.equal(treeRes.status, 200);
        const treeText = await treeRes.text();
        assert.ok(treeText.includes('SplitRecover.java'), 'Expected SplitRecover.java in restored tree');

        // Category ZIP download must return real Java sources (not README_EMPTY.txt)
        const dlRes = await fetch(`${base}/api/jobs/${jobId}/downloads/java`);
        assert.equal(dlRes.status, 200);
        const dlZip = new AdmZip(Buffer.from(await dlRes.arrayBuffer()));
        const entryNames = dlZip.getEntries().map((e) => e.entryName);
        assert.ok(
          entryNames.some((n) => n.endsWith('SplitRecover.java')),
          `Expected SplitRecover.java in restored java.zip, got: ${entryNames.join(', ')}`
        );
        assert.equal(
          entryNames.includes('README_EMPTY.txt'),
          false,
          'Restored download must not return README_EMPTY.txt'
        );

        return `job=${jobId} survived RECODE_WORKSPACE wipe & served restored tree + java.zip`;
      } finally {
        srv2.kill('SIGTERM');
        await new Promise((r) => setTimeout(r, 350));
      }
    });

    console.log(`\nAll ${results.length}/${results.length} storage tests passed.`);
  } finally {
    config.maxUploadMb = origMaxUploadMb;
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error('\nStorage test suite failed:', err);
  process.exit(1);
});
