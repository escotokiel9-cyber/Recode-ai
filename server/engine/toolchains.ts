import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { logger } from '../logger.ts';
import { assertConfinedPath } from '../security.ts';

const execFileAsync = promisify(execFile);

export interface ExternalToolInfo {
  name: string;
  installed: boolean;
  path: string | null;
  version: string | null;
  reason?: string;
}

export interface AndroidSdkDetails {
  path: string | null;
  sdkManagerPath: string | null;
  platformToolsInstalled: boolean;
  platforms: string[];
  buildTools: string[];
  licensesAccepted: boolean;
}

export interface ToolchainStatus {
  java: ExternalToolInfo;
  javac: ExternalToolInfo;
  jadx: ExternalToolInfo;
  apktool: ExternalToolInfo;
  gradle: ExternalToolInfo;
  androidSdk: ExternalToolInfo;
  androidSdkDetails: AndroidSdkDetails;
  readelf: ExternalToolInfo;
  objdump: ExternalToolInfo;
  file: ExternalToolInfo;
  availableTools: string[];
  missingDecompilers: string[];
}

export interface JadxDecompileResult {
  executed: boolean;
  succeeded: boolean;
  durationMs: number;
  javaFilesTotal: number;
  javaFilesClean: number;
  javaFilesPartial: number;
  partialFilePaths: string[];
  kotlinFilesTotal: number;
  errorCount: number;
  warnings: string[];
  reason?: string;
}

export interface ApktoolDecodeResult {
  executed: boolean;
  succeeded: boolean;
  durationMs: number;
  manifestDecoded: boolean;
  xmlFilesCount: number;
  valuesXmlCount: number;
  resourceFilesCount: number;
  smaliFilesCount: number;
  apktoolYmlSaved: boolean;
  warnings: string[];
  reason?: string;
}

function resolveBinaryPath(binName: string, envOverride?: string): string | null {
  if (envOverride && envOverride.trim().length > 0) {
    const candidate = path.resolve(envOverride.trim());
    if (fs.existsSync(candidate)) return candidate;
    return null;
  }
  try {
    const out = execFileSync('which', [binName], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim();
    if (out) return out.split('\n')[0].trim();
  } catch {
    // Not in PATH
  }
  const fallback = path.join('/usr/local/bin', binName);
  if (fs.existsSync(fallback)) return fallback;
  return null;
}

function probeVersion(binPath: string, args: string[]): string | null {
  try {
    const res = execFileSync(binPath, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 6000,
    });
    const first = res.trim().split('\n')[0]?.trim();
    return first ? first.slice(0, 120) : null;
  } catch (err: unknown) {
    // java -version writes to stderr even on exit 0; capture stderr if available
    const e = err as { stderr?: string; stdout?: string };
    const text = (e.stderr || e.stdout || '').trim().split('\n')[0]?.trim();
    return text ? text.slice(0, 120) : null;
  }
}

function probeJavaVersion(javaPath: string): string | null {
  try {
    // Use spawn/execFileSync capturing both stdout and stderr via try
    const out = execFileSync(javaPath, ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 6000,
    });
    const first = out.trim().split('\n')[0]?.trim();
    if (first) return first.slice(0, 120);
  } catch {
    // Older Java uses -version on stderr
  }
  return probeVersion(javaPath, ['-version']);
}

function probeGradleVersion(gradlePath: string): string | null {
  try {
    const out = execFileSync(gradlePath, ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15000,
    });
    const m = out.match(/^\s*Gradle\s+([^\s]+)\s*$/m);
    if (m?.[1]) return m[1].trim().slice(0, 60);
    const nonDash = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !/^-+$/.test(l));
    return nonDash ? nonDash.slice(0, 80) : null;
  } catch {
    return null;
  }
}

function listSubdirs(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.isSymbolicLink())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

function resolveAndroidSdkPath(): string | null {
  const candidates = [
    (process.env.ANDROID_HOME || '').trim(),
    (process.env.ANDROID_SDK_ROOT || '').trim(),
    '/opt/android-sdk',
    '/usr/lib/android-sdk',
  ].filter(Boolean);

  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isDirectory()) {
      return c;
    }
  }
  return null;
}

function inspectAndroidSdk(sdkPath: string | null): AndroidSdkDetails {
  if (!sdkPath) {
    return {
      path: null,
      sdkManagerPath: null,
      platformToolsInstalled: false,
      platforms: [],
      buildTools: [],
      licensesAccepted: false,
    };
  }
  const sdkMgrCandidates = [
    path.join(sdkPath, 'cmdline-tools', 'latest', 'bin', 'sdkmanager'),
    path.join(sdkPath, 'tools', 'bin', 'sdkmanager'),
    '/usr/local/bin/sdkmanager',
  ];
  const sdkManagerPath = sdkMgrCandidates.find((p) => fs.existsSync(p)) ?? null;
  const platforms = listSubdirs(path.join(sdkPath, 'platforms')).filter((n) =>
    /^android-\d+/i.test(n)
  );
  const buildTools = listSubdirs(path.join(sdkPath, 'build-tools'));
  const platformToolsInstalled = fs.existsSync(path.join(sdkPath, 'platform-tools'));
  const licensesDir = path.join(sdkPath, 'licenses');
  const licensesAccepted =
    fs.existsSync(licensesDir) && fs.existsSync(path.join(licensesDir, 'android-sdk-license'));

  return {
    path: sdkPath,
    sdkManagerPath,
    platformToolsInstalled,
    platforms,
    buildTools,
    licensesAccepted,
  };
}

const SAFE_SDK_PACKAGE_RE =
  /^(platform-tools|platforms;android-\d{1,3}|build-tools;\d{1,3}\.\d{1,3}\.\d{1,3})$/;

export async function ensureAndroidSdkComponent(
  sdkDetails: AndroidSdkDetails,
  packageId: string,
  timeoutSec = 180
): Promise<{ installed: boolean; message: string }> {
  if (!SAFE_SDK_PACKAGE_RE.test(packageId)) {
    return { installed: false, message: `Rejected unsafe SDK package identifier: ${packageId}` };
  }
  if (!sdkDetails.path || !sdkDetails.sdkManagerPath) {
    return {
      installed: false,
      message: `Cannot auto-install ${packageId}: sdkmanager binary not found.`,
    };
  }
  try {
    logger.info('toolchain.sdkmanager_install_started', { packageId });
    await execFileAsync(
      sdkDetails.sdkManagerPath,
      [`--sdk_root=${sdkDetails.path}`, packageId],
      {
        timeout: Math.min(Math.max(timeoutSec, 60) * 1000, 300_000),
        maxBuffer: 8 * 1024 * 1024,
        env: {
          ...process.env,
          ANDROID_HOME: sdkDetails.path,
          ANDROID_SDK_ROOT: sdkDetails.path,
        },
      }
    );
    logger.info('toolchain.sdkmanager_install_completed', { packageId });
    return { installed: true, message: `Auto-installed Android SDK package ${packageId} via sdkmanager.` };
  } catch (err: unknown) {
    const e = err as { stderr?: string; message?: string };
    const detail = (e.stderr || e.message || String(err)).trim().split(/\r?\n/)[0] ?? 'unknown error';
    logger.warn('toolchain.sdkmanager_install_failed', { packageId, error: detail });
    return {
      installed: false,
      message: `Failed to auto-install ${packageId}: ${detail.slice(0, 200)}`,
    };
  }
}

export function detectToolchainStatus(): ToolchainStatus {
  const javaPath = resolveBinaryPath('java', process.env.RECODE_JAVA_PATH);
  const java: ExternalToolInfo = javaPath
    ? { name: 'java', installed: true, path: javaPath, version: probeJavaVersion(javaPath) }
    : { name: 'java', installed: false, path: null, version: null, reason: 'Java runtime (java) not found in PATH.' };

  const javacPath = resolveBinaryPath('javac');
  const javac: ExternalToolInfo = javacPath
    ? { name: 'javac', installed: true, path: javacPath, version: probeVersion(javacPath, ['-version']) }
    : {
        name: 'javac',
        installed: false,
        path: null,
        version: null,
        reason: 'JDK compiler (javac) not found; install openjdk-17-jdk-headless for Gradle builds.',
      };

  const jadxPath = resolveBinaryPath('jadx', process.env.RECODE_JADX_PATH);
  let jadx: ExternalToolInfo;
  if (!jadxPath) {
    jadx = { name: 'jadx', installed: false, path: null, version: null, reason: 'jadx binary not found in PATH (or RECODE_JADX_PATH).' };
  } else if (!java.installed) {
    jadx = { name: 'jadx', installed: false, path: jadxPath, version: null, reason: 'jadx binary found, but required Java runtime (java) is missing.' };
  } else {
    jadx = { name: 'jadx', installed: true, path: jadxPath, version: probeVersion(jadxPath, ['--version']) };
  }

  const apktoolPath = resolveBinaryPath('apktool', process.env.RECODE_APKTOOL_PATH);
  let apktool: ExternalToolInfo;
  if (!apktoolPath) {
    apktool = { name: 'apktool', installed: false, path: null, version: null, reason: 'apktool binary not found in PATH (or RECODE_APKTOOL_PATH).' };
  } else if (!java.installed) {
    apktool = { name: 'apktool', installed: false, path: apktoolPath, version: null, reason: 'apktool binary found, but required Java runtime (java) is missing.' };
  } else {
    apktool = { name: 'apktool', installed: true, path: apktoolPath, version: probeVersion(apktoolPath, ['--version']) };
  }

  const gradlePath =
    resolveBinaryPath('gradle', process.env.RECODE_GRADLE_PATH) ??
    (fs.existsSync('/opt/gradle/current/bin/gradle') ? '/opt/gradle/current/bin/gradle' : null);
  let gradle: ExternalToolInfo;
  if (!gradlePath) {
    gradle = {
      name: 'gradle',
      installed: false,
      path: null,
      version: null,
      reason: 'gradle binary not found in PATH (or RECODE_GRADLE_PATH).',
    };
  } else if (!java.installed) {
    gradle = {
      name: 'gradle',
      installed: false,
      path: gradlePath,
      version: null,
      reason: 'gradle binary found, but required Java runtime (java) is missing.',
    };
  } else {
    gradle = {
      name: 'gradle',
      installed: true,
      path: gradlePath,
      version: probeGradleVersion(gradlePath),
    };
  }

  const sdkPath = resolveAndroidSdkPath();
  const androidSdkDetails = inspectAndroidSdk(sdkPath);
  const sdkVersionSummary =
    androidSdkDetails.platforms.length > 0 || androidSdkDetails.buildTools.length > 0
      ? [
          androidSdkDetails.platforms.length > 0
            ? `platforms: ${androidSdkDetails.platforms.join(', ')}`
            : 'no platforms',
          androidSdkDetails.buildTools.length > 0
            ? `build-tools: ${androidSdkDetails.buildTools.join(', ')}`
            : 'no build-tools',
        ].join('; ')
      : null;

  const androidSdk: ExternalToolInfo =
    sdkPath !== null
      ? {
          name: 'android-sdk',
          installed: true,
          path: sdkPath,
          version: sdkVersionSummary,
          reason:
            androidSdkDetails.platforms.length === 0
              ? 'Android SDK directory exists but no platforms/android-* packages are installed.'
              : undefined,
        }
      : {
          name: 'android-sdk',
          installed: false,
          path: null,
          version: null,
          reason: 'ANDROID_HOME / ANDROID_SDK_ROOT is not configured and /opt/android-sdk was not found.',
        };

  const probeSimple = (name: string): ExternalToolInfo => {
    const p = resolveBinaryPath(name);
    return p
      ? { name, installed: true, path: p, version: null }
      : { name, installed: false, path: null, version: null, reason: `${name} not found in PATH.` };
  };

  const readelf = probeSimple('readelf');
  const objdump = probeSimple('objdump');
  const file = probeSimple('file');

  const all = [readelf, objdump, file, jadx, apktool, java, javac, gradle];
  const availableTools = all.filter((t) => t.installed).map((t) => t.name);
  const missingDecompilers: string[] = [];
  if (!jadx.installed) missingDecompilers.push(`jadx (${jadx.reason})`);
  if (!apktool.installed) missingDecompilers.push(`apktool (${apktool.reason})`);

  return {
    java,
    javac,
    jadx,
    apktool,
    gradle,
    androidSdk,
    androidSdkDetails,
    readelf,
    objdump,
    file,
    availableTools,
    missingDecompilers,
  };
}

function walkFilesNoSymlinks(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile()) out.push(full);
    }
  }
  return out;
}

function moveOrCopyConfined(src: string, rootDir: string, relTarget: string): string {
  const dst = assertConfinedPath(rootDir, relTarget);
  fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o755 });
  try {
    fs.renameSync(src, dst);
  } catch {
    fs.copyFileSync(src, dst);
  }
  return dst;
}

function hasJadxPartialMarkers(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    const readLen = Math.min(stat.size, 256 * 1024);
    const buf = Buffer.alloc(readLen);
    const fd = fs.openSync(filePath, 'r');
    try {
      fs.readSync(fd, buf, 0, readLen, 0);
    } finally {
      fs.closeSync(fd);
    }
    const text = buf.toString('utf8');
    return (
      text.includes('JADX WARNING:') ||
      text.includes('JADX WARN:') ||
      text.includes('JADX ERROR:') ||
      text.includes('Method not decompiled:') ||
      text.includes('Code decompiled incorrectly') ||
      text.includes('/* JADX INFO: Access modifiers changed')
    );
  } catch {
    return false;
  }
}

export async function runJadxDecompile(
  jadxInfo: ExternalToolInfo,
  inputFile: string,
  outputDir: string,
  workDir: string,
  timeoutSec: number
): Promise<JadxDecompileResult> {
  const started = Date.now();
  if (!jadxInfo.installed || !jadxInfo.path) {
    return {
      executed: false,
      succeeded: false,
      durationMs: 0,
      javaFilesTotal: 0,
      javaFilesClean: 0,
      javaFilesPartial: 0,
      partialFilePaths: [],
      kotlinFilesTotal: 0,
      errorCount: 0,
      warnings: [],
      reason: jadxInfo.reason ?? 'JADX is not installed.',
    };
  }

  const jadxTmp = path.join(workDir, 'jadx_tmp');
  const srcTmp = path.join(jadxTmp, 'sources');
  fs.mkdirSync(srcTmp, { recursive: true, mode: 0o755 });

  const warnings: string[] = [];
  let errorCount = 0;
  let exitFailed = false;
  let failureMsg = '';

  const safeInput = path.resolve(inputFile);
  if (safeInput.startsWith('-')) {
    throw new Error('Unsafe input path for JADX.');
  }

  const args = [
    '--no-res',
    '--show-bad-code',
    '--threads-count',
    '2',
    '--output-dir-src',
    srcTmp,
    safeInput,
  ];

  logger.info('toolchain.jadx_started', {
    input: path.basename(inputFile),
    version: jadxInfo.version,
    timeoutSec,
  });

  try {
    const env = {
      ...process.env,
      JAVA_OPTS: process.env.RECODE_JADX_JAVA_OPTS || process.env.JAVA_OPTS || '-Xmx1024m',
    };
    const { stdout, stderr } = await execFileAsync(jadxInfo.path, args, {
      timeout: Math.min(Math.max(timeoutSec, 30) * 1000, 180_000),
      maxBuffer: 8 * 1024 * 1024,
      env,
    });
    const combined = `${stdout || ''}\n${stderr || ''}`;
    const errMatch = combined.match(/finished with errors,\s*count:\s*(\d+)/i);
    if (errMatch) {
      errorCount = Number(errMatch[1]) || 0;
      warnings.push(
        `JADX finished with ${errorCount} method/class decompilation error(s); partial output kept with --show-bad-code.`
      );
    }
  } catch (err: unknown) {
    // JADX returns non-zero exit code (1) even when it successfully decompiles 99% of classes with 1 error!
    const e = err as { message?: string; stdout?: string; stderr?: string; killed?: boolean };
    const combined = `${e.stdout || ''}\n${e.stderr || ''}`;
    const errMatch = combined.match(/finished with errors,\s*count:\s*(\d+)/i);
    if (errMatch) {
      errorCount = Number(errMatch[1]) || 0;
    }
    if (e.killed) {
      exitFailed = true;
      failureMsg = `JADX timed out after ${timeoutSec}s.`;
    } else {
      failureMsg = e.message || String(err);
      exitFailed = true;
    }
  }

  try {
    const generated = walkFilesNoSymlinks(srcTmp).filter((f) => /\.(java|kt)$/i.test(f));
    let javaFilesClean = 0;
    let javaFilesPartial = 0;
    let kotlinFilesTotal = 0;
    const partialFilePaths: string[] = [];

    for (const full of generated) {
      const rel = path.relative(srcTmp, full).replace(/\\/g, '/');
      if (rel.toLowerCase().endsWith('.kt')) {
        moveOrCopyConfined(full, outputDir, path.posix.join('src/kotlin', rel));
        kotlinFilesTotal++;
      } else {
        const isPartial = hasJadxPartialMarkers(full);
        const targetRel = path.posix.join('src/java', rel);
        moveOrCopyConfined(full, outputDir, targetRel);
        if (isPartial) {
          javaFilesPartial++;
          if (partialFilePaths.length < 250) partialFilePaths.push(targetRel);
        } else {
          javaFilesClean++;
        }
      }
    }

    const javaFilesTotal = javaFilesClean + javaFilesPartial;
    const succeeded = javaFilesTotal > 0 || kotlinFilesTotal > 0;
    const durationMs = Date.now() - started;

    if (exitFailed && succeeded) {
      warnings.push(
        errorCount > 0
          ? `JADX reported ${errorCount} decompilation error(s) but recovered ${javaFilesTotal} Java file(s) (${javaFilesPartial} partial).`
          : `JADX exited with warnings but recovered ${javaFilesTotal} Java file(s).`
      );
    } else if (exitFailed && !succeeded) {
      warnings.push(`JADX failed to emit source files: ${failureMsg}`);
    }

    logger.info('toolchain.jadx_completed', {
      input: path.basename(inputFile),
      succeeded,
      durationMs,
      javaFilesTotal,
      javaFilesClean,
      javaFilesPartial,
      kotlinFilesTotal,
      errorCount,
    });

    return {
      executed: true,
      succeeded,
      durationMs,
      javaFilesTotal,
      javaFilesClean,
      javaFilesPartial,
      partialFilePaths,
      kotlinFilesTotal,
      errorCount,
      warnings,
      reason: !succeeded ? failureMsg || 'JADX produced no decompiled Java/Kotlin files.' : undefined,
    };
  } finally {
    fs.rmSync(jadxTmp, { recursive: true, force: true });
  }
}

export async function runApktoolDecode(
  apktoolInfo: ExternalToolInfo,
  inputFile: string,
  outputDir: string,
  workDir: string,
  timeoutSec: number,
  options?: { decodeSmali?: boolean }
): Promise<ApktoolDecodeResult> {
  const started = Date.now();
  if (!apktoolInfo.installed || !apktoolInfo.path) {
    return {
      executed: false,
      succeeded: false,
      durationMs: 0,
      manifestDecoded: false,
      xmlFilesCount: 0,
      valuesXmlCount: 0,
      resourceFilesCount: 0,
      smaliFilesCount: 0,
      apktoolYmlSaved: false,
      warnings: [],
      reason: apktoolInfo.reason ?? 'APKTool is not installed.',
    };
  }

  const decodeSmali = options?.decodeSmali ?? false;
  const apktoolTmp = path.join(workDir, 'apktool_tmp');
  const frameworkDir = path.join(workDir, 'apktool_framework');
  fs.mkdirSync(frameworkDir, { recursive: true, mode: 0o755 });

  const args = ['d', '-f', '-o', apktoolTmp, '-p', frameworkDir];
  if (!decodeSmali) {
    args.push('--no-src');
  }
  args.push(inputFile);

  logger.info('toolchain.apktool_started', {
    input: path.basename(inputFile),
    version: apktoolInfo.version,
    decodeSmali,
    timeoutSec,
  });

  const warnings: string[] = [];
  try {
    await execFileAsync(apktoolInfo.path, args, {
      timeout: Math.min(Math.max(timeoutSec, 30) * 1000, 180_000),
      maxBuffer: 8 * 1024 * 1024,
      env: {
        ...process.env,
        JAVA_OPTS: process.env.RECODE_APKTOOL_JAVA_OPTS || process.env.JAVA_OPTS || '-Xmx1024m',
      },
    });
  } catch (err: unknown) {
    const e = err as { message?: string; stderr?: string; killed?: boolean };
    const stderrLines = (e.stderr || '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const rootLine =
      stderrLines.find((l) => /^Caused by:/i.test(l)) ||
      stderrLines.find((l) => /Exception|Error|W:|E:/i.test(l) && !l.startsWith('at ')) ||
      stderrLines[0];
    const msg = e.killed
      ? `APKTool timed out after ${timeoutSec}s.`
      : (rootLine || e.message || String(err)).slice(0, 260);
    warnings.push(`APKTool decode failed (${msg}); falling back to built-in AXML/ARSC decoder.`);
    logger.warn('toolchain.apktool_failed', {
      input: path.basename(inputFile),
      durationMs: Date.now() - started,
      error: msg,
    });
    fs.rmSync(apktoolTmp, { recursive: true, force: true });
    fs.rmSync(frameworkDir, { recursive: true, force: true });
    return {
      executed: true,
      succeeded: false,
      durationMs: Date.now() - started,
      manifestDecoded: false,
      xmlFilesCount: 0,
      valuesXmlCount: 0,
      resourceFilesCount: 0,
      smaliFilesCount: 0,
      apktoolYmlSaved: false,
      warnings,
      reason: msg,
    };
  }

  try {
    let manifestDecoded = false;
    let xmlFilesCount = 0;
    let valuesXmlCount = 0;
    let resourceFilesCount = 0;
    let smaliFilesCount = 0;
    let apktoolYmlSaved = false;

    const manifestFile = path.join(apktoolTmp, 'AndroidManifest.xml');
    if (fs.existsSync(manifestFile) && !fs.lstatSync(manifestFile).isSymbolicLink()) {
      moveOrCopyConfined(manifestFile, outputDir, 'AndroidManifest.xml');
      manifestDecoded = true;
      xmlFilesCount++;
    }

    const ymlFile = path.join(apktoolTmp, 'apktool.yml');
    if (fs.existsSync(ymlFile) && !fs.lstatSync(ymlFile).isSymbolicLink()) {
      moveOrCopyConfined(ymlFile, outputDir, 'reports/apktool.yml');
      apktoolYmlSaved = true;
    }

    const resDir = path.join(apktoolTmp, 'res');
    if (fs.existsSync(resDir)) {
      for (const full of walkFilesNoSymlinks(resDir)) {
        const rel = path.relative(apktoolTmp, full).replace(/\\/g, '/');
        moveOrCopyConfined(full, outputDir, rel);
        resourceFilesCount++;
        if (rel.toLowerCase().endsWith('.xml')) {
          xmlFilesCount++;
          if (/^res\/values(-[^/]+)?\//i.test(rel)) {
            valuesXmlCount++;
          }
        }
      }
    }

    // Move decoded smali/ and smali_classes*/ folders if generated
    if (decodeSmali) {
      for (const ent of fs.readdirSync(apktoolTmp, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
        if (ent.name === 'smali' || ent.name.startsWith('smali_classes')) {
          const folder = path.join(apktoolTmp, ent.name);
          const subLabel = ent.name === 'smali' ? 'classes' : ent.name.replace(/^smali_/, '');
          for (const full of walkFilesNoSymlinks(folder)) {
            const rel = path.relative(folder, full).replace(/\\/g, '/');
            moveOrCopyConfined(full, outputDir, path.posix.join('smali', subLabel, rel));
            smaliFilesCount++;
          }
        }
      }
    }

    const succeeded = manifestDecoded || resourceFilesCount > 0 || smaliFilesCount > 0;
    const durationMs = Date.now() - started;

    logger.info('toolchain.apktool_completed', {
      input: path.basename(inputFile),
      succeeded,
      durationMs,
      manifestDecoded,
      xmlFilesCount,
      valuesXmlCount,
      resourceFilesCount,
      smaliFilesCount,
    });

    return {
      executed: true,
      succeeded,
      durationMs,
      manifestDecoded,
      xmlFilesCount,
      valuesXmlCount,
      resourceFilesCount,
      smaliFilesCount,
      apktoolYmlSaved,
      warnings,
      reason: !succeeded ? 'APKTool produced no decoded manifest or resource files.' : undefined,
    };
  } finally {
    fs.rmSync(apktoolTmp, { recursive: true, force: true });
    fs.rmSync(frameworkDir, { recursive: true, force: true });
  }
}
