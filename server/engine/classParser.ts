import fs from 'node:fs';
import path from 'node:path';
import type { AnalysisMetrics } from '../../src/types.ts';
import type { BaseAnalyzer, ProgressCallback } from './base.ts';

function jvmVersionLabel(major: number): string {
  const map: Record<number, string> = {
    45: 'Java 1.1',
    49: 'Java 5',
    50: 'Java 6',
    51: 'Java 7',
    52: 'Java 8',
    55: 'Java 11',
    61: 'Java 17',
    65: 'Java 21',
    66: 'Java 22',
    67: 'Java 23',
  };
  return map[major] ?? (major >= 45 ? `Java ${major - 44}` : `Major ${major}`);
}

function parseFieldDescriptor(desc: string, start = 0): { type: string; next: number } {
  let dims = 0;
  let i = start;
  while (desc[i] === '[') {
    dims++;
    i++;
  }
  const suffix = '[]'.repeat(dims);
  const ch = desc[i];
  const prim: Record<string, string> = {
    B: 'byte',
    C: 'char',
    D: 'double',
    F: 'float',
    I: 'int',
    J: 'long',
    S: 'short',
    Z: 'boolean',
    V: 'void',
  };
  if (ch in prim) {
    return { type: `${prim[ch]}${suffix}`, next: i + 1 };
  }
  if (ch === 'L') {
    const semi = desc.indexOf(';', i);
    const end = semi === -1 ? desc.length : semi;
    const cls = desc.slice(i + 1, end).replace(/\//g, '.');
    return { type: `${cls}${suffix}`, next: end + 1 };
  }
  return { type: desc.slice(start), next: desc.length };
}

function parseMethodDescriptor(desc: string): { params: string[]; returnType: string } {
  const params: string[] = [];
  if (!desc.startsWith('(')) return { params, returnType: 'void' };
  let i = 1;
  while (i < desc.length && desc[i] !== ')') {
    const parsed = parseFieldDescriptor(desc, i);
    params.push(parsed.type);
    i = parsed.next;
  }
  const ret = parseFieldDescriptor(desc, i + 1).type;
  return { params, returnType: ret };
}

function classAccess(flags: number, isMember = false): string {
  const out: string[] = [];
  if (flags & 0x0001) out.push('public');
  if (flags & 0x0002) out.push('private');
  if (flags & 0x0004) out.push('protected');
  if (flags & 0x0008) out.push('static');
  if (flags & 0x0010) out.push('final');
  if (flags & 0x0020 && isMember) out.push('synchronized');
  if (flags & 0x0100 && isMember) out.push('native');
  if (flags & 0x0400 && !(flags & 0x0200)) out.push('abstract');
  return out.join(' ');
}

export interface ParsedJavaClass {
  internalName: string;
  javaVersion: string;
  kotlinDetected: boolean;
  reconstructedJava: string;
}

export function parseJvmClassBuffer(buf: Buffer): ParsedJavaClass | null {
  if (
    buf.length < 24 ||
    buf[0] !== 0xca ||
    buf[1] !== 0xfe ||
    buf[2] !== 0xba ||
    buf[3] !== 0xbe
  ) {
    return null;
  }

  try {
    const minor = buf.readUInt16BE(4);
    const major = buf.readUInt16BE(6);
    const cpCount = buf.readUInt16BE(8);

    const utf8Pool = new Map<number, string>();
    const classNameIdx = new Map<number, number>();
    let pos = 10;

    for (let i = 1; i < cpCount && pos < buf.length; i++) {
      const tag = buf[pos++];
      switch (tag) {
        case 1: { // Utf8
          const len = buf.readUInt16BE(pos);
          pos += 2;
          utf8Pool.set(i, buf.subarray(pos, pos + len).toString('utf8'));
          pos += len;
          break;
        }
        case 3: // Integer
        case 4: // Float
        case 9: // Fieldref
        case 10: // Methodref
        case 11: // InterfaceMethodref
        case 12: // NameAndType
        case 17: // Dynamic
        case 18: // InvokeDynamic
          pos += 4;
          break;
        case 5: // Long
        case 6: // Double
          pos += 8;
          i++; // 8-byte constants occupy two slots
          break;
        case 7: { // Class
          classNameIdx.set(i, buf.readUInt16BE(pos));
          pos += 2;
          break;
        }
        case 8: // String
        case 16: // MethodType
        case 19: // Module
        case 20: // Package
          pos += 2;
          break;
        case 15: // MethodHandle
          pos += 3;
          break;
        default:
          return null;
      }
    }

    const resolveClass = (idx: number): string => {
      const ni = classNameIdx.get(idx);
      return ni !== undefined ? utf8Pool.get(ni) ?? 'Unknown' : '';
    };

    const accessFlags = buf.readUInt16BE(pos); pos += 2;
    const thisClass = resolveClass(buf.readUInt16BE(pos)); pos += 2;
    const superClass = resolveClass(buf.readUInt16BE(pos)); pos += 2;

    const ifaceCount = buf.readUInt16BE(pos); pos += 2;
    const interfaces: string[] = [];
    for (let i = 0; i < ifaceCount; i++) {
      interfaces.push(resolveClass(buf.readUInt16BE(pos)).replace(/\//g, '.'));
      pos += 2;
    }

    const fieldCount = buf.readUInt16BE(pos); pos += 2;
    const fields: string[] = [];
    for (let i = 0; i < fieldCount && pos + 8 <= buf.length; i++) {
      const fFlags = buf.readUInt16BE(pos);
      const fName = utf8Pool.get(buf.readUInt16BE(pos + 2)) ?? 'field';
      const fDesc = utf8Pool.get(buf.readUInt16BE(pos + 4)) ?? 'Ljava/lang/Object;';
      const attrCount = buf.readUInt16BE(pos + 6);
      pos += 8;
      for (let a = 0; a < attrCount && pos + 6 <= buf.length; a++) {
        const aLen = buf.readUInt32BE(pos + 2);
        pos += 6 + aLen;
      }
      const mod = classAccess(fFlags, true);
      fields.push(`    ${mod ? `${mod} ` : ''}${parseFieldDescriptor(fDesc).type} ${fName};`);
    }

    const methodCount = buf.readUInt16BE(pos); pos += 2;
    const methods: string[] = [];
    const simpleName = thisClass.split('/').pop() || 'UnknownClass';
    const isInterface = (accessFlags & 0x0200) !== 0;

    for (let i = 0; i < methodCount && pos + 8 <= buf.length; i++) {
      const mFlags = buf.readUInt16BE(pos);
      const mName = utf8Pool.get(buf.readUInt16BE(pos + 2)) ?? 'method';
      const mDesc = utf8Pool.get(buf.readUInt16BE(pos + 4)) ?? '()V';
      const attrCount = buf.readUInt16BE(pos + 6);
      pos += 8;

      let codeBytes = -1;
      let maxStack = 0;
      let maxLocals = 0;
      for (let a = 0; a < attrCount && pos + 6 <= buf.length; a++) {
        const aName = utf8Pool.get(buf.readUInt16BE(pos)) ?? '';
        const aLen = buf.readUInt32BE(pos + 2);
        if (aName === 'Code' && aLen >= 8 && pos + 14 <= buf.length) {
          maxStack = buf.readUInt16BE(pos + 6);
          maxLocals = buf.readUInt16BE(pos + 8);
          codeBytes = buf.readUInt32BE(pos + 10);
        }
        pos += 6 + aLen;
      }

      const { params, returnType } = parseMethodDescriptor(mDesc);
      const paramStr = params.map((p, idx) => `${p} arg${idx}`).join(', ');
      const mod = classAccess(mFlags, true);
      const meta =
        codeBytes >= 0
          ? `JVM bytecode: ${codeBytes} bytes, max_stack=${maxStack}, max_locals=${maxLocals}`
          : 'no bytecode body';

      if (mName === '<clinit>') {
        methods.push(`    static {\n        // ${meta}\n    }`);
      } else if (mName === '<init>') {
        methods.push(`    ${mod ? `${mod} ` : ''}${simpleName}(${paramStr}) {\n        // ${meta}\n    }`);
      } else if (isInterface || (mFlags & 0x0500) !== 0) {
        methods.push(`    ${mod ? `${mod} ` : ''}${returnType} ${mName}(${paramStr});`);
      } else {
        methods.push(`    ${mod ? `${mod} ` : ''}${returnType} ${mName}(${paramStr}) {\n        // ${meta}\n    }`);
      }
    }

    let kotlinDetected = false;
    for (const v of utf8Pool.values()) {
      if (v === 'Lkotlin/Metadata;' || v.includes('kotlin/jvm/internal/Intrinsics')) {
        kotlinDetected = true;
        break;
      }
    }

    const parts = thisClass.split('/');
    const pkg = parts.slice(0, -1).join('.');
    const kind = isInterface ? 'interface' : (accessFlags & 0x4000) ? 'enum' : 'class';
    const javaVer = jvmVersionLabel(major);

    const lines: string[] = [
      '/*',
      ` * RECONSTRUCTED STRUCTURAL SOURCE — Parsed from JVM bytecode (${javaVer}, classfile ${major}.${minor})`,
      ' * Constant pool, fields, and method signatures are verified from bytecode.',
      ' * Statement-level method bodies require a full Java decompiler (e.g., CFR / JADX).',
      ' */',
    ];
    if (pkg) lines.push(`package ${pkg};`, '');

    let header = `${classAccess(accessFlags) ? `${classAccess(accessFlags)} ` : ''}${kind} ${simpleName}`;
    if (superClass && superClass !== 'java/lang/Object' && kind === 'class') {
      header += ` extends ${superClass.replace(/\//g, '.')}`;
    }
    if (interfaces.length > 0) {
      header += ` ${isInterface ? 'extends' : 'implements'} ${interfaces.join(', ')}`;
    }
    lines.push(`${header} {`);
    lines.push(...fields);
    if (fields.length > 0 && methods.length > 0) lines.push('');
    lines.push(...methods);
    lines.push('}', '');

    return {
      internalName: thisClass,
      javaVersion: javaVer,
      kotlinDetected,
      reconstructedJava: lines.join('\n'),
    };
  } catch {
    return null;
  }
}

export class ClassAnalyzer implements BaseAnalyzer {
  readonly name = 'jvm_class';
  readonly supportedFormats = ['Java Class Bytecode (.class)'];

  canHandle(filePath: string, detectedFormat: string): boolean {
    return detectedFormat.includes('.class') || path.extname(filePath).toLowerCase() === '.class';
  }

  async analyze(
    inputFile: string,
    outputDir: string,
    _workDir: string,
    detectedFormat: string,
    progress: ProgressCallback
  ): Promise<AnalysisMetrics> {
    progress(45, 'Parsing JVM constant pool and member descriptors');
    const parsed = parseJvmClassBuffer(fs.readFileSync(inputFile));
    if (!parsed) {
      const report = path.join(outputDir, `${path.basename(inputFile)}.error.txt`);
      fs.writeFileSync(report, 'Could not parse JVM .class bytecode structure.\n', 'utf8');
      return {
        detected_format: detectedFormat,
        format_confidence: 'Header matched, body unreadable',
        languages_detected: ['JVM Bytecode'],
        recovered_files: 1,
        class_count: 0,
        library_count: 0,
        libraries: [],
        warnings: ['Classfile constant pool could not be decoded cleanly.'],
        security_findings: [],
        reconstruction_notes: ['Partial metadata capture only.'],
      };
    }

    const safeRel = parsed.internalName.replace(/[^a-zA-Z0-9_$/-]/g, '_');
    const outPath = path.join(outputDir, 'src', 'java', `${safeRel}.java`);
    fs.mkdirSync(path.dirname(outPath), { recursive: true, mode: 0o755 });
    fs.writeFileSync(outPath, parsed.reconstructedJava, { encoding: 'utf8', mode: 0o644 });

    const langs = [`Java (Reconstructed Structure, ${parsed.javaVersion})`];
    if (parsed.kotlinDetected) langs.push('Kotlin (Compiled to JVM bytecode; shown as Java)');

    progress(90, 'Finalizing reconstructed source');
    return {
      detected_format: detectedFormat,
      format_confidence: `Verified JVM Classfile (${parsed.javaVersion})`,
      languages_detected: langs,
      recovered_files: 1,
      class_count: 1,
      library_count: 0,
      libraries: [],
      warnings: [],
      security_findings: [],
      reconstruction_notes: [
        'Reconstructed Java file accurately captures class hierarchy, fields, and method signatures from JVM bytecode.',
        'Statement-level method bodies are not decompiled; bytecode byte length, max_stack, and max_locals are shown.',
      ],
    };
  }
}
