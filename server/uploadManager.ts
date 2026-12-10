import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { config } from './config.ts';
import { logger } from './logger.ts';
import { sanitizeFilename } from './security.ts';
import {
  assertStorageWriteAllowed,
  checkDiskSpace,
  fingerprintIndexKey,
  objectStorage,
  runSafeStorageCleanup,
  StorageConfigurationError,
  uploadKeys,
  type CleanupReport,
  type ObjectStorage,
} from '../storage/index.ts';

export const DEFAULT_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MB (well below Cloud Run's 32 MB limit)
export const MAX_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MB hard ceiling per chunk
const SESSION_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const STALE_STAGED_MS = 2 * 60 * 60 * 1000; // 2 hours
const UPLOAD_ID_RE = /^[a-f0-9]{24}$/;

export class UploadError extends Error {
  public readonly status: number;
  public readonly details?: Record<string, unknown>;

  constructor(status: number, message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export interface UploadSessionMeta {
  upload_id: string;
  fingerprint: string;
  filename: string;
  file_size: number;
  chunk_size: number;
  total_chunks: number;
  authorized: boolean;
  created_at: number;
  updated_at: number;
}

export interface UploadSessionStatus {
  upload_id: string;
  filename: string;
  file_size: number;
  chunk_size: number;
  total_chunks: number;
  received_chunks: number[];
  uploaded_bytes: number;
  resumed: boolean;
  storage_driver: 'local' | 'gcs';
}

export interface DirectUploadSessionMeta {
  upload_id: string;
  mode: 'direct_gcs';
  object_key: string;
  filename: string;
  file_size: number;
  content_type: string;
  authorized: boolean;
  created_at: number;
  updated_at: number;
}

export interface DirectUploadInitResponse {
  upload_id: string;
  mode: 'direct_gcs';
  upload_uri: string;
  object_key: string;
  filename: string;
  file_size: number;
  content_type: string;
  expires_at: string;
  storage_driver: 'gcs';
}

function fingerprintKey(fingerprint: string): string {
  return fingerprintIndexKey(fingerprint);
}

class UploadManager {
  private readonly store: ObjectStorage;
  private readonly stagingDir: string;
  private lastCleanupAt = 0;

  constructor(store: ObjectStorage) {
    this.store = store;
    this.stagingDir = path.join(config.uploadDir, 'staging');
    fs.mkdirSync(this.stagingDir, { recursive: true, mode: 0o700 });
    this.cleanupStaleStagingFiles();
  }

  public isValidUploadId(uploadId: string): boolean {
    return UPLOAD_ID_RE.test(uploadId);
  }

  private assertUploadId(uploadId: string): void {
    if (!this.isValidUploadId(uploadId)) {
      throw new UploadError(400, 'Invalid upload session identifier.');
    }
  }

  private sessionPrefix(uploadId: string): string {
    this.assertUploadId(uploadId);
    return uploadKeys(uploadId).sessionRoot;
  }

  private metaKey(uploadId: string): string {
    this.assertUploadId(uploadId);
    return uploadKeys(uploadId).meta;
  }

  private chunkKey(uploadId: string, chunkIndex: number): string {
    this.assertUploadId(uploadId);
    return uploadKeys(uploadId).chunk(chunkIndex);
  }

  private expectedChunkLength(meta: UploadSessionMeta, chunkIndex: number): number {
    if (meta.file_size === 0) return 0;
    if (chunkIndex < meta.total_chunks - 1) return meta.chunk_size;
    const rem = meta.file_size % meta.chunk_size;
    return rem === 0 ? meta.chunk_size : rem;
  }

  private async readMeta(uploadId: string): Promise<UploadSessionMeta> {
    this.assertUploadId(uploadId);
    const buf = await this.store.getBuffer(this.metaKey(uploadId));
    if (!buf) {
      throw new UploadError(404, 'Upload session not found or expired.');
    }
    try {
      return JSON.parse(buf.toString('utf8')) as UploadSessionMeta;
    } catch {
      throw new UploadError(500, 'Upload session metadata is unreadable.');
    }
  }

  private async writeMeta(meta: UploadSessionMeta): Promise<void> {
    await this.store.putBuffer(
      this.metaKey(meta.upload_id),
      Buffer.from(JSON.stringify(meta), 'utf8'),
      'application/json'
    );
  }

  private async writeFingerprintIndex(meta: UploadSessionMeta): Promise<void> {
    if (!meta.fingerprint) return;
    await this.store.putBuffer(
      fingerprintKey(meta.fingerprint),
      Buffer.from(
        JSON.stringify({
          upload_id: meta.upload_id,
          file_size: meta.file_size,
          chunk_size: meta.chunk_size,
          updated_at: meta.updated_at,
        }),
        'utf8'
      ),
      'application/json'
    );
  }

  private async deleteFingerprintIndex(fingerprint: string): Promise<void> {
    if (!fingerprint) return;
    try {
      await this.store.delete(fingerprintKey(fingerprint));
    } catch {
      // ignore non-fatal index cleanup
    }
  }

  private async listVerifiedChunks(meta: UploadSessionMeta): Promise<{
    received: number[];
    uploadedBytes: number;
  }> {
    const objects = await this.store.list(`${this.sessionPrefix(meta.upload_id)}/chunk_`);
    const sizeByIndex = new Map<number, number>();
    for (const obj of objects) {
      const m = obj.key.match(/\/chunk_(\d+)\.bin$/);
      if (m) {
        sizeByIndex.set(Number(m[1]), obj.size);
      }
    }

    const received: number[] = [];
    let uploadedBytes = 0;
    for (let i = 0; i < meta.total_chunks; i++) {
      const actual = sizeByIndex.get(i);
      if (actual === undefined) continue;
      const expected = this.expectedChunkLength(meta, i);
      if (actual === expected) {
        received.push(i);
        uploadedBytes += actual;
      } else {
        await this.store.delete(this.chunkKey(meta.upload_id, i)).catch(() => {});
      }
    }
    return { received, uploadedBytes };
  }

  private async findResumableByFingerprint(
    fingerprint: string,
    fileSize: number,
    chunkSize: number
  ): Promise<UploadSessionMeta | null> {
    if (!fingerprint) return null;
    const raw = await this.store.getBuffer(fingerprintKey(fingerprint));
    if (!raw) return null;
    try {
      const idx = JSON.parse(raw.toString('utf8')) as {
        upload_id?: string;
        file_size?: number;
        chunk_size?: number;
      };
      if (
        !idx.upload_id ||
        !this.isValidUploadId(idx.upload_id) ||
        idx.file_size !== fileSize ||
        idx.chunk_size !== chunkSize
      ) {
        return null;
      }
      const meta = await this.readMeta(idx.upload_id);
      if (meta.file_size === fileSize && meta.chunk_size === chunkSize) {
        return meta;
      }
      return null;
    } catch {
      return null;
    }
  }

  public cleanupStaleStagingFiles(): number {
    if (!fs.existsSync(this.stagingDir)) return 0;
    const cutoff = Date.now() - STALE_STAGED_MS;
    let removed = 0;
    for (const ent of fs.readdirSync(this.stagingDir, { withFileTypes: true })) {
      const full = path.join(this.stagingDir, ent.name);
      try {
        const stat = fs.statSync(full);
        if (stat.mtimeMs < cutoff) {
          fs.rmSync(full, { recursive: true, force: true });
          removed++;
        }
      } catch {
        // ignore
      }
    }
    return removed;
  }

  public async cleanupExpiredSessions(force = false): Promise<number> {
    const now = Date.now();
    if (!force && now - this.lastCleanupAt < 10 * 60 * 1000) return 0;
    this.lastCleanupAt = now;
    try {
      const report = await this.runSafeCleanup();
      return report.expiredUploadSessions + report.orphanDirectUploads;
    } catch (err) {
      logger.warn('upload.cleanup_error', { error: err });
      return 0;
    }
  }

  public async runSafeCleanup(activeUploadIds?: Set<string>): Promise<CleanupReport> {
    return runSafeStorageCleanup({
      store: this.store,
      stagingDir: this.stagingDir,
      multerDir: path.join(config.uploadDir, 'multer'),
      sessionTtlMs: SESSION_TTL_MS,
      tempTtlMs: STALE_STAGED_MS,
      activeUploadIds,
    });
  }

  public async initSession(input: {
    filename: string;
    fileSize: number;
    chunkSize?: number;
    authorized: boolean;
    fingerprint?: string;
    resumeUploadId?: string;
  }): Promise<UploadSessionStatus> {
    assertStorageWriteAllowed();
    void this.cleanupExpiredSessions(false);

    if (!input.authorized) {
      throw new UploadError(
        403,
        'Authorization attestation is required. Only upload files you own or have permission to inspect.'
      );
    }

    if (
      typeof input.fileSize !== 'number' ||
      !Number.isFinite(input.fileSize) ||
      !Number.isInteger(input.fileSize) ||
      input.fileSize < 0
    ) {
      throw new UploadError(400, 'Invalid file size.');
    }

    const maxBytes = config.maxUploadMb * 1024 * 1024;
    if (input.fileSize > maxBytes) {
      throw new UploadError(
        413,
        `File "${sanitizeFilename(input.filename)}" exceeds the configured maximum upload limit of ${config.maxUploadMb} MB.`
      );
    }

    if (this.store.driver === 'local' && input.fileSize > 0) {
      const space = await checkDiskSpace(config.uploadDir, input.fileSize);
      if (!space.ok) {
        throw new UploadError(507, space.reason || 'Insufficient local storage space for upload.', {
          available_bytes: space.availableBytes,
          required_bytes: space.requiredBytes,
          headroom_bytes: space.headroomBytes,
        });
      }
    }

    const requestedChunk =
      typeof input.chunkSize === 'number' && Number.isInteger(input.chunkSize)
        ? input.chunkSize
        : DEFAULT_CHUNK_BYTES;
    const chunkSize = Math.min(MAX_CHUNK_BYTES, Math.max(64 * 1024, requestedChunk));
    const safeName = sanitizeFilename(input.filename);
    const fingerprint = (input.fingerprint || '').slice(0, 256);

    // 1. Explicit resume by upload_id (works across server instances when backed by GCS)
    if (input.resumeUploadId && this.isValidUploadId(input.resumeUploadId)) {
      try {
        const existing = await this.readMeta(input.resumeUploadId);
        if (existing.file_size === input.fileSize && existing.chunk_size === chunkSize) {
          existing.updated_at = Date.now();
          await this.writeMeta(existing);
          const { received, uploadedBytes } = await this.listVerifiedChunks(existing);
          logger.info('upload.session_resumed', {
            uploadId: existing.upload_id,
            via: 'upload_id',
            receivedChunks: received.length,
            totalChunks: existing.total_chunks,
            driver: this.store.driver,
          });
          return {
            upload_id: existing.upload_id,
            filename: existing.filename,
            file_size: existing.file_size,
            chunk_size: existing.chunk_size,
            total_chunks: existing.total_chunks,
            received_chunks: received,
            uploaded_bytes: uploadedBytes,
            resumed: received.length > 0,
            storage_driver: this.store.driver,
          };
        }
      } catch {
        // Fall through to fingerprint or fresh session
      }
    }

    // 2. Resume by deterministic client fingerprint (multi-instance O(1) lookup)
    if (fingerprint) {
      const existing = await this.findResumableByFingerprint(fingerprint, input.fileSize, chunkSize);
      if (existing) {
        existing.updated_at = Date.now();
        await this.writeMeta(existing);
        const { received, uploadedBytes } = await this.listVerifiedChunks(existing);
        logger.info('upload.session_resumed', {
          uploadId: existing.upload_id,
          via: 'fingerprint',
          receivedChunks: received.length,
          totalChunks: existing.total_chunks,
          driver: this.store.driver,
        });
        return {
          upload_id: existing.upload_id,
          filename: existing.filename,
          file_size: existing.file_size,
          chunk_size: existing.chunk_size,
          total_chunks: existing.total_chunks,
          received_chunks: received,
          uploaded_bytes: uploadedBytes,
          resumed: received.length > 0,
          storage_driver: this.store.driver,
        };
      }
    }

    // 3. Create new upload session
    const uploadId = crypto.randomBytes(12).toString('hex');
    const totalChunks = input.fileSize === 0 ? 0 : Math.ceil(input.fileSize / chunkSize);
    const now = Date.now();
    const meta: UploadSessionMeta = {
      upload_id: uploadId,
      fingerprint,
      filename: safeName,
      file_size: input.fileSize,
      chunk_size: chunkSize,
      total_chunks: totalChunks,
      authorized: true,
      created_at: now,
      updated_at: now,
    };

    await this.writeMeta(meta);
    await this.writeFingerprintIndex(meta);

    logger.info('upload.session_created', {
      uploadId,
      filename: safeName,
      fileSize: input.fileSize,
      totalChunks,
      driver: this.store.driver,
    });

    return {
      upload_id: uploadId,
      filename: safeName,
      file_size: input.fileSize,
      chunk_size: chunkSize,
      total_chunks: totalChunks,
      received_chunks: [],
      uploaded_bytes: 0,
      resumed: false,
      storage_driver: this.store.driver,
    };
  }

  public async getStatus(uploadId: string): Promise<UploadSessionStatus> {
    const meta = await this.readMeta(uploadId);
    const { received, uploadedBytes } = await this.listVerifiedChunks(meta);
    return {
      upload_id: meta.upload_id,
      filename: meta.filename,
      file_size: meta.file_size,
      chunk_size: meta.chunk_size,
      total_chunks: meta.total_chunks,
      received_chunks: received,
      uploaded_bytes: uploadedBytes,
      resumed: received.length > 0,
      storage_driver: this.store.driver,
    };
  }

  public async saveChunk(
    uploadId: string,
    chunkIndex: number,
    data: Buffer
  ): Promise<{
    upload_id: string;
    chunk_index: number;
    received_bytes: number;
    total_chunks: number;
  }> {
    assertStorageWriteAllowed();
    const meta = await this.readMeta(uploadId);
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= meta.total_chunks) {
      throw new UploadError(
        400,
        `Chunk index ${chunkIndex} is out of range (expected 0..${Math.max(0, meta.total_chunks - 1)}).`
      );
    }

    const expectedLen = this.expectedChunkLength(meta, chunkIndex);
    if (data.length !== expectedLen) {
      throw new UploadError(
        400,
        `Chunk ${chunkIndex} size mismatch: received ${data.length} bytes, expected ${expectedLen} bytes.`
      );
    }

    await this.store.putBuffer(
      this.chunkKey(uploadId, chunkIndex),
      data,
      'application/octet-stream'
    );

    meta.updated_at = Date.now();
    await this.writeMeta(meta);

    return {
      upload_id: uploadId,
      chunk_index: chunkIndex,
      received_bytes: data.length,
      total_chunks: meta.total_chunks,
    };
  }

  public async assembleSession(
    uploadId: string
  ): Promise<{ filePath: string; filename: string; authorized: boolean }> {
    assertStorageWriteAllowed();
    const meta = await this.readMeta(uploadId);
    const maxBytes = config.maxUploadMb * 1024 * 1024;
    if (meta.file_size > maxBytes) {
      throw new UploadError(
        413,
        `File exceeds the configured maximum upload limit of ${config.maxUploadMb} MB.`
      );
    }

    const { received } = await this.listVerifiedChunks(meta);
    if (received.length !== meta.total_chunks) {
      const receivedSet = new Set(received);
      const missing: number[] = [];
      for (let i = 0; i < meta.total_chunks; i++) {
        if (!receivedSet.has(i)) missing.push(i);
      }
      throw new UploadError(
        400,
        `Upload incomplete: ${missing.length} chunk(s) missing. Please resume the upload.`,
        { missing_chunks: missing.slice(0, 50) }
      );
    }

    fs.mkdirSync(this.stagingDir, { recursive: true, mode: 0o700 });
    if (meta.file_size > 0) {
      const space = await checkDiskSpace(this.stagingDir, meta.file_size);
      if (!space.ok) {
        throw new UploadError(507, space.reason || 'Insufficient local storage space to assemble upload.', {
          available_bytes: space.availableBytes,
          required_bytes: space.requiredBytes,
          headroom_bytes: space.headroomBytes,
        });
      }
    }
    const assembledPath = path.join(this.stagingDir, `assembled_${uploadId}.bin`);

    // On GCS, prefer server-side hierarchical compose() so chunks are not pulled serially
    // just to concatenate, then stream the composed object to staging.
    if (this.store.driver === 'gcs' && meta.total_chunks > 0) {
      const sourceKeys = Array.from({ length: meta.total_chunks }, (_, i) =>
        this.chunkKey(uploadId, i)
      );
      const composedKey = uploadKeys(uploadId).directObject(meta.filename);
      const composedSize = await this.store.compose(
        sourceKeys,
        composedKey,
        'application/octet-stream'
      );
      if (composedSize !== meta.file_size) {
        await this.store.delete(composedKey).catch(() => {});
        throw new UploadError(
          400,
          `Assembled GCS object size mismatch (${composedSize} bytes vs expected ${meta.file_size} bytes).`
        );
      }
      const downloaded = await this.store.downloadToFile(composedKey, assembledPath);
      await this.store.delete(composedKey).catch(() => {});
      if (!downloaded) {
        throw new UploadError(500, 'Composed GCS upload object could not be retrieved.');
      }
    } else {
      const outStream = fs.createWriteStream(assembledPath, { mode: 0o644 });
      let writtenBytes = 0;
      let streamWriteErr: unknown = null;
      // Attach error listener BEFORE piping so ENOSPC / I/O errors never crash Node
      outStream.on('error', (err) => {
        streamWriteErr = err;
      });

      try {
        for (let i = 0; i < meta.total_chunks; i++) {
          if (streamWriteErr) throw streamWriteErr;
          const rs = this.store.createReadStream(this.chunkKey(uploadId, i));
          rs.on('data', (chunk: Buffer) => {
            writtenBytes += chunk.length;
          });
          await pipeline(rs, outStream, { end: false });
        }

        await new Promise<void>((resolve, reject) => {
          if (streamWriteErr) {
            reject(streamWriteErr);
            return;
          }
          outStream.once('error', reject);
          outStream.end(resolve);
        });

        if (writtenBytes !== meta.file_size) {
          throw new UploadError(
            400,
            `Assembled file size mismatch (${writtenBytes} bytes vs expected ${meta.file_size} bytes).`
          );
        }
      } catch (err) {
        outStream.destroy();
        try {
          if (fs.existsSync(assembledPath)) fs.unlinkSync(assembledPath);
        } catch {
          // ignore
        }
        throw err;
      }
    }

    await this.deleteFingerprintIndex(meta.fingerprint);
    await this.store.deletePrefix(this.sessionPrefix(uploadId));

    logger.info('upload.session_assembled', {
      uploadId,
      filename: meta.filename,
      fileSize: meta.file_size,
      driver: this.store.driver,
    });

    return {
      filePath: assembledPath,
      filename: meta.filename,
      authorized: meta.authorized,
    };
  }

  /**
   * Initializes a direct-to-GCS resumable upload session (supports configurable uploads up to 2 GB
   * without routing file bytes through Cloud Run HTTP request limits or container RAM).
   * Refuses silent fallback to local ephemeral storage when GCS is not active.
   */
  public async initDirectResumableUpload(input: {
    filename: string;
    fileSize: number;
    contentType?: string;
    authorized: boolean;
    origin?: string;
  }): Promise<DirectUploadInitResponse> {
    assertStorageWriteAllowed();
    if (!this.store.supportsDirectResumable || this.store.driver !== 'gcs') {
      throw new StorageConfigurationError(
        'DIRECT_UPLOAD_REQUIRES_GCS',
        'Direct resumable uploads require Google Cloud Storage (RECODE_STORAGE_DRIVER="gcs" and RECODE_GCS_BUCKET).',
        501
      );
    }
    if (!input.authorized) {
      throw new UploadError(
        403,
        'Authorization attestation is required. Only upload files you own or have permission to inspect.'
      );
    }
    if (
      typeof input.fileSize !== 'number' ||
      !Number.isFinite(input.fileSize) ||
      !Number.isInteger(input.fileSize) ||
      input.fileSize < 0
    ) {
      throw new UploadError(400, 'Invalid file size.');
    }

    const maxBytes = config.maxUploadMb * 1024 * 1024;
    if (input.fileSize > maxBytes) {
      throw new UploadError(
        413,
        `File "${sanitizeFilename(input.filename)}" exceeds the configured maximum upload limit of ${config.maxUploadMb} MB.`
      );
    }

    const uploadId = crypto.randomBytes(12).toString('hex');
    const safeName = sanitizeFilename(input.filename);
    const contentType =
      typeof input.contentType === 'string' && input.contentType.trim()
        ? input.contentType.trim().slice(0, 120)
        : 'application/octet-stream';
    const objectKey = uploadKeys(uploadId).directObject(safeName);

    const session = await this.store.createResumableUploadSession(
      objectKey,
      contentType,
      input.origin
    );
    const now = Date.now();
    const meta: DirectUploadSessionMeta = {
      upload_id: uploadId,
      mode: 'direct_gcs',
      object_key: objectKey,
      filename: safeName,
      file_size: input.fileSize,
      content_type: contentType,
      authorized: true,
      created_at: now,
      updated_at: now,
    };
    await this.store.putBuffer(
      this.metaKey(uploadId),
      Buffer.from(JSON.stringify(meta), 'utf8'),
      'application/json'
    );

    logger.info('upload.direct_session_created', {
      uploadId,
      filename: safeName,
      fileSize: input.fileSize,
    });

    return {
      upload_id: uploadId,
      mode: 'direct_gcs',
      upload_uri: session.uploadUri,
      object_key: objectKey,
      filename: safeName,
      file_size: input.fileSize,
      content_type: contentType,
      expires_at: session.expiresAt,
      storage_driver: 'gcs',
    };
  }

  /**
   * Verifies a completed direct GCS resumable upload against expected file_size
   * without downloading the file into RAM.
   */
  public async verifyDirectResumableUpload(
    uploadId: string
  ): Promise<{ objectKey: string; filename: string; fileSize: number; authorized: boolean }> {
    assertStorageWriteAllowed();
    this.assertUploadId(uploadId);
    const buf = await this.store.getBuffer(this.metaKey(uploadId));
    if (!buf) {
      throw new UploadError(404, 'Direct upload session not found or expired.');
    }
    const meta = JSON.parse(buf.toString('utf8')) as DirectUploadSessionMeta;
    if (meta.mode !== 'direct_gcs') {
      throw new UploadError(400, 'Upload session is not a direct resumable GCS upload.');
    }

    const objInfo = await this.store.getMetadata(meta.object_key);
    if (!objInfo) {
      throw new UploadError(
        400,
        'Direct upload object not found in Google Cloud Storage yet. Finish uploading before completing.'
      );
    }
    if (objInfo.size !== meta.file_size) {
      throw new UploadError(
        400,
        `Uploaded object size mismatch (${objInfo.size} bytes vs expected ${meta.file_size} bytes).`
      );
    }

    const maxBytes = config.maxUploadMb * 1024 * 1024;
    if (objInfo.size > maxBytes) {
      throw new UploadError(
        413,
        `File exceeds the configured maximum upload limit of ${config.maxUploadMb} MB.`
      );
    }

    await this.store.delete(this.metaKey(uploadId)).catch(() => {});
    return {
      objectKey: meta.object_key,
      filename: meta.filename,
      fileSize: objInfo.size,
      authorized: meta.authorized,
    };
  }

  public async abortSession(uploadId: string): Promise<boolean> {
    if (!this.isValidUploadId(uploadId)) return false;
    try {
      const meta = await this.readMeta(uploadId);
      await this.deleteFingerprintIndex(meta.fingerprint);
    } catch {
      // ignore if meta already absent
    }
    const deletedCount = await this.store.deletePrefix(`uploads/sessions/${uploadId}`);
    if (deletedCount > 0) {
      logger.info('upload.session_aborted', { uploadId, driver: this.store.driver });
    }
    return deletedCount > 0;
  }
}

export const uploadManager = new UploadManager(objectStorage);
