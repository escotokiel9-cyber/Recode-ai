import React from 'react';

const JAVA_KEYWORDS = new Set([
  'package', 'import', 'public', 'private', 'protected', 'class', 'interface',
  'enum', 'extends', 'implements', 'static', 'final', 'abstract', 'native',
  'synchronized', 'volatile', 'transient', 'void', 'boolean', 'byte', 'short',
  'char', 'int', 'long', 'float', 'double', 'return', 'if', 'else', 'for',
  'while', 'do', 'switch', 'case', 'default', 'break', 'continue', 'new',
  'try', 'catch', 'finally', 'throw', 'throws', 'this', 'super', 'null',
  'true', 'false', 'fun', 'val', 'var', 'object', 'override', 'const',
  'struct', 'typedef', 'include', 'namespace', 'using', 'auto', 'nullptr',
  'function', 'async', 'await', 'export', 'from', 'let', 'def', 'self',
]);

export function highlightLine(line: string, language: string): React.ReactNode {
  if (!line) return ' ';

  const trimmed = line.trimStart();

  // Comments
  if (
    trimmed.startsWith('//') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('*') ||
    trimmed.startsWith('*/') ||
    trimmed.startsWith('<!--') ||
    ((language === 'smali' || language === 'python' || language === 'yaml' || language === 'shell') &&
      trimmed.startsWith('#'))
  ) {
    return <span className="text-slate-500">{line}</span>;
  }

  // Analysis reports
  if (language === 'text') {
    if (trimmed.startsWith('===') || trimmed.startsWith('---')) {
      return <span className="text-blue-400 font-medium">{line}</span>;
    }
    if (trimmed.startsWith('[WARNING]')) {
      return <span className="text-amber-300">{line}</span>;
    }
    if (trimmed.startsWith('[ERROR]')) {
      return <span className="text-rose-400">{line}</span>;
    }
    if (trimmed.startsWith('+ ')) {
      return <span className="text-emerald-300/90">{line}</span>;
    }
    if (trimmed.startsWith('? ')) {
      return <span className="text-slate-400">{line}</span>;
    }
    return line;
  }

  // Smali directives
  if (language === 'smali') {
    if (trimmed.startsWith('.')) {
      const spaceIdx = line.indexOf(' ', line.length - trimmed.length);
      if (spaceIdx === -1) return <span className="text-blue-400">{line}</span>;
      return (
        <>
          <span className="text-blue-400">{line.slice(0, spaceIdx)}</span>
          <span className="text-slate-200">{line.slice(spaceIdx)}</span>
        </>
      );
    }
    const hashIdx = line.indexOf('#');
    if (hashIdx !== -1) {
      return (
        <>
          <span className="text-sky-300">{line.slice(0, hashIdx)}</span>
          <span className="text-slate-500">{line.slice(hashIdx)}</span>
        </>
      );
    }
    return <span className="text-slate-200">{line}</span>;
  }

  // XML highlighting (safe tokenization, no HTML injection)
  if (language === 'xml') {
    const parts = line.split(/(".*?"|<\/?[A-Za-z0-9_:-]+|\s[A-Za-z0-9_:-]+=|\/?>)/g);
    return parts.map((part, idx) => {
      if (!part) return null;
      if (part.startsWith('"') && part.endsWith('"')) {
        return <span key={idx} className="text-emerald-300">{part}</span>;
      }
      if (part.startsWith('<') || part === '>' || part === '/>') {
        return <span key={idx} className="text-blue-400">{part}</span>;
      }
      if (part.endsWith('=')) {
        return <span key={idx} className="text-sky-300">{part}</span>;
      }
      return <React.Fragment key={idx}>{part}</React.Fragment>;
    });
  }

  // JSON
  if (language === 'json') {
    const parts = line.split(/("(?:\\.|[^"\\])*"(?=\s*:)|"(?:\\.|[^"\\])*"|\b(?:true|false|null)\b|\b\d+(?:\.\d+)?\b)/g);
    return parts.map((part, idx) => {
      if (!part) return null;
      if (part.startsWith('"')) {
        const next = parts[idx + 1] ?? '';
        if (next.trimStart().startsWith(':')) {
          return <span key={idx} className="text-sky-300">{part}</span>;
        }
        return <span key={idx} className="text-emerald-300">{part}</span>;
      }
      if (/^(true|false|null)$/.test(part)) {
        return <span key={idx} className="text-blue-400">{part}</span>;
      }
      if (/^\d/.test(part)) {
        return <span key={idx} className="text-amber-300">{part}</span>;
      }
      return <React.Fragment key={idx}>{part}</React.Fragment>;
    });
  }

  // Java / Kotlin / C / C++ / JS / TS / Python
  const tokens = line.split(/("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/.*$|\b[A-Za-z_][A-Za-z0-9_]*\b|\b0x[0-9a-fA-F]+\b|\b\d+\b)/g);
  return tokens.map((tok, idx) => {
    if (!tok) return null;
    if (tok.startsWith('//')) {
      return <span key={idx} className="text-slate-500">{tok}</span>;
    }
    if (tok.startsWith('"') || tok.startsWith("'")) {
      return <span key={idx} className="text-emerald-300">{tok}</span>;
    }
    if (JAVA_KEYWORDS.has(tok)) {
      return <span key={idx} className="text-blue-400">{tok}</span>;
    }
    if (/^[0-9]/.test(tok)) {
      return <span key={idx} className="text-amber-300">{tok}</span>;
    }
    if (/^[A-Z][A-Za-z0-9_]*$/.test(tok)) {
      return <span key={idx} className="text-sky-200">{tok}</span>;
    }
    return <React.Fragment key={idx}>{tok}</React.Fragment>;
  });
}
