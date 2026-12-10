import fs from 'node:fs';
import path from 'node:path';
import type { Writable } from 'node:stream';
import * as archiverModule from 'archiver';
import type { Archiver, ArchiverError, ArchiverOptions } from 'archiver';
import { assertConfinedPath } from '../security.ts';

type ArchiverRuntime = {
  ZipArchive?: new (options?: ArchiverOptions) => Archiver;
  default?: (format: 'zip', options?: ArchiverOptions) => Archiver;
};

function createZipArchive(options?: ArchiverOptions): Archiver {
  const mod = archiverModule as unknown as ArchiverRuntime;
  if (typeof mod.ZipArchive === 'function') {
    return new mod.ZipArchive(options);
  }
  if (typeof mod.default === 'function') {
    return mod.default('zip', options);
  }
  throw new Error('Unsupported archiver module export format.');
}

export type DownloadCategory =
  | 'android_project'
  | 'recovered_source'
  | 'java'
  | 'kotlin'
  | 'smali'
  | 'xml'
  | 'resources'
  | 'assets'
  | 'native_libs'
  | 'native_reports'
  | 'dex'
  | 'reports'
  | 'complete';

const isInsideAndroidProject = (rel: string): boolean =>
  rel.startsWith('android_studio_project/');

const CATEGORY_PREDICATES: Record<DownloadCategory, (relPath: string) => boolean> = {
  android_project: (rel) =>
    isInsideAndroidProject(rel) ||
    rel === 'reports/android_project_report.md' ||
    rel === 'reports/android_project_report.json' ||
    rel === 'reports/gradle_build_validation.txt' ||
    rel === 'reports/gradle_build_validation.md' ||
    rel === 'reports/gradle_build_validation.json',
  recovered_source: (rel) =>
    !isInsideAndroidProject(rel) &&
    /\.(java|kt|kts|c|cpp|cc|cxx|h|hpp|hh|py|js|mjs|cjs|ts|tsx|jsx|go|rs|swift|dart|rb|php|cs|sh|aidl|proto)$/i.test(
      rel
    ),
  java: (rel) => !isInsideAndroidProject(rel) && /\.java$/i.test(rel),
  kotlin: (rel) =>
    !isInsideAndroidProject(rel) &&
    /\.(kt|kts|kotlin_module|kotlin_builtins|kotlin_metadata)$/i.test(rel),
  smali: (rel) => !isInsideAndroidProject(rel) && /\.smali$/i.test(rel),
  xml: (rel) => !isInsideAndroidProject(rel) && /\.xml$/i.test(rel),
  resources: (rel) =>
    !isInsideAndroidProject(rel) &&
    (rel.startsWith('res/') ||
      rel.includes('/res/') ||
      rel === 'resources.arsc' ||
      rel.endsWith('/resources.arsc') ||
      rel === 'reports/resources_arsc_summary.txt'),
  assets: (rel) =>
    !isInsideAndroidProject(rel) && (rel.startsWith('assets/') || rel.includes('/assets/')),
  native_libs: (rel) =>
    !isInsideAndroidProject(rel) &&
    (/\.so(\.\d+)?$/i.test(rel) ||
      rel.startsWith('lib/') ||
      rel.startsWith('extracted/lib/') ||
      rel.startsWith('extracted/jni/')),
  native_reports: (rel) => rel.startsWith('native_reports/') || rel.endsWith('.analysis.txt'),
  dex: (rel) =>
    !isInsideAndroidProject(rel) &&
    (rel.startsWith('dex/') || /\.dex$/i.test(rel) || rel.endsWith('.header_summary.txt')),
  reports: (rel) =>
    rel === 'RECONSTRUCTION_REPORT.md' ||
    rel.startsWith('reports/') ||
    rel.startsWith('native_reports/') ||
    rel.endsWith('.header_summary.txt') ||
    rel.endsWith('.analysis.txt'),
  complete: () => true,
};

export function isValidCategory(value: string): value is DownloadCategory {
  return value in CATEGORY_PREDICATES;
}

function listAllRelativeFiles(rootDir: string): string[] {
  if (!fs.existsSync(rootDir)) return [];
  const files: string[] = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile()) files.push(path.relative(rootDir, full).replace(/\\/g, '/'));
    }
  }
  return files.sort();
}

export function countCategoryFiles(outputDir: string): Record<DownloadCategory, number> {
  const counts: Record<DownloadCategory, number> = {
    android_project: 0,
    recovered_source: 0,
    java: 0,
    kotlin: 0,
    smali: 0,
    xml: 0,
    resources: 0,
    assets: 0,
    native_libs: 0,
    native_reports: 0,
    dex: 0,
    reports: 0,
    complete: 0,
  };

  const relFiles = listAllRelativeFiles(outputDir);
  for (const rel of relFiles) {
    for (const key of Object.keys(CATEGORY_PREDICATES) as DownloadCategory[]) {
      if (CATEGORY_PREDICATES[key](rel)) {
        counts[key]++;
      }
    }
  }
  return counts;
}

/**
 * Streams a categorized ZIP archive directly to the HTTP response without buffering
 * the entire archive in memory.
 */
export function streamCategoryZip(
  outputDir: string,
  category: DownloadCategory,
  destination: Writable
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err?: unknown) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve();
    };

    const archive = createZipArchive({ zlib: { level: 6 } });
    const pred = CATEGORY_PREDICATES[category];
    const relFiles = listAllRelativeFiles(outputDir).filter(pred);

    archive.on('warning', (err: ArchiverError) => {
      if (err.code !== 'ENOENT') finish(err);
    });
    archive.on('error', finish);
    destination.on('error', finish);
    destination.on('close', () => finish());
    destination.on('finish', () => finish());

    archive.pipe(destination);

    if (relFiles.length === 0) {
      archive.append(
        `No files matched category "${category}" in this analysis workspace.\n`,
        { name: 'README_EMPTY.txt' }
      );
    } else {
      for (const rel of relFiles) {
        const full = path.join(outputDir, rel);
        archive.file(full, { name: rel });
      }
    }

    Promise.resolve(archive.finalize()).catch(finish);
  });
}

/**
 * Expands a list of selected workspace files and/or directories into sorted, deduplicated
 * relative file paths strictly confined to `outputDir` (blocking traversal and symlinks).
 */
export function collectSelectedRelativeFiles(outputDir: string, requestedPaths: string[]): string[] {
  const resolvedRoot = path.resolve(outputDir);
  if (!fs.existsSync(resolvedRoot)) {
    return [];
  }

  const collected = new Set<string>();
  for (const raw of requestedPaths) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;

    // Calls assertConfinedPath first so traversal attempts (e.g. "../etc/passwd") always throw
    const target = assertConfinedPath(resolvedRoot, trimmed);
    if (!fs.existsSync(target)) continue;

    const lstat = fs.lstatSync(target);
    if (lstat.isSymbolicLink()) continue;

    if (lstat.isFile()) {
      const rel = path.relative(resolvedRoot, target).replace(/\\/g, '/');
      if (rel) collected.add(rel);
      continue;
    }

    if (lstat.isDirectory()) {
      const stack = [target];
      while (stack.length > 0) {
        const cur = stack.pop()!;
        for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
          if (ent.isSymbolicLink()) continue;
          const full = path.join(cur, ent.name);
          if (ent.isDirectory()) {
            stack.push(full);
          } else if (ent.isFile()) {
            const rel = path.relative(resolvedRoot, full).replace(/\\/g, '/');
            if (rel) collected.add(rel);
          }
        }
      }
    }
  }

  return Array.from(collected).sort();
}

/**
 * Streams a ZIP archive containing an exact list of verified relative file paths,
 * preserving their original folder structure and filenames without buffering in RAM.
 */
export function streamSelectedPathsZip(
  outputDir: string,
  relativeFiles: string[],
  destination: Writable
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err?: unknown) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve();
    };

    const archive = createZipArchive({ zlib: { level: 6 } });

    archive.on('warning', (err: ArchiverError) => {
      if (err.code !== 'ENOENT') finish(err);
    });
    archive.on('error', finish);
    destination.on('error', finish);
    destination.on('close', () => finish());
    destination.on('finish', () => finish());

    archive.pipe(destination);

    for (const rel of relativeFiles) {
      const full = assertConfinedPath(outputDir, rel);
      if (fs.existsSync(full) && fs.lstatSync(full).isFile()) {
        archive.file(full, { name: rel.replace(/\\/g, '/') });
      }
    }

    Promise.resolve(archive.finalize()).catch(finish);
  });
}
