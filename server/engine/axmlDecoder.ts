/**
 * Pure-TypeScript Android Binary XML (AXML) decoder.
 * Decodes compiled AndroidManifest.xml and res/*.xml into readable XML.
 */

const RES_XML_TYPE = 0x0003;
const RES_STRING_POOL_TYPE = 0x0001;
const RES_XML_START_NAMESPACE_TYPE = 0x0100;
const RES_XML_END_NAMESPACE_TYPE = 0x0101;
const RES_XML_START_ELEMENT_TYPE = 0x0102;
const RES_XML_END_ELEMENT_TYPE = 0x0103;
const RES_XML_CDATA_TYPE = 0x0104;

const UTF8_FLAG = 1 << 8;

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function readUtf8Length(buf: Buffer, offset: number): { len: number; next: number } {
  const first = buf[offset];
  if ((first & 0x80) !== 0) {
    const second = buf[offset + 1];
    return { len: ((first & 0x7f) << 8) | second, next: offset + 2 };
  }
  return { len: first, next: offset + 1 };
}

function readUtf16Length(buf: Buffer, offset: number): { len: number; next: number } {
  const first = buf.readUInt16LE(offset);
  if ((first & 0x8000) !== 0) {
    const second = buf.readUInt16LE(offset + 2);
    return { len: ((first & 0x7fff) << 16) | second, next: offset + 4 };
  }
  return { len: first, next: offset + 2 };
}

function formatTypedValue(type: number, data: number, strings: string[]): string {
  switch (type) {
    case 0x00:
      return '';
    case 0x01: // TYPE_REFERENCE
      return data === 0 ? '@null' : `@0x${(data >>> 0).toString(16).padStart(8, '0')}`;
    case 0x02: // TYPE_ATTRIBUTE
      return `?0x${(data >>> 0).toString(16).padStart(8, '0')}`;
    case 0x03: // TYPE_STRING
      return strings[data] ?? '';
    case 0x04: { // TYPE_FLOAT
      const tmp = Buffer.alloc(4);
      tmp.writeInt32LE(data, 0);
      return Number(tmp.readFloatLE(0).toFixed(4)).toString();
    }
    case 0x05: { // TYPE_DIMENSION
      const units = ['px', 'dp', 'sp', 'pt', 'in', 'mm'];
      const unit = units[data & 0x0f] ?? '';
      return `${data >> 8}${unit}`;
    }
    case 0x06: { // TYPE_FRACTION
      const units = ['%', '%p'];
      return `${(data >> 8) / 256}${units[data & 0x0f] ?? '%'}`;
    }
    case 0x10: // TYPE_INT_DEC
      return String(data);
    case 0x11: // TYPE_INT_HEX
      return `0x${(data >>> 0).toString(16)}`;
    case 0x12: // TYPE_INT_BOOLEAN
      return data !== 0 ? 'true' : 'false';
    case 0x1c: // TYPE_INT_COLOR_ARGB8
    case 0x1d: // TYPE_INT_COLOR_RGB8
    case 0x1e: // TYPE_INT_COLOR_ARGB4
    case 0x1f: // TYPE_INT_COLOR_RGB4
      return `#${(data >>> 0).toString(16).padStart(8, '0')}`;
    default:
      return `0x${(data >>> 0).toString(16)}`;
  }
}

export function isBinaryAndroidXml(buf: Buffer): boolean {
  return buf.length >= 8 && buf.readUInt16LE(0) === RES_XML_TYPE;
}

export function decodeBinaryAndroidXml(buf: Buffer): { decoded: boolean; xml: string } {
  if (!isBinaryAndroidXml(buf)) {
    return { decoded: false, xml: buf.toString('utf8') };
  }

  try {
    const headerSize = buf.readUInt16LE(2);
    const totalSize = Math.min(buf.readUInt32LE(4), buf.length);
    let offset = headerSize;

    const strings: string[] = [];
    const nsUriToPrefix = new Map<string, string>();
    const pendingNamespaces: Array<{ prefix: string; uri: string }> = [];
    const lines: string[] = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<!-- Decoded from compiled Android Binary XML (AXML) by ReCode AI -->',
    ];
    let depth = 0;

    while (offset + 8 <= totalSize) {
      const chunkType = buf.readUInt16LE(offset);
      const chunkHeaderSize = buf.readUInt16LE(offset + 2);
      const chunkSize = buf.readUInt32LE(offset + 4);
      if (chunkSize < 8 || offset + chunkSize > totalSize) break;

      if (chunkType === RES_STRING_POOL_TYPE && chunkSize >= 28) {
        const stringCount = buf.readUInt32LE(offset + 8);
        const flags = buf.readUInt32LE(offset + 16);
        const stringsStart = buf.readUInt32LE(offset + 20);
        const isUtf8 = (flags & UTF8_FLAG) !== 0;

        for (let i = 0; i < stringCount; i++) {
          const idxPos = offset + chunkHeaderSize + i * 4;
          if (idxPos + 4 > offset + chunkSize) break;
          const strRelOffset = buf.readUInt32LE(idxPos);
          const strPos = offset + stringsStart + strRelOffset;
          if (strPos >= offset + chunkSize) {
            strings.push('');
            continue;
          }
          if (isUtf8) {
            const c1 = readUtf8Length(buf, strPos); // char count
            const c2 = readUtf8Length(buf, c1.next); // byte count
            const end = Math.min(c2.next + c2.len, offset + chunkSize);
            strings.push(buf.subarray(c2.next, end).toString('utf8'));
          } else {
            const c1 = readUtf16Length(buf, strPos);
            const end = Math.min(c1.next + c1.len * 2, offset + chunkSize);
            strings.push(buf.subarray(c1.next, end).toString('utf16le'));
          }
        }
      } else if (chunkType === RES_XML_START_NAMESPACE_TYPE && chunkSize >= 24) {
        const prefixIdx = buf.readInt32LE(offset + chunkHeaderSize);
        const uriIdx = buf.readInt32LE(offset + chunkHeaderSize + 4);
        const prefix = prefixIdx >= 0 ? strings[prefixIdx] ?? '' : '';
        const uri = uriIdx >= 0 ? strings[uriIdx] ?? '' : '';
        if (prefix && uri) {
          nsUriToPrefix.set(uri, prefix);
          pendingNamespaces.push({ prefix, uri });
        }
      } else if (chunkType === RES_XML_END_NAMESPACE_TYPE && chunkSize >= 24) {
        const uriIdx = buf.readInt32LE(offset + chunkHeaderSize + 4);
        const uri = uriIdx >= 0 ? strings[uriIdx] ?? '' : '';
        if (uri) nsUriToPrefix.delete(uri);
      } else if (chunkType === RES_XML_START_ELEMENT_TYPE && chunkSize >= chunkHeaderSize + 20) {
        const nsIdx = buf.readInt32LE(offset + chunkHeaderSize);
        const nameIdx = buf.readInt32LE(offset + chunkHeaderSize + 4);
        const attrStart = buf.readUInt16LE(offset + chunkHeaderSize + 8);
        const attrSize = buf.readUInt16LE(offset + chunkHeaderSize + 10) || 20;
        const attrCount = buf.readUInt16LE(offset + chunkHeaderSize + 12);

        const ns = nsIdx >= 0 ? strings[nsIdx] : '';
        const elemName = nameIdx >= 0 ? strings[nameIdx] ?? 'unknown' : 'unknown';
        const prefix = ns ? nsUriToPrefix.get(ns) : undefined;
        const qualifiedName = prefix ? `${prefix}:${elemName}` : elemName;

        const attrs: string[] = [];
        while (pendingNamespaces.length > 0) {
          const nsEntry = pendingNamespaces.shift()!;
          attrs.push(`xmlns:${nsEntry.prefix}="${escapeXml(nsEntry.uri)}"`);
        }

        const attrBase = offset + chunkHeaderSize + attrStart;
        for (let i = 0; i < attrCount; i++) {
          const aPos = attrBase + i * attrSize;
          if (aPos + 20 > offset + chunkSize) break;
          const aNsIdx = buf.readInt32LE(aPos);
          const aNameIdx = buf.readInt32LE(aPos + 4);
          const aRawValIdx = buf.readInt32LE(aPos + 8);
          const aValType = buf.readUInt8(aPos + 15);
          const aValData = buf.readInt32LE(aPos + 16);

          const aNs = aNsIdx >= 0 ? strings[aNsIdx] : '';
          const aName = aNameIdx >= 0 ? strings[aNameIdx] ?? 'attr' : 'attr';
          const aPrefix = aNs ? nsUriToPrefix.get(aNs) : undefined;
          const aQual = aPrefix ? `${aPrefix}:${aName}` : aName;

          const val =
            aRawValIdx >= 0 && strings[aRawValIdx] !== undefined
              ? strings[aRawValIdx]
              : formatTypedValue(aValType, aValData, strings);
          attrs.push(`${aQual}="${escapeXml(val)}"`);
        }

        const indent = '  '.repeat(depth);
        if (attrs.length === 0) {
          lines.push(`${indent}<${qualifiedName}>`);
        } else if (attrs.length <= 2) {
          lines.push(`${indent}<${qualifiedName} ${attrs.join(' ')}>`);
        } else {
          lines.push(`${indent}<${qualifiedName}`);
          for (const a of attrs) {
            lines.push(`${indent}    ${a}`);
          }
          lines[lines.length - 1] += '>';
        }
        depth++;
      } else if (chunkType === RES_XML_END_ELEMENT_TYPE && chunkSize >= chunkHeaderSize + 8) {
        depth = Math.max(0, depth - 1);
        const nsIdx = buf.readInt32LE(offset + chunkHeaderSize);
        const nameIdx = buf.readInt32LE(offset + chunkHeaderSize + 4);
        const ns = nsIdx >= 0 ? strings[nsIdx] : '';
        const elemName = nameIdx >= 0 ? strings[nameIdx] ?? 'unknown' : 'unknown';
        const prefix = ns ? nsUriToPrefix.get(ns) : undefined;
        const qualifiedName = prefix ? `${prefix}:${elemName}` : elemName;
        lines.push(`${'  '.repeat(depth)}</${qualifiedName}>`);
      } else if (chunkType === RES_XML_CDATA_TYPE && chunkSize >= chunkHeaderSize + 4) {
        const dataIdx = buf.readInt32LE(offset + chunkHeaderSize);
        if (dataIdx >= 0 && strings[dataIdx]) {
          lines.push(`${'  '.repeat(depth)}${escapeXml(strings[dataIdx])}`);
        }
      }

      offset += chunkSize;
    }

    return { decoded: true, xml: lines.join('\n') + '\n' };
  } catch {
    return {
      decoded: false,
      xml: `<!-- Failed to fully decode compiled AXML binary (${buf.length} bytes). -->\n`,
    };
  }
}
