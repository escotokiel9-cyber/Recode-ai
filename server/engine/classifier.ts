import path from 'node:path';

export type ArchiveFileCategory =
  | 'java_source'
  | 'kotlin_source'
  | 'kotlin_metadata'
  | 'android_manifest'
  | 'xml'
  | 'resources'
  | 'assets'
  | 'native_library'
  | 'dex_bytecode'
  | 'jvm_bytecode'
  | 'smali'
  | 'build_config'
  | 'project_source'
  | 'documentation'
  | 'signing_metadata'
  | 'archive_nested'
  | 'other_or_unsupported';

export type RecoveryStatus =
  | 'extracted_verbatim'
  | 'decoded'
  | 'reconstructed_partial'
  | 'analyzed_report_only'
  | 'unrecoverable'
  | 'skipped';

export interface InventoryEntry {
  sourcePath: string;
  outputPath?: string;
  sizeBytes: number;
  category: ArchiveFileCategory;
  status: RecoveryStatus;
  language?: string;
  note?: string;
}

export const CATEGORY_LABELS: Record<ArchiveFileCategory, string> = {
  java_source: 'Java Source Files (.java)',
  kotlin_source: 'Kotlin Source Files (.kt / .kts)',
  kotlin_metadata: 'Kotlin Compiler Metadata (.kotlin_module / .kotlin_builtins)',
  android_manifest: 'AndroidManifest.xml',
  xml: 'XML Files (.xml)',
  resources: 'Android Resources (res/ & resources.arsc)',
  assets: 'Assets (assets/)',
  native_library: 'Native Libraries (.so / .dll / .dylib / .a / .o)',
  dex_bytecode: 'DEX Bytecode (.dex / .odex / .vdex)',
  jvm_bytecode: 'JVM Bytecode (.class)',
  smali: 'Smali Disassembly (.smali)',
  build_config: 'Build & Configuration Files',
  project_source: 'Other Source Files (C/C++, Python, JS/TS, Go, Rust, etc.)',
  documentation: 'Documentation & Text Files',
  signing_metadata: 'Signing & Package Metadata (META-INF/)',
  archive_nested: 'Nested Archives (.jar / .zip / .aar / .war)',
  other_or_unsupported: 'Other / Unrecognized Binary Files',
};

export const EXTENSION_LANGUAGES: Record<string, string> = {
  '.java': 'Java (Original)',
  '.kt': 'Kotlin (Original)',
  '.kts': 'Kotlin Script',
  '.smali': 'Smali',
  '.xml': 'XML',
  '.json': 'JSON',
  '.yaml': 'YAML',
  '.yml': 'YAML',
  '.toml': 'TOML',
  '.proto': 'Protocol Buffers',
  '.c': 'C',
  '.h': 'C/C++ Header',
  '.cpp': 'C++',
  '.cc': 'C++',
  '.cxx': 'C++',
  '.hpp': 'C++ Header',
  '.hh': 'C++ Header',
  '.py': 'Python',
  '.js': 'JavaScript',
  '.mjs': 'JavaScript',
  '.cjs': 'JavaScript',
  '.ts': 'TypeScript',
  '.tsx': 'TypeScript',
  '.jsx': 'JavaScript',
  '.go': 'Go',
  '.rs': 'Rust',
  '.swift': 'Swift',
  '.dart': 'Dart',
  '.rb': 'Ruby',
  '.php': 'PHP',
  '.cs': 'C#',
  '.sh': 'Shell Script',
  '.bat': 'Batch Script',
  '.ps1': 'PowerShell',
  '.sql': 'SQL',
  '.css': 'CSS',
  '.scss': 'SCSS',
  '.html': 'HTML',
  '.htm': 'HTML',
  '.properties': 'Properties',
  '.gradle': 'Gradle',
  '.groovy': 'Groovy',
  '.pro': 'ProGuard Rules',
  '.cmake': 'CMake',
  '.mk': 'Makefile',
  '.aidl': 'Android AIDL',
  '.md': 'Markdown',
  '.txt': 'Plain Text',
};

const BUILD_CONFIG_BASENAMES = new Set([
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'settings.gradle.kts',
  'gradle.properties',
  'local.properties',
  'gradlew',
  'gradlew.bat',
  'pom.xml',
  'cmakelists.txt',
  'android.mk',
  'application.mk',
  'makefile',
  'dockerfile',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'cargo.toml',
  'go.mod',
  'go.sum',
  'pyproject.toml',
  'requirements.txt',
  'proguard-rules.pro',
  'proguard.txt',
  'consumer-rules.pro',
  'r.txt',
  'public.txt',
  'lint.xml',
  'androidmanifest.xml',
]);

const PROJECT_SOURCE_EXTS = new Set([
  '.c',
  '.h',
  '.cpp',
  '.cc',
  '.cxx',
  '.hpp',
  '.hh',
  '.py',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.go',
  '.rs',
  '.swift',
  '.dart',
  '.rb',
  '.php',
  '.cs',
  '.sh',
  '.bat',
  '.ps1',
  '.sql',
  '.css',
  '.scss',
  '.html',
  '.htm',
  '.groovy',
  '.aidl',
  '.proto',
]);

const BUILD_CONFIG_EXTS = new Set([
  '.gradle',
  '.properties',
  '.pro',
  '.cfg',
  '.conf',
  '.ini',
  '.toml',
  '.yaml',
  '.yml',
  '.json',
  '.cmake',
  '.mk',
  '.version',
]);

const DOC_EXTS = new Set(['.md', '.markdown', '.txt', '.rst', '.adoc', '.license']);

const NATIVE_EXTS = new Set(['.so', '.dll', '.dylib', '.a', '.o', '.lib']);

const NESTED_ARCHIVE_EXTS = new Set(['.jar', '.zip', '.aar', '.war', '.apk', '.apks', '.aab']);

const SIGNING_EXTS = new Set(['.rsa', '.dsa', '.ec', '.sf', '.mf']);

export function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+/, '');
}

export function classifyFilePath(relPath: string): {
  category: ArchiveFileCategory;
  language?: string;
} {
  const norm = normalizeRelPath(relPath);
  const lower = norm.toLowerCase();
  const base = path.posix.basename(norm);
  const baseLower = base.toLowerCase();
  const ext = path.posix.extname(baseLower);

  if (baseLower === 'androidmanifest.xml') {
    return { category: 'android_manifest', language: 'Android XML' };
  }
  if (ext === '.java') {
    return { category: 'java_source', language: 'Java (Original)' };
  }
  if (ext === '.kt' || ext === '.kts') {
    return {
      category: 'kotlin_source',
      language: ext === '.kts' ? 'Kotlin Script' : 'Kotlin (Original)',
    };
  }
  if (
    ext === '.kotlin_module' ||
    ext === '.kotlin_builtins' ||
    ext === '.kotlin_metadata' ||
    lower.startsWith('kotlin/')
  ) {
    return { category: 'kotlin_metadata', language: 'Kotlin Metadata' };
  }
  if (ext === '.dex' || ext === '.odex' || ext === '.vdex' || ext === '.art') {
    return { category: 'dex_bytecode', language: 'Dalvik Bytecode (DEX)' };
  }
  if (ext === '.class') {
    return { category: 'jvm_bytecode', language: 'JVM Bytecode (.class)' };
  }
  if (ext === '.smali') {
    return { category: 'smali', language: 'Smali' };
  }
  if (NATIVE_EXTS.has(ext) || /\.so\.\d+$/i.test(baseLower)) {
    return { category: 'native_library', language: 'Native C/C++ (.so ELF)' };
  }
  if (NESTED_ARCHIVE_EXTS.has(ext)) {
    return { category: 'archive_nested' };
  }
  if (baseLower === 'resources.arsc' || ext === '.arsc') {
    return { category: 'resources', language: 'Android Compiled Resource Table' };
  }
  if (ext === '.xml') {
    if (lower.startsWith('res/') || lower.includes('/res/')) {
      return { category: 'xml', language: 'Android XML' };
    }
    if (baseLower === 'pom.xml') {
      return { category: 'build_config', language: 'Maven XML' };
    }
    return { category: 'xml', language: 'XML' };
  }
  if (lower.startsWith('res/') || lower.includes('/src/main/res/')) {
    return { category: 'resources' };
  }
  if (lower.startsWith('assets/') || lower.includes('/src/main/assets/')) {
    return { category: 'assets', language: EXTENSION_LANGUAGES[ext] };
  }
  if (
    lower.startsWith('meta-inf/') &&
    (SIGNING_EXTS.has(ext) || baseLower === 'manifest.mf' || baseLower.startsWith('cert.'))
  ) {
    return { category: 'signing_metadata' };
  }
  if (PROJECT_SOURCE_EXTS.has(ext)) {
    return { category: 'project_source', language: EXTENSION_LANGUAGES[ext] };
  }
  if (BUILD_CONFIG_BASENAMES.has(baseLower) || BUILD_CONFIG_EXTS.has(ext)) {
    return { category: 'build_config', language: EXTENSION_LANGUAGES[ext] };
  }
  if (DOC_EXTS.has(ext) || baseLower === 'license' || baseLower === 'notice' || baseLower === 'readme') {
    return { category: 'documentation', language: EXTENSION_LANGUAGES[ext] };
  }
  if (lower.startsWith('meta-inf/')) {
    return { category: 'signing_metadata', language: EXTENSION_LANGUAGES[ext] };
  }

  return { category: 'other_or_unsupported', language: EXTENSION_LANGUAGES[ext] };
}

export function isUnsupportedBinaryExt(relPath: string): boolean {
  const ext = path.posix.extname(relPath.toLowerCase());
  return [
    '.png',
    '.jpg',
    '.jpeg',
    '.webp',
    '.gif',
    '.ico',
    '.bmp',
    '.ttf',
    '.otf',
    '.woff',
    '.woff2',
    '.mp3',
    '.ogg',
    '.wav',
    '.mp4',
    '.webm',
    '.pdf',
    '.pb',
    '.flat',
    '.bin',
    '.dat',
    '.db',
    '.sqlite',
    '.pak',
    '.keystore',
    '.jks',
    '.p12',
    '.bks',
    '.prof',
    '.profm',
  ].includes(ext);
}
