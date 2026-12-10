import fs from 'node:fs';
import path from 'node:path';
import type { AnalysisMetrics } from '../../src/types.ts';
import type { BaseAnalyzer, ProgressCallback } from './base.ts';
import { writeReconstructionReport } from './reportGenerator.ts';
import { runJadxDecompile } from './toolchains.ts';
import { config } from '../config.ts';

export const MAX_DEX_PARSE_BYTES = 64 * 1024 * 1024;

export interface DexEmitOptions {
  skipJava?: boolean;
  skipSmali?: boolean;
  skipKotlin?: boolean;
}

function readUleb128(buf: Buffer, offset: number): { value: number; next: number } {
  let result = 0;
  let shift = 0;
  let pos = offset;
  for (let i = 0; i < 5 && pos < buf.length; i++) {
    const byte = buf[pos++];
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) break;
    shift += 7;
  }
  return { value: result >>> 0, next: pos };
}

function readSignedIntLE(buf: Buffer, offset: number, size: number): number {
  let val = 0;
  for (let i = 0; i < size && offset + i < buf.length; i++) {
    val |= buf[offset + i] << (i * 8);
  }
  if (size > 0 && size < 4) {
    const signBit = 1 << (size * 8 - 1);
    if (val & signBit) {
      val |= ~((1 << (size * 8)) - 1);
    }
  }
  return val;
}

function readUnsignedIntLE(buf: Buffer, offset: number, size: number): number {
  let val = 0;
  for (let i = 0; i < size && offset + i < buf.length; i++) {
    val += buf[offset + i] * Math.pow(256, i);
  }
  return val >>> 0;
}

function escapeLiteral(str: string): string {
  return str
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')
    .replace(/[\x00-\x1f\x7f]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

const JAVA_LANG_SHORT = new Set([
  'Object',
  'String',
  'CharSequence',
  'Boolean',
  'Byte',
  'Short',
  'Character',
  'Integer',
  'Long',
  'Float',
  'Double',
  'Number',
  'Throwable',
  'Exception',
  'RuntimeException',
  'Error',
  'Class',
  'Runnable',
  'Thread',
  'Comparable',
  'Iterable',
  'Enum',
  'Void',
]);

function descriptorToJavaType(desc: string, shortenJavaLang = true): string {
  if (!desc) return 'void';
  let arrayDim = 0;
  let i = 0;
  while (desc[i] === '[') {
    arrayDim++;
    i++;
  }
  const suffix = '[]'.repeat(arrayDim);
  const core = desc.slice(i);
  switch (core[0]) {
    case 'V':
      return 'void';
    case 'Z':
      return `boolean${suffix}`;
    case 'B':
      return `byte${suffix}`;
    case 'S':
      return `short${suffix}`;
    case 'C':
      return `char${suffix}`;
    case 'I':
      return `int${suffix}`;
    case 'J':
      return `long${suffix}`;
    case 'F':
      return `float${suffix}`;
    case 'D':
      return `double${suffix}`;
    case 'L': {
      const inner = core.slice(1, core.endsWith(';') ? -1 : undefined).replace(/\//g, '.');
      if (shortenJavaLang && inner.startsWith('java.lang.')) {
        const tail = inner.slice('java.lang.'.length);
        if (!tail.includes('.') && JAVA_LANG_SHORT.has(tail)) {
          return `${tail}${suffix}`;
        }
      }
      return `${inner}${suffix}`;
    }
    default:
      return `${core}${suffix}`;
  }
}

function descriptorToKotlinType(desc: string): string {
  if (!desc) return 'Unit';
  let arrayDim = 0;
  let i = 0;
  while (desc[i] === '[') {
    arrayDim++;
    i++;
  }
  const core = desc.slice(i);
  let base: string;
  switch (core[0]) {
    case 'V':
      return 'Unit';
    case 'Z':
      if (arrayDim === 1) return 'BooleanArray';
      base = 'Boolean';
      break;
    case 'B':
      if (arrayDim === 1) return 'ByteArray';
      base = 'Byte';
      break;
    case 'S':
      if (arrayDim === 1) return 'ShortArray';
      base = 'Short';
      break;
    case 'C':
      if (arrayDim === 1) return 'CharArray';
      base = 'Char';
      break;
    case 'I':
      if (arrayDim === 1) return 'IntArray';
      base = 'Int';
      break;
    case 'J':
      if (arrayDim === 1) return 'LongArray';
      base = 'Long';
      break;
    case 'F':
      if (arrayDim === 1) return 'FloatArray';
      base = 'Float';
      break;
    case 'D':
      if (arrayDim === 1) return 'DoubleArray';
      base = 'Double';
      break;
    case 'L': {
      const inner = core.slice(1, core.endsWith(';') ? -1 : undefined).replace(/\//g, '.');
      if (inner === 'java.lang.Object') base = 'Any?';
      else if (inner === 'java.lang.String') base = 'String';
      else if (inner === 'java.lang.CharSequence') base = 'CharSequence';
      else if (inner === 'java.lang.Integer') base = 'Int?';
      else if (inner === 'java.lang.Long') base = 'Long?';
      else if (inner === 'java.lang.Boolean') base = 'Boolean?';
      else if (inner === 'java.lang.Float') base = 'Float?';
      else if (inner === 'java.lang.Double') base = 'Double?';
      else if (inner === 'kotlin.Unit') base = 'Unit';
      else base = inner;
      break;
    }
    default:
      base = core;
  }
  for (let d = 0; d < arrayDim; d++) {
    base = `Array<${base}>`;
  }
  return base;
}

function formatAccessFlags(flags: number, isClass = false): string {
  const parts: string[] = [];
  if (flags & 0x0001) parts.push('public');
  if (flags & 0x0002) parts.push('private');
  if (flags & 0x0004) parts.push('protected');
  if (flags & 0x0008) parts.push('static');
  if (flags & 0x0010) parts.push('final');
  if (flags & 0x0020 && !isClass) parts.push('synchronized');
  if (flags & 0x0100 && !isClass) parts.push('native');
  if (flags & 0x0400 && !(flags & 0x0200)) parts.push('abstract');
  return parts.join(' ');
}

function formatKotlinVisibility(flags: number): string {
  if (flags & 0x0002) return 'private ';
  if (flags & 0x0004) return 'protected ';
  return '';
}

type InsnFormat =
  | '10x'
  | '12x'
  | '11n'
  | '11x'
  | '10t'
  | '20t'
  | '21t'
  | '21s'
  | '21h'
  | '21c_str'
  | '21c_type'
  | '21c_field'
  | '22x'
  | '22t'
  | '22s'
  | '22b'
  | '22c_type'
  | '22c_field'
  | '23x'
  | '30t'
  | '31i'
  | '31t'
  | '31c_str'
  | '32x'
  | '35c_method'
  | '35c_type'
  | '3rc_method'
  | '3rc_type'
  | '51l';

interface OpcodeSpec {
  name: string;
  fmt: InsnFormat;
  units: number;
}

const OPCODE_TABLE: Record<number, OpcodeSpec> = {
  0x00: { name: 'nop', fmt: '10x', units: 1 },
  0x01: { name: 'move', fmt: '12x', units: 1 },
  0x02: { name: 'move/from16', fmt: '22x', units: 2 },
  0x03: { name: 'move/16', fmt: '32x', units: 3 },
  0x04: { name: 'move-wide', fmt: '12x', units: 1 },
  0x05: { name: 'move-wide/from16', fmt: '22x', units: 2 },
  0x06: { name: 'move-wide/16', fmt: '32x', units: 3 },
  0x07: { name: 'move-object', fmt: '12x', units: 1 },
  0x08: { name: 'move-object/from16', fmt: '22x', units: 2 },
  0x09: { name: 'move-object/16', fmt: '32x', units: 3 },
  0x0a: { name: 'move-result', fmt: '11x', units: 1 },
  0x0b: { name: 'move-result-wide', fmt: '11x', units: 1 },
  0x0c: { name: 'move-result-object', fmt: '11x', units: 1 },
  0x0d: { name: 'move-exception', fmt: '11x', units: 1 },
  0x0e: { name: 'return-void', fmt: '10x', units: 1 },
  0x0f: { name: 'return', fmt: '11x', units: 1 },
  0x10: { name: 'return-wide', fmt: '11x', units: 1 },
  0x11: { name: 'return-object', fmt: '11x', units: 1 },
  0x12: { name: 'const/4', fmt: '11n', units: 1 },
  0x13: { name: 'const/16', fmt: '21s', units: 2 },
  0x14: { name: 'const', fmt: '31i', units: 3 },
  0x15: { name: 'const/high16', fmt: '21h', units: 2 },
  0x16: { name: 'const-wide/16', fmt: '21s', units: 2 },
  0x17: { name: 'const-wide/32', fmt: '31i', units: 3 },
  0x18: { name: 'const-wide', fmt: '51l', units: 5 },
  0x19: { name: 'const-wide/high16', fmt: '21h', units: 2 },
  0x1a: { name: 'const-string', fmt: '21c_str', units: 2 },
  0x1b: { name: 'const-string/jumbo', fmt: '31c_str', units: 3 },
  0x1c: { name: 'const-class', fmt: '21c_type', units: 2 },
  0x1d: { name: 'monitor-enter', fmt: '11x', units: 1 },
  0x1e: { name: 'monitor-exit', fmt: '11x', units: 1 },
  0x1f: { name: 'check-cast', fmt: '21c_type', units: 2 },
  0x20: { name: 'instance-of', fmt: '22c_type', units: 2 },
  0x21: { name: 'array-length', fmt: '12x', units: 1 },
  0x22: { name: 'new-instance', fmt: '21c_type', units: 2 },
  0x23: { name: 'new-array', fmt: '22c_type', units: 2 },
  0x24: { name: 'filled-new-array', fmt: '35c_type', units: 3 },
  0x25: { name: 'filled-new-array/range', fmt: '3rc_type', units: 3 },
  0x26: { name: 'fill-array-data', fmt: '31t', units: 3 },
  0x27: { name: 'throw', fmt: '11x', units: 1 },
  0x28: { name: 'goto', fmt: '10t', units: 1 },
  0x29: { name: 'goto/16', fmt: '20t', units: 2 },
  0x2a: { name: 'goto/32', fmt: '30t', units: 3 },
  0x2b: { name: 'packed-switch', fmt: '31t', units: 3 },
  0x2c: { name: 'sparse-switch', fmt: '31t', units: 3 },
  0x2d: { name: 'cmpl-float', fmt: '23x', units: 2 },
  0x2e: { name: 'cmpg-float', fmt: '23x', units: 2 },
  0x2f: { name: 'cmpl-double', fmt: '23x', units: 2 },
  0x30: { name: 'cmpg-double', fmt: '23x', units: 2 },
  0x31: { name: 'cmp-long', fmt: '23x', units: 2 },
  0x32: { name: 'if-eq', fmt: '22t', units: 2 },
  0x33: { name: 'if-ne', fmt: '22t', units: 2 },
  0x34: { name: 'if-lt', fmt: '22t', units: 2 },
  0x35: { name: 'if-ge', fmt: '22t', units: 2 },
  0x36: { name: 'if-gt', fmt: '22t', units: 2 },
  0x37: { name: 'if-le', fmt: '22t', units: 2 },
  0x38: { name: 'if-eqz', fmt: '21t', units: 2 },
  0x39: { name: 'if-nez', fmt: '21t', units: 2 },
  0x3a: { name: 'if-ltz', fmt: '21t', units: 2 },
  0x3b: { name: 'if-gez', fmt: '21t', units: 2 },
  0x3c: { name: 'if-gtz', fmt: '21t', units: 2 },
  0x3d: { name: 'if-lez', fmt: '21t', units: 2 },
  0x44: { name: 'aget', fmt: '23x', units: 2 },
  0x45: { name: 'aget-wide', fmt: '23x', units: 2 },
  0x46: { name: 'aget-object', fmt: '23x', units: 2 },
  0x47: { name: 'aget-boolean', fmt: '23x', units: 2 },
  0x48: { name: 'aget-byte', fmt: '23x', units: 2 },
  0x49: { name: 'aget-char', fmt: '23x', units: 2 },
  0x4a: { name: 'aget-short', fmt: '23x', units: 2 },
  0x4b: { name: 'aput', fmt: '23x', units: 2 },
  0x4c: { name: 'aput-wide', fmt: '23x', units: 2 },
  0x4d: { name: 'aput-object', fmt: '23x', units: 2 },
  0x4e: { name: 'aput-boolean', fmt: '23x', units: 2 },
  0x4f: { name: 'aput-byte', fmt: '23x', units: 2 },
  0x50: { name: 'aput-char', fmt: '23x', units: 2 },
  0x51: { name: 'aput-short', fmt: '23x', units: 2 },
  0x52: { name: 'iget', fmt: '22c_field', units: 2 },
  0x53: { name: 'iget-wide', fmt: '22c_field', units: 2 },
  0x54: { name: 'iget-object', fmt: '22c_field', units: 2 },
  0x55: { name: 'iget-boolean', fmt: '22c_field', units: 2 },
  0x56: { name: 'iget-byte', fmt: '22c_field', units: 2 },
  0x57: { name: 'iget-char', fmt: '22c_field', units: 2 },
  0x58: { name: 'iget-short', fmt: '22c_field', units: 2 },
  0x59: { name: 'iput', fmt: '22c_field', units: 2 },
  0x5a: { name: 'iput-wide', fmt: '22c_field', units: 2 },
  0x5b: { name: 'iput-object', fmt: '22c_field', units: 2 },
  0x5c: { name: 'iput-boolean', fmt: '22c_field', units: 2 },
  0x5d: { name: 'iput-byte', fmt: '22c_field', units: 2 },
  0x5e: { name: 'iput-char', fmt: '22c_field', units: 2 },
  0x5f: { name: 'iput-short', fmt: '22c_field', units: 2 },
  0x60: { name: 'sget', fmt: '21c_field', units: 2 },
  0x61: { name: 'sget-wide', fmt: '21c_field', units: 2 },
  0x62: { name: 'sget-object', fmt: '21c_field', units: 2 },
  0x63: { name: 'sget-boolean', fmt: '21c_field', units: 2 },
  0x64: { name: 'sget-byte', fmt: '21c_field', units: 2 },
  0x65: { name: 'sget-char', fmt: '21c_field', units: 2 },
  0x66: { name: 'sget-short', fmt: '21c_field', units: 2 },
  0x67: { name: 'sput', fmt: '21c_field', units: 2 },
  0x68: { name: 'sput-wide', fmt: '21c_field', units: 2 },
  0x69: { name: 'sput-object', fmt: '21c_field', units: 2 },
  0x6a: { name: 'sput-boolean', fmt: '21c_field', units: 2 },
  0x6b: { name: 'sput-byte', fmt: '21c_field', units: 2 },
  0x6c: { name: 'sput-char', fmt: '21c_field', units: 2 },
  0x6d: { name: 'sput-short', fmt: '21c_field', units: 2 },
  0x6e: { name: 'invoke-virtual', fmt: '35c_method', units: 3 },
  0x6f: { name: 'invoke-super', fmt: '35c_method', units: 3 },
  0x70: { name: 'invoke-direct', fmt: '35c_method', units: 3 },
  0x71: { name: 'invoke-static', fmt: '35c_method', units: 3 },
  0x72: { name: 'invoke-interface', fmt: '35c_method', units: 3 },
  0x74: { name: 'invoke-virtual/range', fmt: '3rc_method', units: 3 },
  0x75: { name: 'invoke-super/range', fmt: '3rc_method', units: 3 },
  0x76: { name: 'invoke-direct/range', fmt: '3rc_method', units: 3 },
  0x77: { name: 'invoke-static/range', fmt: '3rc_method', units: 3 },
  0x78: { name: 'invoke-interface/range', fmt: '3rc_method', units: 3 },
  0x7b: { name: 'neg-int', fmt: '12x', units: 1 },
  0x7c: { name: 'not-int', fmt: '12x', units: 1 },
  0x90: { name: 'add-int', fmt: '23x', units: 2 },
  0x91: { name: 'sub-int', fmt: '23x', units: 2 },
  0x92: { name: 'mul-int', fmt: '23x', units: 2 },
  0x93: { name: 'div-int', fmt: '23x', units: 2 },
  0x94: { name: 'rem-int', fmt: '23x', units: 2 },
  0xb0: { name: 'add-int/2addr', fmt: '12x', units: 1 },
  0xb1: { name: 'sub-int/2addr', fmt: '12x', units: 1 },
  0xb2: { name: 'mul-int/2addr', fmt: '12x', units: 1 },
  0xd0: { name: 'add-int/lit16', fmt: '22s', units: 2 },
  0xd8: { name: 'add-int/lit8', fmt: '22b', units: 2 },
  0xd9: { name: 'rsub-int/lit8', fmt: '22b', units: 2 },
  0xda: { name: 'mul-int/lit8', fmt: '22b', units: 2 },
  0xdb: { name: 'div-int/lit8', fmt: '22b', units: 2 },
};

const KOTLIN_METADATA_KINDS: Record<number, string> = {
  1: 'Class',
  2: 'File facade',
  3: 'Synthetic class',
  4: 'Multi-file class facade',
  5: 'Multi-file class part',
};

interface KotlinClassMetadata {
  kind: number | null;
  kindLabel: string;
  metadataVersion: number[];
  symbols: string[];
}

interface DecodedInsn {
  offset: number;
  op: number;
  mnemonic: string;
  text: string;
  vA?: number;
  vB?: number;
  literal?: number;
  strValue?: string;
  fieldRef?: { classDesc: string; name: string; rawType: string };
  methodRef?: { classDesc: string; name: string; sig: string };
}

export interface DexParseSummary {
  valid: boolean;
  version: string;
  stringCount: number;
  typeCount: number;
  protoCount: number;
  fieldCount: number;
  methodCount: number;
  classCount: number;
  generatedJavaFiles: number;
  generatedKotlinFiles: number;
  generatedSmaliFiles: number;
  recoveredSimpleBodies: number;
  kotlinDetected: boolean;
  kotlinMetadataSources: string[];
  unrecoverableItems: Array<{ path: string; reason: string }>;
  warnings: string[];
}

export function parseAndReconstructDexFile(
  dexPath: string,
  dexLabel: string,
  outputDir: string,
  maxClassesToEmit = 500,
  options?: DexEmitOptions
): DexParseSummary {
  const stat = fs.statSync(dexPath);
  if (stat.size > MAX_DEX_PARSE_BYTES) {
    const msg = `${dexLabel}: File size (${(stat.size / (1024 * 1024)).toFixed(1)} MB) exceeds in-memory DEX parsing limit (${MAX_DEX_PARSE_BYTES / (1024 * 1024)} MB); skipped to protect memory.`;
    return {
      valid: false,
      version: 'skipped_too_large',
      stringCount: 0,
      typeCount: 0,
      protoCount: 0,
      fieldCount: 0,
      methodCount: 0,
      classCount: 0,
      generatedJavaFiles: 0,
      generatedKotlinFiles: 0,
      generatedSmaliFiles: 0,
      recoveredSimpleBodies: 0,
      kotlinDetected: false,
      kotlinMetadataSources: [],
      unrecoverableItems: [{ path: dexLabel, reason: msg }],
      warnings: [msg],
    };
  }
  const buf = fs.readFileSync(dexPath);
  return parseAndReconstructDex(buf, dexLabel, outputDir, maxClassesToEmit, options);
}

export function parseAndReconstructDex(
  dexBuf: Buffer,
  dexLabel: string,
  outputDir: string,
  maxClassesToEmit = 500,
  options?: DexEmitOptions
): DexParseSummary {
  const skipJava = options?.skipJava ?? false;
  const skipSmali = options?.skipSmali ?? false;
  const skipKotlin = options?.skipKotlin ?? false;
  const warnings: string[] = [];
  const unrecoverableItems: Array<{ path: string; reason: string }> = [];
  const kotlinMetadataSources: string[] = [];

  if (
    dexBuf.length < 112 ||
    dexBuf[0] !== 0x64 ||
    dexBuf[1] !== 0x65 ||
    dexBuf[2] !== 0x78 ||
    dexBuf[3] !== 0x0a
  ) {
    const reason = `${dexLabel}: Not a valid Dalvik DEX file header (expected "dex\\n").`;
    return {
      valid: false,
      version: 'invalid',
      stringCount: 0,
      typeCount: 0,
      protoCount: 0,
      fieldCount: 0,
      methodCount: 0,
      classCount: 0,
      generatedJavaFiles: 0,
      generatedKotlinFiles: 0,
      generatedSmaliFiles: 0,
      recoveredSimpleBodies: 0,
      kotlinDetected: false,
      kotlinMetadataSources: [],
      unrecoverableItems: [{ path: dexLabel, reason }],
      warnings: [reason],
    };
  }

  const version = dexBuf.subarray(4, 7).toString('ascii');
  const checksum = dexBuf.readUInt32LE(8);
  const fileSize = dexBuf.readUInt32LE(32);
  const stringIdsSize = dexBuf.readUInt32LE(56);
  const stringIdsOff = dexBuf.readUInt32LE(60);
  const typeIdsSize = dexBuf.readUInt32LE(64);
  const typeIdsOff = dexBuf.readUInt32LE(68);
  const protoIdsSize = dexBuf.readUInt32LE(72);
  const protoIdsOff = dexBuf.readUInt32LE(76);
  const fieldIdsSize = dexBuf.readUInt32LE(80);
  const fieldIdsOff = dexBuf.readUInt32LE(84);
  const methodIdsSize = dexBuf.readUInt32LE(88);
  const methodIdsOff = dexBuf.readUInt32LE(92);
  const classDefsSize = dexBuf.readUInt32LE(96);
  const classDefsOff = dexBuf.readUInt32LE(100);

  if (fileSize > dexBuf.length) {
    warnings.push(
      `${dexLabel}: Declared DEX size (${fileSize} bytes) exceeds actual file size (${dexBuf.length} bytes); file may be truncated.`
    );
  }

  // Lazy string reader to stay fast on large DEX files
  const stringCache = new Map<number, string>();
  const getString = (idx: number): string => {
    if (idx < 0 || idx >= stringIdsSize) return '';
    const cached = stringCache.get(idx);
    if (cached !== undefined) return cached;
    const offPos = stringIdsOff + idx * 4;
    if (offPos + 4 > dexBuf.length) return '';
    const dataOff = dexBuf.readUInt32LE(offPos);
    if (dataOff >= dexBuf.length) return '';
    const { next } = readUleb128(dexBuf, dataOff);
    let end = next;
    while (end < dexBuf.length && dexBuf[end] !== 0) end++;
    const str = dexBuf.subarray(next, end).toString('utf8');
    if (stringCache.size < 30000) stringCache.set(idx, str);
    return str;
  };

  const getType = (idx: number): string => {
    if (idx < 0 || idx >= typeIdsSize) return '';
    const off = typeIdsOff + idx * 4;
    if (off + 4 > dexBuf.length) return '';
    return getString(dexBuf.readUInt32LE(off));
  };

  const getProto = (idx: number) => {
    if (idx < 0 || idx >= protoIdsSize) {
      return {
        returnType: 'void',
        kotlinReturn: 'Unit',
        params: [] as string[],
        kotlinParams: [] as string[],
        rawReturn: 'V',
        rawParams: [] as string[],
      };
    }
    const off = protoIdsOff + idx * 12;
    if (off + 12 > dexBuf.length) {
      return {
        returnType: 'void',
        kotlinReturn: 'Unit',
        params: [] as string[],
        kotlinParams: [] as string[],
        rawReturn: 'V',
        rawParams: [] as string[],
      };
    }
    const returnTypeIdx = dexBuf.readUInt32LE(off + 4);
    const paramsOff = dexBuf.readUInt32LE(off + 8);
    const rawReturn = getType(returnTypeIdx);
    const rawParams: string[] = [];
    if (paramsOff > 0 && paramsOff + 4 <= dexBuf.length) {
      const count = dexBuf.readUInt32LE(paramsOff);
      for (let i = 0; i < count && i < 64; i++) {
        const pOff = paramsOff + 4 + i * 2;
        if (pOff + 2 > dexBuf.length) break;
        rawParams.push(getType(dexBuf.readUInt16LE(pOff)));
      }
    }
    return {
      returnType: descriptorToJavaType(rawReturn),
      kotlinReturn: descriptorToKotlinType(rawReturn),
      params: rawParams.map((p) => descriptorToJavaType(p)),
      kotlinParams: rawParams.map((p) => descriptorToKotlinType(p)),
      rawReturn,
      rawParams,
    };
  };

  const getField = (idx: number) => {
    if (idx < 0 || idx >= fieldIdsSize) {
      return {
        classDesc: 'Ljava/lang/Object;',
        name: 'unknown',
        rawType: 'Ljava/lang/Object;',
        javaType: 'Object',
        kotlinType: 'Any?',
      };
    }
    const off = fieldIdsOff + idx * 8;
    if (off + 8 > dexBuf.length) {
      return {
        classDesc: 'Ljava/lang/Object;',
        name: 'unknown',
        rawType: 'Ljava/lang/Object;',
        javaType: 'Object',
        kotlinType: 'Any?',
      };
    }
    const classIdx = dexBuf.readUInt16LE(off);
    const typeIdx = dexBuf.readUInt16LE(off + 2);
    const nameIdx = dexBuf.readUInt32LE(off + 4);
    const rawType = getType(typeIdx);
    return {
      classDesc: getType(classIdx),
      name: getString(nameIdx),
      rawType,
      javaType: descriptorToJavaType(rawType),
      kotlinType: descriptorToKotlinType(rawType),
    };
  };

  const getMethod = (idx: number) => {
    if (idx < 0 || idx >= methodIdsSize) {
      return {
        classDesc: 'Ljava/lang/Object;',
        name: 'unknown',
        proto: getProto(-1),
      };
    }
    const off = methodIdsOff + idx * 8;
    if (off + 8 > dexBuf.length) {
      return {
        classDesc: 'Ljava/lang/Object;',
        name: 'unknown',
        proto: getProto(-1),
      };
    }
    const classIdx = dexBuf.readUInt16LE(off);
    const protoIdx = dexBuf.readUInt16LE(off + 2);
    const nameIdx = dexBuf.readUInt32LE(off + 4);
    return {
      classDesc: getType(classIdx),
      name: getString(nameIdx),
      proto: getProto(protoIdx),
    };
  };

  // Decode Dalvik encoded_value (used in static_values_off and annotations)
  const readEncodedValue = (
    offset: number,
    depth = 0
  ): { value: unknown; javaLiteral: string | null; next: number } | null => {
    if (offset >= dexBuf.length || depth > 4) return null;
    const header = dexBuf[offset];
    const valueType = header & 0x1f;
    const valueArg = (header >>> 5) & 0x07;
    const pos = offset + 1;
    const byteLen = valueArg + 1;

    switch (valueType) {
      case 0x00: { // VALUE_BYTE
        if (pos + 1 > dexBuf.length) return null;
        const v = dexBuf.readInt8(pos);
        return { value: v, javaLiteral: String(v), next: pos + 1 };
      }
      case 0x02: { // VALUE_SHORT
        if (pos + byteLen > dexBuf.length) return null;
        const v = readSignedIntLE(dexBuf, pos, byteLen);
        return { value: v, javaLiteral: String(v), next: pos + byteLen };
      }
      case 0x03: { // VALUE_CHAR
        if (pos + byteLen > dexBuf.length) return null;
        const v = readUnsignedIntLE(dexBuf, pos, byteLen);
        const lit = v >= 0x20 && v <= 0x7e ? `'${String.fromCharCode(v).replace(/'/g, "\\'")}'` : `'\\u${v.toString(16).padStart(4, '0')}'`;
        return { value: v, javaLiteral: lit, next: pos + byteLen };
      }
      case 0x04: { // VALUE_INT
        if (pos + byteLen > dexBuf.length) return null;
        const v = readSignedIntLE(dexBuf, pos, byteLen);
        return { value: v, javaLiteral: String(v), next: pos + byteLen };
      }
      case 0x06: { // VALUE_LONG
        if (pos + byteLen > dexBuf.length) return null;
        const v = readSignedIntLE(dexBuf, pos, Math.min(byteLen, 4));
        return { value: v, javaLiteral: `${v}L`, next: pos + byteLen };
      }
      case 0x10: { // VALUE_FLOAT
        if (pos + byteLen > dexBuf.length) return null;
        const tmp = Buffer.alloc(4);
        dexBuf.copy(tmp, 4 - Math.min(byteLen, 4), pos, pos + Math.min(byteLen, 4));
        const f = tmp.readFloatLE(0);
        return { value: f, javaLiteral: `${Number.isFinite(f) ? f : 0}f`, next: pos + byteLen };
      }
      case 0x11: { // VALUE_DOUBLE
        if (pos + byteLen > dexBuf.length) return null;
        const tmp = Buffer.alloc(8);
        dexBuf.copy(tmp, 8 - Math.min(byteLen, 8), pos, pos + Math.min(byteLen, 8));
        const d = tmp.readDoubleLE(0);
        return { value: d, javaLiteral: `${Number.isFinite(d) ? d : 0}d`, next: pos + byteLen };
      }
      case 0x17: { // VALUE_STRING
        if (pos + byteLen > dexBuf.length) return null;
        const sIdx = readUnsignedIntLE(dexBuf, pos, byteLen);
        const s = getString(sIdx);
        return { value: s, javaLiteral: `"${escapeLiteral(s)}"`, next: pos + byteLen };
      }
      case 0x18: { // VALUE_TYPE
        if (pos + byteLen > dexBuf.length) return null;
        const tIdx = readUnsignedIntLE(dexBuf, pos, byteLen);
        const t = descriptorToJavaType(getType(tIdx));
        return { value: t, javaLiteral: `${t}.class`, next: pos + byteLen };
      }
      case 0x19: // VALUE_FIELD
      case 0x1a: // VALUE_METHOD
      case 0x1b: // VALUE_ENUM
      case 0x15: // VALUE_METHOD_TYPE
      case 0x16: // VALUE_METHOD_HANDLE
        if (pos + byteLen > dexBuf.length) return null;
        return { value: null, javaLiteral: null, next: pos + byteLen };
      case 0x1c: { // VALUE_ARRAY
        const sizeInfo = readUleb128(dexBuf, pos);
        let cur = sizeInfo.next;
        const items: unknown[] = [];
        const maxArr = Math.min(sizeInfo.value, 256);
        for (let i = 0; i < maxArr && cur < dexBuf.length; i++) {
          const item = readEncodedValue(cur, depth + 1);
          if (!item) return null;
          items.push(item.value);
          cur = item.next;
        }
        return { value: items, javaLiteral: null, next: cur };
      }
      case 0x1d: { // VALUE_ANNOTATION
        const t = readUleb128(dexBuf, pos);
        const sz = readUleb128(dexBuf, t.next);
        let cur = sz.next;
        for (let i = 0; i < Math.min(sz.value, 64) && cur < dexBuf.length; i++) {
          const nm = readUleb128(dexBuf, cur);
          const ev = readEncodedValue(nm.next, depth + 1);
          if (!ev) return null;
          cur = ev.next;
        }
        return { value: null, javaLiteral: null, next: cur };
      }
      case 0x1e: // VALUE_NULL
        return { value: null, javaLiteral: 'null', next: pos };
      case 0x1f: // VALUE_BOOLEAN
        return { value: valueArg !== 0, javaLiteral: valueArg !== 0 ? 'true' : 'false', next: pos };
      default:
        return null;
    }
  };

  const readStaticValues = (staticValuesOff: number): Array<string | null> => {
    if (staticValuesOff <= 0 || staticValuesOff >= dexBuf.length) return [];
    const arrLen = readUleb128(dexBuf, staticValuesOff);
    let cur = arrLen.next;
    const out: Array<string | null> = [];
    for (let i = 0; i < Math.min(arrLen.value, 200) && cur < dexBuf.length; i++) {
      const ev = readEncodedValue(cur, 0);
      if (!ev) break;
      out.push(ev.javaLiteral);
      cur = ev.next;
    }
    return out;
  };

  const readClassAnnotations = (
    annotationsOff: number
  ): { names: string[]; kotlinMeta: KotlinClassMetadata | null } => {
    const names: string[] = [];
    let kotlinMeta: KotlinClassMetadata | null = null;
    if (annotationsOff <= 0 || annotationsOff + 16 > dexBuf.length) {
      return { names, kotlinMeta };
    }
    const classAnnSetOff = dexBuf.readUInt32LE(annotationsOff);
    if (classAnnSetOff <= 0 || classAnnSetOff + 4 > dexBuf.length) {
      return { names, kotlinMeta };
    }
    const count = Math.min(dexBuf.readUInt32LE(classAnnSetOff), 64);
    for (let i = 0; i < count; i++) {
      const itemRefPos = classAnnSetOff + 4 + i * 4;
      if (itemRefPos + 4 > dexBuf.length) break;
      const annItemOff = dexBuf.readUInt32LE(itemRefPos);
      if (annItemOff <= 0 || annItemOff + 2 >= dexBuf.length) continue;
      // byte visibility = dexBuf[annItemOff]
      const typeInfo = readUleb128(dexBuf, annItemOff + 1);
      const sizeInfo = readUleb128(dexBuf, typeInfo.next);
      const annType = getType(typeInfo.value);
      if (!annType) continue;
      names.push(descriptorToJavaType(annType));

      if (annType === 'Lkotlin/Metadata;') {
        const meta: KotlinClassMetadata = {
          kind: null,
          kindLabel: 'Unknown',
          metadataVersion: [],
          symbols: [],
        };
        let cur = sizeInfo.next;
        for (let e = 0; e < Math.min(sizeInfo.value, 16) && cur < dexBuf.length; e++) {
          const nameInfo = readUleb128(dexBuf, cur);
          const elemName = getString(nameInfo.value);
          const ev = readEncodedValue(nameInfo.next, 0);
          if (!ev) break;
          cur = ev.next;
          if (elemName === 'k' && typeof ev.value === 'number') {
            meta.kind = ev.value;
            meta.kindLabel = KOTLIN_METADATA_KINDS[ev.value] ?? `Kind(${ev.value})`;
          } else if (elemName === 'mv' && Array.isArray(ev.value)) {
            meta.metadataVersion = ev.value.filter((x): x is number => typeof x === 'number');
          } else if (elemName === 'd2' && Array.isArray(ev.value)) {
            meta.symbols = ev.value
              .filter((x): x is string => typeof x === 'string' && x.length > 0)
              .slice(0, 64);
          }
        }
        kotlinMeta = meta;
      }
    }
    return { names, kotlinMeta };
  };

  // Format-aware Dalvik bytecode decoder
  const decodeMethodInsns = (
    codeOff: number,
    maxInsns = 120
  ): {
    regs: number;
    ins: number;
    outs: number;
    insnsSize: number;
    insns: DecodedInsn[];
    truncated: boolean;
    referencedCalls: string[];
    referencedStrings: string[];
  } | null => {
    if (codeOff <= 0 || codeOff + 16 > dexBuf.length) return null;
    const regs = dexBuf.readUInt16LE(codeOff);
    const ins = dexBuf.readUInt16LE(codeOff + 2);
    const outs = dexBuf.readUInt16LE(codeOff + 4);
    const insnsSize = dexBuf.readUInt32LE(codeOff + 12);
    const insnStart = codeOff + 16;

    const insns: DecodedInsn[] = [];
    const callSet = new Set<string>();
    const strSet = new Set<string>();
    let u = 0;
    let truncated = false;

    while (u < insnsSize && insnStart + u * 2 + 2 <= dexBuf.length) {
      if (insns.length >= maxInsns) {
        truncated = true;
        break;
      }
      const word = dexBuf.readUInt16LE(insnStart + u * 2);

      // Skip Dalvik pseudo-instruction payload tables cleanly
      if (word === 0x0100 && insnStart + (u + 1) * 2 + 2 <= dexBuf.length) {
        // packed-switch-payload
        const size = dexBuf.readUInt16LE(insnStart + (u + 1) * 2);
        const skip = size * 2 + 4;
        insns.push({ offset: u, op: 0x00, mnemonic: '.packed-switch-data', text: `# packed-switch payload (${size} entries)` });
        u += Math.max(1, skip);
        continue;
      }
      if (word === 0x0200 && insnStart + (u + 1) * 2 + 2 <= dexBuf.length) {
        // sparse-switch-payload
        const size = dexBuf.readUInt16LE(insnStart + (u + 1) * 2);
        const skip = size * 4 + 2;
        insns.push({ offset: u, op: 0x00, mnemonic: '.sparse-switch-data', text: `# sparse-switch payload (${size} entries)` });
        u += Math.max(1, skip);
        continue;
      }
      if (word === 0x0300 && insnStart + (u + 3) * 2 + 2 <= dexBuf.length) {
        // fill-array-data-payload
        const elemWidth = dexBuf.readUInt16LE(insnStart + (u + 1) * 2);
        const size = dexBuf.readUInt32LE(insnStart + (u + 2) * 2);
        const skip = Math.floor((size * elemWidth + 1) / 2) + 4;
        insns.push({ offset: u, op: 0x00, mnemonic: '.array-data', text: `# array-data payload (${size} x ${elemWidth}B)` });
        u += Math.max(1, skip);
        continue;
      }

      const op = word & 0xff;
      const spec = OPCODE_TABLE[op];
      if (!spec || insnStart + (u + spec.units) * 2 > dexBuf.length) {
        insns.push({
          offset: u,
          op,
          mnemonic: `op_0x${op.toString(16).padStart(2, '0')}`,
          text: `op_0x${op.toString(16).padStart(2, '0')} # raw=0x${word.toString(16).padStart(4, '0')}`,
        });
        u += 1;
        continue;
      }

      const unitAt = (rel: number) => dexBuf.readUInt16LE(insnStart + (u + rel) * 2);
      const s16At = (rel: number) => dexBuf.readInt16LE(insnStart + (u + rel) * 2);
      const s32At = (rel: number) => dexBuf.readInt32LE(insnStart + (u + rel) * 2);
      const u32At = (rel: number) => dexBuf.readUInt32LE(insnStart + (u + rel) * 2);

      const hiByte = (word >>> 8) & 0xff;
      const entry: DecodedInsn = {
        offset: u,
        op,
        mnemonic: spec.name,
        text: spec.name,
      };

      switch (spec.fmt) {
        case '10x':
          entry.text = spec.name;
          break;
        case '11x':
          entry.vA = hiByte;
          entry.text = `${spec.name} v${hiByte}`;
          break;
        case '12x': {
          const vA = hiByte & 0x0f;
          const vB = (hiByte >>> 4) & 0x0f;
          entry.vA = vA;
          entry.vB = vB;
          entry.text = `${spec.name} v${vA}, v${vB}`;
          break;
        }
        case '11n': {
          const vA = hiByte & 0x0f;
          let lit = (hiByte >>> 4) & 0x0f;
          if (lit >= 8) lit -= 16;
          entry.vA = vA;
          entry.literal = lit;
          entry.text = `${spec.name} v${vA}, 0x${(lit >>> 0).toString(16)} # ${lit}`;
          break;
        }
        case '10t': {
          const off = hiByte >= 128 ? hiByte - 256 : hiByte;
          entry.text = `${spec.name} :label_${(u + off).toString(16)}`;
          break;
        }
        case '20t': {
          const off = s16At(1);
          entry.text = `${spec.name} :label_${(u + off).toString(16)}`;
          break;
        }
        case '21t': {
          const off = s16At(1);
          entry.vA = hiByte;
          entry.text = `${spec.name} v${hiByte}, :label_${(u + off).toString(16)}`;
          break;
        }
        case '21s': {
          const lit = s16At(1);
          entry.vA = hiByte;
          entry.literal = lit;
          entry.text = `${spec.name} v${hiByte}, ${lit}`;
          break;
        }
        case '21h': {
          const raw = unitAt(1);
          entry.vA = hiByte;
          entry.literal = raw << 16;
          entry.text = `${spec.name} v${hiByte}, 0x${raw.toString(16)}0000`;
          break;
        }
        case '21c_str': {
          const str = getString(unitAt(1));
          entry.vA = hiByte;
          entry.strValue = str;
          if (str.length > 0 && strSet.size < 16) strSet.add(str.slice(0, 120));
          entry.text = `${spec.name} v${hiByte}, "${escapeLiteral(str.slice(0, 160))}"`;
          break;
        }
        case '31c_str': {
          const str = getString(u32At(1));
          entry.vA = hiByte;
          entry.strValue = str;
          if (str.length > 0 && strSet.size < 16) strSet.add(str.slice(0, 120));
          entry.text = `${spec.name} v${hiByte}, "${escapeLiteral(str.slice(0, 160))}"`;
          break;
        }
        case '21c_type': {
          const td = getType(unitAt(1));
          entry.vA = hiByte;
          entry.text = `${spec.name} v${hiByte}, ${td}`;
          break;
        }
        case '21c_field': {
          const f = getField(unitAt(1));
          entry.vA = hiByte;
          entry.fieldRef = { classDesc: f.classDesc, name: f.name, rawType: f.rawType };
          entry.text = `${spec.name} v${hiByte}, ${f.classDesc}->${f.name}:${f.rawType}`;
          break;
        }
        case '22x': {
          const vB = unitAt(1);
          entry.vA = hiByte;
          entry.vB = vB;
          entry.text = `${spec.name} v${hiByte}, v${vB}`;
          break;
        }
        case '22t': {
          const vA = hiByte & 0x0f;
          const vB = (hiByte >>> 4) & 0x0f;
          const off = s16At(1);
          entry.text = `${spec.name} v${vA}, v${vB}, :label_${(u + off).toString(16)}`;
          break;
        }
        case '22s': {
          const vA = hiByte & 0x0f;
          const vB = (hiByte >>> 4) & 0x0f;
          const lit = s16At(1);
          entry.text = `${spec.name} v${vA}, v${vB}, ${lit}`;
          break;
        }
        case '22b': {
          const w1 = unitAt(1);
          const vB = w1 & 0xff;
          const rawC = (w1 >>> 8) & 0xff;
          const lit = rawC >= 128 ? rawC - 256 : rawC;
          entry.text = `${spec.name} v${hiByte}, v${vB}, ${lit}`;
          break;
        }
        case '22c_type': {
          const vA = hiByte & 0x0f;
          const vB = (hiByte >>> 4) & 0x0f;
          const td = getType(unitAt(1));
          entry.text = `${spec.name} v${vA}, v${vB}, ${td}`;
          break;
        }
        case '22c_field': {
          const vA = hiByte & 0x0f;
          const vB = (hiByte >>> 4) & 0x0f;
          const f = getField(unitAt(1));
          entry.vA = vA;
          entry.vB = vB;
          entry.fieldRef = { classDesc: f.classDesc, name: f.name, rawType: f.rawType };
          entry.text = `${spec.name} v${vA}, v${vB}, ${f.classDesc}->${f.name}:${f.rawType}`;
          break;
        }
        case '23x': {
          const w1 = unitAt(1);
          entry.text = `${spec.name} v${hiByte}, v${w1 & 0xff}, v${(w1 >>> 8) & 0xff}`;
          break;
        }
        case '30t': {
          const off = s32At(1);
          entry.text = `${spec.name} :label_${(u + off).toString(16)}`;
          break;
        }
        case '31i': {
          const lit = s32At(1);
          entry.vA = hiByte;
          entry.literal = lit;
          entry.text = `${spec.name} v${hiByte}, ${lit}`;
          break;
        }
        case '31t': {
          const off = s32At(1);
          entry.text = `${spec.name} v${hiByte}, :payload_${(u + off).toString(16)}`;
          break;
        }
        case '32x':
          entry.text = `${spec.name} v${unitAt(1)}, v${unitAt(2)}`;
          break;
        case '35c_method':
        case '35c_type': {
          const count = (hiByte >>> 4) & 0x0f;
          const g = hiByte & 0x0f;
          const refIdx = unitAt(1);
          const argsWord = unitAt(2);
          const allRegs = [
            argsWord & 0x0f,
            (argsWord >>> 4) & 0x0f,
            (argsWord >>> 8) & 0x0f,
            (argsWord >>> 12) & 0x0f,
            g,
          ].slice(0, Math.min(count, 5));
          const regList = allRegs.map((r) => `v${r}`).join(', ');
          if (spec.fmt === '35c_method') {
            const m = getMethod(refIdx);
            const sig = `${m.classDesc}->${m.name}(${m.proto.rawParams.join('')})${m.proto.rawReturn}`;
            entry.methodRef = { classDesc: m.classDesc, name: m.name, sig };
            if (callSet.size < 16) {
              callSet.add(`${descriptorToJavaType(m.classDesc)}.${m.name}(${m.proto.params.join(', ')})`);
            }
            entry.text = `${spec.name} {${regList}}, ${sig}`;
          } else {
            entry.text = `${spec.name} {${regList}}, ${getType(refIdx)}`;
          }
          break;
        }
        case '3rc_method':
        case '3rc_type': {
          const count = hiByte;
          const refIdx = unitAt(1);
          const firstReg = unitAt(2);
          const lastReg = count > 0 ? firstReg + count - 1 : firstReg;
          const rangeStr = count > 0 ? `v${firstReg} .. v${lastReg}` : '';
          if (spec.fmt === '3rc_method') {
            const m = getMethod(refIdx);
            const sig = `${m.classDesc}->${m.name}(${m.proto.rawParams.join('')})${m.proto.rawReturn}`;
            entry.methodRef = { classDesc: m.classDesc, name: m.name, sig };
            if (callSet.size < 16) {
              callSet.add(`${descriptorToJavaType(m.classDesc)}.${m.name}(${m.proto.params.join(', ')})`);
            }
            entry.text = `${spec.name} {${rangeStr}}, ${sig}`;
          } else {
            entry.text = `${spec.name} {${rangeStr}}, ${getType(refIdx)}`;
          }
          break;
        }
        case '51l': {
          const lo = u32At(1);
          const hi = u32At(3);
          entry.vA = hiByte;
          entry.text = `${spec.name} v${hiByte}, 0x${hi.toString(16).padStart(8, '0')}${lo.toString(16).padStart(8, '0')}L`;
          break;
        }
      }

      insns.push(entry);
      u += spec.units;
    }

    return {
      regs,
      ins,
      outs,
      insnsSize,
      insns,
      truncated,
      referencedCalls: Array.from(callSet),
      referencedStrings: Array.from(strSet),
    };
  };

  // Attempt strictly factual reconstruction of trivial, unambiguous bytecode patterns
  const tryRecoverSimpleBody = (
    decoded: NonNullable<ReturnType<typeof decodeMethodInsns>>,
    classDesc: string,
    rawReturn: string,
    isStatic: boolean,
    paramCount: number,
    isCtor: boolean
  ): { javaStmt: string; kotlinStmt: string } | null => {
    if (decoded.truncated) return null;
    const ops = decoded.insns;
    const firstParamReg = decoded.regs - decoded.ins;

    // Empty void method: [return-void]
    if (ops.length === 1 && ops[0].op === 0x0e && rawReturn === 'V') {
      return {
        javaStmt: '// Empty body (verified: return-void)',
        kotlinStmt: '// Empty body (verified: return-void)',
      };
    }

    // Default constructor: [invoke-direct {p0}, Super-><init>()V, return-void]
    if (
      isCtor &&
      ops.length === 2 &&
      ops[0].op === 0x70 &&
      ops[0].methodRef?.name === '<init>' &&
      ops[0].methodRef.sig.endsWith('()V') &&
      ops[1].op === 0x0e
    ) {
      return {
        javaStmt: 'super();',
        kotlinStmt: '// Verified default super() constructor call',
      };
    }

    // Constant return: [const* vX, lit; return* vX]
    if (ops.length === 2 && (ops[1].op === 0x0f || ops[1].op === 0x11) && ops[0].vA === ops[1].vA) {
      if ((ops[0].op === 0x1a || ops[0].op === 0x1b) && ops[0].strValue !== undefined) {
        const escaped = `"${escapeLiteral(ops[0].strValue)}"`;
        return { javaStmt: `return ${escaped};`, kotlinStmt: `return ${escaped}` };
      }
      if (
        (ops[0].op === 0x12 || ops[0].op === 0x13 || ops[0].op === 0x14) &&
        ops[0].literal !== undefined
      ) {
        if (rawReturn === 'Z') {
          const b = ops[0].literal !== 0 ? 'true' : 'false';
          return { javaStmt: `return ${b};`, kotlinStmt: `return ${b}` };
        }
        if (ops[1].op === 0x11 && ops[0].literal === 0) {
          return { javaStmt: 'return null;', kotlinStmt: 'return null' };
        }
        if (['I', 'S', 'B'].includes(rawReturn)) {
          return { javaStmt: `return ${ops[0].literal};`, kotlinStmt: `return ${ops[0].literal}` };
        }
      }
    }

    // Simple instance field getter: [iget* vA, p0, This->field; return* vA]
    if (
      !isStatic &&
      ops.length === 2 &&
      ops[0].op >= 0x52 &&
      ops[0].op <= 0x58 &&
      ops[0].vB === firstParamReg &&
      ops[0].fieldRef?.classDesc === classDesc &&
      (ops[1].op === 0x0f || ops[1].op === 0x10 || ops[1].op === 0x11) &&
      ops[0].vA === ops[1].vA
    ) {
      const fname = ops[0].fieldRef.name;
      return { javaStmt: `return this.${fname};`, kotlinStmt: `return this.${fname}` };
    }

    // Simple static field getter: [sget* vA, This->field; return* vA]
    if (
      ops.length === 2 &&
      ops[0].op >= 0x60 &&
      ops[0].op <= 0x66 &&
      ops[0].fieldRef &&
      (ops[1].op === 0x0f || ops[1].op === 0x10 || ops[1].op === 0x11) &&
      ops[0].vA === ops[1].vA
    ) {
      const target =
        ops[0].fieldRef.classDesc === classDesc
          ? ops[0].fieldRef.name
          : `${descriptorToJavaType(ops[0].fieldRef.classDesc)}.${ops[0].fieldRef.name}`;
      return { javaStmt: `return ${target};`, kotlinStmt: `return ${target}` };
    }

    // Simple instance field setter: [iput* p1, p0, This->field; return-void]
    if (
      !isStatic &&
      paramCount === 1 &&
      ops.length === 2 &&
      ops[0].op >= 0x59 &&
      ops[0].op <= 0x5f &&
      ops[0].vB === firstParamReg &&
      ops[0].vA === firstParamReg + 1 &&
      ops[0].fieldRef?.classDesc === classDesc &&
      ops[1].op === 0x0e
    ) {
      const fname = ops[0].fieldRef.name;
      return { javaStmt: `this.${fname} = arg0;`, kotlinStmt: `this.${fname} = arg0` };
    }

    return null;
  };

  let kotlinDetected = false;
  for (let t = 0; t < Math.min(typeIdsSize, 8000); t++) {
    const td = getType(t);
    if (td === 'Lkotlin/Metadata;' || td.startsWith('Lkotlin/jvm/internal/')) {
      kotlinDetected = true;
      kotlinMetadataSources.push(`${dexLabel}: Type pool contains Kotlin runtime marker \`${td}\``);
      break;
    }
  }

  let generatedJavaFiles = 0;
  let generatedKotlinFiles = 0;
  let generatedSmaliFiles = 0;
  let recoveredSimpleBodies = 0;
  const emitLimit = Math.min(classDefsSize, maxClassesToEmit);

  if (classDefsSize > maxClassesToEmit) {
    const msg = `${dexLabel}: Contains ${classDefsSize} classes; emitted structural Java/Kotlin & Smali for the first ${maxClassesToEmit} classes (${classDefsSize - maxClassesToEmit} omitted due to emission cap).`;
    warnings.push(msg);
    unrecoverableItems.push({
      path: `${dexLabel} (classes ${maxClassesToEmit + 1}..${classDefsSize})`,
      reason: `Omitted by per-DEX class emission cap (${maxClassesToEmit}). Install JADX for full project decompilation.`,
    });
  }

  for (let c = 0; c < emitLimit; c++) {
    const defOff = classDefsOff + c * 32;
    if (defOff + 32 > dexBuf.length) {
      unrecoverableItems.push({
        path: `${dexLabel}#class[${c}]`,
        reason: 'DEX class_def_item truncated past end of file.',
      });
      break;
    }

    const classIdx = dexBuf.readUInt32LE(defOff);
    const accessFlags = dexBuf.readUInt32LE(defOff + 4);
    const superclassIdx = dexBuf.readUInt32LE(defOff + 8);
    const interfacesOff = dexBuf.readUInt32LE(defOff + 12);
    const sourceFileIdx = dexBuf.readUInt32LE(defOff + 16);
    const annotationsOff = dexBuf.readUInt32LE(defOff + 20);
    const classDataOff = dexBuf.readUInt32LE(defOff + 24);
    const staticValuesOff = dexBuf.readUInt32LE(defOff + 28);

    const rawDesc = getType(classIdx);
    if (!rawDesc.startsWith('L') || !rawDesc.endsWith(';')) {
      unrecoverableItems.push({
        path: `${dexLabel}#class[${c}]`,
        reason: `Unrecognized class type descriptor "${rawDesc || 'empty'}".`,
      });
      continue;
    }
    const internalName = rawDesc.slice(1, -1);
    const safeRelPath = internalName.replace(/[^a-zA-Z0-9_$/-]/g, '_');
    const segments = safeRelPath.split('/').filter(Boolean);
    if (segments.length === 0) continue;

    const simpleName = segments[segments.length - 1];
    const pkgParts = segments.slice(0, -1);
    const pkgName = pkgParts.join('.');

    const superRaw = superclassIdx !== 0xffffffff ? getType(superclassIdx) : '';
    const superJava =
      superRaw && superRaw !== 'Ljava/lang/Object;' ? descriptorToJavaType(superRaw) : '';
    const superKotlin =
      superRaw && superRaw !== 'Ljava/lang/Object;' ? descriptorToKotlinType(superRaw) : '';
    const sourceFile = sourceFileIdx !== 0xffffffff ? getString(sourceFileIdx) : '';

    const { names: classAnnotations, kotlinMeta } = readClassAnnotations(annotationsOff);
    const isKotlinClass =
      Boolean(kotlinMeta) || sourceFile.toLowerCase().endsWith('.kt') || sourceFile.toLowerCase().endsWith('.kts');
    if (isKotlinClass) {
      kotlinDetected = true;
      const metaDesc = kotlinMeta
        ? `@kotlin.Metadata(kind=${kotlinMeta.kindLabel}${kotlinMeta.metadataVersion.length ? `, mv=[${kotlinMeta.metadataVersion.join('.')}]` : ''})`
        : `sourceFile="${sourceFile}"`;
      kotlinMetadataSources.push(`${pkgName ? `${pkgName}.` : ''}${simpleName} (${metaDesc})`);
    }

    const interfacesRaw: string[] = [];
    if (interfacesOff > 0 && interfacesOff + 4 <= dexBuf.length) {
      const iCount = dexBuf.readUInt32LE(interfacesOff);
      for (let k = 0; k < iCount && k < 32; k++) {
        const p = interfacesOff + 4 + k * 2;
        if (p + 2 > dexBuf.length) break;
        interfacesRaw.push(getType(dexBuf.readUInt16LE(p)));
      }
    }

    const staticValues = readStaticValues(staticValuesOff);
    const fields: Array<{
      flags: number;
      name: string;
      rawType: string;
      javaType: string;
      kotlinType: string;
      isStatic: boolean;
      initialValue: string | null;
    }> = [];
    const methods: Array<{
      flags: number;
      name: string;
      proto: ReturnType<typeof getProto>;
      codeOff: number;
    }> = [];

    if (classDataOff > 0 && classDataOff < dexBuf.length) {
      let pos = classDataOff;
      const sf = readUleb128(dexBuf, pos); pos = sf.next;
      const inf = readUleb128(dexBuf, pos); pos = inf.next;
      const dm = readUleb128(dexBuf, pos); pos = dm.next;
      const vm = readUleb128(dexBuf, pos); pos = vm.next;

      let fIdx = 0;
      for (let i = 0; i < sf.value && pos < dexBuf.length; i++) {
        const diff = readUleb128(dexBuf, pos); pos = diff.next;
        const fl = readUleb128(dexBuf, pos); pos = fl.next;
        fIdx += diff.value;
        fields.push({
          flags: fl.value,
          ...getField(fIdx),
          isStatic: true,
          initialValue: staticValues[i] ?? null,
        });
      }
      fIdx = 0;
      for (let i = 0; i < inf.value && pos < dexBuf.length; i++) {
        const diff = readUleb128(dexBuf, pos); pos = diff.next;
        const fl = readUleb128(dexBuf, pos); pos = fl.next;
        fIdx += diff.value;
        fields.push({
          flags: fl.value,
          ...getField(fIdx),
          isStatic: false,
          initialValue: null,
        });
      }
      let mIdx = 0;
      for (let i = 0; i < dm.value && pos < dexBuf.length; i++) {
        const diff = readUleb128(dexBuf, pos); pos = diff.next;
        const fl = readUleb128(dexBuf, pos); pos = fl.next;
        const co = readUleb128(dexBuf, pos); pos = co.next;
        mIdx += diff.value;
        methods.push({ flags: fl.value, ...getMethod(mIdx), codeOff: co.value });
      }
      mIdx = 0;
      for (let i = 0; i < vm.value && pos < dexBuf.length; i++) {
        const diff = readUleb128(dexBuf, pos); pos = diff.next;
        const fl = readUleb128(dexBuf, pos); pos = fl.next;
        const co = readUleb128(dexBuf, pos); pos = co.next;
        mIdx += diff.value;
        methods.push({ flags: fl.value, ...getMethod(mIdx), codeOff: co.value });
      }
    }

    // Build Reconstructed Java source
    const kind = accessFlags & 0x0200 ? 'interface' : accessFlags & 0x4000 ? 'enum' : 'class';
    const mods = formatAccessFlags(accessFlags, true);
    const javaLines: string[] = [
      '/*',
      ` * RECONSTRUCTED SOURCE — Parsed from ${dexLabel} (DEX v${version})`,
      sourceFile
        ? ` * Original debug source filename: ${sourceFile}`
        : ' * Original source filename metadata not present',
      isKotlinClass
        ? ` * Origin indicator: Kotlin-compiled bytecode (${kotlinMeta ? `${kotlinMeta.kindLabel}, mv=${kotlinMeta.metadataVersion.join('.') || 'unknown'}` : sourceFile})`
        : ' * Origin indicator: Standard JVM/Dalvik bytecode',
      ' * Class/field/method signatures, static constants, and trivial verified bodies',
      ' * are derived directly from Dalvik bytecode. Complex method bodies are not',
      ' * fabricated; inspect the matching .smali file or run JADX for full statements.',
      ' */',
    ];
    if (pkgName) javaLines.push(`package ${pkgName};`, '');
    for (const ann of classAnnotations) {
      if (ann === 'kotlin.Metadata' && kotlinMeta) {
        javaLines.push(
          `// @kotlin.Metadata(k=${kotlinMeta.kind ?? '?'} [${kotlinMeta.kindLabel}], mv=[${kotlinMeta.metadataVersion.join(', ')}])`
        );
      } else {
        javaLines.push(`@${ann}`);
      }
    }

    let decl = `${mods ? `${mods} ` : ''}${kind} ${simpleName}`;
    if (superJava && kind === 'class') decl += ` extends ${superJava}`;
    if (interfacesRaw.length > 0) {
      decl += ` ${kind === 'interface' ? 'extends' : 'implements'} ${interfacesRaw.map((r) => descriptorToJavaType(r)).join(', ')}`;
    }
    javaLines.push(`${decl} {`);

    for (const f of fields) {
      const fm = formatAccessFlags(f.flags);
      const init = f.initialValue !== null ? ` = ${f.initialValue}` : '';
      javaLines.push(`    ${fm ? `${fm} ` : ''}${f.javaType} ${f.name}${init};`);
    }
    if (fields.length > 0 && methods.length > 0) javaLines.push('');

    // Build Kotlin structural signature lines if Kotlin-origin evidence exists
    const ktLines: string[] = [];
    if (isKotlinClass) {
      ktLines.push(
        '/*',
        ` * RECONSTRUCTED KOTLIN SIGNATURE — Parsed from ${dexLabel} (DEX v${version})`,
        sourceFile ? ` * Original Kotlin source file: ${sourceFile}` : ' * Original source filename not present',
        kotlinMeta
          ? ` * @kotlin.Metadata: kind=${kotlinMeta.kindLabel}, version=[${kotlinMeta.metadataVersion.join('.')}]`
          : ' * Kotlin origin inferred from .kt debug source filename.',
        ' * NOTICE: Kotlin compiles to Dalvik bytecode. Original comments, nullability',
        ' * nuances, inline lambdas, and complex method bodies are not fully recoverable',
        ' * without external decompilation. Unrecovered bodies are explicitly marked.',
        ' */'
      );
      if (pkgName) ktLines.push(`package ${pkgName}`, '');
      const ktVis = formatKotlinVisibility(accessFlags);
      const ktKind =
        kind === 'interface'
          ? 'interface'
          : kind === 'enum'
            ? 'enum class'
            : kotlinMeta?.kind === 2
              ? '/* file facade */ object'
              : 'class';
      const ktSupers: string[] = [];
      if (superKotlin && kind === 'class') ktSupers.push(superKotlin);
      for (const ir of interfacesRaw) ktSupers.push(descriptorToKotlinType(ir));
      ktLines.push(
        `${ktVis}${ktKind} ${simpleName}${ktSupers.length > 0 ? ` : ${ktSupers.join(', ')}` : ''} {`
      );
      const instanceFields = fields.filter((f) => !f.isStatic);
      const staticFields = fields.filter((f) => f.isStatic);
      for (const f of instanceFields) {
        const mut = f.flags & 0x0010 ? 'val' : 'var';
        ktLines.push(`    ${formatKotlinVisibility(f.flags)}${mut} ${f.name}: ${f.kotlinType}`);
      }
      if (staticFields.length > 0) {
        ktLines.push('    companion object {');
        for (const f of staticFields) {
          const mut = f.flags & 0x0010 ? 'val' : 'var';
          const init = f.initialValue !== null ? ` = ${f.initialValue}` : '';
          ktLines.push(`        ${formatKotlinVisibility(f.flags)}${mut} ${f.name}: ${f.kotlinType}${init}`);
        }
        ktLines.push('    }');
      }
      if (fields.length > 0 && methods.length > 0) ktLines.push('');
    }

    // Build format-aware Smali disassembly
    const smaliLines: string[] = [
      `.class ${formatAccessFlags(accessFlags, true)} ${rawDesc}`.replace(/\s+/g, ' '),
      superRaw ? `.super ${superRaw}` : '.super Ljava/lang/Object;',
    ];
    if (sourceFile) smaliLines.push(`.source "${sourceFile}"`);
    for (const iface of interfacesRaw) {
      smaliLines.push(`.implements ${iface}`);
    }
    if (kotlinMeta) {
      smaliLines.push(
        `# @kotlin.Metadata kind=${kotlinMeta.kindLabel} mv=[${kotlinMeta.metadataVersion.join(',')}]`
      );
    }
    smaliLines.push('');

    if (fields.length > 0) {
      smaliLines.push('# fields');
      for (const f of fields) {
        const init = f.initialValue !== null ? ` = ${f.initialValue}` : '';
        smaliLines.push(
          `.field ${formatAccessFlags(f.flags)} ${f.name}:${f.rawType}${init}`.replace(/\s+/g, ' ')
        );
      }
      smaliLines.push('');
    }

    if (methods.length > 0) smaliLines.push('# methods');

    for (const m of methods) {
      const mm = formatAccessFlags(m.flags);
      const isStatic = (m.flags & 0x0008) !== 0;
      const paramStr = m.proto.params.map((t, i) => `${t} arg${i}`).join(', ');
      const ktParamStr = m.proto.kotlinParams.map((t, i) => `arg${i}: ${t}`).join(', ');
      const isCtor = m.name === '<init>';
      const isClinit = m.name === '<clinit>';
      const isAbstractOrNative = kind === 'interface' || (m.flags & 0x0500) !== 0;

      const decoded = m.codeOff > 0 ? decodeMethodInsns(m.codeOff, 140) : null;
      const simple = decoded
        ? tryRecoverSimpleBody(
            decoded,
            rawDesc,
            m.proto.rawReturn,
            isStatic,
            m.proto.params.length,
            isCtor
          )
        : null;
      if (simple) recoveredSimpleBodies++;

      const codeMeta = decoded
        ? `registers=${decoded.regs}, ins=${decoded.ins}, outs=${decoded.outs}, code_units=${decoded.insnsSize} (see matching .smali)`
        : 'no bytecode body (abstract/native)';

      const javaBodyLines: string[] = [];
      const ktBodyLines: string[] = [];

      if (simple) {
        javaBodyLines.push(`        ${simple.javaStmt}`);
        ktBodyLines.push(`        ${simple.kotlinStmt}`);
      } else {
        javaBodyLines.push(`        // Unrecovered Dalvik bytecode body: ${codeMeta}`);
        ktBodyLines.push(`        // Unrecovered Dalvik bytecode body: ${codeMeta}`);
        if (decoded && decoded.referencedCalls.length > 0) {
          javaBodyLines.push(`        // Observed calls:`);
          ktBodyLines.push(`        // Observed calls:`);
          for (const call of decoded.referencedCalls.slice(0, 8)) {
            javaBodyLines.push(`        //   -> ${call}`);
            ktBodyLines.push(`        //   -> ${call}`);
          }
        }
        if (decoded && decoded.referencedStrings.length > 0) {
          const preview = decoded.referencedStrings
            .slice(0, 6)
            .map((s) => `"${escapeLiteral(s)}"`)
            .join(', ');
          javaBodyLines.push(`        // Observed string literals: ${preview}`);
          ktBodyLines.push(`        // Observed string literals: ${preview}`);
        }
      }

      if (isClinit) {
        javaLines.push(`    static {`, ...javaBodyLines, `    }`);
        if (isKotlinClass) {
          ktLines.push(`    // static initializer (<clinit>)`, `    init {`, ...ktBodyLines, `    }`);
        }
      } else if (isCtor) {
        javaLines.push(`    ${mm ? `${mm} ` : ''}${simpleName}(${paramStr}) {`, ...javaBodyLines, `    }`);
        if (isKotlinClass) {
          ktLines.push(`    ${formatKotlinVisibility(m.flags)}constructor(${ktParamStr}) {`, ...ktBodyLines, `    }`);
        }
      } else if (isAbstractOrNative) {
        javaLines.push(`    ${mm ? `${mm} ` : ''}${m.proto.returnType} ${m.name}(${paramStr});`);
        if (isKotlinClass) {
          const mod = m.flags & 0x0100 ? 'external ' : kind === 'interface' ? '' : 'abstract ';
          const ret = m.proto.kotlinReturn === 'Unit' ? '' : `: ${m.proto.kotlinReturn}`;
          ktLines.push(`    ${formatKotlinVisibility(m.flags)}${mod}fun ${m.name}(${ktParamStr})${ret}`);
        }
      } else {
        javaLines.push(
          `    ${mm ? `${mm} ` : ''}${m.proto.returnType} ${m.name}(${paramStr}) {`,
          ...javaBodyLines,
          `    }`
        );
        if (isKotlinClass) {
          const ret = m.proto.kotlinReturn === 'Unit' ? '' : `: ${m.proto.kotlinReturn}`;
          ktLines.push(
            `    ${formatKotlinVisibility(m.flags)}fun ${m.name}(${ktParamStr})${ret} {`,
            ...ktBodyLines,
            `    }`
          );
        }
      }

      // Smali method block
      const sig = `${m.name}(${m.proto.rawParams.join('')})${m.proto.rawReturn}`;
      smaliLines.push(`.method ${formatAccessFlags(m.flags)} ${sig}`.replace(/\s+/g, ' '));
      if (decoded) {
        smaliLines.push(`    .registers ${decoded.regs}`);
        for (const insn of decoded.insns) {
          smaliLines.push(`    ${insn.text}`);
        }
        if (decoded.truncated) {
          smaliLines.push(`    # ... additional instructions omitted (total code_units=${decoded.insnsSize})`);
        }
      }
      smaliLines.push('.end method', '');
    }

    javaLines.push('}', '');
    if (!skipJava) {
      const javaOut = path.join(outputDir, 'src', 'java', ...pkgParts, `${simpleName}.java`);
      fs.mkdirSync(path.dirname(javaOut), { recursive: true, mode: 0o755 });
      fs.writeFileSync(javaOut, javaLines.join('\n'), { encoding: 'utf8', mode: 0o644 });
      generatedJavaFiles++;
    }

    if (isKotlinClass && !skipKotlin) {
      if (kotlinMeta && kotlinMeta.symbols.length > 0) {
        ktLines.push('', '    // Verified @kotlin.Metadata d2 symbols:');
        for (const sym of kotlinMeta.symbols.slice(0, 20)) {
          ktLines.push(`    //   ${sym}`);
        }
      }
      ktLines.push('}', '');
      const ktOut = path.join(outputDir, 'src', 'kotlin', ...pkgParts, `${simpleName}.kt`);
      fs.mkdirSync(path.dirname(ktOut), { recursive: true, mode: 0o755 });
      fs.writeFileSync(ktOut, ktLines.join('\n'), { encoding: 'utf8', mode: 0o644 });
      generatedKotlinFiles++;
    }

    if (!skipSmali) {
      const smaliOut = path.join(
        outputDir,
        'smali',
        dexLabel.replace(/\.dex$/i, ''),
        ...pkgParts,
        `${simpleName}.smali`
      );
      fs.mkdirSync(path.dirname(smaliOut), { recursive: true, mode: 0o755 });
      fs.writeFileSync(smaliOut, smaliLines.join('\n'), { encoding: 'utf8', mode: 0o644 });
      generatedSmaliFiles++;
    }
  }

  // Emit DEX header summary report
  const sampleStrings: string[] = [];
  for (let i = 0; i < Math.min(stringIdsSize, 200); i++) {
    const s = getString(i);
    if (s.length >= 4 && !s.includes('\n')) sampleStrings.push(s.slice(0, 140));
  }

  const summaryPath = path.join(outputDir, 'reports', `${dexLabel}.header_summary.txt`);
  fs.mkdirSync(path.dirname(summaryPath), { recursive: true, mode: 0o755 });
  fs.writeFileSync(
    summaryPath,
    [
      `DEX File Summary: ${dexLabel}`,
      `Dalvik Version       : ${version}`,
      `Adler32 Checksum     : 0x${checksum.toString(16).padStart(8, '0')}`,
      `Declared Size        : ${fileSize} bytes (actual: ${dexBuf.length} bytes)`,
      `String IDs           : ${stringIdsSize}`,
      `Type IDs             : ${typeIdsSize}`,
      `Proto IDs            : ${protoIdsSize}`,
      `Field IDs            : ${fieldIdsSize}`,
      `Method IDs           : ${methodIdsSize}`,
      `Class Defs           : ${classDefsSize}`,
      `Emitted Java Files   : ${generatedJavaFiles}`,
      `Emitted Kotlin Files : ${generatedKotlinFiles}`,
      `Emitted Smali Files  : ${generatedSmaliFiles}`,
      `Simple Bodies Parsed : ${recoveredSimpleBodies}`,
      `Kotlin Metadata      : ${kotlinDetected ? `Detected (${kotlinMetadataSources.length} indicator(s))` : 'Not detected'}`,
      '',
      `--- Sample String Pool Entries (${sampleStrings.length} of ${stringIdsSize}) ---`,
      ...sampleStrings.map((s) => `  ${s}`),
      '',
    ].join('\n'),
    { encoding: 'utf8', mode: 0o644 }
  );

  return {
    valid: true,
    version,
    stringCount: stringIdsSize,
    typeCount: typeIdsSize,
    protoCount: protoIdsSize,
    fieldCount: fieldIdsSize,
    methodCount: methodIdsSize,
    classCount: classDefsSize,
    generatedJavaFiles,
    generatedKotlinFiles,
    generatedSmaliFiles,
    recoveredSimpleBodies,
    kotlinDetected,
    kotlinMetadataSources,
    unrecoverableItems,
    warnings,
  };
}

export class DEXAnalyzer implements BaseAnalyzer {
  readonly name = 'dex';
  readonly supportedFormats = ['Android DEX Bytecode (.dex)'];

  canHandle(filePath: string, detectedFormat: string): boolean {
    return detectedFormat.includes('DEX') || path.extname(filePath).toLowerCase() === '.dex';
  }

  async analyze(
    inputFile: string,
    outputDir: string,
    workDir: string,
    detectedFormat: string,
    progress: ProgressCallback
  ): Promise<AnalysisMetrics> {
    const label = path.basename(inputFile);
    const stat = fs.statSync(inputFile);
    const warnings: string[] = [];

    let externalDecompilerUsed: string | null = null;
    let jadxJavaCount = 0;
    let jadxCleanCount = 0;
    let jadxPartialCount = 0;
    const partiallyRecoveredItems: Array<{ path: string; reason: string }> = [];

    if (config.toolchains.jadx.installed) {
      progress(28, `Decompiling ${label} with JADX ${config.toolchains.jadx.version ?? ''}`.trim());
      const jadxRes = await runJadxDecompile(
        config.toolchains.jadx,
        inputFile,
        outputDir,
        workDir,
        config.analysisTimeoutSec
      );
      warnings.push(...jadxRes.warnings);
      if (jadxRes.succeeded) {
        externalDecompilerUsed = `jadx ${config.toolchains.jadx.version ?? ''}`.trim();
        jadxJavaCount = jadxRes.javaFilesTotal;
        jadxCleanCount = jadxRes.javaFilesClean;
        jadxPartialCount = jadxRes.javaFilesPartial;
        for (const p of jadxRes.partialFilePaths) {
          partiallyRecoveredItems.push({
            path: p,
            reason: 'Decompiled by JADX with warning/bad-code markers; verify against matching Smali.',
          });
        }
      }
    } else {
      warnings.push(
        `JADX is not installed (${config.toolchains.jadx.reason ?? 'missing'}); using built-in structural DEX parser and Smali fallback.`
      );
    }

    progress(58, 'Parsing Dalvik DEX tables, Kotlin metadata, and Smali fallback');
    const summary = parseAndReconstructDexFile(inputFile, label, outputDir, 500, {
      skipJava: Boolean(externalDecompilerUsed),
    });
    warnings.push(...summary.warnings);
    progress(84, 'Generating reconstruction report');

    const totalJava = externalDecompilerUsed ? jadxJavaCount : summary.generatedJavaFiles;
    const languages = ['Dalvik Bytecode (DEX)'];
    if (totalJava > 0) {
      languages.push(
        externalDecompilerUsed ? 'Java (JADX Decompiled)' : 'Java (Reconstructed Structure)'
      );
    }
    if (summary.generatedSmaliFiles > 0) languages.push('Smali');
    if (summary.kotlinDetected) {
      languages.push(
        summary.generatedKotlinFiles > 0
          ? 'Kotlin (Metadata Detected; Reconstructed Signatures)'
          : 'Kotlin (Compiled to DEX; shown as Java/Smali)'
      );
    }

    const notes = [
      `Parsed ${summary.classCount} class definition(s) from ${label} (DEX v${summary.version}).`,
      externalDecompilerUsed
        ? `Decompiled ${jadxJavaCount} Java source file(s) using ${externalDecompilerUsed} (${jadxCleanCount} clean, ${jadxPartialCount} partial). Format-aware Smali disassembly is preserved alongside.`
        : `Recovered ${summary.recoveredSimpleBodies} trivial verified method body/bodies directly from Dalvik bytecode; complex bodies include observed call/string references and Smali disassembly.`,
    ];

    writeReconstructionReport(outputDir, {
      archiveFilename: label,
      detectedFormat,
      availableTools: config.availableTools,
      toolchains: config.toolchains,
      externalDecompilerUsed,
      resourceDecoderUsed: 'Not applicable (standalone DEX)',
      smaliExtractorUsed: 'Built-in format-aware Dalvik decoder',
      inventory: [
        {
          sourcePath: label,
          outputPath: `reports/${label}.header_summary.txt`,
          sizeBytes: stat.size,
          category: 'dex_bytecode',
          status: summary.valid
            ? externalDecompilerUsed && jadxPartialCount === 0
              ? 'decoded'
              : 'reconstructed_partial'
            : 'unrecoverable',
          language: 'Dalvik Bytecode (DEX)',
          note: summary.valid
            ? `${summary.classCount} classes (${totalJava} Java, ${summary.generatedKotlinFiles} Kotlin, ${summary.generatedSmaliFiles} Smali)`
            : 'Invalid or skipped DEX file',
        },
      ],
      reconstructedJavaCount: totalJava,
      reconstructedJavaCleanCount: externalDecompilerUsed ? jadxCleanCount : 0,
      reconstructedJavaPartialCount: externalDecompilerUsed
        ? jadxPartialCount
        : summary.generatedJavaFiles,
      reconstructedKotlinCount: summary.generatedKotlinFiles,
      reconstructedSmaliCount: summary.generatedSmaliFiles,
      decodedXmlCount: 0,
      nativeReportCount: 0,
      totalClassesDiscovered: summary.classCount,
      kotlinMetadataSources: summary.kotlinMetadataSources,
      partiallyRecoveredItems,
      unrecoverableItems: summary.unrecoverableItems,
      warnings,
      notes,
    });

    return {
      detected_format: detectedFormat,
      format_confidence: summary.valid ? `Verified DEX v${summary.version}` : 'Invalid / Skipped DEX',
      languages_detected: languages,
      recovered_files:
        totalJava +
        summary.generatedKotlinFiles +
        summary.generatedSmaliFiles +
        3,
      class_count: summary.classCount,
      library_count: 0,
      libraries: [],
      warnings,
      security_findings: [],
      reconstruction_notes: notes,
    };
  }
}
