import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectToolchainStatus, type ToolchainStatus } from './engine/toolchains.ts';

export type StorageDriver = 'local' | 'gcs';

/** Maximum configurable upload limit: 2 GB (2,048 MiB). */
export const MAX_CONFIGURABLE_UPLOAD_MB = 2048;

export interface ServerConfig {
  storageDriver: StorageDriver;
  requestedStorageDriver: StorageDriver;
  requirePersistentStorage: boolean;
  gcsBucket: string;
  gcsPrefix: string;
  workspaceDir: string;
  uploadDir: string;
  maxUploadMb: number;
  maxArchiveMb: number;
  maxExtractedMb: number;
  maxEntryCount: number;
  maxSingleFileMb: number;
  maxNestingDepth: number;
  maxZipRatio: number;
  analysisTimeoutSec: number;
  autoCleanupHours: number;
  availableTools: string[];
  toolchains: ToolchainStatus;
}

const toolchains = detectToolchainStatus();

function readPositiveInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

const PLACEHOLDER_TOKEN_RE = /^(?:\d+[a-z]+|(?:MY|REPLACE|YOUR|TODO|CHANGEME)_[A-Z0-9_]*|<[^>]+>|undefined|null)$/i;

/**
 * Resolves a configured storage directory from environment variables.
 * Rejects empty strings, AI Studio sandbox placeholder tokens (e.g. "4a", "5a"),
 * relative paths, and directories inside the application source tree so workspace
 * or upload artifacts are never written into the codebase directory.
 */
export function resolveConfiguredDir(
  raw: string | undefined,
  fallbackDir: string,
  sourceRoot = process.cwd()
): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || PLACEHOLDER_TOKEN_RE.test(trimmed)) {
    return fallbackDir;
  }
  if (!path.isAbsolute(trimmed)) {
    return fallbackDir;
  }
  const resolved = path.resolve(trimmed);
  const resolvedSourceRoot = path.resolve(sourceRoot);
  if (
    resolved === resolvedSourceRoot ||
    resolved.startsWith(resolvedSourceRoot + path.sep)
  ) {
    return fallbackDir;
  }
  return resolved;
}

export function sanitizeEnvBucket(raw: string | undefined): string {
  const normalized = (raw ?? '')
    .trim()
    .replace(/^gs:\/\//i, '')
    .replace(/\/+$/, '');
  if (!normalized || PLACEHOLDER_TOKEN_RE.test(normalized)) {
    return '';
  }
  return normalized;
}

const requestedRaw = (process.env.RECODE_STORAGE_DRIVER || 'local').trim().toLowerCase();
const requestedStorageDriver: StorageDriver = requestedRaw === 'gcs' ? 'gcs' : 'local';
const explicitRequire = (process.env.RECODE_REQUIRE_PERSISTENT_STORAGE || '').trim().toLowerCase();
const allowEphemeral =
  (process.env.RECODE_ALLOW_EPHEMERAL_STORAGE || '').trim().toLowerCase() === 'true';
const requirePersistentStorage =
  explicitRequire === 'true' ||
  (explicitRequire !== 'false' &&
    !allowEphemeral &&
    (process.env.NODE_ENV === 'production' || requestedStorageDriver === 'gcs'));
const gcsBucket = sanitizeEnvBucket(process.env.RECODE_GCS_BUCKET);
const gcsPrefix = (process.env.RECODE_GCS_PREFIX || 'recode-ai')
  .trim()
  .replace(/^\/+|\/+$/g, '');

// Only activate GCS when explicitly selected AND a bucket name is configured
const storageDriver: StorageDriver =
  requestedStorageDriver === 'gcs' && gcsBucket.length > 0 ? 'gcs' : 'local';

const defaultWorkspaceDir = path.join(os.tmpdir(), 'recode_ai_workspace');
const defaultUploadDir = path.join(os.tmpdir(), 'recode_ai_uploads');

const workspaceDir = resolveConfiguredDir(process.env.RECODE_WORKSPACE, defaultWorkspaceDir);
const uploadDir = resolveConfiguredDir(process.env.RECODE_UPLOAD_DIR, defaultUploadDir);

fs.mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(uploadDir, { recursive: true, mode: 0o700 });

export const config: ServerConfig = {
  storageDriver,
  requestedStorageDriver,
  requirePersistentStorage,
  gcsBucket,
  gcsPrefix,
  workspaceDir,
  uploadDir,
  maxUploadMb: readPositiveInt(process.env.RECODE_MAX_UPLOAD_MB, 150, 1, MAX_CONFIGURABLE_UPLOAD_MB),
  maxArchiveMb: readPositiveInt(process.env.RECODE_MAX_ARCHIVE_MB, 250, 1, MAX_CONFIGURABLE_UPLOAD_MB),
  maxExtractedMb: readPositiveInt(process.env.RECODE_MAX_EXTRACTED_MB, 512, 10, 16384),
  maxEntryCount: readPositiveInt(process.env.RECODE_MAX_ENTRY_COUNT, 10000, 10, 100000),
  maxSingleFileMb: readPositiveInt(process.env.RECODE_MAX_SINGLE_FILE_MB, 128, 1, MAX_CONFIGURABLE_UPLOAD_MB),
  maxNestingDepth: readPositiveInt(process.env.RECODE_MAX_NESTING_DEPTH, 2, 0, 5),
  maxZipRatio: readPositiveInt(process.env.RECODE_MAX_ZIP_RATIO, 100, 10, 1000),
  analysisTimeoutSec: readPositiveInt(process.env.RECODE_ANALYSIS_TIMEOUT_SEC, 180, 30, 1800),
  autoCleanupHours: readPositiveInt(process.env.RECODE_AUTO_CLEANUP_HOURS, 24, 1, 720),
  availableTools: toolchains.availableTools,
  toolchains,
};

export const storageConfigWarning =
  requestedStorageDriver === 'gcs' && gcsBucket.length === 0
    ? requirePersistentStorage
      ? 'RECODE_STORAGE_DRIVER is "gcs" and RECODE_REQUIRE_PERSISTENT_STORAGE is true, but RECODE_GCS_BUCKET is empty. Refusing silent fallback.'
      : 'RECODE_STORAGE_DRIVER is set to "gcs" but RECODE_GCS_BUCKET is empty; falling back to ephemeral local filesystem storage.'
    : null;
