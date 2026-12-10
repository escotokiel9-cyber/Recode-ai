import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { config } from '../config.ts';
import type { AnalysisMetrics } from '../../src/types.ts';
import type { BaseAnalyzer, ProgressCallback } from './base.ts';

const ELF_MACHINES: Record<number, string> = {
  0x03: 'x86 (i386)',
  0x08: 'MIPS',
  0x14: 'PowerPC',
  0x15: 'PowerPC64',
  0x28: 'ARM (armeabi-v7a)',
  0x3e: 'x86-64 (AMD64)',
  0xb7: 'AArch64 (arm64-v8a)',
  0xf3: 'RISC-V',
};

const ELF_TYPES: Record<number, string> = {
  1: 'ET_REL (Relocatable)',
  2: 'ET_EXEC (Executable)',
  3: 'ET_DYN (Shared Object / PIE)',
  4: 'ET_CORE (Core file)',
};

export interface ElfInspectionResult {
  architecture: string;
  bits: string;
  endianness: string;
  elfType: string;
  neededLibs: string[];
  exportedSymbols: string[];
  importedSymbols: string[];
  sections: string[];
  hasDebugInfo: boolean;
  warnings: string[];
}

export function extractPrintableStrings(buf: Buffer, minLen = 5, maxCount = 350): string[] {
  const results: string[] = [];
  const seen = new Set<string>();
  let current = '';

  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b >= 0x20 && b <= 0x7e) {
      current += String.fromCharCode(b);
    } else {
      if (current.length >= minLen) {
        const trimmed = current.trim();
        if (trimmed.length >= minLen && !seen.has(trimmed)) {
          seen.add(trimmed);
          results.push(trimmed.slice(0, 200));
          if (results.length >= maxCount) return results;
        }
      }
      current = '';
    }
  }
  if (current.length >= minLen && results.length < maxCount) {
    const trimmed = current.trim();
    if (trimmed.length >= minLen && !seen.has(trimmed)) {
      results.push(trimmed.slice(0, 200));
    }
  }
  return results;
}

export function inspectElfBinary(elfPath: string, reportOutPath: string): ElfInspectionResult {
  const result: ElfInspectionResult = {
    architecture: 'Unknown',
    bits: 'Unknown',
    endianness: 'Unknown',
    elfType: 'Unknown',
    neededLibs: [],
    exportedSymbols: [],
    importedSymbols: [],
    sections: [],
    hasDebugInfo: false,
    warnings: [],
  };

  const name = path.basename(elfPath);
  const lines: string[] = [
    '========================================================================',
    `ReCode AI Native ELF Inspection Report: ${name}`,
    'NOTICE: Compiled native binaries (.so / ELF) cannot be losslessly',
    'converted back into original C/C++ source code. This report provides',
    'verified ELF headers, sections, dynamic dependencies, symbols, strings,',
    'and disassembly excerpts collected without executing the binary.',
    '========================================================================',
    '',
  ];

  try {
    const stat = fs.statSync(elfPath);
    const fd = fs.openSync(elfPath, 'r');
    const hdr = Buffer.alloc(Math.min(64, stat.size));
    try {
      fs.readSync(fd, hdr, 0, hdr.length, 0);
    } finally {
      fs.closeSync(fd);
    }

    if (
      hdr.length < 52 ||
      hdr[0] !== 0x7f ||
      hdr[1] !== 0x45 ||
      hdr[2] !== 0x4c ||
      hdr[3] !== 0x46
    ) {
      throw new Error('File does not begin with a valid ELF magic header (7F 45 4C 46).');
    }

    const is64 = hdr[4] === 2;
    const isLE = hdr[5] === 1;
    result.bits = is64 ? '64-bit' : '32-bit';
    result.endianness = isLE ? 'Little Endian' : 'Big Endian';

    const readU16 = (off: number) => (isLE ? hdr.readUInt16LE(off) : hdr.readUInt16BE(off));
    const readU32 = (off: number) => (isLE ? hdr.readUInt32LE(off) : hdr.readUInt32BE(off));
    const eType = readU16(16);
    const eMachine = readU16(18);
    result.elfType = ELF_TYPES[eType] ?? `Type 0x${eType.toString(16)}`;
    result.architecture = ELF_MACHINES[eMachine] ?? `Machine 0x${eMachine.toString(16)}`;

    let entryHex = '0x0';
    if (is64 && hdr.length >= 32) {
      const entry = isLE ? hdr.readBigUInt64LE(24) : hdr.readBigUInt64BE(24);
      entryHex = `0x${entry.toString(16)}`;
    } else {
      entryHex = `0x${readU32(24).toString(16)}`;
    }

    lines.push(`File Size    : ${stat.size} bytes`);
    lines.push(`ELF Type     : ${result.elfType}`);
    lines.push(`Architecture : ${result.architecture} (${result.bits}, ${result.endianness})`);
    lines.push(`Entry Point  : ${entryHex}`);
    lines.push('');

    // Use readelf safely via execFileSync (never shell: true, never executes binary)
    if (config.availableTools.includes('readelf')) {
      try {
        const secOut = execFileSync('readelf', ['-S', '-W', '--', elfPath], {
          encoding: 'utf8',
          timeout: 10000,
          maxBuffer: 4 * 1024 * 1024,
        });
        lines.push('--- ELF Sections (readelf -S) ---');
        const secLines = secOut.split('\n');
        for (const sl of secLines) {
          const m = sl.match(/^\s*\[\s*\d+\]\s+(\S+)\s+(\S+)\s+[0-9a-f]+\s+[0-9a-f]+\s+([0-9a-f]+)/i);
          if (m) {
            const secName = m[1];
            const secType = m[2];
            const secSize = parseInt(m[3], 16);
            result.sections.push(secName);
            if (secName.startsWith('.debug')) result.hasDebugInfo = true;
            lines.push(`  ${secName.padEnd(26)} ${secType.padEnd(16)} ${secSize} bytes`);
          }
        }
        lines.push('');
      } catch {
        // Continue if section header table is stripped
      }

      try {
        const dynOut = execFileSync('readelf', ['-d', '-W', '--', elfPath], {
          encoding: 'utf8',
          timeout: 10000,
          maxBuffer: 2 * 1024 * 1024,
        });
        for (const dl of dynOut.split('\n')) {
          const m = dl.match(/\(NEEDED\)\s+Shared library:\s+\[([^\]]+)\]/);
          if (m) result.neededLibs.push(m[1]);
        }
      } catch {
        // No dynamic section
      }

      try {
        const symOut = execFileSync('readelf', ['--syms', '--wide', '-C', '--', elfPath], {
          encoding: 'utf8',
          timeout: 12000,
          maxBuffer: 6 * 1024 * 1024,
        });
        const expSet = new Set<string>();
        const impSet = new Set<string>();
        for (const sl of symOut.split('\n')) {
          const m = sl.match(
            /^\s*\d+:\s+[0-9a-f]+\s+\d+\s+(\S+)\s+(\S+)\s+\S+\s+(\S+)\s+(.+)$/i
          );
          if (!m) continue;
          const ndx = m[3];
          const symName = m[4].trim();
          if (!symName || symName.startsWith('[')) continue;
          if (ndx === 'UND') {
            impSet.add(symName);
          } else {
            expSet.add(symName);
          }
        }
        result.exportedSymbols = Array.from(expSet).sort();
        result.importedSymbols = Array.from(impSet).sort();
      } catch {
        // Symbol table unavailable
      }
    }

    if (!result.hasDebugInfo) {
      const warn = `${name}: DWARF debug sections are absent (stripped binary). Original C/C++ source lines and local variable names are not present.`;
      result.warnings.push(warn);
      lines.push(`[WARNING] ${warn}`, '');
    }

    lines.push(`--- Dynamic Library Dependencies (${result.neededLibs.length}) ---`);
    if (result.neededLibs.length === 0) {
      lines.push('  (none detected)');
    } else {
      for (const lib of result.neededLibs) {
        lines.push(`  - ${lib}`);
      }
    }
    lines.push('');

    lines.push(`--- Exported / Defined Symbols (${result.exportedSymbols.length}) ---`);
    for (const s of result.exportedSymbols.slice(0, 250)) {
      lines.push(`  + ${s}`);
    }
    if (result.exportedSymbols.length > 250) {
      lines.push(`  ... (${result.exportedSymbols.length - 250} additional symbols omitted)`);
    }
    lines.push('');

    lines.push(`--- Imported / Undefined Symbols (${result.importedSymbols.length}) ---`);
    for (const s of result.importedSymbols.slice(0, 250)) {
      lines.push(`  ? ${s}`);
    }
    if (result.importedSymbols.length > 250) {
      lines.push(`  ... (${result.importedSymbols.length - 250} additional symbols omitted)`);
    }
    lines.push('');

    // Extract printable strings sample (capped at 4MB read)
    const sampleLen = Math.min(stat.size, 4 * 1024 * 1024);
    const sampleBuf = Buffer.alloc(sampleLen);
    const sfd = fs.openSync(elfPath, 'r');
    try {
      fs.readSync(sfd, sampleBuf, 0, sampleLen, 0);
    } finally {
      fs.closeSync(sfd);
    }
    const strings = extractPrintableStrings(sampleBuf, 5, 300);
    lines.push(`--- Extracted Printable Strings (first ${strings.length}) ---`);
    for (const str of strings) {
      lines.push(`  ${str}`);
    }
    lines.push('');

    // Optional objdump disassembly excerpt (capped at 200 lines)
    if (config.availableTools.includes('objdump')) {
      try {
        const disOut = execFileSync(
          'objdump',
          ['-d', '-C', '--no-show-raw-insn', '--', elfPath],
          {
            encoding: 'utf8',
            timeout: 12000,
            maxBuffer: 4 * 1024 * 1024,
          }
        );
        const excerpt = disOut.split('\n').slice(0, 200);
        if (excerpt.length > 5) {
          lines.push('--- Disassembly Preview (first 200 lines via objdump) ---');
          lines.push(...excerpt);
        }
      } catch {
        lines.push('--- Disassembly Preview ---');
        lines.push(
          `  Disassembly skipped: host objdump may not support target architecture (${result.architecture}).`
        );
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    result.warnings.push(`Failed to inspect ELF binary ${name}: ${msg}`);
    lines.push(`[ERROR] ${msg}`);
  }

  fs.mkdirSync(path.dirname(reportOutPath), { recursive: true, mode: 0o755 });
  fs.writeFileSync(reportOutPath, lines.join('\n') + '\n', { encoding: 'utf8', mode: 0o644 });
  return result;
}

export class ELFAnalyzer implements BaseAnalyzer {
  readonly name = 'elf_native';
  readonly supportedFormats = ['ELF / Shared Library (.so)'];

  canHandle(filePath: string, detectedFormat: string): boolean {
    return detectedFormat.includes('ELF') || path.extname(filePath).toLowerCase() === '.so';
  }

  async analyze(
    inputFile: string,
    outputDir: string,
    _workDir: string,
    detectedFormat: string,
    progress: ProgressCallback
  ): Promise<AnalysisMetrics> {
    progress(45, 'Inspecting ELF headers, sections, symbols, and strings');
    const reportPath = path.join(outputDir, 'native_reports', `${path.basename(inputFile)}.analysis.txt`);
    const info = inspectElfBinary(inputFile, reportPath);

    progress(90, 'Writing native inspection report');
    return {
      detected_format: detectedFormat,
      format_confidence: `Verified ELF ${info.bits} (${info.architecture})`,
      languages_detected: [`Native C/C++ Machine Code (${info.architecture})`],
      recovered_files: 1,
      class_count: info.exportedSymbols.length,
      library_count: info.neededLibs.length,
      libraries: info.neededLibs,
      warnings: info.warnings,
      security_findings: [],
      reconstruction_notes: [
        'Native ELF/.so binaries cannot be reliably reconstructed into original C/C++ source code without debug symbols.',
        'A structured static report containing ELF headers, sections, dynamic library dependencies, symbols, strings, and disassembly preview has been generated.',
      ],
    };
  }
}
