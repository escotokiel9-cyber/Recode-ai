import type {
  AIExplainResponse,
  FileContentResponse,
  FileNode,
  JobRecord,
  ProjectManifestSummary,
  RuntimeSettings,
  SearchMatch,
} from './types.ts';

const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL || '').trim().replace(/\/+$/, '');

function apiUrl(path: string): string {
  return `${API_BASE_URL}${path}`;
}

export const CHUNK_SIZE_BYTES = 4 * 1024 * 1024; // 4 MB chunks (well below 32 MB proxy limit)
export const DIRECT_CHUNK_SIZE_BYTES = 8 * 1024 * 1024; // 8 MiB (multiple of 256 KiB per GCS resumable spec)
const MAX_CHUNK_RETRIES = 3;
const SESSION_STORAGE_PREFIX = 'recode_upload_v1:';
const DIRECT_SESSION_STORAGE_PREFIX = 'recode_direct_upload_v1:';
const NON_RETRYABLE_STORAGE_CODES = new Set([
  'PERSISTENT_STORAGE_REQUIRED',
  'GCS_BUCKET_MISSING',
  'GCS_ADC_UNAVAILABLE',
  'GCS_PERMISSION_DENIED',
  'GCS_BUCKET_NOT_FOUND',
  'DIRECT_UPLOAD_REQUIRES_GCS',
]);

export interface UploadProgressInfo {
  overallPercent: number;
  uploadedBytes: number;
  totalBytes: number;
  currentFileIndex: number;
  totalFiles: number;
  currentFileName: string;
  currentChunk: number;
  totalChunks: number;
  resumedChunks: number;
  phase: 'initializing' | 'uploading' | 'retrying' | 'assembling';
  statusText: string;
}

interface UploadSessionResponse {
  upload_id: string;
  filename: string;
  file_size: number;
  chunk_size: number;
  total_chunks: number;
  received_chunks: number[];
  uploaded_bytes: number;
  resumed: boolean;
}

interface DirectUploadInitResponse {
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

class RetryableUploadError extends Error {
  constructor(message: string) {
    super(message);
  }
}

class ApiError extends Error {
  public readonly status: number;
  public readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

interface StorageStatusResponse {
  healthy: boolean;
  driver: 'local' | 'gcs';
  persistent: boolean;
  required: boolean;
  configured: boolean;
  directResumableSupported: boolean;
  error: string | null;
  max_upload_mb?: number;
  max_configurable_upload_mb?: number;
}

function isProxyWarmupHtml(bodyText: string): boolean {
  const lower = bodyText.toLowerCase();
  return lower.includes('<title>starting server') || lower.includes('starting server...');
}

function diagnoseNonJsonResponse(
  status: number,
  contentType: string,
  bodyText: string
): string {
  const trimmed = bodyText.trimStart();
  const isHtml =
    contentType.toLowerCase().includes('text/html') ||
    trimmed.startsWith('<!doctype') ||
    trimmed.startsWith('<!DOCTYPE') ||
    trimmed.startsWith('<html') ||
    trimmed.startsWith('<');

  if (status === 413) {
    return 'Upload rejected by server or proxy (HTTP 413: payload too large).';
  }

  if (isHtml && status >= 200 && status < 300) {
    if (isProxyWarmupHtml(trimmed)) {
      return 'Preview proxy returned a "Starting Server" HTML page instead of JSON (HTTP 200, intercepted backend 502/503/504). The upload can be resumed once the server responds.';
    }
    if (trimmed.includes('id="root"') || trimmed.includes('ReCode AI')) {
      return 'Received HTML app page instead of JSON API response (HTTP 200). The Express backend API may not be running at this URL.';
    }
    if (trimmed.toLowerCase().includes('forbidden') || trimmed.toLowerCase().includes('access denied')) {
      return 'Request rejected with an HTML forbidden page (HTTP 200, intercepted 403). Confirm authorization attestation and preview session access.';
    }
    return 'Received an HTML page instead of JSON (HTTP 200). Your preview session or proxy authentication may have expired—refresh the page and resume the upload.';
  }

  if (status === 502 || status === 503 || status === 504) {
    return `Temporary gateway or server error (HTTP ${status}). You can resume the upload from the last saved chunk.`;
  }

  const ctLabel = contentType ? ` (${contentType.split(';')[0]})` : '';
  return `Unexpected non-JSON response (HTTP ${status}${ctLabel}).`;
}

async function apiFetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (!headers.has('Accept')) {
    headers.set('Accept', 'application/json');
  }

  const resolvedUrl = url.startsWith('/') ? apiUrl(url) : url;
  const res = await fetch(resolvedUrl, {
    ...init,
    credentials: 'same-origin',
    headers,
  });

  const contentType = res.headers.get('content-type') || '';
  const text = await res.text();

  if (!text) {
    if (!res.ok) {
      throw new Error(`Request failed (HTTP ${res.status}).`);
    }
    return {} as T;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(diagnoseNonJsonResponse(res.status, contentType, text));
  }

  if (!res.ok) {
    const obj = parsed as { error?: string; detail?: string; code?: string };
    const message = obj.error || obj.detail || `Request failed (HTTP ${res.status}).`;
    if (obj.code && NON_RETRYABLE_STORAGE_CODES.has(obj.code)) {
      throw new ApiError(res.status, message, obj.code);
    }
    if (res.status === 408 || res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) {
      throw new RetryableUploadError(message);
    }
    throw new ApiError(res.status, message, obj.code);
  }

  return parsed as T;
}

function fileFingerprint(file: File): string {
  return `${file.name}:${file.size}:${file.lastModified}`;
}

function getStoredUploadId(fingerprint: string): string | undefined {
  try {
    return window.localStorage.getItem(`${SESSION_STORAGE_PREFIX}${fingerprint}`) || undefined;
  } catch {
    return undefined;
  }
}

function setStoredUploadId(fingerprint: string, uploadId: string): void {
  try {
    window.localStorage.setItem(`${SESSION_STORAGE_PREFIX}${fingerprint}`, uploadId);
  } catch {
    // Ignore storage quota or private mode restrictions
  }
}

function clearStoredUploadId(fingerprint: string): void {
  try {
    window.localStorage.removeItem(`${SESSION_STORAGE_PREFIX}${fingerprint}`);
  } catch {
    // ignore
  }
}

function sendChunkXhr(
  uploadId: string,
  chunkIndex: number,
  chunkBlob: Blob,
  onChunkProgress: (loadedBytes: number) => void,
  signal?: AbortSignal
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Upload canceled.', 'AbortError'));
      return;
    }

    const xhr = new XMLHttpRequest();
    const url = apiUrl(
      `/api/jobs/upload/chunk?uploadId=${encodeURIComponent(uploadId)}&chunkIndex=${chunkIndex}`
    );

    const handleAbort = () => xhr.abort();
    signal?.addEventListener('abort', handleAbort, { once: true });

    xhr.withCredentials = true;

    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable) {
        onChunkProgress(Math.min(evt.loaded, chunkBlob.size));
      }
    };

    xhr.onload = () => {
      signal?.removeEventListener('abort', handleAbort);
      const contentType = xhr.getResponseHeader('content-type') || '';
      const text = xhr.responseText || '';

      let parsed: { error?: string } | null = null;
      try {
        parsed = text ? (JSON.parse(text) as { error?: string }) : null;
      } catch {
        const msg = diagnoseNonJsonResponse(xhr.status, contentType, text);
        if (
          xhr.status === 502 ||
          xhr.status === 503 ||
          xhr.status === 504 ||
          isProxyWarmupHtml(text)
        ) {
          reject(new RetryableUploadError(msg));
        } else {
          reject(new Error(msg));
        }
        return;
      }

      if (xhr.status >= 200 && xhr.status < 300) {
        onChunkProgress(chunkBlob.size);
        resolve();
        return;
      }

      const msg = parsed?.error || `Chunk ${chunkIndex + 1} failed (HTTP ${xhr.status}).`;
      if (
        xhr.status === 408 ||
        xhr.status === 429 ||
        xhr.status === 502 ||
        xhr.status === 503 ||
        xhr.status === 504
      ) {
        reject(new RetryableUploadError(msg));
      } else {
        reject(new Error(msg));
      }
    };

    xhr.onerror = () => {
      signal?.removeEventListener('abort', handleAbort);
      reject(
        new RetryableUploadError(
          `Network connection dropped while uploading chunk ${chunkIndex + 1}.`
        )
      );
    };

    xhr.ontimeout = () => {
      signal?.removeEventListener('abort', handleAbort);
      reject(new RetryableUploadError(`Chunk ${chunkIndex + 1} timed out.`));
    };

    xhr.onabort = () => {
      signal?.removeEventListener('abort', handleAbort);
      reject(new DOMException('Upload canceled.', 'AbortError'));
    };

    xhr.timeout = 120_000;
    xhr.open('POST', url);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.setRequestHeader('X-Upload-Id', uploadId);
    xhr.setRequestHeader('X-Chunk-Index', String(chunkIndex));
    xhr.send(chunkBlob);
  });
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Upload canceled.', 'AbortError'));
      return;
    }
    const timer = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      reject(new DOMException('Upload canceled.', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

interface StoredDirectSession {
  upload_id: string;
  upload_uri: string;
  content_type: string;
  expires_at: string;
}

function getStoredDirectSession(fingerprint: string): StoredDirectSession | null {
  try {
    const raw = window.localStorage.getItem(`${DIRECT_SESSION_STORAGE_PREFIX}${fingerprint}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredDirectSession;
    if (!parsed.upload_id || !parsed.upload_uri) return null;
    if (parsed.expires_at && Date.parse(parsed.expires_at) <= Date.now()) {
      window.localStorage.removeItem(`${DIRECT_SESSION_STORAGE_PREFIX}${fingerprint}`);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function setStoredDirectSession(fingerprint: string, session: StoredDirectSession): void {
  try {
    window.localStorage.setItem(
      `${DIRECT_SESSION_STORAGE_PREFIX}${fingerprint}`,
      JSON.stringify(session)
    );
  } catch {
    // ignore storage quota errors
  }
}

function clearStoredDirectSession(fingerprint: string): void {
  try {
    window.localStorage.removeItem(`${DIRECT_SESSION_STORAGE_PREFIX}${fingerprint}`);
  } catch {
    // ignore
  }
}

function parseGcsRangeEnd(rangeHeader: string | null): number {
  if (!rangeHeader) return 0;
  const m = rangeHeader.match(/bytes=0-(\d+)/i);
  return m ? Number(m[1]) + 1 : 0;
}

async function queryGcsResumableOffset(
  uploadUri: string,
  totalBytes: number,
  signal?: AbortSignal
): Promise<{ offset: number; completed: boolean } | null> {
  const res = await fetch(uploadUri, {
    method: 'PUT',
    headers: { 'Content-Range': `bytes */${totalBytes}` },
    signal,
  });
  if (res.status === 200 || res.status === 201) {
    return { offset: totalBytes, completed: true };
  }
  if (res.status === 308) {
    return { offset: parseGcsRangeEnd(res.headers.get('range')), completed: false };
  }
  if (res.status === 404 || res.status === 410) {
    return null;
  }
  throw new RetryableUploadError(`Failed to query GCS resumable upload offset (HTTP ${res.status}).`);
}

function putGcsRangeXhr(
  uploadUri: string,
  chunkBlob: Blob,
  start: number,
  totalBytes: number,
  contentType: string,
  onProgress: (loadedBytes: number) => void,
  signal?: AbortSignal
): Promise<{ completed: boolean; nextOffset: number }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Upload canceled.', 'AbortError'));
      return;
    }
    const xhr = new XMLHttpRequest();
    const handleAbort = () => xhr.abort();
    signal?.addEventListener('abort', handleAbort, { once: true });

    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable) {
        onProgress(Math.min(evt.loaded, chunkBlob.size));
      }
    };

    xhr.onload = () => {
      signal?.removeEventListener('abort', handleAbort);
      if (xhr.status === 200 || xhr.status === 201) {
        onProgress(chunkBlob.size);
        resolve({ completed: true, nextOffset: totalBytes });
        return;
      }
      if (xhr.status === 308) {
        onProgress(chunkBlob.size);
        const committed = parseGcsRangeEnd(xhr.getResponseHeader('range'));
        resolve({ completed: false, nextOffset: committed > start ? committed : start + chunkBlob.size });
        return;
      }
      if (xhr.status === 408 || xhr.status === 429 || xhr.status >= 500) {
        reject(new RetryableUploadError(`GCS resumable upload chunk error (HTTP ${xhr.status}).`));
        return;
      }
      reject(new Error(`Direct GCS upload rejected (HTTP ${xhr.status}).`));
    };

    xhr.onerror = () => {
      signal?.removeEventListener('abort', handleAbort);
      reject(new RetryableUploadError('Network connection dropped during direct GCS upload.'));
    };
    xhr.ontimeout = () => {
      signal?.removeEventListener('abort', handleAbort);
      reject(new RetryableUploadError('Direct GCS upload chunk timed out.'));
    };
    xhr.onabort = () => {
      signal?.removeEventListener('abort', handleAbort);
      reject(new DOMException('Upload canceled.', 'AbortError'));
    };

    xhr.timeout = 180_000;
    xhr.open('PUT', uploadUri);
    xhr.setRequestHeader('Content-Type', contentType);
    if (totalBytes > 0) {
      const end = start + chunkBlob.size - 1;
      xhr.setRequestHeader('Content-Range', `bytes ${start}-${end}/${totalBytes}`);
    }
    xhr.send(chunkBlob);
  });
}

async function tryUploadDirectToGcs(
  file: File,
  fingerprint: string,
  authorized: boolean,
  fileIdx: number,
  totalFiles: number,
  completedFilesBytes: number,
  totalBytes: number,
  onProgress: (info: UploadProgressInfo) => void,
  signal?: AbortSignal
): Promise<JobRecord | null> {
  const calcPercent = (uploaded: number) =>
    totalBytes === 0 ? 100 : Math.min(100, Math.round((uploaded / totalBytes) * 100));
  const totalChunks = file.size === 0 ? 1 : Math.ceil(file.size / DIRECT_CHUNK_SIZE_BYTES);

  let directSession = getStoredDirectSession(fingerprint);
  let offset = 0;
  let alreadyComplete = false;

  if (directSession) {
    try {
      const queried = await queryGcsResumableOffset(directSession.upload_uri, file.size, signal);
      if (queried) {
        offset = queried.offset;
        alreadyComplete = queried.completed;
      } else {
        clearStoredDirectSession(fingerprint);
        directSession = null;
      }
    } catch {
      clearStoredDirectSession(fingerprint);
      directSession = null;
    }
  }

  if (!directSession) {
    try {
      const init = await apiFetchJson<DirectUploadInitResponse>('/api/jobs/upload/direct/init', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filename: file.name,
          file_size: file.size,
          content_type: file.type || 'application/octet-stream',
          authorized,
        }),
        signal,
      });
      directSession = {
        upload_id: init.upload_id,
        upload_uri: init.upload_uri,
        content_type: init.content_type,
        expires_at: init.expires_at,
      };
      setStoredDirectSession(fingerprint, directSession);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'DIRECT_UPLOAD_REQUIRES_GCS') {
        return null; // Local dev mode: use 4 MB server-chunked resumable flow
      }
      throw err; // Surface PERSISTENT_STORAGE_REQUIRED / 403 / 413 immediately without fallback
    }
  }

  const resumedChunks = Math.floor(offset / DIRECT_CHUNK_SIZE_BYTES);

  if (file.size === 0 && !alreadyComplete) {
    await putGcsRangeXhr(
      directSession.upload_uri,
      new Blob([]),
      0,
      0,
      directSession.content_type,
      () => {},
      signal
    );
    alreadyComplete = true;
  }

  while (!alreadyComplete && offset < file.size) {
    const end = Math.min(file.size, offset + DIRECT_CHUNK_SIZE_BYTES);
    const blob = file.slice(offset, end);
    const chunkNumber = Math.floor(offset / DIRECT_CHUNK_SIZE_BYTES) + 1;

    let attempt = 0;
    while (true) {
      try {
        onProgress({
          overallPercent: calcPercent(completedFilesBytes + offset),
          uploadedBytes: completedFilesBytes + offset,
          totalBytes,
          currentFileIndex: fileIdx,
          totalFiles,
          currentFileName: file.name,
          currentChunk: chunkNumber,
          totalChunks,
          resumedChunks,
          phase: attempt > 0 ? 'retrying' : 'uploading',
          statusText:
            attempt > 0
              ? `Retrying direct cloud chunk ${chunkNumber}/${totalChunks}…`
              : `Uploading directly to cloud storage (${chunkNumber}/${totalChunks})…`,
        });

        const res = await putGcsRangeXhr(
          directSession.upload_uri,
          blob,
          offset,
          file.size,
          directSession.content_type,
          (loadedInChunk) => {
            const aggregate = completedFilesBytes + offset + loadedInChunk;
            onProgress({
              overallPercent: calcPercent(aggregate),
              uploadedBytes: aggregate,
              totalBytes,
              currentFileIndex: fileIdx,
              totalFiles,
              currentFileName: file.name,
              currentChunk: chunkNumber,
              totalChunks,
              resumedChunks,
              phase: 'uploading',
              statusText: `Uploading directly to cloud storage (${chunkNumber}/${totalChunks})…`,
            });
          },
          signal
        );

        offset = res.nextOffset;
        alreadyComplete = res.completed;
        break;
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') throw err;
        if (err instanceof RetryableUploadError && attempt < MAX_CHUNK_RETRIES) {
          attempt++;
          const delayMs = 1000 * Math.pow(2, attempt - 1);
          await sleep(delayMs, signal);
          const probed = await queryGcsResumableOffset(
            directSession.upload_uri,
            file.size,
            signal
          ).catch(() => null);
          if (probed) {
            offset = probed.offset;
            alreadyComplete = probed.completed;
            if (alreadyComplete || offset >= end) break;
          }
          continue;
        }
        throw err;
      }
    }
  }

  onProgress({
    overallPercent: calcPercent(completedFilesBytes + file.size),
    uploadedBytes: completedFilesBytes + file.size,
    totalBytes,
    currentFileIndex: fileIdx,
    totalFiles,
    currentFileName: file.name,
    currentChunk: totalChunks,
    totalChunks,
    resumedChunks,
    phase: 'assembling',
    statusText: `Verifying ${file.name} in cloud storage and queuing analysis…`,
  });

  const job = await apiFetchJson<JobRecord>('/api/jobs/upload/direct/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ upload_id: directSession.upload_id }),
    signal,
  });
  clearStoredDirectSession(fingerprint);
  return job;
}

export async function uploadPackages(
  files: File[],
  authorized: boolean,
  onProgress: (info: UploadProgressInfo) => void,
  signal?: AbortSignal
): Promise<JobRecord[]> {
  const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
  let completedFilesBytes = 0;
  const createdJobs: JobRecord[] = [];

  const calcPercent = (uploaded: number) =>
    totalBytes === 0 ? 100 : Math.min(100, Math.round((uploaded / totalBytes) * 100));

  // Inspect storage capabilities via HTTP 200 JSON endpoint first so local-first mode
  // skips /api/jobs/upload/direct/init cleanly and strict mode surfaces clear errors
  // without triggering reverse-proxy 503 -> 200 HTML interception.
  let directResumableSupported = false;
  try {
    const storageStatus = await apiFetchJson<StorageStatusResponse>('/api/storage/status', {
      signal,
    });
    if (storageStatus.required && !storageStatus.configured) {
      throw new ApiError(
        503,
        storageStatus.error ||
          'Persistent GCS storage is required by configuration, but RECODE_GCS_BUCKET is not configured.',
        'PERSISTENT_STORAGE_REQUIRED'
      );
    }
    directResumableSupported = Boolean(storageStatus.directResumableSupported);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    if (err instanceof ApiError) throw err;
    // Propagate HTML/proxy errors clearly instead of silently misrouting
    throw err;
  }

  for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
    const file = files[fileIdx];
    const fingerprint = fileFingerprint(file);
    const storedUploadId = getStoredUploadId(fingerprint);

    onProgress({
      overallPercent: calcPercent(completedFilesBytes),
      uploadedBytes: completedFilesBytes,
      totalBytes,
      currentFileIndex: fileIdx,
      totalFiles: files.length,
      currentFileName: file.name,
      currentChunk: 0,
      totalChunks: file.size === 0 ? 0 : Math.ceil(file.size / CHUNK_SIZE_BYTES),
      resumedChunks: 0,
      phase: 'initializing',
      statusText: `Preparing upload session for ${file.name}…`,
    });

    if (directResumableSupported) {
      const directJob = await tryUploadDirectToGcs(
        file,
        fingerprint,
        authorized,
        fileIdx,
        files.length,
        completedFilesBytes,
        totalBytes,
        onProgress,
        signal
      );
      if (directJob) {
        completedFilesBytes += file.size;
        createdJobs.push(directJob);
        continue;
      }
    }

    const session = await apiFetchJson<UploadSessionResponse>('/api/jobs/upload/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filename: file.name,
        file_size: file.size,
        chunk_size: CHUNK_SIZE_BYTES,
        authorized,
        fingerprint,
        upload_id: storedUploadId,
      }),
      signal,
    });

    setStoredUploadId(fingerprint, session.upload_id);
    const receivedSet = new Set<number>(session.received_chunks);
    const resumedChunks = receivedSet.size;
    let fileUploadedBytes = session.uploaded_bytes;

    for (let chunkIdx = 0; chunkIdx < session.total_chunks; chunkIdx++) {
      if (receivedSet.has(chunkIdx)) continue;

      const start = chunkIdx * session.chunk_size;
      const end = Math.min(file.size, start + session.chunk_size);
      const blob = file.slice(start, end);

      let attempt = 0;
      while (true) {
        try {
          onProgress({
            overallPercent: calcPercent(completedFilesBytes + fileUploadedBytes),
            uploadedBytes: completedFilesBytes + fileUploadedBytes,
            totalBytes,
            currentFileIndex: fileIdx,
            totalFiles: files.length,
            currentFileName: file.name,
            currentChunk: chunkIdx + 1,
            totalChunks: session.total_chunks,
            resumedChunks,
            phase: attempt > 0 ? 'retrying' : 'uploading',
            statusText:
              attempt > 0
                ? `Retrying chunk ${chunkIdx + 1}/${session.total_chunks} (attempt ${attempt + 1}/${MAX_CHUNK_RETRIES + 1})…`
                : resumedChunks > 0 && chunkIdx === 0
                  ? `Resuming upload (${resumedChunks} chunk${resumedChunks === 1 ? '' : 's'} already saved)…`
                  : `Uploading chunk ${chunkIdx + 1} of ${session.total_chunks}…`,
          });

          await sendChunkXhr(
            session.upload_id,
            chunkIdx,
            blob,
            (loadedInChunk) => {
              const aggregate = completedFilesBytes + fileUploadedBytes + loadedInChunk;
              onProgress({
                overallPercent: calcPercent(aggregate),
                uploadedBytes: aggregate,
                totalBytes,
                currentFileIndex: fileIdx,
                totalFiles: files.length,
                currentFileName: file.name,
                currentChunk: chunkIdx + 1,
                totalChunks: session.total_chunks,
                resumedChunks,
                phase: 'uploading',
                statusText: `Uploading chunk ${chunkIdx + 1} of ${session.total_chunks}…`,
              });
            },
            signal
          );

          fileUploadedBytes += blob.size;
          break;
        } catch (err) {
          if (err instanceof DOMException && err.name === 'AbortError') {
            throw err;
          }
          if (err instanceof RetryableUploadError && attempt < MAX_CHUNK_RETRIES) {
            attempt++;
            const delayMs = 1000 * Math.pow(2, attempt - 1);
            onProgress({
              overallPercent: calcPercent(completedFilesBytes + fileUploadedBytes),
              uploadedBytes: completedFilesBytes + fileUploadedBytes,
              totalBytes,
              currentFileIndex: fileIdx,
              totalFiles: files.length,
              currentFileName: file.name,
              currentChunk: chunkIdx + 1,
              totalChunks: session.total_chunks,
              resumedChunks,
              phase: 'retrying',
              statusText: `Connection interrupted. Retrying chunk ${chunkIdx + 1} in ${delayMs / 1000}s…`,
            });
            await sleep(delayMs, signal);
            continue;
          }
          throw err;
        }
      }
    }

    onProgress({
      overallPercent: calcPercent(completedFilesBytes + file.size),
      uploadedBytes: completedFilesBytes + file.size,
      totalBytes,
      currentFileIndex: fileIdx,
      totalFiles: files.length,
      currentFileName: file.name,
      currentChunk: session.total_chunks,
      totalChunks: session.total_chunks,
      resumedChunks,
      phase: 'assembling',
      statusText: `Finalizing ${file.name} and queuing analysis…`,
    });

    const job = await apiFetchJson<JobRecord>('/api/jobs/upload/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ upload_id: session.upload_id }),
      signal,
    });

    clearStoredUploadId(fingerprint);
    completedFilesBytes += file.size;
    createdJobs.push(job);
  }

  return createdJobs;
}

export async function fetchJobs(): Promise<JobRecord[]> {
  return apiFetchJson<JobRecord[]>('/api/jobs');
}

export async function deleteJob(jobId: string): Promise<void> {
  await apiFetchJson(`/api/jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE' });
}

export async function fetchFileTree(jobId: string): Promise<FileNode[]> {
  return apiFetchJson<FileNode[]>(`/api/jobs/${encodeURIComponent(jobId)}/tree`);
}

export async function fetchFileContent(
  jobId: string,
  relPath: string
): Promise<FileContentResponse> {
  return apiFetchJson<FileContentResponse>(
    `/api/jobs/${encodeURIComponent(jobId)}/file?path=${encodeURIComponent(relPath)}`
  );
}

export async function searchWorkspace(jobId: string, query: string): Promise<SearchMatch[]> {
  return apiFetchJson<SearchMatch[]>(
    `/api/jobs/${encodeURIComponent(jobId)}/search?q=${encodeURIComponent(query)}`
  );
}

export async function fetchDownloadSummary(jobId: string): Promise<Record<string, number>> {
  return apiFetchJson<Record<string, number>>(
    `/api/jobs/${encodeURIComponent(jobId)}/downloads/summary`
  );
}

export async function fetchProjectManifest(
  projectId: string
): Promise<ProjectManifestSummary | null> {
  const res = await fetch(apiUrl(`/api/projects/${encodeURIComponent(projectId)}`), {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  });
  if (res.status === 404) {
    return null;
  }
  const contentType = res.headers.get('content-type') || '';
  const text = await res.text();
  if (!text) {
    if (!res.ok) throw new Error(`Failed to fetch project manifest (HTTP ${res.status}).`);
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(diagnoseNonJsonResponse(res.status, contentType, text));
  }
  if (!res.ok) {
    const obj = parsed as { error?: string; detail?: string };
    throw new Error(obj.error || obj.detail || `Failed to load project manifest (HTTP ${res.status}).`);
  }
  return parsed as ProjectManifestSummary;
}

export interface DownloadProgressInfo {
  filename: string;
  loadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
  statusText: string;
}

function filenameFromDisposition(header: string | null): string | null {
  if (!header) return null;
  const starMatch = header.match(/filename\*=UTF-8''([^;]+)/i);
  if (starMatch?.[1]) {
    try {
      return decodeURIComponent(starMatch[1].trim());
    } catch {
      return starMatch[1].trim();
    }
  }
  const plainMatch = header.match(/filename="?([^";]+)"?/i);
  return plainMatch?.[1]?.trim() || null;
}

/**
 * Streams a file or ZIP export via fetch ReadableStream so the UI can report live byte
 * progress, parse JSON/HTML errors cleanly, and support cancellation without navigation loss.
 */
export async function streamDownloadToFile(opts: {
  url: string;
  method?: 'GET' | 'POST';
  body?: unknown;
  filename: string;
  expectedTotalBytes?: number | null;
  onProgress?: (info: DownloadProgressInfo) => void;
  signal?: AbortSignal;
}): Promise<void> {
  const resolvedUrl = opts.url.startsWith('/') ? apiUrl(opts.url) : opts.url;
  const headers = new Headers();
  if (opts.body !== undefined) {
    headers.set('Content-Type', 'application/json');
  }

  opts.onProgress?.({
    filename: opts.filename,
    loadedBytes: 0,
    totalBytes: opts.expectedTotalBytes ?? null,
    percent: opts.expectedTotalBytes ? 0 : null,
    statusText: `Connecting to stream ${opts.filename}…`,
  });

  const res = await fetch(resolvedUrl, {
    method: opts.method ?? 'GET',
    credentials: 'same-origin',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: opts.signal,
  });

  const contentType = res.headers.get('content-type') || '';

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    if (errText) {
      try {
        const parsed = JSON.parse(errText) as { error?: string; detail?: string };
        throw new Error(parsed.error || parsed.detail || `Download failed (HTTP ${res.status}).`);
      } catch (e) {
        if (e instanceof Error && !e.message.includes('Unexpected token') && !e.message.includes('JSON')) {
          throw e;
        }
        throw new Error(diagnoseNonJsonResponse(res.status, contentType, errText));
      }
    }
    throw new Error(`Download failed (HTTP ${res.status}).`);
  }

  // Guard against SPA proxy returning HTML page instead of binary/ZIP payload
  if (contentType.toLowerCase().includes('text/html') && !opts.filename.endsWith('.html') && !opts.filename.endsWith('.htm')) {
    const htmlText = await res.text().catch(() => '');
    throw new Error(diagnoseNonJsonResponse(res.status, contentType, htmlText));
  }

  const rawLen = res.headers.get('content-length');
  const headerTotal = rawLen && Number(rawLen) > 0 ? Number(rawLen) : null;
  const totalBytes = headerTotal ?? (opts.expectedTotalBytes && opts.expectedTotalBytes > 0 ? opts.expectedTotalBytes : null);
  const saveName = filenameFromDisposition(res.headers.get('content-disposition')) || opts.filename;

  const chunks: Uint8Array[] = [];
  let loadedBytes = 0;

  if (res.body) {
    const reader = res.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
        loadedBytes += value.byteLength;
        opts.onProgress?.({
          filename: saveName,
          loadedBytes,
          totalBytes,
          percent: totalBytes ? Math.min(100, Math.round((loadedBytes / totalBytes) * 100)) : null,
          statusText: totalBytes
            ? `Downloading ${saveName} (${Math.min(100, Math.round((loadedBytes / totalBytes) * 100))}%)…`
            : `Streaming ${saveName}…`,
        });
      }
    }
  } else {
    const buf = new Uint8Array(await res.arrayBuffer());
    chunks.push(buf);
    loadedBytes = buf.byteLength;
  }

  opts.onProgress?.({
    filename: saveName,
    loadedBytes,
    totalBytes: totalBytes ?? loadedBytes,
    percent: 100,
    statusText: `Saving ${saveName}…`,
  });

  const blobParts: BlobPart[] = chunks.map((chunk) => {
    const copy = new Uint8Array(chunk.byteLength);
    copy.set(chunk);
    return copy;
  });
  const blob = new Blob(blobParts, {
    type: contentType || 'application/octet-stream',
  });
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = saveName;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
}

export async function requestAIExplain(payload: {
  job_id: string;
  mode: 'explain_file' | 'architecture' | 'report' | 'question';
  file_path?: string;
  question?: string;
}): Promise<AIExplainResponse> {
  return apiFetchJson<AIExplainResponse>('/api/ai/explain', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export async function fetchSettings(): Promise<RuntimeSettings> {
  return apiFetchJson<RuntimeSettings>('/api/settings');
}

export async function updateSettings(
  payload: Partial<
    Pick<
      RuntimeSettings,
      | 'max_upload_mb'
      | 'max_archive_mb'
      | 'max_extracted_mb'
      | 'max_entry_count'
      | 'max_single_file_mb'
      | 'max_nesting_depth'
      | 'max_zip_ratio'
      | 'analysis_timeout_sec'
      | 'auto_cleanup_hours'
    >
  >
): Promise<RuntimeSettings> {
  return apiFetchJson<RuntimeSettings>('/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export async function wipeWorkspace(): Promise<{ wiped_jobs: number }> {
  return apiFetchJson<{ wiped_jobs: number }>('/api/workspace/wipe', { method: 'DELETE' });
}
