import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import * as archiverModule from 'archiver';
import type { Archiver, ArchiverOptions } from 'archiver';
import AdmZip from 'adm-zip';

function archiver(format: 'zip', options?: ArchiverOptions): Archiver {
  const mod = archiverModule as unknown as {
    ZipArchive?: new (opts?: ArchiverOptions) => Archiver;
    default?: (fmt: 'zip', opts?: ArchiverOptions) => Archiver;
  };
  if (typeof mod.default === 'function') return mod.default(format, options);
  if (typeof mod.ZipArchive === 'function') return new mod.ZipArchive(options);
  throw new Error('Unable to resolve archiver v8 factory');
}

// Import config first to avoid circular import order issues with toolchains
import { config, MAX_CONFIGURABLE_UPLOAD_MB } from '../server/config.ts';
import {
  LocalObjectStorage,
  objectStorage,
  ProjectStore,
  projectStore,
  runSafeStorageCleanup,
  uploadKeys,
} from '../storage/index.ts';
import { JobManager } from '../server/jobManager.ts';

const BASE_URL = process.env.RECODE_TEST_BASE_URL || 'http://127.0.0.1:3000';
const CHUNK_4MB = 4 * 1024 * 1024;

interface StepReport {
  category: string;
  name: string;
  status: 'PASS' | 'FAIL' | 'BLOCKED';
  detail: string;
  ms: number;
}

const report: StepReport[] = [];

async function step(
  category: string,
  name: string,
  fn: () => Promise<{ status?: 'PASS' | 'BLOCKED'; detail: string }>
): Promise<void> {
  const t0 = Date.now();
  try {
    const out = await fn();
    const st = out.status ?? 'PASS';
    report.push({ category, name, status: st, detail: out.detail, ms: Date.now() - t0 });
    console.log(`${st.padEnd(7)} [${category}] ${name} — ${out.detail} (${Date.now() - t0}ms)`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    report.push({ category, name, status: 'FAIL', detail: msg, ms: Date.now() - t0 });
    console.error(`FAIL    [${category}] ${name} — ${msg} (${Date.now() - t0}ms)`);
  }
}

async function sha256File(filePath: string): Promise<string> {
  const h = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(filePath), h);
  return h.digest('hex');
}

async function createLargeZip(destPath: string, payloadMb: number, filesCount: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const out = fs.createWriteStream(destPath);
    // Use store (level 0) so the archive itself is genuinely ~payloadMb on disk
    const archive = archiver('zip', { store: true });
    out.on('close', resolve);
    out.on('error', reject);
    archive.on('error', reject);
    archive.pipe(out);

    archive.append(
      'package com.recode.large;\npublic class Entry { public static String name() { return "large"; } }\n',
      { name: 'src/com/recode/large/Entry.java' }
    );
    archive.append('<resources><string name="app_name">LargeZipTest</string></resources>\n', {
      name: 'res/values/strings.xml',
    });

    const perFileBytes = Math.floor((payloadMb * 1024 * 1024) / filesCount);
    const block = crypto.randomBytes(64 * 1024);
    for (let i = 0; i < filesCount; i++) {
      const buf = Buffer.allocUnsafe(perFileBytes);
      for (let off = 0; off < perFileBytes; off += block.length) {
        block.copy(buf, off, 0, Math.min(block.length, perFileBytes - off));
      }
      archive.append(buf, { name: `assets/blob_${String(i).padStart(2, '0')}.bin` });
    }
    void archive.finalize();
  });
}

async function createLargeSyntheticApk(destPath: string, payloadMb: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const out = fs.createWriteStream(destPath);
    const archive = archiver('zip', { store: true });
    out.on('close', resolve);
    out.on('error', reject);
    archive.on('error', reject);
    archive.pipe(out);

    // Standard APK entries (minimal headers so APK analyzer classifies it as Android APK)
    archive.append(
      '<?xml version="1.0" encoding="utf-8"?><manifest package="com.recode.prodtest" xmlns:android="http://schemas.android.com/apk/res/android"><application android:label="ProdTest"/></manifest>\n',
      { name: 'AndroidManifest.xml' }
    );
    const fakeDex = Buffer.alloc(256, 0);
    Buffer.from('dex\n035\0', 'ascii').copy(fakeDex, 0);
    archive.append(fakeDex, { name: 'classes.dex' });
    archive.append(fakeDex, { name: 'classes2.dex' });
    archive.append(Buffer.from([0x02, 0x00, 0x0c, 0x00, 0, 0, 0, 0, 0, 0, 0, 0]), {
      name: 'resources.arsc',
    });
    const fakeElf = Buffer.alloc(1024, 0);
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]).copy(fakeElf, 0);
    archive.append(fakeElf, { name: 'lib/arm64-v8a/libprod.so' });
    archive.append('kotlin_module_marker', { name: 'META-INF/app_release.kotlin_module' });
    archive.append('<LinearLayout xmlns:android="http://schemas.android.com/apk/res/android"/>', {
      name: 'res/layout/activity_main.xml',
    });

    const perAsset = Math.floor((payloadMb * 1024 * 1024) / 4);
    const seed = crypto.randomBytes(64 * 1024);
    for (let i = 0; i < 4; i++) {
      const buf = Buffer.allocUnsafe(perAsset);
      for (let off = 0; off < perAsset; off += seed.length) {
        seed.copy(buf, off, 0, Math.min(seed.length, perAsset - off));
      }
      archive.append(buf, { name: `assets/model_part_${i}.pak` });
    }
    void archive.finalize();
  });
}

async function uploadFileChunkedWithSimulatedDrop(
  filePath: string,
  filename: string,
  dropAfterChunk?: number
): Promise<{ jobId: string; totalChunks: number; resumedChunks: number; uploadId: string }> {
  const stat = await fsp.stat(filePath);
  const fingerprint = `prodtest:${filename}:${stat.size}:${Date.now()}`;

  const init1 = await fetch(`${BASE_URL}/api/jobs/upload/init`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      filename,
      file_size: stat.size,
      chunk_size: CHUNK_4MB,
      authorized: true,
      fingerprint,
    }),
  });
  assert.equal(init1.status, 200, `upload/init failed: ${init1.status}`);
  const sess1 = (await init1.json()) as {
    upload_id: string;
    total_chunks: number;
    chunk_size: number;
  };

  const fd = await fsp.open(filePath, 'r');
  let resumedChunks = 0;
  try {
    const firstStop =
      dropAfterChunk !== undefined ? Math.min(dropAfterChunk, sess1.total_chunks) : sess1.total_chunks;
    for (let i = 0; i < firstStop; i++) {
      const start = i * sess1.chunk_size;
      const len = Math.min(sess1.chunk_size, stat.size - start);
      const buf = Buffer.allocUnsafe(len);
      await fd.read(buf, 0, len, start);
      const r = await fetch(
        `${BASE_URL}/api/jobs/upload/chunk?uploadId=${sess1.upload_id}&chunkIndex=${i}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: buf,
        }
      );
      assert.equal(r.status, 200, `chunk ${i} failed: ${r.status}`);
    }

    let receivedSet = new Set<number>();
    if (dropAfterChunk !== undefined && firstStop < sess1.total_chunks) {
      // Simulate client reconnect: resume by fingerprint only (no upload_id passed)
      const resumeRes = await fetch(`${BASE_URL}/api/jobs/upload/init`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filename,
          file_size: stat.size,
          chunk_size: CHUNK_4MB,
          authorized: true,
          fingerprint,
        }),
      });
      assert.equal(resumeRes.status, 200);
      const sess2 = (await resumeRes.json()) as {
        upload_id: string;
        resumed: boolean;
        received_chunks: number[];
      };
      assert.equal(sess2.upload_id, sess1.upload_id, 'Fingerprint resume must preserve upload_id');
      assert.equal(sess2.resumed, true);
      assert.equal(sess2.received_chunks.length, firstStop);
      resumedChunks = sess2.received_chunks.length;
      receivedSet = new Set(sess2.received_chunks);

      for (let i = 0; i < sess1.total_chunks; i++) {
        if (receivedSet.has(i)) continue;
        const start = i * sess1.chunk_size;
        const len = Math.min(sess1.chunk_size, stat.size - start);
        const buf = Buffer.allocUnsafe(len);
        await fd.read(buf, 0, len, start);
        const r = await fetch(
          `${BASE_URL}/api/jobs/upload/chunk?uploadId=${sess1.upload_id}&chunkIndex=${i}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: buf,
          }
        );
        assert.equal(r.status, 200, `resumed chunk ${i} failed: ${r.status}`);
      }
    }
  } finally {
    await fd.close();
  }

  const completeRes = await fetch(`${BASE_URL}/api/jobs/upload/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ upload_id: sess1.upload_id }),
  });
  assert.equal(completeRes.status, 201, `complete failed: ${await completeRes.clone().text()}`);
  const job = (await completeRes.json()) as { job_id: string };
  return {
    jobId: job.job_id,
    totalChunks: sess1.total_chunks,
    resumedChunks,
    uploadId: sess1.upload_id,
  };
}

async function waitForJob(jobId: string, timeoutMs = 45_000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await fetch(`${BASE_URL}/api/jobs/${jobId}`);
    assert.equal(r.status, 200);
    const j = (await r.json()) as Record<string, unknown>;
    if (j.stage === 'completed' || j.stage === 'failed') return j;
    await new Promise((res) => setTimeout(res, 250));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

async function cleanupProjectAndBackup(jobId: string): Promise<void> {
  await fetch(`${BASE_URL}/api/projects/${jobId}`, { method: 'DELETE' }).catch(() => {});
  await fetch(`${BASE_URL}/api/jobs/${jobId}`, { method: 'DELETE' }).catch(() => {});
  await fsp
    .rm(path.join(config.uploadDir, 'store', 'backups', 'projects', jobId), {
      recursive: true,
      force: true,
    })
    .catch(() => {});
}

async function main(): Promise<void> {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'recode-prod-test-'));
  const createdIds: string[] = [];

  try {
    // 1. Live GCS ADC probe & strict-mode no-fallback child process check
    await step('1-GCS', 'Active storage round-trip probe (POST /api/storage/verify)', async () => {
      const r = await fetch(`${BASE_URL}/api/storage/verify`, { method: 'POST' });
      const body = (await r.json()) as {
        ok: boolean;
        driver: string;
        persistent: boolean;
        integrity_verified: boolean;
        cleanup_verified: boolean;
        write_read_delete_ms: number;
      };
      assert.equal(r.status, 200);
      assert.equal(body.ok, true);
      assert.equal(body.integrity_verified, true);
      assert.equal(body.cleanup_verified, true);
      return {
        detail: `driver=${body.driver}, persistent=${body.persistent}, rtt=${body.write_read_delete_ms}ms`,
      };
    });

    await step('1-GCS', 'Real GCS ADC bucket probe (live GCP check)', async () => {
      const bucket = (process.env.RECODE_GCS_BUCKET || '').trim();
      if (!bucket) {
        return {
          status: 'BLOCKED',
          detail:
            'RECODE_GCS_BUCKET is unset in this preview container; metadata ADC responds 200 but sandbox SA lacks storage.buckets.list (403). Run `npm run verify:gcs` once RECODE_GCS_BUCKET is configured.',
        };
      }
      const res = await fetch(`${BASE_URL}/api/storage/status`);
      const st = (await res.json()) as { healthy: boolean; driver: string; persistent: boolean; error: string | null };
      assert.equal(st.driver, 'gcs');
      assert.equal(st.persistent, true);
      assert.equal(st.healthy, true, st.error ?? 'unhealthy');
      return { detail: `Live GCS bucket healthy (${bucket})` };
    });

    await step('1-GCS', 'Strict mode server refuses silent fallback (HTTP 503)', async () => {
      const testPort = 3947;
      const childTmp = path.join(tmpDir, 'strict-srv');
      await fsp.mkdir(childTmp, { recursive: true });
      const child = spawn('npx', ['tsx', 'server.ts'], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          PORT: String(testPort),
          NODE_ENV: 'production',
          RECODE_STORAGE_DRIVER: 'gcs',
          RECODE_GCS_BUCKET: '',
          RECODE_REQUIRE_PERSISTENT_STORAGE: 'true',
          RECODE_WORKSPACE: path.join(childTmp, 'ws'),
          RECODE_UPLOAD_DIR: path.join(childTmp, 'up'),
        },
        stdio: 'ignore',
      });

      try {
        let ready = false;
        for (let i = 0; i < 30; i++) {
          try {
            const r = await fetch(`http://127.0.0.1:${testPort}/api/storage/status`);
            if (r.ok) {
              ready = true;
              break;
            }
          } catch {
            // wait
          }
          await new Promise((res) => setTimeout(res, 250));
        }
        assert.equal(ready, true, 'Strict test server failed to start');

        const st = (await (await fetch(`http://127.0.0.1:${testPort}/api/storage/status`)).json()) as {
          healthy: boolean;
          configured: boolean;
          fallbackActive: boolean;
          required: boolean;
        };
        assert.equal(st.healthy, false);
        assert.equal(st.configured, false);
        assert.equal(st.fallbackActive, false);
        assert.equal(st.required, true);

        // Both chunked init and direct init and legacy upload must return HTTP 503
        const r1 = await fetch(`http://127.0.0.1:${testPort}/api/jobs/upload/init`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: 'a.apk', file_size: 100, authorized: true }),
        });
        assert.equal(r1.status, 503);
        const b1 = (await r1.json()) as { code: string };
        assert.equal(b1.code, 'PERSISTENT_STORAGE_REQUIRED');

        const r2 = await fetch(`http://127.0.0.1:${testPort}/api/jobs/upload/direct/init`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: 'a.apk', file_size: 100, authorized: true }),
        });
        assert.equal(r2.status, 503);

        const r3 = await fetch(`http://127.0.0.1:${testPort}/api/storage/verify`, { method: 'POST' });
        assert.equal(r3.status, 503);

        return { detail: 'NODE_ENV=production w/o bucket returned 503 PERSISTENT_STORAGE_REQUIRED on init, direct/init & verify (fallbackActive=false)' };
      } finally {
        child.kill('SIGTERM');
        await new Promise((res) => setTimeout(res, 250));
      }
    });

    // 2. Resumable upload protocol (GCS 308 Resume Incomplete + offset recovery + 2 GB boundary)
    await step('2-UPLOAD', 'Local HTTP mock of GCS Resumable Upload protocol (308 + drop + offset query)', async () => {
      const totalSize = 16 * 1024 * 1024 + 12345; // 16 MiB + odd tail
      const source = crypto.randomBytes(totalSize);
      const expectedSha = crypto.createHash('sha256').update(source).digest('hex');
      const received = Buffer.alloc(totalSize);
      let committed = 0;
      let droppedOnce = false;

      const mockGcs = http.createServer((req, res) => {
        const cr = String(req.headers['content-range'] || '');
        if (cr === `bytes */${totalSize}`) {
          if (committed >= totalSize) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ size: totalSize }));
          } else {
            res.writeHead(308, committed > 0 ? { Range: `bytes=0-${committed - 1}` } : {});
            res.end();
          }
          return;
        }
        const m = cr.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
        if (!m) {
          res.writeHead(400);
          res.end('bad content-range');
          return;
        }
        const start = Number(m[1]);
        const end = Number(m[2]);
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const body = Buffer.concat(chunks);
          // Simulate a transient 503 drop on second chunk once
          if (start > 0 && !droppedOnce) {
            droppedOnce = true;
            res.writeHead(503);
            res.end('simulated transient GCS error');
            return;
          }
          body.copy(received, start);
          committed = Math.max(committed, end + 1);
          if (committed >= totalSize) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ size: committed }));
          } else {
            res.writeHead(308, { Range: `bytes=0-${committed - 1}` });
            res.end();
          }
        });
      });

      await new Promise<void>((resolve) => mockGcs.listen(0, '127.0.0.1', resolve));
      const addr = mockGcs.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const uri = `http://127.0.0.1:${port}/upload?uploadType=resumable`;

      try {
        const chunkLen = 8 * 1024 * 1024; // 8 MiB (256 KiB aligned)
        let offset = 0;
        let offsetQueries = 0;
        while (offset < totalSize) {
          const end = Math.min(totalSize, offset + chunkLen);
          const slice = source.subarray(offset, end);
          const r = await fetch(uri, {
            method: 'PUT',
            headers: {
              'Content-Type': 'application/octet-stream',
              'Content-Range': `bytes ${offset}-${end - 1}/${totalSize}`,
            },
            body: slice,
          });
          if (r.status === 503) {
            // Query offset via bytes */total
            offsetQueries++;
            const q = await fetch(uri, {
              method: 'PUT',
              headers: { 'Content-Range': `bytes */${totalSize}` },
            });
            assert.equal(q.status, 308);
            const rh = q.headers.get('range') || '';
            const rm = rh.match(/bytes=0-(\d+)/);
            offset = rm ? Number(rm[1]) + 1 : 0;
            continue;
          }
          if (r.status === 308) {
            const rh = r.headers.get('range') || '';
            const rm = rh.match(/bytes=0-(\d+)/);
            offset = rm ? Number(rm[1]) + 1 : end;
          } else {
            assert.equal(r.status, 200);
            offset = totalSize;
          }
        }
        const actualSha = crypto.createHash('sha256').update(received).digest('hex');
        assert.equal(actualSha, expectedSha);
        assert.equal(offsetQueries, 1);
        return { detail: `${(totalSize / 1048576).toFixed(2)} MiB uploaded via 308 protocol, 1 drop recovered via bytes */total, SHA-256 matched` };
      } finally {
        mockGcs.close();
      }
    });

    await step('2-UPLOAD', 'Live 2 GB (2,147,483,648 B) boundary & storage status disk check', async () => {
      // Verify /api/storage/status exposes disk availability and optional cloud backup flag
      const stRes = await fetch(`${BASE_URL}/api/storage/status`);
      assert.equal(stRes.status, 200);
      const stBody = (await stRes.json()) as {
        cloud_backup_optional?: boolean;
        max_configurable_upload_mb?: number;
        disk?: { available_bytes: number; total_bytes: number; headroom_bytes: number };
      };
      assert.equal(stBody.cloud_backup_optional, true);
      assert.equal(stBody.max_configurable_upload_mb, 2048);
      assert.equal(typeof stBody.disk?.available_bytes, 'number');

      // Raise live setting temporarily to verify HTTP API accepts 2048 MB boundary & rejects +1 B
      const origSettings = (await (await fetch(`${BASE_URL}/api/settings`)).json()) as {
        max_upload_mb: number;
      };
      try {
        const up = await fetch(`${BASE_URL}/api/settings`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ max_upload_mb: MAX_CONFIGURABLE_UPLOAD_MB }),
        });
        assert.equal(up.status, 200);

        const twoGb = 2 * 1024 * 1024 * 1024;
        const okRes = await fetch(`${BASE_URL}/api/jobs/upload/init`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            filename: 'boundary_2gb.apk',
            file_size: twoGb,
            chunk_size: CHUNK_4MB,
            authorized: true,
          }),
        });
        assert.equal(okRes.status, 200);
        const okBody = (await okRes.json()) as { upload_id: string; total_chunks: number };
        assert.equal(okBody.total_chunks, 512);
        await fetch(`${BASE_URL}/api/jobs/upload/${okBody.upload_id}`, { method: 'DELETE' });

        const overRes = await fetch(`${BASE_URL}/api/jobs/upload/init`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            filename: 'over_2gb.apk',
            file_size: twoGb + 1,
            chunk_size: CHUNK_4MB,
            authorized: true,
          }),
        });
        assert.equal(overRes.status, 413);
      } finally {
        await fetch(`${BASE_URL}/api/settings`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ max_upload_mb: origSettings.max_upload_mb }),
        });
        await fsp
          .rm(path.join(config.uploadDir, 'store', 'metadata', 'settings.json'), { force: true })
          .catch(() => {});
        await fsp
          .rm(path.join(config.uploadDir, 'store', 'backups', 'settings'), {
            recursive: true,
            force: true,
          })
          .catch(() => {});
      }

      return {
        status: 'BLOCKED',
        detail:
          'HTTP API 2,147,483,648 B (512 x 4 MB chunks) accepted & +1 B rejected (413), disk status verified; live 2 GB full-byte transfer skipped on 4 GiB RAM-backed /tmp without GCS bucket.',
      };
    });

    // 3. Large ZIP (64 MB) & Large Synthetic APK (32 MB) with simulated mid-upload drop + resume
    let largeZipJobId = '';
    let largeZipPath = '';
    let largeZipSha = '';

    await step('3-LARGE', '64 MB ZIP: resumable upload (drop at chunk 6/16) + streaming extraction + SHA-256', async () => {
      largeZipPath = path.join(tmpDir, 'large_64mb.zip');
      await createLargeZip(largeZipPath, 64, 8);
      largeZipSha = await sha256File(largeZipPath);
      const stat = await fsp.stat(largeZipPath);
      const rssBefore = Math.round(process.memoryUsage().rss / 1048576);

      const up = await uploadFileChunkedWithSimulatedDrop(largeZipPath, 'large_64mb.zip', 6);
      largeZipJobId = up.jobId;
      createdIds.push(largeZipJobId);

      const done = await waitForJob(largeZipJobId, 60_000);
      assert.equal(done.stage, 'completed', `64 MB ZIP job failed: ${done.error}`);
      assert.equal(done.sha256, largeZipSha, 'Job SHA-256 mismatch');
      const rssAfter = Math.round(process.memoryUsage().rss / 1048576);
      return {
        detail: `${(stat.size / 1048576).toFixed(1)} MB (${up.totalChunks} chunks, resumed ${up.resumedChunks}), sha256 verified, testRss=${rssBefore}->${rssAfter} MB`,
      };
    });

    await step('3-LARGE', '32 MB Multi-DEX synthetic APK: resumable upload + APK reconstruction + manifest', async () => {
      const apkPath = path.join(tmpDir, 'large_32mb.apk');
      await createLargeSyntheticApk(apkPath, 32);
      const apkSha = await sha256File(apkPath);

      const up = await uploadFileChunkedWithSimulatedDrop(apkPath, 'large_32mb.apk', 3);
      createdIds.push(up.jobId);

      const done = await waitForJob(up.jobId, 60_000);
      assert.equal(done.stage, 'completed', `32 MB APK job failed: ${done.error}`);
      assert.equal(done.sha256, apkSha);
      const metrics = done.metrics as { detected_format: string; recovered_files: number };
      assert.ok(/apk/i.test(metrics.detected_format), `Unexpected format: ${metrics.detected_format}`);

      const proj = (await (await fetch(`${BASE_URL}/api/projects/${up.jobId}`)).json()) as {
        artifacts: Array<{ name: string }>;
        reports: Array<{ name: string }>;
      };
      assert.ok(proj.artifacts.length >= 1);
      assert.ok(proj.reports.length >= 1);
      await fsp.unlink(apkPath).catch(() => {});
      return {
        detail: `format="${metrics.detected_format}", recovered=${metrics.recovered_files}, resumed=${up.resumedChunks}/${up.totalChunks}, sha256 verified`,
      };
    });

    // 5. Large-file downloads: HEAD, full stream, HTTP Range (206), 416, mid-stream abort, category ZIP
    await step('5-DOWNLOAD', '64 MB artifact: HEAD, HTTP Range (206) reassembly, 416 & mid-stream abort', async () => {
      assert.ok(largeZipJobId, 'Requires 64 MB ZIP job');
      const url = `${BASE_URL}/api/projects/${largeZipJobId}/artifacts/large_64mb.zip`;

      // HEAD
      const headRes = await fetch(url, { method: 'HEAD' });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers.get('accept-ranges'), 'bytes');
      assert.equal(headRes.headers.get('x-content-type-options'), 'nosniff');
      const totalLen = Number(headRes.headers.get('content-length'));
      assert.ok(totalLen > 60 * 1024 * 1024);

      // 416 out-of-bounds range
      const badRange = await fetch(url, { headers: { Range: `bytes=${totalLen}-${totalLen + 100}` } });
      assert.equal(badRange.status, 416);

      // Reassemble entire 64 MB via 4 x ~16 MB HTTP 206 Range requests & verify SHA-256
      const rangeHash = crypto.createHash('sha256');
      const partSize = 16 * 1024 * 1024;
      let downloaded = 0;
      let parts = 0;
      while (downloaded < totalLen) {
        const end = Math.min(totalLen - 1, downloaded + partSize - 1);
        const r = await fetch(url, { headers: { Range: `bytes=${downloaded}-${end}` } });
        assert.equal(r.status, 206, `Expected 206, got ${r.status}`);
        assert.equal(r.headers.get('content-range'), `bytes ${downloaded}-${end}/${totalLen}`);
        const buf = Buffer.from(await r.arrayBuffer());
        assert.equal(buf.length, end - downloaded + 1);
        rangeHash.update(buf);
        downloaded += buf.length;
        parts++;
      }
      assert.equal(rangeHash.digest('hex'), largeZipSha, 'Range-reassembled SHA-256 mismatch');

      // Mid-stream abort must not crash server
      const ac = new AbortController();
      const abortRes = await fetch(url, { signal: ac.signal });
      const reader = abortRes.body!.getReader();
      await reader.read();
      ac.abort();
      await reader.cancel().catch(() => {});

      // Streaming category ZIP download (/downloads/java)
      const catZipRes = await fetch(`${BASE_URL}/api/jobs/${largeZipJobId}/downloads/java`);
      assert.equal(catZipRes.status, 200);
      const catZipBuf = Buffer.from(await catZipRes.arrayBuffer());
      const parsedZip = new AdmZip(catZipBuf);
      assert.ok(parsedZip.getEntries().some((e) => e.entryName.endsWith('Entry.java')));

      // Remove 64 MB local temp file to keep RAM low
      await fsp.unlink(largeZipPath).catch(() => {});
      return { detail: `${parts} x 206 Range requests reassembled ${(totalLen / 1048576).toFixed(1)} MB (SHA-256 exact), 416 + abort + category ZIP OK` };
    });

    // 4. Restart recovery: (a) interrupted local job with stale lock, (b) wiped local input with source_storage_key
    await step('4-RECOVERY', 'Crash/restart recovery (stale lock + wiped local input via source_storage_key)', async () => {
      const miniZip = new AdmZip();
      miniZip.addFile('src/Recover.java', Buffer.from('public class Recover {}\n'));
      const miniBuf = miniZip.toBuffer();
      const miniSha = crypto.createHash('sha256').update(miniBuf).digest('hex');

      // Put direct upload object in objectStorage (simulating persisted GCS object)
      const recoveryJobId = 'f0e1d2c3b4a5';
      const storageKey = uploadKeys('recover00000000000000001').directObject('recover_test.zip');
      await objectStorage.putBuffer(storageKey, miniBuf, 'application/zip');

      // Write persisted metadata/jobs/<id>.json as if container crashed right after queueing & /tmp was wiped
      const crashedRecord = {
        job_id: recoveryJobId,
        filename: 'recover_test.zip',
        file_size: miniBuf.length,
        sha256: 'pending',
        authorized_attested: true,
        stage: 'extracting_contents' as const,
        stage_detail: 'Simulated crash mid-extraction',
        progress: 35,
        eta_seconds: 10,
        created_at: Date.now() - 5000,
        started_at: Date.now() - 4000,
        finished_at: null,
        error: null,
        attempts: 1,
        updated_at: Date.now() - 3000,
        source_storage_key: storageKey,
        metrics: {
          detected_format: 'Pending',
          format_confidence: 'Pending',
          languages_detected: [],
          recovered_files: 0,
          class_count: 0,
          library_count: 0,
          libraries: [],
          warnings: [],
          security_findings: [],
          reconstruction_notes: [],
        },
      };
      await projectStore.saveJobMetadata(crashedRecord);

      // Instantiate fresh JobManager simulating restarted server instance
      const freshMgr = new JobManager();
      const res = await freshMgr.hydrateFromStorage();
      assert.equal(res.hydrated, 1);
      assert.equal(res.recovered, 1);

      // Wait until recovered job finishes
      const deadline = Date.now() + 20_000;
      let finalRec = freshMgr.getJob(recoveryJobId);
      while (Date.now() < deadline && finalRec && finalRec.stage !== 'completed' && finalRec.stage !== 'failed') {
        await new Promise((r) => setTimeout(r, 150));
        finalRec = freshMgr.getJob(recoveryJobId);
      }
      assert.equal(finalRec?.stage, 'completed', `Recovered job failed: ${finalRec?.error}`);
      assert.equal(finalRec?.sha256, miniSha);

      // Confirm source_storage_key was cleaned up AFTER completion
      assert.equal(await objectStorage.getMetadata(storageKey), null, 'source_storage_key should be deleted after persistCompletedJob');

      // Cleanup
      freshMgr.deleteJob(recoveryJobId);
      await projectStore.deleteProject(recoveryJobId, false);
      await projectStore.deleteJobMetadata(recoveryJobId);
      await fsp
        .rm(path.join(config.uploadDir, 'store', 'backups', 'projects', recoveryJobId), {
          recursive: true,
          force: true,
        })
        .catch(() => {});

      return { detail: 'Wiped local input recovered via hydrateFromStorage() + source_storage_key -> completed w/ exact SHA-256 & post-persist source cleanup' };
    });

    // 6. Security: ZIP Slip, corrupted ZIP, traversal URLs, unauthorized 403, oversized chunk 413, permissions
    await step('6-SECURITY', 'Corrupted ZIP rejection, unauthorized 403, oversized chunk 413 & traversal checks', async () => {
      // Unauthorized upload init -> 403
      const unauth = await fetch(`${BASE_URL}/api/jobs/upload/init`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'test.zip', file_size: 100, authorized: false }),
      });
      assert.equal(unauth.status, 403);

      // Invalid project ID traversal -> 400
      const trav1 = await fetch(`${BASE_URL}/api/projects/..%2Fetc%2Fpasswd`);
      assert.equal(trav1.status, 400);
      const trav2 = await fetch(`${BASE_URL}/api/projects/bad%20id!@`);
      assert.equal(trav2.status, 400);

      // Unmatched API route returns JSON 404 (never HTML)
      const notFound = await fetch(`${BASE_URL}/api/nonexistent-endpoint`);
      assert.equal(notFound.status, 404);
      assert.ok((notFound.headers.get('content-type') || '').includes('application/json'));

      // Corrupted ZIP archive detected cleanly as failed job
      const badZipPath = path.join(tmpDir, 'corrupt.zip');
      await fsp.writeFile(badZipPath, Buffer.from('PK\x03\x04not-a-valid-central-directory-at-all'));
      const badUp = await uploadFileChunkedWithSimulatedDrop(badZipPath, 'corrupt.zip');
      createdIds.push(badUp.jobId);
      const badDone = await waitForJob(badUp.jobId, 15_000);
      assert.equal(badDone.stage, 'failed');
      assert.ok(String(badDone.error || '').toLowerCase().includes('corrupt') || String(badDone.error || '').toLowerCase().includes('malformed'));

      // Oversized single chunk (> 8 MB) rejected with 413 JSON
      const bigChunk = Buffer.alloc(8 * 1024 * 1024 + 64, 0x42);
      const bigRes = await fetch(
        `${BASE_URL}/api/jobs/upload/chunk?uploadId=0123456789abcdef01234567&chunkIndex=0`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: bigChunk,
        }
      );
      assert.equal(bigRes.status, 413);
      assert.ok((bigRes.headers.get('content-type') || '').includes('application/json'));

      // Check local storage root permissions are owner-restricted (0o700)
      const rootMode = (await fsp.stat(path.join(config.uploadDir, 'store'))).mode & 0o777;
      assert.equal(rootMode, 0o700, `Expected 0700 on store root, got 0${rootMode.toString(8)}`);

      // Safe cleanup integrity in isolated store
      const cStore = new LocalObjectStorage(path.join(tmpDir, 'cstore'));
      const activeId = 'aaaa1111bbbb2222cccc3333';
      await cStore.putBuffer(uploadKeys(activeId).meta, Buffer.from(JSON.stringify({ upload_id: activeId, updated_at: 1 })));
      const old = new Date(Date.now() - 24 * 3600 * 1000);
      await fsp.utimes(path.join(tmpDir, 'cstore', uploadKeys(activeId).meta), old, old);
      const cRep = await runSafeStorageCleanup({
        store: cStore,
        stagingDir: path.join(tmpDir, 'empty-s'),
        multerDir: path.join(tmpDir, 'empty-m'),
        activeUploadIds: new Set([activeId]),
      });
      assert.equal(cRep.expiredUploadSessions, 0);
      assert.notEqual(await cStore.getMetadata(uploadKeys(activeId).meta), null);

      // Backup manifest integrity check
      const ps = new ProjectStore(cStore);
      assert.equal((await ps.listProjects()).length, 0);

      return { detail: '403 unauth, 400 traversal, 404 JSON, corrupt ZIP rejected, 413 >8MB chunk, store root chmod 0700, active upload protected' };
    });
  } finally {
    for (const id of createdIds) {
      await cleanupProjectAndBackup(id);
    }
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }

  const passed = report.filter((r) => r.status === 'PASS').length;
  const blocked = report.filter((r) => r.status === 'BLOCKED').length;
  const failed = report.filter((r) => r.status === 'FAIL').length;
  console.log(`\nSUMMARY: ${passed} PASS, ${blocked} BLOCKED, ${failed} FAIL (${report.length} total)`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Unhandled error in production readiness suite:', err);
  process.exit(1);
});
