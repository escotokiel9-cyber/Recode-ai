import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import * as archiverModule from 'archiver';
import type { Archiver, ArchiverOptions } from 'archiver';

function createZip(options?: ArchiverOptions): Archiver {
  const mod = archiverModule as unknown as {
    ZipArchive?: new (opts?: ArchiverOptions) => Archiver;
    default?: (fmt: 'zip', opts?: ArchiverOptions) => Archiver;
  };
  if (typeof mod.default === 'function') return mod.default('zip', options);
  if (typeof mod.ZipArchive === 'function') return new mod.ZipArchive(options);
  throw new Error('Unable to resolve archiver v8 factory');
}

function parseArg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

const RAW_URL = (parseArg('url') || process.env.RECODE_DEPLOY_URL || '').replace(/\/+$/, '');
const PHASE = parseArg('phase') || 'full'; // full | seed | verify
const LARGE_MB = Math.max(1, Math.min(512, Number(parseArg('large-mb') || 16)));
const SKIP_TOOLCHAINS = hasFlag('skip-toolchains');
const SEED_JOB_ID = parseArg('job-id') || '';
const SEED_SHA256 = parseArg('sha256') || '';
const DIRECT_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MiB (256 KiB aligned for GCS resumable protocol)

if (!RAW_URL) {
  console.error(
    'Usage: npm run verify:deploy -- --url=https://<cloud-run-url> [--large-mb=32] [--skip-toolchains] [--phase=full|seed|verify]'
  );
  process.exit(2);
}

const SECRET_LEAK_RE = /(BEGIN PRIVATE KEY|AIza[0-9A-Za-z_-]{35}|ya29\.[0-9A-Za-z_-]{20,}|client_secret)/;

async function sha256File(filePath: string): Promise<string> {
  const h = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(filePath), h);
  return h.digest('hex');
}

async function buildTestZip(destPath: string, sizeMb: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const out = fs.createWriteStream(destPath);
    const archive = createZip({ store: true });
    out.on('close', resolve);
    out.on('error', reject);
    archive.on('error', reject);
    archive.pipe(out);

    archive.append(
      'package com.recode.deploy;\npublic class Smoke { public static int ok() { return 1; } }\n',
      { name: 'src/com/recode/deploy/Smoke.java' }
    );
    archive.append('<resources><string name="app_name">DeployCheck</string></resources>\n', {
      name: 'res/values/strings.xml',
    });

    const parts = 2;
    const perPart = Math.floor((sizeMb * 1024 * 1024) / parts);
    const seed = crypto.randomBytes(64 * 1024);
    for (let i = 0; i < parts; i++) {
      const buf = Buffer.allocUnsafe(perPart);
      for (let off = 0; off < perPart; off += seed.length) {
        seed.copy(buf, off, 0, Math.min(seed.length, perPart - off));
      }
      archive.append(buf, { name: `assets/payload_${i}.bin` });
    }
    void archive.finalize();
  });
}

async function waitForJob(jobId: string, timeoutMs = 120_000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await fetch(`${RAW_URL}/api/jobs/${encodeURIComponent(jobId)}`);
    assert.equal(r.status, 200, `GET /api/jobs/${jobId} returned ${r.status}`);
    const j = (await r.json()) as Record<string, unknown>;
    if (j.stage === 'completed' || j.stage === 'failed') return j;
    await new Promise((res) => setTimeout(res, 500));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

async function uploadDirectToGcsWithResume(
  filePath: string,
  filename: string
): Promise<{ jobId: string; chunks: number; resumedOffset: number }> {
  const stat = await fsp.stat(filePath);
  const initRes = await fetch(`${RAW_URL}/api/jobs/upload/direct/init`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: RAW_URL },
    body: JSON.stringify({
      filename,
      file_size: stat.size,
      content_type: 'application/zip',
      authorized: true,
    }),
  });
  assert.equal(
    initRes.status,
    200,
    `direct/init returned ${initRes.status}: ${await initRes.clone().text()}`
  );
  const session = (await initRes.json()) as {
    upload_id: string;
    upload_uri: string;
    content_type: string;
  };
  assert.ok(
    session.upload_uri.startsWith('https://storage.googleapis.com/'),
    `Unexpected GCS upload URI: ${session.upload_uri}`
  );

  const fd = await fsp.open(filePath, 'r');
  let offset = 0;
  let chunks = 0;
  let resumedOffset = 0;
  let queriedOnce = false;

  try {
    while (offset < stat.size) {
      const end = Math.min(stat.size, offset + DIRECT_CHUNK_BYTES);
      const len = end - offset;
      const buf = Buffer.allocUnsafe(len);
      await fd.read(buf, 0, len, offset);

      const putRes = await fetch(session.upload_uri, {
        method: 'PUT',
        headers: {
          'Content-Type': session.content_type,
          'Content-Range': `bytes ${offset}-${end - 1}/${stat.size}`,
        },
        body: buf,
      });

      if (putRes.status === 200 || putRes.status === 201) {
        offset = stat.size;
        chunks++;
        break;
      }
      assert.equal(putRes.status, 308, `Expected 308 Resume Incomplete, got ${putRes.status}`);
      chunks++;
      const rangeHdr = putRes.headers.get('range') || '';
      const m = rangeHdr.match(/bytes=0-(\d+)/i);
      offset = m ? Number(m[1]) + 1 : end;

      // Simulate client reconnect after first chunk using GCS offset query (bytes */total)
      if (!queriedOnce && offset < stat.size) {
        queriedOnce = true;
        const qRes = await fetch(session.upload_uri, {
          method: 'PUT',
          headers: { 'Content-Range': `bytes */${stat.size}` },
        });
        assert.equal(qRes.status, 308, `Offset query expected 308, got ${qRes.status}`);
        const qm = (qRes.headers.get('range') || '').match(/bytes=0-(\d+)/i);
        resumedOffset = qm ? Number(qm[1]) + 1 : 0;
        assert.equal(resumedOffset, offset, 'GCS offset query mismatch after simulated drop');
      }
    }
  } finally {
    await fd.close();
  }

  const completeRes = await fetch(`${RAW_URL}/api/jobs/upload/direct/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ upload_id: session.upload_id }),
  });
  assert.equal(
    completeRes.status,
    201,
    `direct/complete failed (${completeRes.status}): ${await completeRes.clone().text()}`
  );
  const job = (await completeRes.json()) as { job_id: string };
  return { jobId: job.job_id, chunks, resumedOffset };
}

async function verifyRangeDownloadSha(jobId: string, filename: string, expectedSha: string): Promise<void> {
  const url = `${RAW_URL}/api/projects/${encodeURIComponent(jobId)}/artifacts/${encodeURIComponent(filename)}`;
  const head = await fetch(url, { method: 'HEAD' });
  assert.equal(head.status, 200, `HEAD artifact returned ${head.status}`);
  assert.equal(head.headers.get('accept-ranges'), 'bytes');
  const total = Number(head.headers.get('content-length'));
  assert.ok(total > 0);

  const badRange = await fetch(url, { headers: { Range: `bytes=${total}-${total + 10}` } });
  assert.equal(badRange.status, 416);

  const h = crypto.createHash('sha256');
  const part = 8 * 1024 * 1024;
  let off = 0;
  while (off < total) {
    const end = Math.min(total - 1, off + part - 1);
    const r = await fetch(url, { headers: { Range: `bytes=${off}-${end}` } });
    assert.equal(r.status, 206, `Range download expected 206, got ${r.status}`);
    h.update(Buffer.from(await r.arrayBuffer()));
    off = end + 1;
  }
  assert.equal(h.digest('hex'), expectedSha, 'Downloaded artifact SHA-256 mismatch');
}

async function main(): Promise<void> {
  console.log(`=== ReCode AI Post-Deployment Verification (${RAW_URL}, phase=${PHASE}) ===`);

  if (PHASE === 'verify') {
    assert.ok(SEED_JOB_ID, 'Pass --job-id=<id> for --phase=verify');
    const projRes = await fetch(`${RAW_URL}/api/projects/${encodeURIComponent(SEED_JOB_ID)}`);
    assert.equal(projRes.status, 200, `Persisted project ${SEED_JOB_ID} not found after restart`);
    const manifest = (await projRes.json()) as {
      filename: string;
      sha256: string;
      persistent: boolean;
      storage_driver: string;
    };
    assert.equal(manifest.storage_driver, 'gcs');
    assert.equal(manifest.persistent, true);
    const targetSha = SEED_SHA256 || manifest.sha256;
    await verifyRangeDownloadSha(SEED_JOB_ID, manifest.filename, targetSha);
    console.log(`PASS  Project ${SEED_JOB_ID} persisted across restart and SHA-256 verified`);

    const del = await fetch(`${RAW_URL}/api/projects/${encodeURIComponent(SEED_JOB_ID)}`, {
      method: 'DELETE',
    });
    assert.equal(del.status, 200);
    console.log(`PASS  Cleaned up seed project ${SEED_JOB_ID}`);
    return;
  }

  // 1. Liveness & Readiness probes + secret leak check
  const live = await fetch(`${RAW_URL}/api/health/live`);
  assert.equal(live.status, 200, `/api/health/live returned ${live.status}`);
  console.log('PASS  GET /api/health/live (200)');

  const readyUrl = SKIP_TOOLCHAINS
    ? `${RAW_URL}/api/health/ready`
    : `${RAW_URL}/api/health/ready?require_toolchains=true`;
  const readyRes = await fetch(readyUrl);
  const readyText = await readyRes.text();
  assert.equal(SECRET_LEAK_RE.test(readyText), false, 'Potential credential leak detected in /api/health/ready');
  assert.equal(readyRes.status, 200, `/api/health/ready returned ${readyRes.status}: ${readyText}`);
  const ready = JSON.parse(readyText) as {
    storage: { driver: string; persistent: boolean; healthy: boolean; direct_resumable_supported: boolean };
    missing_toolchains: string[];
  };
  assert.equal(ready.storage.driver, 'gcs', 'Expected GCS driver in production');
  assert.equal(ready.storage.persistent, true, 'Expected persistent=true');
  assert.equal(ready.storage.direct_resumable_supported, true, 'Expected direct resumable GCS enabled');
  console.log(
    `PASS  GET /api/health/ready (gcs persistent=true, missingToolchains=${ready.missing_toolchains.length})`
  );

  // 2. Active GCS round-trip probe
  const verifyRes = await fetch(`${RAW_URL}/api/storage/verify`, { method: 'POST' });
  const verifyBody = (await verifyRes.json()) as { ok: boolean; write_read_delete_ms: number; driver: string };
  assert.equal(verifyRes.status, 200, `POST /api/storage/verify failed: ${JSON.stringify(verifyBody)}`);
  assert.equal(verifyBody.ok, true);
  assert.equal(verifyBody.driver, 'gcs');
  console.log(`PASS  POST /api/storage/verify (gcs rtt=${verifyBody.write_read_delete_ms}ms)`);

  // 3. 2 GB boundary init + immediate abort (no 2 GB bytes written)
  const twoGb = 2 * 1024 * 1024 * 1024;
  const bOk = await fetch(`${RAW_URL}/api/jobs/upload/direct/init`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: RAW_URL },
    body: JSON.stringify({ filename: 'boundary_2gb.apk', file_size: twoGb, authorized: true }),
  });
  assert.equal(bOk.status, 200, `2 GB direct/init failed (${bOk.status}): ${await bOk.clone().text()}`);
  const bBody = (await bOk.json()) as { upload_id: string; upload_uri: string };
  await fetch(bBody.upload_uri, { method: 'DELETE' }).catch(() => {});
  await fetch(`${RAW_URL}/api/jobs/upload/${bBody.upload_id}`, { method: 'DELETE' }).catch(() => {});

  const bOver = await fetch(`${RAW_URL}/api/jobs/upload/direct/init`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename: 'over_2gb.apk', file_size: twoGb + 1, authorized: true }),
  });
  assert.equal(bOver.status, 413, `Expected 413 for 2 GB + 1 B, got ${bOver.status}`);
  console.log('PASS  2 GB direct resumable upload boundary (2,147,483,648 B accepted; +1 B -> 413)');

  // 4. Direct-to-GCS resumable upload with simulated disconnect + offset recovery + processing
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'recode-deploy-verify-'));
  let jobId = '';
  try {
    const zipPath = path.join(tmpDir, 'deploy_verify.zip');
    await buildTestZip(zipPath, LARGE_MB);
    const expectedSha = await sha256File(zipPath);

    const up = await uploadDirectToGcsWithResume(zipPath, 'deploy_verify.zip');
    jobId = up.jobId;
    const done = await waitForJob(jobId);
    assert.equal(done.stage, 'completed', `Job failed: ${done.error}`);
    assert.equal(done.sha256, expectedSha, 'Job SHA-256 mismatch');
    console.log(
      `PASS  Direct GCS upload (${LARGE_MB} MB, ${up.chunks} chunks, resumedOffset=${up.resumedOffset}) + analysis completed (job=${jobId})`
    );

    // 5. HTTP 206 Range download & optional V4 signed URL probe
    await verifyRangeDownloadSha(jobId, 'deploy_verify.zip', expectedSha);
    console.log('PASS  HTTP 206 Range artifact download SHA-256 verified');

    const signedRes = await fetch(
      `${RAW_URL}/api/projects/${encodeURIComponent(jobId)}/artifacts/deploy_verify.zip?signed=true`
    );
    if (signedRes.ok && (signedRes.headers.get('content-type') || '').includes('application/json')) {
      const sb = (await signedRes.json()) as { url?: string };
      console.log(sb.url ? 'PASS  V4 signed download URL generated' : 'INFO  Signed URL fell back to streaming');
    }

    // 6. Security & non-credential leak checks
    const unauth = await fetch(`${RAW_URL}/api/jobs/upload/direct/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: 'x.apk', file_size: 100, authorized: false }),
    });
    assert.equal(unauth.status, 403);
    const badId = await fetch(`${RAW_URL}/api/projects/..%2Fetc%2Fpasswd`);
    assert.equal(badId.status, 400);
    const notFound = await fetch(`${RAW_URL}/api/unknown-route-check`);
    assert.equal(notFound.status, 404);
    assert.ok((notFound.headers.get('content-type') || '').includes('application/json'));

    const settingsText = await (await fetch(`${RAW_URL}/api/settings`)).text();
    assert.equal(SECRET_LEAK_RE.test(settingsText), false, 'Potential credential leak in /api/settings');
    console.log('PASS  Security checks (403 unauth, 400 traversal, 404 JSON, zero secret leaks)');

    if (PHASE === 'seed') {
      console.log(`\nSEED COMPLETE. Restart your Cloud Run revision, then run:`);
      console.log(`  npm run verify:deploy -- --url=${RAW_URL} --phase=verify --job-id=${jobId} --sha256=${expectedSha}`);
      jobId = ''; // preserve for phase=verify
      return;
    }

    console.log('\nALL POST-DEPLOYMENT CHECKS PASSED.');
  } finally {
    if (jobId) {
      await fetch(`${RAW_URL}/api/projects/${encodeURIComponent(jobId)}`, { method: 'DELETE' }).catch(() => {});
    }
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error('\nFAIL:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
