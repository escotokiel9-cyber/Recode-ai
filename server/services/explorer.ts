import fs from 'node:fs';
import path from 'node:path';
import { assertConfinedPath } from '../security.ts';
import type { FileContentResponse, FileNode, SearchMatch } from '../../src/types.ts';

const LANG_BY_EXT: Record<string, string> = {
  '.java': 'java',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
  '.smali': 'smali',
  '.xml': 'xml',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.hpp': 'cpp',
  '.json': 'json',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.js': 'javascript',
  '.ts': 'typescript',
  '.py': 'python',
  '.sh': 'shell',
  '.md': 'markdown',
  '.properties': 'properties',
  '.gradle': 'groovy',
  '.toml': 'toml',
  '.proto': 'protobuf',
  '.aidl': 'java',
  '.mk': 'makefile',
  '.cmake': 'cmake',
  '.go': 'go',
  '.rs': 'rust',
  '.txt': 'text',
  '.mf': 'text',
  '.pro': 'text',
  '.cfg': 'text',
};

export function detectLanguage(filePath: string): string {
  return LANG_BY_EXT[path.extname(filePath).toLowerCase()] ?? 'text';
}

export function isReconstructedPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/');
  return (
    norm.startsWith('src/java/') ||
    norm.startsWith('src/kotlin/') ||
    norm.startsWith('smali/')
  );
}

export function buildFileTree(rootDir: string, currentDir = rootDir): FileNode[] {
  if (!fs.existsSync(currentDir)) return [];
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  entries.sort((a, b) => {
    if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  const nodes: FileNode[] = [];
  for (const ent of entries) {
    if (ent.isSymbolicLink()) continue;
    const full = path.join(currentDir, ent.name);
    const rel = path.relative(rootDir, full).replace(/\\/g, '/');
    if (ent.isDirectory()) {
      nodes.push({
        name: ent.name,
        path: rel,
        is_dir: true,
        size: 0,
        reconstructed: isReconstructedPath(`${rel}/`),
        children: buildFileTree(rootDir, full),
      });
    } else if (ent.isFile()) {
      const stat = fs.statSync(full);
      nodes.push({
        name: ent.name,
        path: rel,
        is_dir: false,
        size: stat.size,
        language: detectLanguage(ent.name),
        reconstructed: isReconstructedPath(rel),
      });
    }
  }
  return nodes;
}

export function resolveOutputFile(rootDir: string, relPath: string): string {
  const target = assertConfinedPath(rootDir, relPath);
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    throw new Error(`File not found: ${relPath}`);
  }
  return target;
}

export function readWorkspaceFile(
  rootDir: string,
  relPath: string,
  maxBytes = 512 * 1024
): FileContentResponse {
  const target = resolveOutputFile(rootDir, relPath);
  const stat = fs.statSync(target);
  const readLen = Math.min(stat.size, maxBytes);
  const truncated = stat.size > maxBytes;

  const buf = Buffer.alloc(readLen);
  const fd = fs.openSync(target, 'r');
  try {
    fs.readSync(fd, buf, 0, readLen, 0);
  } finally {
    fs.closeSync(fd);
  }

  const probe = buf.subarray(0, Math.min(buf.length, 4096));
  const isBinary = probe.includes(0);
  const reconstructed = isReconstructedPath(relPath);

  let notice: string | null = null;
  if (relPath.startsWith('src/kotlin/')) {
    notice =
      'Reconstructed Kotlin structural signature derived from DEX bytecode and Kotlin metadata. Complex method bodies and original comments are not recovered.';
  } else if (reconstructed) {
    notice =
      'Reconstructed output parsed from compiled bytecode. Class/method signatures and trivial verified bodies reflect bytecode tables; complex bodies are not fabricated.';
  } else if (relPath.endsWith('.xml') && buf.toString('utf8', 0, 200).includes('AXML')) {
    notice = 'Decoded from compiled Android Binary XML (AXML). Resource IDs remain in hex form.';
  } else if (relPath.startsWith('native_reports/')) {
    notice =
      'Static native binary inspection report. Compiled machine code cannot be losslessly converted back into original C/C++ source.';
  } else if (relPath === 'RECONSTRUCTION_REPORT.md' || relPath.startsWith('reports/')) {
    notice =
      'Generated static reconstruction report summarizing verified file categories, Kotlin metadata indicators, and unrecoverable items.';
  }

  return {
    path: relPath.replace(/\\/g, '/'),
    language: detectLanguage(target),
    size: stat.size,
    reconstructed,
    notice,
    is_binary: isBinary,
    truncated,
    content: isBinary
      ? `Binary file (${stat.size.toLocaleString()} bytes). Raw binary content is withheld from the text editor; use Download to inspect locally.`
      : buf.toString('utf8'),
  };
}

export function searchWorkspaceFiles(rootDir: string, query: string, limit = 120): SearchMatch[] {
  const trimmed = query.trim();
  if (!trimmed || !fs.existsSync(rootDir)) return [];
  const qLower = trimmed.toLowerCase();
  const matches: SearchMatch[] = [];

  const classRe = /\b(class|interface|enum|object|\.class)\s+/;
  const methodRe = /\b(void|public|private|protected|static|fun|\.method|function|def)\b/;

  const stack = [rootDir];
  while (stack.length > 0 && matches.length < limit) {
    const cur = stack.pop()!;
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      if (matches.length >= limit) break;
      if (ent.isSymbolicLink()) continue;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!ent.isFile()) continue;

      const rel = path.relative(rootDir, full).replace(/\\/g, '/');
      if (rel.toLowerCase().includes(qLower)) {
        matches.push({
          path: rel,
          line_number: 0,
          line_preview: rel,
          match_type: 'filename',
        });
        if (matches.length >= limit) break;
      }

      const ext = path.extname(ent.name).toLowerCase();
      if (!(ext in LANG_BY_EXT)) continue;

      const stat = fs.statSync(full);
      if (stat.size > 1024 * 1024) continue;

      try {
        const text = fs.readFileSync(full, 'utf8');
        const lines = text.split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].toLowerCase().includes(qLower)) {
            let matchType: SearchMatch['match_type'] = 'string';
            if (classRe.test(lines[i])) matchType = 'class';
            else if (methodRe.test(lines[i])) matchType = 'method';
            matches.push({
              path: rel,
              line_number: i + 1,
              line_preview: lines[i].trim().slice(0, 160),
              match_type: matchType,
            });
            if (matches.length >= limit) break;
          }
        }
      } catch {
        // Ignore unreadable file
      }
    }
  }

  return matches;
}
