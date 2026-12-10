import fs from 'node:fs';
import path from 'node:path';
import { listZipEntryNames } from '../security.ts';

export interface FormatIdentification {
  format: string;
  confidence: string;
}

export async function identifyFileFormat(filePath: string): Promise<FormatIdentification> {
  const fd = fs.openSync(filePath, 'r');
  const header = Buffer.alloc(16);
  let bytesRead = 0;
  try {
    bytesRead = fs.readSync(fd, header, 0, 16, 0);
  } finally {
    fs.closeSync(fd);
  }

  const ext = path.extname(filePath).toLowerCase();

  // ELF / .so shared library
  if (
    bytesRead >= 5 &&
    header[0] === 0x7f &&
    header[1] === 0x45 &&
    header[2] === 0x4c &&
    header[3] === 0x46
  ) {
    const bits = header[4] === 2 ? '64-bit' : header[4] === 1 ? '32-bit' : 'unknown width';
    return {
      format: 'ELF / Shared Library (.so)',
      confidence: `Confirmed via ELF magic bytes (7F 45 4C 46, ${bits})`,
    };
  }

  // Android DEX bytecode
  if (
    bytesRead >= 8 &&
    header[0] === 0x64 &&
    header[1] === 0x65 &&
    header[2] === 0x78 &&
    header[3] === 0x0a
  ) {
    const ver = header.subarray(4, 7).toString('ascii').replace(/[^0-9]/g, '');
    return {
      format: 'Android DEX Bytecode (.dex)',
      confidence: `Confirmed via Dalvik DEX header (version ${ver || 'unknown'})`,
    };
  }

  // JVM .class bytecode
  if (
    bytesRead >= 4 &&
    header[0] === 0xca &&
    header[1] === 0xfe &&
    header[2] === 0xba &&
    header[3] === 0xbe
  ) {
    return {
      format: 'Java Class Bytecode (.class)',
      confidence: 'Confirmed via JVM CAFEBABE magic header',
    };
  }

  // WebAssembly
  if (
    bytesRead >= 4 &&
    header[0] === 0x00 &&
    header[1] === 0x61 &&
    header[2] === 0x73 &&
    header[3] === 0x6d
  ) {
    return {
      format: 'WebAssembly Module (.wasm)',
      confidence: 'Confirmed via WASM magic header (00 61 73 6D)',
    };
  }

  // ZIP-based archives (APK, AAR, JAR, WAR, ZIP) via streaming central-directory read
  if (
    bytesRead >= 4 &&
    header[0] === 0x50 &&
    header[1] === 0x4b &&
    ((header[2] === 0x03 && header[3] === 0x04) || (header[2] === 0x05 && header[3] === 0x06))
  ) {
    try {
      const names = await listZipEntryNames(filePath, 4000);
      const nameSet = new Set(names);

      const hasManifest = nameSet.has('AndroidManifest.xml');
      const hasDex = names.some((n) => /^classes\d*\.dex$/i.test(n));
      const hasClassesJar = nameSet.has('classes.jar');
      const hasArsc = nameSet.has('resources.arsc');

      if ((ext === '.aar' || (hasManifest && hasClassesJar && !hasDex))) {
        return {
          format: 'Android Library Archive (.aar)',
          confidence: 'Confirmed via PKZIP central directory + AndroidManifest.xml / classes.jar',
        };
      }
      if (hasManifest || hasDex || (hasArsc && ext === '.apk')) {
        return {
          format: 'Android Package (.apk)',
          confidence: 'Confirmed via PKZIP central directory + AndroidManifest.xml / DEX entries',
        };
      }
      if (
        nameSet.has('META-INF/MANIFEST.MF') ||
        names.some((n) => n.endsWith('.class')) ||
        ext === '.jar' ||
        ext === '.war'
      ) {
        return {
          format: ext === '.war' ? 'Web Application Archive (.war)' : 'Java Archive (.jar)',
          confidence: 'Confirmed via PKZIP central directory + META-INF / JVM .class entries',
        };
      }
      return {
        format: 'ZIP Archive (.zip)',
        confidence: 'Confirmed via PKZIP central directory structure',
      };
    } catch {
      return {
        format: 'Corrupted ZIP Archive',
        confidence: 'PKZIP magic bytes detected, but central directory is malformed or truncated',
      };
    }
  }

  // Binary Android XML standalone
  if (
    bytesRead >= 4 &&
    header[0] === 0x03 &&
    header[1] === 0x00 &&
    header[2] === 0x08 &&
    header[3] === 0x00
  ) {
    return {
      format: 'Android Binary XML (.xml)',
      confidence: 'Confirmed via AXML chunk header (0x0003)',
    };
  }

  if (ext === '.so' || ext === '.o' || ext === '.a') {
    return {
      format: `Native Binary (${ext})`,
      confidence: 'Extension suggests native binary; header is not standard ELF',
    };
  }

  return {
    format: `Raw / Unrecognized Binary (${ext || 'no extension'})`,
    confidence: 'Magic bytes did not match APK, JAR, ZIP, DEX, CLASS, or ELF',
  };
}
