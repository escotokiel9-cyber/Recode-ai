import fs from 'node:fs';
import path from 'node:path';

const RES_STRING_POOL_TYPE = 0x0001;
const RES_TABLE_TYPE = 0x0002;
const RES_TABLE_PACKAGE_TYPE = 0x0200;
const UTF8_FLAG = 1 << 8;

// Cap inspection buffer so massive resources.arsc files never blow container RAM
const MAX_ARSC_INSPECT_BYTES = 16 * 1024 * 1024;

export interface ArscSummary {
  valid: boolean;
  fileSizeBytes: number;
  truncatedRead: boolean;
  declaredPackageCount: number;
  globalStringCount: number;
  packages: Array<{ id: number; name: string }>;
  sampleStrings: string[];
  warnings: string[];
}

function readUtf8Length(buf: Buffer, offset: number): { len: number; next: number } {
  if (offset >= buf.length) return { len: 0, next: offset };
  const first = buf[offset];
  if ((first & 0x80) !== 0 && offset + 1 < buf.length) {
    const second = buf[offset + 1];
    return { len: ((first & 0x7f) << 8) | second, next: offset + 2 };
  }
  return { len: first, next: offset + 1 };
}

function readUtf16Length(buf: Buffer, offset: number): { len: number; next: number } {
  if (offset + 2 > buf.length) return { len: 0, next: offset };
  const first = buf.readUInt16LE(offset);
  if ((first & 0x8000) !== 0 && offset + 4 <= buf.length) {
    const second = buf.readUInt16LE(offset + 2);
    return { len: ((first & 0x7fff) << 16) | second, next: offset + 4 };
  }
  return { len: first, next: offset + 2 };
}

export function inspectResourcesArsc(arscPath: string, reportOutPath: string): ArscSummary {
  const warnings: string[] = [];
  const stat = fs.statSync(arscPath);
  const readLen = Math.min(stat.size, MAX_ARSC_INSPECT_BYTES);
  const truncatedRead = stat.size > MAX_ARSC_INSPECT_BYTES;
  const buf = Buffer.alloc(readLen);

  const fd = fs.openSync(arscPath, 'r');
  try {
    fs.readSync(fd, buf, 0, readLen, 0);
  } finally {
    fs.closeSync(fd);
  }

  if (buf.length < 12 || buf.readUInt16LE(0) !== RES_TABLE_TYPE) {
    const msg = 'resources.arsc does not begin with a valid Android RES_TABLE header (0x0002).';
    warnings.push(msg);
    writeArscReport(reportOutPath, {
      valid: false,
      fileSizeBytes: stat.size,
      truncatedRead,
      declaredPackageCount: 0,
      globalStringCount: 0,
      packages: [],
      sampleStrings: [],
      warnings,
    });
    return {
      valid: false,
      fileSizeBytes: stat.size,
      truncatedRead,
      declaredPackageCount: 0,
      globalStringCount: 0,
      packages: [],
      sampleStrings: [],
      warnings,
    };
  }

  if (truncatedRead) {
    warnings.push(
      `resources.arsc is ${(stat.size / (1024 * 1024)).toFixed(1)} MB; inspected only the first ${MAX_ARSC_INSPECT_BYTES / (1024 * 1024)} MB to bound memory usage.`
    );
  }

  const headerSize = buf.readUInt16LE(2);
  const declaredSize = buf.readUInt32LE(4);
  const declaredPackageCount = buf.readUInt32LE(8);
  const limit = Math.min(declaredSize, buf.length);

  let globalStringCount = 0;
  const sampleStrings: string[] = [];
  const packages: Array<{ id: number; name: string }> = [];

  let offset = headerSize;
  while (offset + 8 <= limit) {
    const chunkType = buf.readUInt16LE(offset);
    const chunkHeaderSize = buf.readUInt16LE(offset + 2);
    const chunkSize = buf.readUInt32LE(offset + 4);
    if (chunkSize < 8) break;
    const chunkEnd = Math.min(offset + chunkSize, limit);

    if (chunkType === RES_STRING_POOL_TYPE && chunkEnd - offset >= 28 && globalStringCount === 0) {
      globalStringCount = buf.readUInt32LE(offset + 8);
      const flags = buf.readUInt32LE(offset + 16);
      const stringsStart = buf.readUInt32LE(offset + 20);
      const isUtf8 = (flags & UTF8_FLAG) !== 0;

      const maxSample = Math.min(globalStringCount, 120);
      for (let i = 0; i < maxSample; i++) {
        const idxPos = offset + chunkHeaderSize + i * 4;
        if (idxPos + 4 > chunkEnd) break;
        const rel = buf.readUInt32LE(idxPos);
        const strPos = offset + stringsStart + rel;
        if (strPos >= chunkEnd) continue;
        let val = '';
        if (isUtf8) {
          const c1 = readUtf8Length(buf, strPos);
          const c2 = readUtf8Length(buf, c1.next);
          const end = Math.min(c2.next + c2.len, chunkEnd);
          val = buf.subarray(c2.next, end).toString('utf8');
        } else {
          const c1 = readUtf16Length(buf, strPos);
          const end = Math.min(c1.next + c1.len * 2, chunkEnd);
          val = buf.subarray(c1.next, end).toString('utf16le');
        }
        const cleaned = val.replace(/\r?\n/g, ' ').trim();
        if (cleaned.length >= 2) {
          sampleStrings.push(cleaned.slice(0, 140));
        }
      }
    } else if (chunkType === RES_TABLE_PACKAGE_TYPE && chunkEnd - offset >= 268) {
      const pkgId = buf.readUInt32LE(offset + 8);
      const nameBuf = buf.subarray(offset + 12, offset + 12 + 256);
      const rawName = nameBuf.toString('utf16le');
      const nul = rawName.indexOf('\u0000');
      const name = (nul >= 0 ? rawName.slice(0, nul) : rawName).trim();
      if (name) {
        packages.push({ id: pkgId, name });
      }
    }

    if (offset + chunkSize > limit) break;
    offset += chunkSize;
  }

  const summary: ArscSummary = {
    valid: true,
    fileSizeBytes: stat.size,
    truncatedRead,
    declaredPackageCount,
    globalStringCount,
    packages,
    sampleStrings,
    warnings,
  };
  writeArscReport(reportOutPath, summary);
  return summary;
}

function writeArscReport(reportOutPath: string, summary: ArscSummary): void {
  const lines = [
    '========================================================================',
    'ReCode AI Compiled Resource Table Summary (resources.arsc)',
    'NOTICE: resources.arsc is a compiled binary Android resource index.',
    'Full symbolic XML value reconstruction (values/strings.xml, styles.xml,',
    'and @drawable/@string ID resolution) requires apktool or aapt2.',
    '========================================================================',
    '',
    `Valid Header           : ${summary.valid ? 'Yes (RES_TABLE 0x0002)' : 'No'}`,
    `File Size              : ${summary.fileSizeBytes.toLocaleString()} bytes`,
    `Inspection Mode        : ${summary.truncatedRead ? 'Bounded prefix read (large file)' : 'Complete file'}`,
    `Declared Packages      : ${summary.declaredPackageCount}`,
    `Global String Pool Size: ${summary.globalStringCount.toLocaleString()}`,
    '',
    '--- Resource Packages ---',
    ...(summary.packages.length > 0
      ? summary.packages.map((p) => `  - [0x${p.id.toString(16).padStart(2, '0')}] ${p.name}`)
      : ['  (none parsed)']),
    '',
  ];

  if (summary.warnings.length > 0) {
    lines.push('--- Warnings ---');
    for (const w of summary.warnings) lines.push(`  [WARNING] ${w}`);
    lines.push('');
  }

  lines.push(`--- Sample Global Resource Strings (${summary.sampleStrings.length} of ${summary.globalStringCount}) ---`);
  for (const s of summary.sampleStrings) {
    lines.push(`  ${s}`);
  }
  lines.push('');

  fs.mkdirSync(path.dirname(reportOutPath), { recursive: true, mode: 0o755 });
  fs.writeFileSync(reportOutPath, lines.join('\n'), { encoding: 'utf8', mode: 0o644 });
}
