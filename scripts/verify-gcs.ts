import 'dotenv/config';
import crypto from 'node:crypto';
import { Storage } from '@google-cloud/storage';
import { GcsObjectStorage } from '../storage/providers.ts';

async function probeMetadata(path: string): Promise<{ status: number; value: string }> {
  try {
    const res = await fetch(`http://metadata.google.internal/computeMetadata/v1/${path}`, {
      headers: { 'Metadata-Flavor': 'Google' },
      signal: AbortSignal.timeout(2000),
    });
    return { status: res.status, value: (await res.text()).trim() };
  } catch (err) {
    return { status: 0, value: err instanceof Error ? err.message : String(err) };
  }
}

async function main(): Promise<void> {
  const driver = (process.env.RECODE_STORAGE_DRIVER || 'local').trim().toLowerCase();
  const bucketName = (process.env.RECODE_GCS_BUCKET || '').trim();
  const prefix = (process.env.RECODE_GCS_PREFIX || 'recode-ai').trim().replace(/^\/+|\/+$/g, '');

  console.log('=== ReCode AI Google Cloud Storage (ADC) Verification ===');
  console.log(`RECODE_STORAGE_DRIVER : ${driver}`);
  console.log(`RECODE_GCS_BUCKET     : ${bucketName || '(unset)'}`);
  console.log(`RECODE_GCS_PREFIX     : ${prefix}`);
  console.log(`GOOGLE_APPLICATION_CREDENTIALS: ${process.env.GOOGLE_APPLICATION_CREDENTIALS ? '(set)' : '(unset - using metadata ADC)'}`);

  const proj = await probeMetadata('project/project-id');
  const sa = await probeMetadata('instance/service-accounts/default/email');
  console.log(`Metadata Server ADC   : ${proj.status === 200 ? `available (project=${proj.value}, sa=${sa.value})` : `unavailable (${proj.value})`}`);

  if (!bucketName) {
    console.error('\nFAIL: RECODE_GCS_BUCKET is not set. Cannot verify live bucket read/write.');
    if (proj.status === 200) {
      try {
        const storage = new Storage({ projectId: proj.value });
        const [buckets] = await storage.getBuckets({ maxResults: 5 });
        console.log(`Accessible buckets in ${proj.value}: ${buckets.map((b) => b.name).join(', ') || '(none)'}`);
      } catch (err) {
        const e = err as { code?: number; message?: string };
        console.error(`Bucket discovery check: HTTP ${e.code ?? 'unknown'} - ${e.message ?? String(err)}`);
      }
    }
    process.exit(2);
  }

  const gcs = new GcsObjectStorage(bucketName, prefix);
  const probeKey = `tmp/healthcheck/verify_${crypto.randomBytes(6).toString('hex')}.bin`;
  const payload = crypto.randomBytes(1024);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');

  try {
    const health = await gcs.verifyHealth();
    if (!health.ok) {
      throw new Error(`Bucket health probe failed: ${health.error}`);
    }
    console.log(`PASS  Bucket reachable (${gcs.locationLabel})`);

    await gcs.putBuffer(probeKey, payload, 'application/octet-stream');
    const meta = await gcs.getMetadata(probeKey);
    if (!meta || meta.size !== payload.length) {
      throw new Error(`Metadata size mismatch (got ${meta?.size}, expected ${payload.length})`);
    }
    const downloaded = await gcs.getBuffer(probeKey);
    const actualSha = downloaded
      ? crypto.createHash('sha256').update(downloaded).digest('hex')
      : null;
    if (actualSha !== expectedSha) {
      throw new Error(`SHA-256 mismatch (got ${actualSha}, expected ${expectedSha})`);
    }
    console.log('PASS  putBuffer / getMetadata / getBuffer SHA-256 verified');

    const resumableKey = `tmp/healthcheck/resumable_${crypto.randomBytes(6).toString('hex')}.bin`;
    const session = await gcs.createResumableUploadSession(resumableKey, 'application/octet-stream');
    console.log(`PASS  createResumableUploadSession URI created (${session.uploadUri.slice(0, 64)}...)`);
    // Abort unused resumable session cleanly
    await fetch(session.uploadUri, { method: 'DELETE' }).catch(() => {});

    const signed = await gcs.getSignedDownloadUrl(probeKey, 'verify.bin', 300);
    console.log(
      signed
        ? 'PASS  V4 signed download URL generated'
        : 'WARN  V4 signed URL unavailable (grant roles/iam.serviceAccountTokenCreator if needed; streamed downloads still work)'
    );

    const removed = await gcs.delete(probeKey);
    if (!removed) throw new Error('Failed to delete probe object');
    console.log('PASS  Probe object cleaned up');
    console.log('\nALL GCS ADC CHECKS PASSED.');
  } catch (err) {
    await gcs.delete(probeKey).catch(() => {});
    const e = err as { code?: number; message?: string };
    console.error(`\nFAIL: GCS verification error (code=${e.code ?? 'unknown'}): ${e.message ?? String(err)}`);
    process.exit(1);
  }
}

main();
