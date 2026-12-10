import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Storage, type Bucket } from '@google-cloud/storage';
import { logger } from '../server/logger.ts';
import { normalizeStorageKey, STORAGE_LAYOUT } from './paths.ts';

export type StorageDriver = 'local' | 'gcs';

export const GCS_MAX_COMPOSE_SOURCES = 32;
export const DEFAULT_DISK_HEADROOM_BYTES = 256 * 1024 * 1024; // 256 MiB safety margin
const DELETE_BATCH_CONCURRENCY = 16;

export interface DiskSpaceCheckResult {
  ok: boolean;
  availableBytes: number;
  totalBytes: number;
  requiredBytes: number;
  headroomBytes: number;
  reason: string | null;
}

/**
 * Checks available disk space at `targetDir` using `fs.promises.statfs`.
 * Fails open (`availableBytes: -1`) only when `statfs` is unsupported by the host filesystem.
 */
export async function checkDiskSpace(
  targetDir: string,
  requiredBytes: number,
  headroomBytes: number = DEFAULT_DISK_HEADROOM_BYTES
): Promise<DiskSpaceCheckResult> {
  const safeRequired = Math.max(0, Math.floor(requiredBytes));
  const safeHeadroom = Math.max(0, Math.floor(headroomBytes));
  try {
    await fsp.mkdir(targetDir, { recursive: true });
    const stats = await fsp.statfs(targetDir);
    const blockSize = Number(stats.bsize);
    const availableBytes = Math.max(0, Math.floor(Number(stats.bavail) * blockSize));
    const totalBytes = Math.max(0, Math.floor(Number(stats.blocks) * blockSize));
    const needed = safeRequired + safeHeadroom;
    if (safeRequired > 0 && availableBytes < needed) {
      const availMb = Math.floor(availableBytes / (1024 * 1024));
      const neededMb = Math.ceil(needed / (1024 * 1024));
      return {
        ok: false,
        availableBytes,
        totalBytes,
        requiredBytes: safeRequired,
        headroomBytes: safeHeadroom,
        reason: `Insufficient storage space: ${availMb} MB available, need at least ${neededMb} MB (including ${Math.round(safeHeadroom / (1024 * 1024))} MB free headroom).`,
      };
    }
    return {
      ok: true,
      availableBytes,
      totalBytes,
      requiredBytes: safeRequired,
      headroomBytes: safeHeadroom,
      reason: null,
    };
  } catch {
    return {
      ok: true,
      availableBytes: -1,
      totalBytes: -1,
      requiredBytes: safeRequired,
      headroomBytes: safeHeadroom,
      reason: null,
    };
  }
}

export class StorageConfigurationError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(code: string, message: string, status = 503) {
    super(message);
    this.name = 'StorageConfigurationError';
    this.code = code;
    this.status = status;
  }
}

export interface StoredObjectInfo {
  key: string;
  size: number;
  updatedAt: number;
  contentType?: string;
}

export interface ResumableUploadInit {
  uploadUri: string;
  objectKey: string;
  contentType: string;
  expiresAt: string;
}

export interface StorageHealthResult {
  healthy: boolean;
  driver: StorageDriver;
  persistent: boolean;
  required: boolean;
  configured: boolean;
  fallbackActive: boolean;
  directResumableSupported: boolean;
  location: string;
  error: string | null;
  checkedAt: string;
}

export interface ObjectStorage {
  readonly driver: StorageDriver;
  readonly isPersistent: boolean;
  readonly supportsDirectResumable: boolean;
  readonly locationLabel: string;

  putBuffer(key: string, data: Buffer, contentType?: string): Promise<void>;
  putFile(key: string, localPath: string, contentType?: string): Promise<void>;
  linkOrPutFile(key: string, localPath: string, contentType?: string): Promise<void>;
  getBuffer(key: string): Promise<Buffer | null>;
  getMetadata(key: string): Promise<StoredObjectInfo | null>;
  createReadStream(key: string, opts?: { start?: number; end?: number }): Readable;
  createWriteStream(key: string, contentType?: string): Writable;
  downloadToFile(key: string, destPath: string): Promise<boolean>;
  compose(sourceKeys: string[], destKey: string, contentType?: string): Promise<number>;
  list(prefix: string): Promise<StoredObjectInfo[]>;
  delete(key: string): Promise<boolean>;
  deletePrefix(prefix: string): Promise<number>;
  createResumableUploadSession(
    key: string,
    contentType: string,
    origin?: string
  ): Promise<ResumableUploadInit>;
  getSignedDownloadUrl(
    key: string,
    downloadFilename: string,
    expiresInSec?: number
  ): Promise<string | null>;
  verifyHealth(): Promise<{ ok: boolean; error: string | null }>;
}

async function runInBatches<T>(
  items: T[],
  batchSize: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  for (let i = 0; i < items.length; i += batchSize) {
    const slice = items.slice(i, i + batchSize);
    await Promise.all(slice.map(worker));
  }
}

export class LocalObjectStorage implements ObjectStorage {
  public readonly driver: StorageDriver = 'local';
  public readonly isPersistent = false;
  public readonly supportsDirectResumable = false;
  public readonly locationLabel: string;
  public readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = path.resolve(rootDir);
    this.locationLabel = this.rootDir;
    fs.mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
    // Ensure canonical top-level folders exist
    for (const sub of Object.values(STORAGE_LAYOUT)) {
      fs.mkdirSync(path.join(this.rootDir, sub), { recursive: true, mode: 0o755 });
    }
  }

  public resolveKey(key: string): string {
    const norm = normalizeStorageKey(key);
    const resolved = path.resolve(this.rootDir, norm);
    if (resolved !== this.rootDir && !resolved.startsWith(this.rootDir + path.sep)) {
      throw new Error('Storage key escapes local root directory.');
    }
    return resolved;
  }

  async putBuffer(key: string, data: Buffer): Promise<void> {
    const target = this.resolveKey(key);
    await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o755 });
    const tmp = `${target}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      await fsp.writeFile(tmp, data, { mode: 0o644 });
      await fsp.rename(tmp, target);
    } catch (err) {
      await fsp.unlink(tmp).catch(() => {});
      throw err;
    }
  }

  async putFile(key: string, localPath: string): Promise<void> {
    const target = this.resolveKey(key);
    await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o755 });
    const tmp = `${target}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      await fsp.copyFile(localPath, tmp);
      await fsp.chmod(tmp, 0o644);
      await fsp.rename(tmp, target);
    } catch (err) {
      await fsp.unlink(tmp).catch(() => {});
      throw err;
    }
  }

  /**
   * Zero-duplication hardlink on the same filesystem (falls back to copyFile if EXDEV).
   */
  async linkOrPutFile(key: string, localPath: string): Promise<void> {
    const target = this.resolveKey(key);
    await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o755 });
    const tmp = `${target}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      await fsp.link(localPath, tmp);
      await fsp.rename(tmp, target);
    } catch {
      await fsp.unlink(tmp).catch(() => {});
      await this.putFile(key, localPath);
    }
  }

  async getBuffer(key: string): Promise<Buffer | null> {
    const target = this.resolveKey(key);
    try {
      const stat = await fsp.stat(target);
      if (!stat.isFile()) return null;
      return await fsp.readFile(target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async getMetadata(key: string): Promise<StoredObjectInfo | null> {
    const target = this.resolveKey(key);
    try {
      const stat = await fsp.stat(target);
      if (!stat.isFile()) return null;
      return {
        key: normalizeStorageKey(key),
        size: stat.size,
        updatedAt: stat.mtimeMs,
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  createReadStream(key: string, opts?: { start?: number; end?: number }): Readable {
    const target = this.resolveKey(key);
    return fs.createReadStream(target, opts);
  }

  createWriteStream(key: string): Writable {
    const target = this.resolveKey(key);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o755 });
    return fs.createWriteStream(target, { mode: 0o644 });
  }

  async downloadToFile(key: string, destPath: string): Promise<boolean> {
    const target = this.resolveKey(key);
    if (!fs.existsSync(target)) return false;
    await fsp.mkdir(path.dirname(destPath), { recursive: true, mode: 0o755 });
    await fsp.copyFile(target, destPath);
    await fsp.chmod(destPath, 0o644);
    return true;
  }

  async compose(sourceKeys: string[], destKey: string): Promise<number> {
    const target = this.resolveKey(destKey);
    await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o755 });
    const tmp = `${target}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const out = fs.createWriteStream(tmp, { mode: 0o644 });
    let totalBytes = 0;

    // Attach error listener BEFORE piping so disk-full/I/O errors never crash Node
    let writeErr: unknown = null;
    const onOutErr = (err: unknown) => {
      writeErr = err;
    };
    out.on('error', onOutErr);

    try {
      for (const srcKey of sourceKeys) {
        if (writeErr) throw writeErr;
        const srcPath = this.resolveKey(srcKey);
        const rs = fs.createReadStream(srcPath);
        rs.on('data', (chunk: string | Buffer) => {
          totalBytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
        });
        await pipeline(rs, out, { end: false });
      }
      await new Promise<void>((resolve, reject) => {
        if (writeErr) {
          reject(writeErr);
          return;
        }
        out.once('error', reject);
        out.end(resolve);
      });
      await fsp.rename(tmp, target);
      return totalBytes;
    } catch (err) {
      out.destroy();
      await fsp.unlink(tmp).catch(() => {});
      throw err;
    }
  }

  async list(prefix: string): Promise<StoredObjectInfo[]> {
    const normPrefix = prefix ? normalizeStorageKey(prefix) : '';
    const baseDir = normPrefix ? this.resolveKey(normPrefix) : this.rootDir;
    let searchDir: string;
    try {
      const st = await fsp.stat(baseDir);
      searchDir = st.isDirectory() ? baseDir : path.dirname(baseDir);
    } catch {
      searchDir = path.dirname(baseDir);
    }

    if (!fs.existsSync(searchDir)) return [];

    const results: StoredObjectInfo[] = [];
    const stack = [searchDir];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(cur, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        if (ent.isSymbolicLink()) continue;
        const full = path.join(cur, ent.name);
        if (ent.isDirectory()) {
          stack.push(full);
        } else if (ent.isFile()) {
          const rel = path.relative(this.rootDir, full).replace(/\\/g, '/');
          if (!normPrefix || rel.startsWith(normPrefix)) {
            try {
              const stat = await fsp.stat(full);
              results.push({ key: rel, size: stat.size, updatedAt: stat.mtimeMs });
            } catch {
              // File removed concurrently during sweep
            }
          }
        }
      }
    }
    return results;
  }

  async delete(key: string): Promise<boolean> {
    const target = this.resolveKey(key);
    try {
      await fsp.unlink(target);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
  }

  async deletePrefix(prefix: string): Promise<number> {
    const norm = normalizeStorageKey(prefix);
    const target = this.resolveKey(norm);
    try {
      const st = await fsp.stat(target);
      if (st.isDirectory()) {
        const count = (await this.list(norm)).length;
        await fsp.rm(target, { recursive: true, force: true });
        return Math.max(count, 1);
      }
    } catch {
      // Not a directory; list by prefix below
    }
    const items = await this.list(norm);
    await runInBatches(items, DELETE_BATCH_CONCURRENCY, async (item) => {
      await this.delete(item.key);
    });
    return items.length;
  }

  async createResumableUploadSession(): Promise<ResumableUploadInit> {
    throw new StorageConfigurationError(
      'DIRECT_UPLOAD_REQUIRES_GCS',
      'Direct resumable uploads (up to 2 GB) require Google Cloud Storage (set RECODE_STORAGE_DRIVER="gcs" and RECODE_GCS_BUCKET).',
      501
    );
  }

  async getSignedDownloadUrl(): Promise<string | null> {
    return null;
  }

  async verifyHealth(): Promise<{ ok: boolean; error: string | null }> {
    try {
      await fsp.access(this.rootDir, fs.constants.R_OK | fs.constants.W_OK);
      return { ok: true, error: null };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Local storage directory is not writable.',
      };
    }
  }
}

/**
 * Pure helper exported for unit testing hierarchical GCS compose batching (>32 objects).
 */
export async function hierarchicalCompose(
  sourceKeys: string[],
  destKey: string,
  combineBatch: (batch: string[], outKey: string) => Promise<void>,
  cleanupKey: (key: string) => Promise<void>,
  tempKeyFactory: (round: number, batchIdx: number) => string,
  maxPerCombine = GCS_MAX_COMPOSE_SOURCES
): Promise<void> {
  if (sourceKeys.length === 0) {
    throw new Error('Cannot compose an empty list of source objects.');
  }
  let current = [...sourceKeys];
  const tempKeys: string[] = [];
  let round = 0;

  try {
    while (current.length > maxPerCombine) {
      const next: string[] = [];
      let batchIdx = 0;
      for (let i = 0; i < current.length; i += maxPerCombine) {
        const slice = current.slice(i, i + maxPerCombine);
        if (slice.length === 1) {
          next.push(slice[0]);
        } else {
          const midKey = tempKeyFactory(round, batchIdx++);
          await combineBatch(slice, midKey);
          tempKeys.push(midKey);
          next.push(midKey);
        }
      }
      current = next;
      round++;
    }
    await combineBatch(current, destKey);
  } finally {
    await runInBatches(tempKeys, DELETE_BATCH_CONCURRENCY, async (tk) => {
      await cleanupKey(tk).catch(() => {});
    });
  }
}

export class GcsObjectStorage implements ObjectStorage {
  public readonly driver: StorageDriver = 'gcs';
  public readonly isPersistent = true;
  public readonly supportsDirectResumable = true;
  public readonly locationLabel: string;
  private readonly bucket: Bucket;
  private readonly prefix: string;

  constructor(bucketName: string, prefix: string, customBucket?: Bucket) {
    if (!customBucket && !bucketName.trim()) {
      throw new StorageConfigurationError(
        'GCS_BUCKET_MISSING',
        'RECODE_GCS_BUCKET is required when RECODE_STORAGE_DRIVER="gcs".'
      );
    }
    // Uses Google Application Default Credentials (no hardcoded keys or secrets)
    this.bucket = customBucket ?? new Storage().bucket(bucketName.trim());
    this.prefix = prefix.replace(/^\/+|\/+$/g, '');
    this.locationLabel = this.prefix
      ? `gs://${bucketName}/${this.prefix}`
      : `gs://${bucketName}`;
  }

  private fullKey(key: string): string {
    const norm = normalizeStorageKey(key);
    return this.prefix ? `${this.prefix}/${norm}` : norm;
  }

  private stripPrefix(gcsName: string): string {
    if (this.prefix && gcsName.startsWith(`${this.prefix}/`)) {
      return gcsName.slice(this.prefix.length + 1);
    }
    return gcsName;
  }

  async putBuffer(
    key: string,
    data: Buffer,
    contentType = 'application/octet-stream'
  ): Promise<void> {
    const file = this.bucket.file(this.fullKey(key));
    await file.save(data, {
      resumable: data.length >= 5 * 1024 * 1024,
      contentType,
      validation: 'crc32c',
    });
  }

  async putFile(
    key: string,
    localPath: string,
    contentType = 'application/octet-stream'
  ): Promise<void> {
    await this.bucket.upload(localPath, {
      destination: this.fullKey(key),
      contentType,
      resumable: true,
      validation: 'crc32c',
    });
  }

  async linkOrPutFile(
    key: string,
    localPath: string,
    contentType = 'application/octet-stream'
  ): Promise<void> {
    await this.putFile(key, localPath, contentType);
  }

  async getBuffer(key: string): Promise<Buffer | null> {
    const file = this.bucket.file(this.fullKey(key));
    try {
      const [data] = await file.download();
      return data;
    } catch (err) {
      if ((err as { code?: number }).code === 404) return null;
      throw err;
    }
  }

  async getMetadata(key: string): Promise<StoredObjectInfo | null> {
    const file = this.bucket.file(this.fullKey(key));
    try {
      const [meta] = await file.getMetadata();
      return {
        key: normalizeStorageKey(key),
        size: Number(meta.size || 0),
        updatedAt: meta.updated ? Date.parse(String(meta.updated)) : Date.now(),
        contentType: typeof meta.contentType === 'string' ? meta.contentType : undefined,
      };
    } catch (err) {
      if ((err as { code?: number }).code === 404) return null;
      throw err;
    }
  }

  createReadStream(key: string, opts?: { start?: number; end?: number }): Readable {
    return this.bucket.file(this.fullKey(key)).createReadStream(opts);
  }

  createWriteStream(key: string, contentType = 'application/octet-stream'): Writable {
    return this.bucket.file(this.fullKey(key)).createWriteStream({
      resumable: true,
      contentType,
      validation: 'crc32c',
    });
  }

  async downloadToFile(key: string, destPath: string): Promise<boolean> {
    const file = this.bucket.file(this.fullKey(key));
    await fsp.mkdir(path.dirname(destPath), { recursive: true, mode: 0o755 });
    try {
      await file.download({ destination: destPath });
      await fsp.chmod(destPath, 0o644);
      return true;
    } catch (err) {
      if ((err as { code?: number }).code === 404) return false;
      throw err;
    }
  }

  /**
   * Server-side GCS compose (hierarchical in groups of 32) — zero bytes pulled into container RAM.
   */
  async compose(
    sourceKeys: string[],
    destKey: string,
    contentType = 'application/octet-stream'
  ): Promise<number> {
    const runId = crypto.randomBytes(4).toString('hex');
    if (sourceKeys.length === 1) {
      await this.bucket.file(this.fullKey(sourceKeys[0])).copy(this.bucket.file(this.fullKey(destKey)));
    } else {
      await hierarchicalCompose(
        sourceKeys,
        destKey,
        async (batch, outKey) => {
          const sources = batch.map((k) => this.bucket.file(this.fullKey(k)));
          const dest = this.bucket.file(this.fullKey(outKey));
          await this.bucket.combine(sources, dest);
        },
        async (tmpKey) => {
          await this.delete(tmpKey);
        },
        (round, batchIdx) =>
          `${STORAGE_LAYOUT.tmp}/compose_${runId}_r${round}_b${batchIdx}.bin`
      );
    }
    await this.bucket
      .file(this.fullKey(destKey))
      .setMetadata({ contentType })
      .catch(() => {});
    const meta = await this.getMetadata(destKey);
    return meta?.size ?? 0;
  }

  async list(prefix: string): Promise<StoredObjectInfo[]> {
    const full = prefix ? this.fullKey(prefix) : this.prefix;
    const [files] = await this.bucket.getFiles({ prefix: full });
    return files.map((f) => ({
      key: this.stripPrefix(f.name),
      size: Number(f.metadata.size || 0),
      updatedAt: f.metadata.updated ? Date.parse(String(f.metadata.updated)) : Date.now(),
      contentType: typeof f.metadata.contentType === 'string' ? f.metadata.contentType : undefined,
    }));
  }

  async delete(key: string): Promise<boolean> {
    const file = this.bucket.file(this.fullKey(key));
    try {
      await file.delete({ ignoreNotFound: false });
      return true;
    } catch (err) {
      if ((err as { code?: number }).code === 404) return false;
      throw err;
    }
  }

  async deletePrefix(prefix: string): Promise<number> {
    const items = await this.list(prefix);
    await runInBatches(items, DELETE_BATCH_CONCURRENCY, async (item) => {
      await this.delete(item.key);
    });
    return items.length;
  }

  /**
   * Creates a GCS direct resumable upload session URI (supports files up to 5 TB natively;
   * caller enforces configurable maxUploadMb up to 2 GB).
   */
  async createResumableUploadSession(
    key: string,
    contentType = 'application/octet-stream',
    origin?: string
  ): Promise<ResumableUploadInit> {
    const norm = normalizeStorageKey(key);
    const file = this.bucket.file(this.fullKey(norm));
    try {
      const [uploadUri] = await file.createResumableUpload({
        origin: origin || undefined,
        metadata: {
          contentType,
        },
      });
      // GCS resumable upload session URIs remain valid for up to 7 days
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
      return {
        uploadUri,
        objectKey: norm,
        contentType,
        expiresAt,
      };
    } catch (err) {
      const classified = classifyGcsError(err, this.locationLabel);
      throw new StorageConfigurationError(classified.code, classified.message);
    }
  }

  async getSignedDownloadUrl(
    key: string,
    downloadFilename: string,
    expiresInSec = 900
  ): Promise<string | null> {
    try {
      const file = this.bucket.file(this.fullKey(key));
      const safeName = downloadFilename.replace(/[^a-zA-Z0-9._-]/g, '_');
      const [url] = await file.getSignedUrl({
        version: 'v4',
        action: 'read',
        expires: Date.now() + expiresInSec * 1000,
        responseDisposition: `attachment; filename="${safeName}"`,
      });
      return url;
    } catch (err) {
      logger.warn('storage.signed_url_unavailable', { error: err });
      return null;
    }
  }

  async verifyHealth(): Promise<{ ok: boolean; error: string | null }> {
    try {
      const [exists] = await this.bucket.exists();
      if (!exists) {
        return {
          ok: false,
          error: `GCS bucket "${this.locationLabel}" does not exist or is unreachable.`,
        };
      }
      return { ok: true, error: null };
    } catch (err) {
      return {
        ok: false,
        error: classifyGcsError(err, this.locationLabel).message,
      };
    }
  }
}

const GCS_BUCKET_NAME_RE = /^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/;

export function validateGcsBucketName(raw: string): { valid: boolean; normalized: string; error: string | null } {
  const normalized = raw.trim().replace(/^gs:\/\//i, '').replace(/\/+$/, '');
  if (!normalized) {
    return { valid: false, normalized: '', error: 'RECODE_GCS_BUCKET is empty.' };
  }
  if (normalized.includes('/') || !GCS_BUCKET_NAME_RE.test(normalized) || normalized.includes('..')) {
    return {
      valid: false,
      normalized,
      error: `Invalid GCS bucket name "${normalized}". Must be 3-222 lowercase letters, digits, hyphens, underscores, or dots without paths.`,
    };
  }
  return { valid: true, normalized, error: null };
}

export function classifyGcsError(
  err: unknown,
  locationLabel: string
): { code: string; message: string } {
  const e = err as { code?: number | string; status?: number; message?: string };
  const status = typeof e?.code === 'number' ? e.code : typeof e?.status === 'number' ? e.status : undefined;
  const rawMsg = typeof e?.message === 'string' ? e.message : String(err);

  if (status === 401 || /could not load the default credentials|unauthenticated|invalid_grant/i.test(rawMsg)) {
    return {
      code: 'GCS_ADC_UNAVAILABLE',
      message: `Google Cloud ADC credentials are missing or expired for ${locationLabel}. Attach a Cloud Run service account or configure GOOGLE_APPLICATION_CREDENTIALS.`,
    };
  }
  if (status === 403 || /permission .* denied|does not have storage\./i.test(rawMsg)) {
    return {
      code: 'GCS_PERMISSION_DENIED',
      message: `IAM permission denied accessing ${locationLabel} (HTTP 403). Grant the service account roles/storage.objectAdmin on the bucket.`,
    };
  }
  if (status === 404 || /no such bucket|not found/i.test(rawMsg)) {
    return {
      code: 'GCS_BUCKET_NOT_FOUND',
      message: `GCS bucket ${locationLabel} was not found (HTTP 404). Verify RECODE_GCS_BUCKET and bucket region/project.`,
    };
  }
  return {
    code: 'GCS_UNREACHABLE',
    message: `GCS request to ${locationLabel} failed: ${rawMsg.slice(0, 240)}`,
  };
}

export interface StorageRuntimeState {
  storage: ObjectStorage;
  requestedDriver: StorageDriver;
  requirePersistent: boolean;
  configured: boolean;
  fallbackActive: boolean;
  configError: string | null;
}

export function createConfiguredStorage(opts: {
  requestedDriver: string;
  gcsBucket: string;
  gcsPrefix: string;
  localRootDir: string;
  requirePersistent: boolean;
}): StorageRuntimeState {
  const normalizedReq: StorageDriver =
    opts.requestedDriver.trim().toLowerCase() === 'gcs' ? 'gcs' : 'local';
  const bucketCheck = validateGcsBucketName(opts.gcsBucket);
  const bucket = bucketCheck.normalized;
  const prefix = opts.gcsPrefix.trim().replace(/^\/+|\/+$/g, '');

  if (normalizedReq === 'gcs' && bucketCheck.valid) {
    const gcs = new GcsObjectStorage(bucket, prefix);
    logger.info('storage.initialized', {
      driver: 'gcs',
      persistent: true,
      bucket,
      prefix,
      requirePersistent: opts.requirePersistent,
    });
    return {
      storage: gcs,
      requestedDriver: 'gcs',
      requirePersistent: opts.requirePersistent,
      configured: true,
      fallbackActive: false,
      configError: null,
    };
  }

  const missingMsg =
    normalizedReq === 'gcs'
      ? bucket.length > 0
        ? bucketCheck.error || `Invalid RECODE_GCS_BUCKET "${bucket}".`
        : 'RECODE_STORAGE_DRIVER is set to "gcs" but RECODE_GCS_BUCKET is empty.'
      : 'RECODE_REQUIRE_PERSISTENT_STORAGE is enabled, but RECODE_STORAGE_DRIVER is not set to "gcs" with a valid RECODE_GCS_BUCKET.';

  // LocalObjectStorage is instantiated so read-only / health routes stay responsive,
  // but when requirePersistent is true, assertStorageReady() blocks writes with HTTP 503
  // instead of silently falling back to ephemeral storage!
  const local = new LocalObjectStorage(opts.localRootDir);

  if (opts.requirePersistent) {
    logger.error('storage.persistent_required_unconfigured', { reason: missingMsg });
    return {
      storage: local,
      requestedDriver: normalizedReq,
      requirePersistent: true,
      configured: false,
      fallbackActive: false,
      configError: `${missingMsg} Refusing silent fallback to ephemeral local storage.`,
    };
  }

  if (normalizedReq === 'gcs') {
    logger.warn('storage.config_fallback', { reason: missingMsg });
    return {
      storage: local,
      requestedDriver: 'gcs',
      requirePersistent: false,
      configured: false,
      fallbackActive: true,
      configError: `${missingMsg} Using ephemeral local storage (set RECODE_REQUIRE_PERSISTENT_STORAGE=true to block fallback).`,
    };
  }

  logger.info('storage.initialized', { driver: 'local', persistent: false });
  return {
    storage: local,
    requestedDriver: 'local',
    requirePersistent: false,
    configured: true,
    fallbackActive: false,
    configError: null,
  };
}
