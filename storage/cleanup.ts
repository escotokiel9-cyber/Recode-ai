import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { logger } from '../server/logger.ts';
import { fingerprintIndexKey, STORAGE_LAYOUT } from './paths.ts';
import type { ObjectStorage } from './providers.ts';

export interface CleanupOptions {
  store: ObjectStorage;
  stagingDir: string;
  multerDir: string;
  sessionTtlMs?: number;
  tempTtlMs?: number;
  activeUploadIds?: Set<string>;
}

export interface CleanupReport {
  expiredUploadSessions: number;
  orphanDirectUploads: number;
  orphanStagingFiles: number;
  orphanMulterFiles: number;
  orphanComposeTempObjects: number;
  freedBytes: number;
  ranAt: string;
}

const DEFAULT_SESSION_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const DEFAULT_TEMP_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours

async function cleanLocalDir(
  dir: string,
  cutoffMs: number
): Promise<{ count: number; bytes: number }> {
  if (!fs.existsSync(dir)) return { count: 0, bytes: 0 };
  let count = 0;
  let bytes = 0;
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    try {
      const stat = await fsp.lstat(full);
      if (stat.mtimeMs >= cutoffMs) continue;
      if (stat.isFile() || stat.isSymbolicLink()) {
        bytes += stat.size;
        await fsp.unlink(full);
        count++;
      } else if (stat.isDirectory()) {
        await fsp.rm(full, { recursive: true, force: true });
        count++;
      }
    } catch {
      // Skip files concurrently removed or locked
    }
  }
  return { count, bytes };
}

/**
 * Safely sweeps abandoned upload sessions, orphan direct-upload objects,
 * stale local staging/multer scratch files, and orphan GCS compose temp objects.
 * Never removes active upload sessions or files newer than their TTL.
 */
export async function runSafeStorageCleanup(opts: CleanupOptions): Promise<CleanupReport> {
  const now = Date.now();
  const sessionCutoff = now - (opts.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS);
  const tempCutoff = now - (opts.tempTtlMs ?? DEFAULT_TEMP_TTL_MS);
  const activeIds = opts.activeUploadIds ?? new Set<string>();

  let expiredUploadSessions = 0;
  let orphanDirectUploads = 0;
  let orphanComposeTempObjects = 0;
  let freedBytes = 0;

  // 1. Clean expired chunked upload sessions
  const sessionObjs = await opts.store.list(`${STORAGE_LAYOUT.uploads}/sessions/`);
  const bySession = new Map<string, { metaObj?: typeof sessionObjs[number]; totalSize: number; newestAt: number }>();
  for (const obj of sessionObjs) {
    const m = obj.key.match(/^uploads\/sessions\/([a-zA-Z0-9_-]+)\//);
    if (!m) continue;
    const uid = m[1];
    const entry = bySession.get(uid) ?? { totalSize: 0, newestAt: 0 };
    entry.totalSize += obj.size;
    if (obj.updatedAt > entry.newestAt) entry.newestAt = obj.updatedAt;
    if (obj.key.endsWith('/meta.json')) entry.metaObj = obj;
    bySession.set(uid, entry);
  }

  for (const [uid, info] of bySession.entries()) {
    if (activeIds.has(uid)) continue;
    if (info.newestAt >= sessionCutoff) continue;

    let shouldDelete = true;
    let fingerprint = '';
    if (info.metaObj) {
      try {
        const raw = await opts.store.getBuffer(info.metaObj.key);
        if (raw) {
          const parsed = JSON.parse(raw.toString('utf8')) as {
            updated_at?: number;
            fingerprint?: string;
          };
          if (typeof parsed.updated_at === 'number' && parsed.updated_at >= sessionCutoff) {
            shouldDelete = false;
          }
          fingerprint = parsed.fingerprint || '';
        }
      } catch {
        // Corrupt meta older than TTL -> safe to delete
      }
    }

    if (shouldDelete) {
      if (fingerprint) {
        await opts.store.delete(fingerprintIndexKey(fingerprint)).catch(() => {});
      }
      await opts.store.deletePrefix(`${STORAGE_LAYOUT.uploads}/sessions/${uid}`);
      expiredUploadSessions++;
      freedBytes += info.totalSize;
    }
  }

  // 2. Clean orphan direct-upload objects older than session TTL
  const directObjs = await opts.store.list(`${STORAGE_LAYOUT.uploads}/direct/`);
  for (const obj of directObjs) {
    const m = obj.key.match(/^uploads\/direct\/([a-zA-Z0-9_-]+)\//);
    if (m && activeIds.has(m[1])) continue;
    if (obj.updatedAt < sessionCutoff) {
      if (await opts.store.delete(obj.key).catch(() => false)) {
        orphanDirectUploads++;
        freedBytes += obj.size;
      }
    }
  }

  // 3. Clean orphan compose temp objects inside storage tmp/
  const tmpObjs = await opts.store.list(`${STORAGE_LAYOUT.tmp}/`);
  for (const obj of tmpObjs) {
    if (obj.updatedAt < tempCutoff) {
      if (await opts.store.delete(obj.key).catch(() => false)) {
        orphanComposeTempObjects++;
        freedBytes += obj.size;
      }
    }
  }

  // 4. Clean stale local staging & legacy multer files
  const stagingRes = await cleanLocalDir(opts.stagingDir, tempCutoff);
  const multerRes = await cleanLocalDir(opts.multerDir, tempCutoff);
  freedBytes += stagingRes.bytes + multerRes.bytes;

  const report: CleanupReport = {
    expiredUploadSessions,
    orphanDirectUploads,
    orphanStagingFiles: stagingRes.count,
    orphanMulterFiles: multerRes.count,
    orphanComposeTempObjects,
    freedBytes,
    ranAt: new Date(now).toISOString(),
  };

  if (
    expiredUploadSessions > 0 ||
    orphanDirectUploads > 0 ||
    stagingRes.count > 0 ||
    multerRes.count > 0 ||
    orphanComposeTempObjects > 0
  ) {
    logger.info('storage.cleanup_completed', { ...report });
  }

  return report;
}
