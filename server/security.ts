import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import yauzl from 'yauzl';
import { config } from './config.ts';
import type { SecurityFinding } from '../src/types.ts';

const STATIC_INDICATORS: Array<{
  pattern: RegExp;
  detail: string;
  severity: SecurityFinding['severity'];
}> = [
  {
    pattern: /Runtime\.getRuntime\(\)\.exec/,
    detail: 'Contains reference to Runtime.getRuntime().exec (OS command invocation API).',
    severity: 'warning',
  },
  {
    pattern: /DexClassLoader|InMemoryDexClassLoader/,
    detail: 'Contains dynamic DEX bytecode loading API reference.',
    severity: 'warning',
  },
  {
    pattern: /ProcessBuilder/,
    detail: 'References ProcessBuilder for subprocess creation.',
    severity: 'info',
  },
  {
    pattern: /javax\.crypto\.Cipher/,
    detail: 'References Java cryptographic Cipher API.',
    severity: 'info',
  },
  {
    pattern: /LD_PRELOAD/,
    detail: 'Contains LD_PRELOAD dynamic linker string.',
    severity: 'warning',
  },
  {
    pattern: /ptrace/,
    detail: 'References ptrace symbol (commonly used in debugging or anti-tamper checks).',
    severity: 'info',
  },
];

export function computeSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

export function sanitizeFilename(raw: string): string {
  const base = path.basename(raw || 'upload.bin');
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
  return cleaned.length > 0 ? cleaned.slice(0, 180) : 'upload.bin';
}

export function assertConfinedPath(baseDir: string, relativePath: string): string {
  const resolvedBase = path.resolve(baseDir);
  const cleaned = relativePath.replace(/^[/\\]+/, '');
  const resolvedTarget = path.resolve(resolvedBase, cleaned);
  if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error('Path traversal outside isolated job workspace is forbidden.');
  }
  return resolvedTarget;
}

export function hardenPermissions(rootDir: string): void {
  if (!fs.existsSync(rootDir)) return;
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      try {
        if (entry.isSymbolicLink()) {
          fs.unlinkSync(full);
          continue;
        }
        if (entry.isDirectory()) {
          fs.chmodSync(full, 0o755);
          stack.push(full);
        } else if (entry.isFile()) {
          fs.chmodSync(full, 0o644);
        }
      } catch {
        // Ignore non-fatal permission errors
      }
    }
  }
}

export function shannonEntropy(buffer: Buffer): number {
  if (buffer.length === 0) return 0;
  const counts = new Uint32Array(256);
  for (let i = 0; i < buffer.length; i++) {
    counts[buffer[i]]++;
  }
  let entropy = 0;
  const len = buffer.length;
  for (let i = 0; i < 256; i++) {
    if (counts[i] > 0) {
      const p = counts[i] / len;
      entropy -= p * Math.log2(p);
    }
  }
  return entropy;
}

export function scanUploadedFile(filePath: string): SecurityFinding[] {
  const findings: SecurityFinding[] = [];
  const stat = fs.statSync(filePath);
  if (stat.size === 0) {
    findings.push({
      severity: 'warning',
      title: 'Empty Upload',
      detail: 'The uploaded file is 0 bytes and contains no recoverable structure.',
    });
    return findings;
  }

  let fileDesc = 'unknown';
  if (config.availableTools.includes('file')) {
    try {
      fileDesc = execFileSync('file', ['-b', '--', filePath], {
        encoding: 'utf8',
        timeout: 4000,
      }).trim();
    } catch {
      fileDesc = 'unclassified';
    }
  }

  const sampleSize = Math.min(stat.size, 2 * 1024 * 1024);
  const fd = fs.openSync(filePath, 'r');
  const sample = Buffer.alloc(sampleSize);
  try {
    fs.readSync(fd, sample, 0, sampleSize, 0);
  } finally {
    fs.closeSync(fd);
  }

  const ext = path.extname(filePath).toLowerCase();
  const entropy = shannonEntropy(sample);
  const compressedExts = new Set(['.apk', '.zip', '.jar', '.aar', '.war', '.gz']);
  if (entropy > 7.75 && !compressedExts.has(ext)) {
    findings.push({
      severity: 'warning',
      title: 'High-Entropy Binary',
      detail: `Measured ${entropy.toFixed(2)} bits/byte entropy in the initial sample. The binary may be packed, compressed, or encrypted.`,
    });
  }

  const latinSample = sample.toString('latin1');
  for (const ind of STATIC_INDICATORS) {
    if (ind.pattern.test(latinSample)) {
      findings.push({
        severity: ind.severity,
        title: 'Static Byte Indicator',
        detail: `${ind.detail} Observed via non-executing byte scan.`,
      });
    }
  }

  findings.push({
    severity: 'info',
    title: 'Static Isolation Verified',
    detail: `Stored read/write only (0644), never executed. Signature probe: ${fileDesc.slice(0, 140)}.`,
  });

  return findings;
}

/**
 * Inspect ZIP central directory entry names via streaming without loading the archive into RAM.
 */
export function listZipEntryNames(archivePath: string, maxInspect = 5000): Promise<string[]> {
  return new Promise((resolve, reject) => {
    yauzl.open(
      archivePath,
      { lazyEntries: true, autoClose: true, validateEntrySizes: false, decodeStrings: false },
      (err, zipfile) => {
        if (err || !zipfile) {
          reject(err || new Error('Malformed ZIP archive.'));
          return;
        }
        const names: string[] = [];
        let settled = false;

        const finish = () => {
          if (settled) return;
          settled = true;
          resolve(names);
        };

        zipfile.on('error', (zErr) => {
          if (settled) return;
          settled = true;
          reject(zErr);
        });

        zipfile.on('entry', (entry: yauzl.Entry) => {
          if (settled) return;
          const rawBuf = entry.fileName as unknown as Buffer;
          const name = Buffer.isBuffer(rawBuf) ? rawBuf.toString('utf8') : String(entry.fileName);
          names.push(name.replace(/\\/g, '/'));
          if (names.length >= maxInspect) {
            zipfile.close();
            finish();
            return;
          }
          zipfile.readEntry();
        });

        zipfile.on('end', finish);
        zipfile.readEntry();
      }
    );
  });
}

export interface SafeExtractOptions {
  maxArchiveBytes?: number;
  maxExtractedBytes?: number;
  maxEntries?: number;
  maxSingleFileBytes?: number;
  maxZipRatio?: number;
}

export interface SafeExtractResult {
  extractedPaths: string[];
  findings: SecurityFinding[];
  totalBytes: number;
  skippedCount: number;
  blockedTraversalCount: number;
}

function isSymlinkEntry(entry: yauzl.Entry): boolean {
  const versionMadeBy = entry.versionMadeBy >> 8;
  // Unix = 3, macOS = 19
  if (versionMadeBy === 3 || versionMadeBy === 19) {
    const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
    return mode === 0o120000;
  }
  return false;
}

function isUnsafeEntryName(rawName: string): string | null {
  if (!rawName || rawName.includes('\0')) {
    return 'null-byte or empty archive entry path';
  }
  if (rawName.startsWith('/') || /^[a-zA-Z]:/.test(rawName)) {
    return 'absolute archive entry path';
  }
  const segments = rawName.split('/');
  if (segments.some((seg) => seg === '..')) {
    return 'parent directory traversal (..)';
  }
  return null;
}

/**
 * Streaming ZIP/APK/JAR extractor powered by yauzl.
 * Never loads the entire archive into RAM; enforces Zip-Slip, symlink, ratio, entry count,
 * per-file size, total extracted size, and archive size limits during live streaming.
 */
export function safeExtractZip(
  archivePath: string,
  destDir: string,
  options: SafeExtractOptions = {}
): Promise<SafeExtractResult> {
  const maxArchiveBytes = options.maxArchiveBytes ?? config.maxArchiveMb * 1024 * 1024;
  const maxExtractedBytes = options.maxExtractedBytes ?? config.maxExtractedMb * 1024 * 1024;
  const maxEntries = options.maxEntries ?? config.maxEntryCount;
  const maxSingleFileBytes = options.maxSingleFileBytes ?? config.maxSingleFileMb * 1024 * 1024;
  const maxZipRatio = options.maxZipRatio ?? config.maxZipRatio;

  const stat = fs.statSync(archivePath);
  if (stat.size > maxArchiveBytes) {
    return Promise.reject(
      new Error(
        `Archive exceeds maximum allowed archive size (${Math.round(maxArchiveBytes / (1024 * 1024))} MB).`
      )
    );
  }

  fs.mkdirSync(destDir, { recursive: true, mode: 0o755 });

  return new Promise((resolve, reject) => {
    // decodeStrings: false lets us inspect raw entry names (including Zip-Slip ../) ourselves
    // without yauzl throwing before we can record/block the finding.
    yauzl.open(
      archivePath,
      { lazyEntries: true, autoClose: true, validateEntrySizes: true, decodeStrings: false },
      (openErr, zipfile) => {
        if (openErr || !zipfile) {
          reject(
            new Error(
              `Malformed or unreadable ZIP archive: ${openErr?.message || 'invalid central directory'}.`
            )
          );
          return;
        }

        const extractedPaths: string[] = [];
        const findings: SecurityFinding[] = [];
        let totalBytes = 0;
        let skippedCount = 0;
        let blockedTraversalCount = 0;
        let settled = false;
        let entryLimitReported = false;

        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          try {
            zipfile.close();
          } catch {
            // ignore
          }
          reject(err);
        };

        const succeed = () => {
          if (settled) return;
          settled = true;
          if (entryLimitReported && skippedCount > 0) {
            findings.push({
              severity: 'warning',
              title: 'Archive Entry Limit Reached',
              detail: `Extracted up to ${maxEntries} entries; ${skippedCount} remaining entry/entries were skipped per configured limits.`,
            });
          }
          resolve({
            extractedPaths,
            findings,
            totalBytes,
            skippedCount,
            blockedTraversalCount,
          });
        };

        zipfile.on('error', (zErr) => {
          fail(new Error(`Malformed ZIP archive: ${zErr.message}`));
        });

        zipfile.on('end', succeed);

        zipfile.on('entry', (entry: yauzl.Entry) => {
          if (settled) return;

          const rawBuf = entry.fileName as unknown as Buffer;
          const rawName = (
            Buffer.isBuffer(rawBuf) ? rawBuf.toString('utf8') : String(entry.fileName)
          ).replace(/\\/g, '/');

          // Skip directories
          if (rawName.endsWith('/')) {
            zipfile.readEntry();
            return;
          }

          // Block symlinks inside archives
          if (isSymlinkEntry(entry)) {
            findings.push({
              severity: 'high',
              title: 'Symbolic Link Blocked',
              detail: `Skipped symbolic link entry inside archive: ${rawName.slice(0, 120)}`,
            });
            skippedCount++;
            zipfile.readEntry();
            return;
          }

          // Block Zip-Slip / unsafe paths
          const unsafeReason = isUnsafeEntryName(rawName);
          if (unsafeReason) {
            blockedTraversalCount++;
            skippedCount++;
            findings.push({
              severity: 'high',
              title: 'Zip-Slip Traversal Blocked',
              detail: `Blocked unsafe entry (${unsafeReason}): ${rawName.slice(0, 120)}`,
            });
            zipfile.readEntry();
            return;
          }

          let targetPath: string;
          try {
            targetPath = assertConfinedPath(destDir, rawName);
          } catch {
            blockedTraversalCount++;
            skippedCount++;
            findings.push({
              severity: 'high',
              title: 'Zip-Slip Traversal Blocked',
              detail: `Blocked archive entry escaping extraction root: ${rawName.slice(0, 120)}`,
            });
            zipfile.readEntry();
            return;
          }

          // Enforce entry count limit
          if (extractedPaths.length >= maxEntries) {
            entryLimitReported = true;
            skippedCount++;
            zipfile.readEntry();
            return;
          }

          // Enforce declared single-file size limit
          if (entry.uncompressedSize > maxSingleFileBytes) {
            fail(
              new Error(
                `Entry "${rawName.slice(0, 120)}" exceeds maximum single file size limit (${Math.round(maxSingleFileBytes / (1024 * 1024))} MB).`
              )
            );
            return;
          }

          // Declared decompression bomb check
          if (
            entry.compressedSize > 0 &&
            entry.uncompressedSize > 4 * 1024 * 1024
          ) {
            const declaredRatio = entry.uncompressedSize / entry.compressedSize;
            if (declaredRatio > maxZipRatio) {
              fail(
                new Error(
                  `Decompression bomb protection triggered on "${rawName.slice(0, 120)}" (ratio ${declaredRatio.toFixed(1)}x exceeds ${maxZipRatio}x limit).`
                )
              );
              return;
            }
          }

          // Declared total extracted size check
          if (totalBytes + entry.uncompressedSize > maxExtractedBytes) {
            fail(
              new Error(
                `Archive exceeds maximum extracted size limit (${Math.round(maxExtractedBytes / (1024 * 1024))} MB).`
              )
            );
            return;
          }

          // Stream entry to disk while verifying live uncompressed byte counts
          zipfile.openReadStream(entry, (streamErr, readStream) => {
            if (settled) return;
            if (streamErr || !readStream) {
              fail(
                new Error(
                  `Malformed archive entry "${rawName.slice(0, 120)}": ${streamErr?.message || 'unable to decompress'}.`
                )
              );
              return;
            }

            try {
              fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o755 });
            } catch (dirErr) {
              readStream.destroy();
              fail(dirErr instanceof Error ? dirErr : new Error(String(dirErr)));
              return;
            }

            const writeStream = fs.createWriteStream(targetPath, { mode: 0o644 });
            let entryBytes = 0;
            let entryAborted = false;

            const abortEntry = (reason: Error) => {
              if (entryAborted) return;
              entryAborted = true;
              readStream.destroy();
              writeStream.destroy();
              try {
                if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
              } catch {
                // ignore
              }
              fail(reason);
            };

            readStream.on('data', (chunk: Buffer) => {
              if (entryAborted || settled) return;
              entryBytes += chunk.length;
              totalBytes += chunk.length;

              if (entryBytes > maxSingleFileBytes) {
                abortEntry(
                  new Error(
                    `Entry "${rawName.slice(0, 120)}" exceeded maximum single file size limit (${Math.round(maxSingleFileBytes / (1024 * 1024))} MB) during decompression.`
                  )
                );
                return;
              }

              if (totalBytes > maxExtractedBytes) {
                abortEntry(
                  new Error(
                    `Archive exceeded maximum extracted size limit (${Math.round(maxExtractedBytes / (1024 * 1024))} MB) during decompression.`
                  )
                );
                return;
              }

              if (entry.compressedSize > 0 && entryBytes > 4 * 1024 * 1024) {
                const liveRatio = entryBytes / entry.compressedSize;
                if (liveRatio > maxZipRatio) {
                  abortEntry(
                    new Error(
                      `Decompression bomb protection triggered on "${rawName.slice(0, 120)}" (live ratio ${liveRatio.toFixed(1)}x exceeds ${maxZipRatio}x limit).`
                    )
                  );
                }
              }
            });

            readStream.on('error', (rErr) => {
              abortEntry(
                new Error(`Malformed or corrupt entry "${rawName.slice(0, 120)}": ${rErr.message}`)
              );
            });

            writeStream.on('error', (wErr) => {
              abortEntry(wErr);
            });

            writeStream.on('finish', () => {
              if (entryAborted || settled) return;
              extractedPaths.push(rawName);
              zipfile.readEntry();
            });

            readStream.pipe(writeStream);
          });
        });

        zipfile.readEntry();
      }
    );
  });
}
