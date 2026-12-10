import crypto from 'node:crypto';
import path from 'node:path';

/**
 * Canonical object-key layout for ReCode AI persistent storage.
 * Shared identically between Google Cloud Storage (GCS) and local filesystem drivers.
 *
 *   storage/
 *     projects/<projectId>/
 *       manifest.json
 *       original/<filename>
 *       reports/<reportName>
 *       artifacts/<bundle>.zip
 *       files/<relativeWorkspacePath>
 *     uploads/
 *       sessions/<uploadId>/meta.json
 *       sessions/<uploadId>/chunk_<index>.bin
 *       direct/<uploadId>/<filename>
 *       fingerprints/<sha256>.json
 *     tmp/
 *       staging/
 *       multer/
 *     backups/
 *       projects/<projectId>/<timestamp>_manifest.json
 *       settings/<timestamp>_settings.json
 *     metadata/
 *       projects/index.json
 *       jobs/<jobId>.json
 *       settings.json
 */

export const STORAGE_LAYOUT = {
  projects: 'projects',
  uploads: 'uploads',
  tmp: 'tmp',
  backups: 'backups',
  metadata: 'metadata',
} as const;

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{6,64}$/;

export function assertSafeId(id: string, label = 'identifier'): string {
  if (!id || !SAFE_ID_RE.test(id)) {
    throw new Error(`Invalid storage ${label}.`);
  }
  return id;
}

export function sanitizeStorageSegment(raw: string, fallback = 'file.bin'): string {
  const base = path.posix.basename((raw || fallback).replace(/\\/g, '/'));
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
  return cleaned.length > 0 ? cleaned.slice(0, 180) : fallback;
}

export function normalizeStorageKey(raw: string): string {
  const cleaned = raw.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!cleaned || cleaned.includes('\0')) {
    throw new Error(`Invalid storage object key: ${raw.slice(0, 80)}`);
  }
  const segments = cleaned.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new Error(`Unsafe storage object key (traversal rejected): ${raw.slice(0, 80)}`);
  }
  return cleaned;
}

export function projectKeys(projectId: string) {
  const id = assertSafeId(projectId, 'project id');
  const root = `${STORAGE_LAYOUT.projects}/${id}`;
  return {
    root,
    manifest: `${root}/manifest.json`,
    original: (filename: string) => `${root}/original/${sanitizeStorageSegment(filename)}`,
    report: (relReport: string) =>
      `${root}/reports/${normalizeStorageKey(relReport).replace(/^reports\//, '')}`,
    artifact: (artifactName: string) =>
      `${root}/artifacts/${sanitizeStorageSegment(artifactName, 'bundle.zip')}`,
    file: (relWorkspacePath: string) =>
      `${root}/files/${normalizeStorageKey(relWorkspacePath)}`,
  };
}

export function uploadKeys(uploadId: string) {
  const id = assertSafeId(uploadId, 'upload id');
  const sessionRoot = `${STORAGE_LAYOUT.uploads}/sessions/${id}`;
  return {
    sessionRoot,
    meta: `${sessionRoot}/meta.json`,
    chunk: (index: number) => {
      if (!Number.isInteger(index) || index < 0) {
        throw new Error(`Invalid chunk index: ${index}`);
      }
      return `${sessionRoot}/chunk_${index}.bin`;
    },
    chunkPrefix: `${sessionRoot}/chunk_`,
    directPrefix: `${STORAGE_LAYOUT.uploads}/direct/${id}`,
    directObject: (filename: string) =>
      `${STORAGE_LAYOUT.uploads}/direct/${id}/${sanitizeStorageSegment(filename)}`,
  };
}

export function fingerprintIndexKey(fingerprint: string): string {
  const hash = crypto.createHash('sha256').update(fingerprint).digest('hex');
  return `${STORAGE_LAYOUT.uploads}/fingerprints/${hash}.json`;
}

export function metadataKeys() {
  return {
    projectsIndex: `${STORAGE_LAYOUT.metadata}/projects/index.json`,
    settings: `${STORAGE_LAYOUT.metadata}/settings.json`,
    job: (jobId: string) => `${STORAGE_LAYOUT.metadata}/jobs/${assertSafeId(jobId, 'job id')}.json`,
  };
}

export function backupKeys() {
  const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
  return {
    projectManifest: (projectId: string, reason = 'snapshot') =>
      `${STORAGE_LAYOUT.backups}/projects/${assertSafeId(projectId, 'project id')}/${stamp()}_${sanitizeStorageSegment(reason, 'snapshot')}_manifest.json`,
    settings: () => `${STORAGE_LAYOUT.backups}/settings/${stamp()}_settings.json`,
  };
}
