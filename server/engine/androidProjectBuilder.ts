import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { logger } from '../logger.ts';
import { assertConfinedPath } from '../security.ts';
import {
  ensureAndroidSdkComponent,
  type ToolchainStatus,
} from './toolchains.ts';

const execFileAsync = promisify(execFile);

export interface VerifiedDependency {
  groupId: string;
  artifactId: string;
  version: string;
  coordinate: string;
  evidenceFile: string;
  source: 'pom.properties' | 'meta-inf-version' | 'google-properties';
}

export interface UnresolvedPackage {
  packagePrefix: string;
  classCount: number;
  reason: string;
}

export interface GradleValidationError {
  file?: string;
  line?: number;
  message: string;
}

export interface GradleValidationResult {
  status: 'success' | 'failed' | 'skipped';
  executed: boolean;
  offline: boolean;
  command: string | null;
  durationMs: number;
  exitCode: number | null;
  summary: string;
  configuredActions: string[];
  missingPrerequisites: string[];
  missingSdkComponents: string[];
  missingDependencies: string[];
  compilationErrors: GradleValidationError[];
  resourceErrors: GradleValidationError[];
  otherErrors: string[];
  errorCount: number;
  errors: GradleValidationError[];
  sdkEnvironment: {
    gradleVersion: string | null;
    javaVersion: string | null;
    javacInstalled: boolean;
    sdkPath: string | null;
    installedPlatforms: string[];
    installedBuildTools: string[];
    requiredCompileSdk: number | null;
  };
  logPath: string;
  reportMarkdownPath: string;
  reportJsonPath: string;
  ranAt: string;
}

export interface GradleValidationOptions {
  allowNetwork?: boolean;
  autoInstallSdk?: boolean;
}

export interface AndroidProjectReport {
  archiveFilename: string;
  projectDir: string;
  generatedAt: string;
  metadata: {
    packageName: string | null;
    packageNameSource: string | null;
    minSdkVersion: number | null;
    targetSdkVersion: number | null;
    compileSdkVersion: number | null;
    versionCode: number | null;
    versionName: string | null;
    kotlinDetected: boolean;
    kotlinVersion: string | null;
    useAndroidX: boolean;
    multidex: boolean;
    dexCount: number;
  };
  counts: {
    javaFiles: number;
    excludedGeneratedJavaFiles: number;
    originalKotlinFiles: number;
    kotlinSignatureRefFiles: number;
    resourceFiles: number;
    assetFiles: number;
    nativeLibFiles: number;
    nativeAbis: string[];
  };
  verifiedDependencies: VerifiedDependency[];
  unresolvedPackages: UnresolvedPackage[];
  missingFiles: Array<{ path: string; reason: string }>;
  warnings: string[];
  gradleValidation: GradleValidationResult | null;
}

export interface BuildAndroidProjectInput {
  outputDir: string;
  archiveFilename: string;
  dexCount: number;
  kotlinDetected: boolean;
  hasNativeLibs: boolean;
  unrecoverableCount: number;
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

function linkOrCopyConfined(src: string, rootDir: string, relTarget: string): void {
  const dst = assertConfinedPath(rootDir, relTarget);
  fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o755 });
  if (fs.existsSync(dst)) {
    fs.unlinkSync(dst);
  }
  try {
    fs.linkSync(src, dst);
  } catch {
    fs.copyFileSync(src, dst);
  }
}

function safeReadUtf8(filePath: string, maxBytes = 512 * 1024): string | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const stat = fs.statSync(filePath);
    const len = Math.min(stat.size, maxBytes);
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(filePath, 'r');
    try {
      fs.readSync(fd, buf, 0, len, 0);
    } finally {
      fs.closeSync(fd);
    }
    return buf.toString('utf8');
  } catch {
    return null;
  }
}

function parseApktoolYml(ymlText: string): {
  minSdkVersion: number | null;
  targetSdkVersion: number | null;
  versionCode: number | null;
  versionName: string | null;
  renameManifestPackage: string | null;
} {
  const numMatch = (key: string): number | null => {
    const m = ymlText.match(new RegExp(`^\\s*${key}:\\s*['"]?(\\d+)['"]?\\s*$`, 'm'));
    return m ? Number(m[1]) : null;
  };
  const strMatch = (key: string): string | null => {
    const m = ymlText.match(new RegExp(`^\\s*${key}:\\s*['"]?([^'"\\r\\n]+)['"]?\\s*$`, 'm'));
    const val = m ? m[1].trim() : null;
    return val && val !== 'null' ? val : null;
  };
  return {
    minSdkVersion: numMatch('minSdkVersion'),
    targetSdkVersion: numMatch('targetSdkVersion'),
    versionCode: numMatch('versionCode'),
    versionName: strMatch('versionName'),
    renameManifestPackage: strMatch('renameManifestPackage'),
  };
}

function parseManifestMetadata(xmlText: string): {
  packageName: string | null;
  minSdkVersion: number | null;
  targetSdkVersion: number | null;
  versionCode: number | null;
  versionName: string | null;
} {
  const pkgMatch = xmlText.match(/<manifest\b[^>]*\bpackage\s*=\s*"([^"]+)"/i);
  const vcMatch = xmlText.match(/\bandroid:versionCode\s*=\s*"(\d+)"/i);
  const vnMatch = xmlText.match(/\bandroid:versionName\s*=\s*"([^"]+)"/i);
  const minMatch = xmlText.match(/\bandroid:minSdkVersion\s*=\s*"(\d+)"/i);
  const tgtMatch = xmlText.match(/\bandroid:targetSdkVersion\s*=\s*"(\d+)"/i);

  const pkg = pkgMatch?.[1]?.trim() || null;
  return {
    packageName: pkg && /^[a-zA-Z_][a-zA-Z0-9_]*(\.[a-zA-Z_][a-zA-Z0-9_]*)*$/.test(pkg) ? pkg : null,
    minSdkVersion: minMatch ? Number(minMatch[1]) : null,
    targetSdkVersion: tgtMatch ? Number(tgtMatch[1]) : null,
    versionCode: vcMatch ? Number(vcMatch[1]) : null,
    versionName: vnMatch?.[1]?.trim() || null,
  };
}

function parseKeyValueProps(text: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim();
    if (k && v) map[k] = v;
  }
  return map;
}

const VALID_COORD_PART = /^[a-zA-Z0-9._+-]+$/;

function discoverVerifiedDependencies(outputDir: string): {
  verified: VerifiedDependency[];
  kotlinVersion: string | null;
} {
  const byCoord = new Map<string, VerifiedDependency>();
  let kotlinVersion: string | null = null;

  const metaInfDir = path.join(outputDir, 'META-INF');
  if (fs.existsSync(metaInfDir)) {
    for (const full of walkFilesNoSymlinks(metaInfDir)) {
      const rel = path.relative(outputDir, full).replace(/\\/g, '/');
      const base = path.posix.basename(rel);

      // 1. META-INF/maven/<group>/<artifact>/pom.properties
      if (base === 'pom.properties' && rel.startsWith('META-INF/maven/')) {
        const text = safeReadUtf8(full, 16 * 1024);
        if (!text) continue;
        const props = parseKeyValueProps(text);
        const g = props.groupId;
        const a = props.artifactId;
        const v = props.version;
        if (g && a && v && VALID_COORD_PART.test(g) && VALID_COORD_PART.test(a) && VALID_COORD_PART.test(v)) {
          const coordinate = `${g}:${a}:${v}`;
          byCoord.set(coordinate, {
            groupId: g,
            artifactId: a,
            version: v,
            coordinate,
            evidenceFile: rel,
            source: 'pom.properties',
          });
          if (g === 'org.jetbrains.kotlin' && a.startsWith('kotlin-stdlib')) {
            kotlinVersion = v;
          }
        }
        continue;
      }

      // 2. META-INF/<group>_<artifact>.version (AndroidX, Material, Kotlinx, Lifecycle, etc.)
      if (base.endsWith('.version') && !rel.includes('/maven/')) {
        const stem = base.slice(0, -'.version'.length);
        const sep = stem.indexOf('_');
        if (sep <= 0 || sep >= stem.length - 1) continue;
        const g = stem.slice(0, sep);
        const a = stem.slice(sep + 1);
        const text = safeReadUtf8(full, 1024);
        const v = text?.trim().split(/\r?\n/)[0]?.trim() || '';
        if (
          g.includes('.') &&
          v.length > 0 &&
          v.length <= 64 &&
          VALID_COORD_PART.test(g) &&
          VALID_COORD_PART.test(a) &&
          VALID_COORD_PART.test(v)
        ) {
          const coordinate = `${g}:${a}:${v}`;
          if (!byCoord.has(coordinate)) {
            byCoord.set(coordinate, {
              groupId: g,
              artifactId: a,
              version: v,
              coordinate,
              evidenceFile: rel,
              source: 'meta-inf-version',
            });
          }
          if (g === 'org.jetbrains.kotlin' && a.startsWith('kotlin-stdlib')) {
            kotlinVersion = v;
          }
        }
      }
    }
  }

  // 3. Google Play Services / Firebase root .properties preserved under other/
  const otherDir = path.join(outputDir, 'other');
  if (fs.existsSync(otherDir)) {
    for (const full of walkFilesNoSymlinks(otherDir)) {
      const rel = path.relative(outputDir, full).replace(/\\/g, '/');
      const base = path.posix.basename(rel);
      if (!base.endsWith('.properties')) continue;
      if (base === 'kotlin-tooling-metadata.json') continue;
      const text = safeReadUtf8(full, 8 * 1024);
      if (!text) continue;
      const props = parseKeyValueProps(text);
      const version = props.version;
      const client = props.client;
      if (!version || !VALID_COORD_PART.test(version)) continue;

      if (base.startsWith('play-services-') && client && VALID_COORD_PART.test(client)) {
        const coordinate = `com.google.android.gms:${client}:${version}`;
        if (!byCoord.has(coordinate)) {
          byCoord.set(coordinate, {
            groupId: 'com.google.android.gms',
            artifactId: client,
            version,
            coordinate,
            evidenceFile: rel,
            source: 'google-properties',
          });
        }
      } else if (base.startsWith('firebase-') && client && VALID_COORD_PART.test(client)) {
        const coordinate = `com.google.firebase:${client}:${version}`;
        if (!byCoord.has(coordinate)) {
          byCoord.set(coordinate, {
            groupId: 'com.google.firebase',
            artifactId: client,
            version,
            coordinate,
            evidenceFile: rel,
            source: 'google-properties',
          });
        }
      }
    }
  }

  // 4. Optional kotlin-tooling-metadata.json
  const ktMetaFile = path.join(outputDir, 'other', 'kotlin-tooling-metadata.json');
  const ktMetaText = safeReadUtf8(ktMetaFile, 32 * 1024);
  if (ktMetaText) {
    try {
      const parsed = JSON.parse(ktMetaText) as { buildSystemVersion?: string; kotlinVersion?: string };
      if (typeof parsed.kotlinVersion === 'string' && VALID_COORD_PART.test(parsed.kotlinVersion)) {
        kotlinVersion = parsed.kotlinVersion;
      }
    } catch {
      // Ignore invalid JSON
    }
  }

  return {
    verified: Array.from(byCoord.values()).sort((a, b) => a.coordinate.localeCompare(b.coordinate)),
    kotlinVersion,
  };
}

function discoverUnresolvedPackages(
  javaRelFiles: string[],
  appPackage: string | null,
  verified: VerifiedDependency[]
): UnresolvedPackage[] {
  const verifiedGroups = new Set(verified.map((d) => d.groupId.toLowerCase()));
  const counts = new Map<string, number>();

  for (const rel of javaRelFiles) {
    const dir = path.posix.dirname(rel);
    if (!dir || dir === '.') continue;
    const pkg = dir.replace(/\//g, '.');
    if (appPackage && (pkg === appPackage || pkg.startsWith(`${appPackage}.`))) continue;
    if (pkg.startsWith('java.') || pkg.startsWith('javax.') || pkg.startsWith('android.')) continue;

    const parts = pkg.split('.');
    const prefix = parts.length >= 2 ? `${parts[0]}.${parts[1]}` : parts[0];
    const prefixLower = prefix.toLowerCase();

    // Skip if covered by a verified Maven groupId
    let covered = false;
    for (const g of verifiedGroups) {
      if (g === prefixLower || g.startsWith(`${prefixLower}.`) || pkg.toLowerCase().startsWith(g)) {
        covered = true;
        break;
      }
    }
    if (covered) continue;

    counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
  }

  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 60)
    .map(([packagePrefix, classCount]) => ({
      packagePrefix,
      classCount,
      reason:
        'Package found in decompiled bytecode with no matching META-INF version metadata; coordinate/version not fabricated.',
    }));
}

function sanitizeProjectName(raw: string): string {
  const stem = path.parse(raw).name.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^[^a-zA-Z0-9]+/, '');
  return stem.slice(0, 48) || 'ReconstructedApp';
}

function isGeneratedAndroidClass(relJavaPath: string, appPackage: string | null): boolean {
  const base = path.posix.basename(relJavaPath);
  if (base !== 'R.java' && !/^R\$[^/]+\.java$/.test(base) && base !== 'BuildConfig.java') {
    return false;
  }
  if (!appPackage) return base === 'R.java' || base === 'BuildConfig.java';
  const expectedDir = appPackage.replace(/\./g, '/');
  return path.posix.dirname(relJavaPath) === expectedDir;
}

export function writeAndroidProjectReports(outputDir: string, report: AndroidProjectReport): void {
  const reportsDir = path.join(outputDir, 'reports');
  fs.mkdirSync(reportsDir, { recursive: true, mode: 0o755 });

  const jsonPath = path.join(reportsDir, 'android_project_report.json');
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o644,
  });

  const m = report.metadata;
  const c = report.counts;
  const md: string[] = [
    '# Android Studio Project Reconstruction Report',
    '',
    `- **Source Archive**: \`${report.archiveFilename}\``,
    `- **Project Root**: \`android_studio_project/\``,
    `- **Generated At**: ${report.generatedAt}`,
    '',
    '> **Important**: Decompiled Android projects rarely compile verbatim without developer intervention. ReCode AI only writes dependencies into `app/build.gradle` when exact coordinates and versions exist inside APK metadata (`META-INF/`). Unverified dependencies and missing files are listed transparently below.',
    '',
    '## Detected Application Metadata',
    '',
    '| Field | Value | Source / Status |',
    '| --- | --- | --- |',
    `| Package / Namespace | \`${m.packageName ?? 'unknown'}\` | ${m.packageNameSource ?? 'Not found in APK'} |`,
    `| \`minSdkVersion\` | ${m.minSdkVersion ?? 'Not present'} | ${m.minSdkVersion !== null ? 'Verified from APK' : 'Unverified template placeholder in build.gradle'} |`,
    `| \`targetSdkVersion\` | ${m.targetSdkVersion ?? 'Not present'} | ${m.targetSdkVersion !== null ? 'Verified from APK' : 'Unverified template placeholder in build.gradle'} |`,
    `| \`versionCode\` | ${m.versionCode ?? 'Not present'} | ${m.versionCode !== null ? 'Verified from APK' : 'Omitted / not present'} |`,
    `| \`versionName\` | ${m.versionName ? `\`${m.versionName}\`` : 'Not present'} | ${m.versionName !== null ? 'Verified from APK' : 'Omitted / not present'} |`,
    `| Multidex | ${m.multidex ? `Yes (${m.dexCount} DEX files)` : `No (${m.dexCount} DEX file)`} | Verified from APK |`,
    `| AndroidX | ${m.useAndroidX ? 'Detected' : 'Not detected'} | From \`META-INF/androidx*.version\` |`,
    `| Kotlin | ${m.kotlinDetected ? `Detected${m.kotlinVersion ? ` (${m.kotlinVersion})` : ''}` : 'Not detected'} | From DEX metadata / \`META-INF/\` |`,
    '',
    '## Reconstructed Project Layout',
    '',
    '| Directory / Artifact | Count |',
    '| --- | ---: |',
    `| \`app/src/main/java/\` (\`.java\` sources) | ${c.javaFiles.toLocaleString()} |`,
    `| Excluded generated classes (\`R.java\` / \`BuildConfig.java\`) | ${c.excludedGeneratedJavaFiles.toLocaleString()} |`,
    `| \`app/src/main/kotlin/\` (verbatim \`.kt\`/\`.kts\`) | ${c.originalKotlinFiles.toLocaleString()} |`,
    `| \`kotlin_signatures_reference/\` (structural stubs, not compiled) | ${c.kotlinSignatureRefFiles.toLocaleString()} |`,
    `| \`app/src/main/res/\` (resource files) | ${c.resourceFiles.toLocaleString()} |`,
    `| \`app/src/main/assets/\` (asset files) | ${c.assetFiles.toLocaleString()} |`,
    `| \`app/src/main/jniLibs/\` (native \`.so\` libraries) | ${c.nativeLibFiles.toLocaleString()}${c.nativeAbis.length ? ` (${c.nativeAbis.join(', ')})` : ''} |`,
    '',
    `## Verified Dependencies (${report.verifiedDependencies.length})`,
    '',
  ];

  if (report.verifiedDependencies.length === 0) {
    md.push(
      'No Maven dependency version files (`META-INF/*.version`, `META-INF/maven/*/*/pom.properties`, or Google `.properties`) were embedded in this APK. No dependencies were fabricated in `app/build.gradle`.'
    );
  } else {
    md.push('| Coordinate | Evidence File |', '| --- | --- |');
    for (const d of report.verifiedDependencies) {
      md.push(`| \`${d.coordinate}\` | \`${d.evidenceFile}\` |`);
    }
  }
  md.push('');

  md.push(`## Unresolved External Packages (${report.unresolvedPackages.length})`, '');
  if (report.unresolvedPackages.length === 0) {
    md.push('No unresolved external package prefixes were detected.');
  } else {
    md.push(
      'These packages appeared in decompiled bytecode without corresponding `META-INF` version files. Their source classes remain in `app/src/main/java/` and they were **not** added as speculative Gradle dependencies:',
      '',
      '| Package Prefix | Classes | Note |',
      '| --- | ---: | --- |'
    );
    for (const u of report.unresolvedPackages) {
      md.push(`| \`${u.packagePrefix}\` | ${u.classCount} | ${u.reason} |`);
    }
  }
  md.push('');

  md.push(`## Missing Project Files (${report.missingFiles.length})`, '');
  for (const mf of report.missingFiles) {
    md.push(`- \`${mf.path}\` — ${mf.reason}`);
  }
  md.push('');

  md.push('## Optional Gradle Build Validation', '');
  if (!report.gradleValidation) {
    md.push(
      'Gradle build validation has not been executed yet. Set `RECODE_ENABLE_GRADLE_VALIDATION=true` or call `POST /api/jobs/:jobId/validate-build` to run compilation validation when Gradle and the Android SDK are installed.'
    );
  } else {
    const gv = report.gradleValidation;
    md.push(
      `- **Status**: \`${gv.status.toUpperCase()}\``,
      `- **Executed**: ${gv.executed ? 'Yes' : 'No'}`,
      `- **Mode**: ${gv.offline ? 'Offline (--offline)' : 'Network-enabled'}`,
      `- **Duration**: ${gv.durationMs} ms`,
      `- **Summary**: ${gv.summary}`,
      `- **Validation Report**: \`${gv.reportMarkdownPath}\` & \`${gv.reportJsonPath}\``,
      `- **Raw Log**: \`${gv.logPath}\``
    );
    if (gv.configuredActions.length > 0) {
      md.push('', '**Auto-configuration actions:**');
      for (const a of gv.configuredActions) md.push(`- ${a}`);
    }
    if (gv.missingPrerequisites.length > 0) {
      md.push('', '**Missing prerequisites:**');
      for (const mp of gv.missingPrerequisites) md.push(`- ${mp}`);
    }
    if (gv.missingSdkComponents.length > 0) {
      md.push('', `**Missing SDK components (${gv.missingSdkComponents.length}):**`);
      for (const ms of gv.missingSdkComponents) md.push(`- \`${ms}\``);
    }
    if (gv.missingDependencies.length > 0) {
      md.push('', `**Missing dependencies (${gv.missingDependencies.length}):**`);
      for (const mdItem of gv.missingDependencies) md.push(`- \`${mdItem}\``);
    }
    if (gv.errors.length > 0) {
      md.push('', `**Compilation / Build Errors (${gv.errorCount} total, showing first ${gv.errors.length}):**`, '');
      for (const err of gv.errors) {
        const loc = err.file ? `${err.file}${err.line ? `:${err.line}` : ''}: ` : '';
        md.push(`- \`${loc}${err.message}\``);
      }
    }
  }
  md.push('');

  if (report.warnings.length > 0) {
    md.push('## Warnings', '');
    for (const w of report.warnings) md.push(`- ${w}`);
    md.push('');
  }

  const mdPath = path.join(reportsDir, 'android_project_report.md');
  fs.writeFileSync(mdPath, md.join('\n'), { encoding: 'utf8', mode: 0o644 });
}

export function buildAndroidStudioProject(input: BuildAndroidProjectInput): AndroidProjectReport {
  const { outputDir, archiveFilename, dexCount, kotlinDetected, hasNativeLibs } = input;
  const projectRoot = path.join(outputDir, 'android_studio_project');
  fs.rmSync(projectRoot, { recursive: true, force: true });
  fs.mkdirSync(path.join(projectRoot, 'app', 'src', 'main'), { recursive: true, mode: 0o755 });

  const warnings: string[] = [];
  const missingFiles: Array<{ path: string; reason: string }> = [
    {
      path: 'gradle/wrapper/gradle-wrapper.jar',
      reason: 'APKs do not contain Gradle wrapper binaries; Android Studio will generate or download a wrapper when opened.',
    },
    {
      path: 'keystore.jks / signingConfigs',
      reason: 'Private release signing keys are never stored inside compiled APKs.',
    },
    {
      path: 'local.properties',
      reason: 'Machine-specific Android SDK path (`sdk.dir=...`) is generated locally by Android Studio.',
    },
  ];

  // Parse metadata strictly from decoded AndroidManifest.xml and reports/apktool.yml
  const manifestPath = path.join(outputDir, 'AndroidManifest.xml');
  const manifestText = safeReadUtf8(manifestPath);
  const manifestMeta = manifestText
    ? parseManifestMetadata(manifestText)
    : {
        packageName: null,
        minSdkVersion: null,
        targetSdkVersion: null,
        versionCode: null,
        versionName: null,
      };

  const ymlPath = path.join(outputDir, 'reports', 'apktool.yml');
  const ymlText = safeReadUtf8(ymlPath);
  const ymlMeta = ymlText
    ? parseApktoolYml(ymlText)
    : {
        minSdkVersion: null,
        targetSdkVersion: null,
        versionCode: null,
        versionName: null,
        renameManifestPackage: null,
      };

  const packageName = manifestMeta.packageName ?? ymlMeta.renameManifestPackage ?? null;
  const packageNameSource = manifestMeta.packageName
    ? 'AndroidManifest.xml'
    : ymlMeta.renameManifestPackage
      ? 'reports/apktool.yml'
      : null;

  const minSdkVersion = ymlMeta.minSdkVersion ?? manifestMeta.minSdkVersion ?? null;
  const targetSdkVersion = ymlMeta.targetSdkVersion ?? manifestMeta.targetSdkVersion ?? null;
  const compileSdkVersion = targetSdkVersion;
  const versionCode = ymlMeta.versionCode ?? manifestMeta.versionCode ?? null;
  const versionName = ymlMeta.versionName ?? manifestMeta.versionName ?? null;

  if (!manifestText) {
    missingFiles.push({
      path: 'app/src/main/AndroidManifest.xml',
      reason: 'AndroidManifest.xml was not present or could not be extracted from the APK.',
    });
    warnings.push('AndroidManifest.xml is missing; project cannot compile without a manifest.');
  } else {
    // Keep root outputDir/AndroidManifest.xml verbatim; for AGP 8+, normalize the copy inside
    // android_studio_project/app/src/main/AndroidManifest.xml by removing the deprecated
    // `package="..."` attribute (now declared via `namespace` in app/build.gradle) and AAPT2
    // build metadata attributes that cause AGP 8 manifest merger errors.
    const normalizedManifest = manifestText
      .replace(/<manifest\b([^>]*)>/i, (_full, attrs: string) => {
        const cleaned = attrs
          .replace(/\s+package\s*=\s*"[^"]*"/gi, '')
          .replace(/\s+android:compileSdkVersion\s*=\s*"[^"]*"/gi, '')
          .replace(/\s+android:compileSdkVersionCodename\s*=\s*"[^"]*"/gi, '')
          .replace(/\s+platformBuildVersionCode\s*=\s*"[^"]*"/gi, '')
          .replace(/\s+platformBuildVersionName\s*=\s*"[^"]*"/gi, '')
          .replace(/\s+android:versionCode\s*=\s*"[^"]*"/gi, '')
          .replace(/\s+android:versionName\s*=\s*"[^"]*"/gi, '');
        return `<manifest${cleaned}>`;
      })
      .replace(/\s*<uses-sdk\b[^>]*\/>\s*/gi, '\n');
    const dstManifest = assertConfinedPath(projectRoot, 'app/src/main/AndroidManifest.xml');
    fs.mkdirSync(path.dirname(dstManifest), { recursive: true, mode: 0o755 });
    fs.writeFileSync(dstManifest, normalizedManifest, { encoding: 'utf8', mode: 0o644 });
  }

  if (!packageName) {
    warnings.push(
      'Application package name could not be confirmed from AndroidManifest.xml; left as placeholder comment in app/build.gradle.'
    );
  }
  if (minSdkVersion === null) {
    warnings.push('minSdkVersion was not present in APK metadata.');
  }
  if (targetSdkVersion === null) {
    warnings.push('targetSdkVersion was not present in APK metadata.');
  }

  // Copy/hardlink Java source files from src/java/ (excluding duplicate R.java/BuildConfig.java)
  const srcJavaDir = path.join(outputDir, 'src', 'java');
  const includedJavaRels: string[] = [];
  let excludedGeneratedJavaFiles = 0;

  if (fs.existsSync(srcJavaDir)) {
    for (const full of walkFilesNoSymlinks(srcJavaDir)) {
      const rel = path.relative(srcJavaDir, full).replace(/\\/g, '/');
      if (!rel.toLowerCase().endsWith('.java')) continue;
      if (isGeneratedAndroidClass(rel, packageName)) {
        excludedGeneratedJavaFiles++;
        continue;
      }
      linkOrCopyConfined(full, projectRoot, path.posix.join('app/src/main/java', rel));
      includedJavaRels.push(rel);
    }
  }

  // Copy/hardlink verbatim original .java / .kt / .kts packaged in APK (if any)
  let originalKotlinFiles = 0;
  const origSrcDir = path.join(outputDir, 'original_sources');
  if (fs.existsSync(origSrcDir)) {
    for (const full of walkFilesNoSymlinks(origSrcDir)) {
      const rel = path.relative(origSrcDir, full).replace(/\\/g, '/');
      if (rel.toLowerCase().endsWith('.java')) {
        linkOrCopyConfined(full, projectRoot, path.posix.join('app/src/main/java', rel));
        includedJavaRels.push(rel);
      } else if (/\.(kt|kts)$/i.test(rel)) {
        linkOrCopyConfined(full, projectRoot, path.posix.join('app/src/main/kotlin', rel));
        originalKotlinFiles++;
      }
    }
  }

  // Keep reconstructed Kotlin structural signature stubs out of compile path to prevent duplicate classes
  let kotlinSignatureRefFiles = 0;
  const srcKotlinDir = path.join(outputDir, 'src', 'kotlin');
  if (fs.existsSync(srcKotlinDir)) {
    for (const full of walkFilesNoSymlinks(srcKotlinDir)) {
      const rel = path.relative(srcKotlinDir, full).replace(/\\/g, '/');
      linkOrCopyConfined(full, projectRoot, path.posix.join('kotlin_signatures_reference', rel));
      kotlinSignatureRefFiles++;
    }
  }

  // Copy/hardlink res/ tree
  let resourceFiles = 0;
  const resDir = path.join(outputDir, 'res');
  if (fs.existsSync(resDir)) {
    for (const full of walkFilesNoSymlinks(resDir)) {
      const rel = path.relative(resDir, full).replace(/\\/g, '/');
      // Skip APKTool's res/values/public.xml inside the Gradle compile tree to avoid AAPT2 conflicts
      if (rel === 'values/public.xml') continue;
      linkOrCopyConfined(full, projectRoot, path.posix.join('app/src/main/res', rel));
      resourceFiles++;
    }
  } else {
    missingFiles.push({
      path: 'app/src/main/res/',
      reason: 'No decoded res/ directory was recovered from the APK.',
    });
  }

  // Copy/hardlink assets/
  let assetFiles = 0;
  const assetsDir = path.join(outputDir, 'assets');
  if (fs.existsSync(assetsDir)) {
    for (const full of walkFilesNoSymlinks(assetsDir)) {
      const rel = path.relative(assetsDir, full).replace(/\\/g, '/');
      linkOrCopyConfined(full, projectRoot, path.posix.join('app/src/main/assets', rel));
      assetFiles++;
    }
  }

  // Copy/hardlink native .so libraries into app/src/main/jniLibs/<abi>/*.so
  let nativeLibFiles = 0;
  const abiSet = new Set<string>();
  const libDir = path.join(outputDir, 'lib');
  if (fs.existsSync(libDir)) {
    for (const full of walkFilesNoSymlinks(libDir)) {
      const rel = path.relative(libDir, full).replace(/\\/g, '/');
      const abi = rel.split('/')[0];
      if (abi) abiSet.add(abi);
      linkOrCopyConfined(full, projectRoot, path.posix.join('app/src/main/jniLibs', rel));
      nativeLibFiles++;
    }
  }
  if (hasNativeLibs || nativeLibFiles > 0) {
    missingFiles.push({
      path: 'app/src/main/cpp/ (native C/C++ source)',
      reason:
        'Compiled .so libraries were preserved as prebuilts in app/src/main/jniLibs/, but original C/C++ source and CMakeLists.txt cannot be recovered from stripped ELF binaries.',
    });
  }

  // ProGuard rules (do not fabricate rules)
  const proguardSrc = path.join(outputDir, 'other', 'proguard-rules.pro');
  if (fs.existsSync(proguardSrc)) {
    linkOrCopyConfined(proguardSrc, projectRoot, 'app/proguard-rules.pro');
  } else {
    missingFiles.push({
      path: 'app/proguard-rules.pro',
      reason: 'Original ProGuard/R8 rules are not embedded in compiled APKs.',
    });
    fs.writeFileSync(
      path.join(projectRoot, 'app', 'proguard-rules.pro'),
      '# Original ProGuard/R8 rules were not present inside the APK.\n',
      { encoding: 'utf8', mode: 0o644 }
    );
  }

  // Discover verified dependencies & unresolved external packages
  const { verified: verifiedDependencies, kotlinVersion } = discoverVerifiedDependencies(outputDir);
  const useAndroidX = verifiedDependencies.some((d) => d.groupId.startsWith('androidx.'));
  const unresolvedPackages = discoverUnresolvedPackages(
    includedJavaRels,
    packageName,
    verifiedDependencies
  );

  // Also check if original build files were missing (always true for compiled APKs)
  missingFiles.push({
    path: 'Original build.gradle / settings.gradle / libs.versions.toml',
    reason: 'Compiled APKs omit original Gradle scripts; template files below were generated from verified APK metadata.',
  });

  const projectName = sanitizeProjectName(archiveFilename);
  const multidex = dexCount > 1;

  // Write settings.gradle
  fs.writeFileSync(
    path.join(projectRoot, 'settings.gradle'),
    [
      '// Reconstructed by ReCode AI from verified APK metadata.',
      '// Adjust plugin and repository mirrors to match your local Android Studio environment.',
      'pluginManagement {',
      '    repositories {',
      '        google()',
      '        mavenCentral()',
      '        gradlePluginPortal()',
      '    }',
      '}',
      'dependencyResolutionManagement {',
      '    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)',
      '    repositories {',
      '        google()',
      '        mavenCentral()',
      '    }',
      '}',
      `rootProject.name = "${projectName}"`,
      `include ':app'`,
      '',
    ].join('\n'),
    { encoding: 'utf8', mode: 0o644 }
  );

  // Write root build.gradle
  const rootPlugins = [
    "    // Android Gradle Plugin version is a user-configurable template value (not stored in APK)",
    "    id 'com.android.application' version '8.5.2' apply false",
  ];
  if (kotlinDetected && originalKotlinFiles > 0) {
    rootPlugins.push(
      kotlinVersion
        ? `    // Kotlin version verified from APK metadata: ${kotlinVersion}\n    id 'org.jetbrains.kotlin.android' version '${kotlinVersion}' apply false`
        : "    // Kotlin detected, but exact compiler version was not in APK metadata; specify version manually:\n    // id 'org.jetbrains.kotlin.android' version '<specify-version>' apply false"
    );
  }
  fs.writeFileSync(
    path.join(projectRoot, 'build.gradle'),
    [
      '// Reconstructed root Gradle build file (generated by ReCode AI).',
      'plugins {',
      ...rootPlugins,
      '}',
      '',
    ].join('\n'),
    { encoding: 'utf8', mode: 0o644 }
  );

  // Write gradle.properties
  const gradleProps = [
    '# Reconstructed by ReCode AI',
    'org.gradle.jvmargs=-Xmx1280m -Dfile.encoding=UTF-8',
    'org.gradle.daemon=false',
    'org.gradle.parallel=true',
  ];
  if (useAndroidX) {
    gradleProps.push('# Detected androidx.* version metadata in META-INF/', 'android.useAndroidX=true');
  }
  fs.writeFileSync(path.join(projectRoot, 'gradle.properties'), gradleProps.join('\n') + '\n', {
    encoding: 'utf8',
    mode: 0o644,
  });

  // Write app/build.gradle (strictly verified values + honest inline comments for anything absent)
  const appPlugins = ["    id 'com.android.application'"];
  if (kotlinDetected && originalKotlinFiles > 0 && kotlinVersion) {
    appPlugins.push("    id 'org.jetbrains.kotlin.android'");
  }

  const effectiveCompileSdk = compileSdkVersion ?? 34;
  const effectiveMinSdk = minSdkVersion ?? 21;
  const effectiveTargetSdk = targetSdkVersion ?? 34;
  const effectiveNs = packageName ?? 'com.unknown.reconstructed';

  const depLines: string[] = [];
  if (verifiedDependencies.length === 0) {
    depLines.push(
      '    // No Maven dependency coordinates were embedded in APK META-INF/ metadata.',
      '    // See reports/android_project_report.md for any unresolved third-party packages.'
    );
  } else {
    depLines.push('    // Dependencies below were verified directly from APK metadata files:');
    for (const d of verifiedDependencies) {
      depLines.push(`    implementation '${d.coordinate}' // source: ${d.evidenceFile}`);
    }
  }
  if (unresolvedPackages.length > 0) {
    depLines.push(
      '',
      `    // ${unresolvedPackages.length} unresolved third-party package prefix(es) were detected without version metadata.`,
      '    // Their decompiled classes remain under app/src/main/java/ instead of fabricating dependencies.',
      '    // Review reports/android_project_report.md before replacing them with Maven coordinates.'
    );
  }

  const appBuildLines = [
    '// Reconstructed module Gradle script (generated by ReCode AI).',
    '// Values marked UNVERIFIED were absent from APK metadata and may need manual adjustment.',
    'plugins {',
    ...appPlugins,
    '}',
    '',
    'android {',
    `    namespace '${effectiveNs}'${packageName ? ` // verified from ${packageNameSource}` : ' // UNVERIFIED PLACEHOLDER'}`,
    `    compileSdk ${effectiveCompileSdk}${compileSdkVersion !== null ? ' // derived from targetSdkVersion' : ' // UNVERIFIED DEFAULT'}`,
    '',
    '    defaultConfig {',
    `        applicationId '${effectiveNs}'${packageName ? '' : ' // UNVERIFIED PLACEHOLDER'}`,
    `        minSdk ${effectiveMinSdk}${minSdkVersion !== null ? ' // verified' : ' // UNVERIFIED DEFAULT'}`,
    `        targetSdk ${effectiveTargetSdk}${targetSdkVersion !== null ? ' // verified' : ' // UNVERIFIED DEFAULT'}`,
    ...(versionCode !== null
      ? [`        versionCode ${versionCode} // verified`]
      : ['        // versionCode not present in APK metadata']),
    ...(versionName !== null
      ? [`        versionName "${versionName.replace(/"/g, '\\"')}" // verified`]
      : ['        // versionName not present in APK metadata']),
    ...(multidex ? ['        multiDexEnabled true // verified: multiple DEX files present'] : []),
    '    }',
    '',
    '    buildTypes {',
    '        release {',
    '            minifyEnabled false',
    "            proguardFiles getDefaultProguardFile('proguard-android-optimize.txt'), 'proguard-rules.pro'",
    '        }',
    '    }',
    '',
    '    compileOptions {',
    '        sourceCompatibility JavaVersion.VERSION_17',
    '        targetCompatibility JavaVersion.VERSION_17',
    '    }',
    '}',
    '',
    'dependencies {',
    ...depLines,
    '}',
    '',
  ];
  fs.writeFileSync(path.join(projectRoot, 'app', 'build.gradle'), appBuildLines.join('\n'), {
    encoding: 'utf8',
    mode: 0o644,
  });

  // Write README_ANDROID_STUDIO.md
  fs.writeFileSync(
    path.join(projectRoot, 'README_ANDROID_STUDIO.md'),
    [
      `# ${projectName} — Reconstructed Android Studio Project`,
      '',
      `Generated by **ReCode AI** from \`${archiveFilename}\`.`,
      '',
      '## Opening in Android Studio',
      '1. Extract this ZIP archive to an empty directory.',
      '2. In Android Studio, select **File → Open** and choose the `android_studio_project/` folder.',
      '3. Allow Android Studio to generate `local.properties` and the Gradle wrapper.',
      '4. Review `reports/android_project_report.md` for missing files, verified dependencies, and unresolved packages.',
      '',
      '## Expected Manual Adjustments',
      '- Decompiled bytecode may include obfuscated identifiers, duplicate third-party library sources under `app/src/main/java/`, or JADX partial-decompilation comments.',
      '- Generated `R.java` and `BuildConfig.java` files were excluded from `app/src/main/java/` so Gradle can regenerate them cleanly from `res/`.',
      '- Reconstructed Kotlin structural signatures (when `@kotlin.Metadata` was found) are stored under `kotlin_signatures_reference/` rather than `app/src/main/kotlin/` to avoid duplicate class errors.',
      '- Prebuilt native `.so` libraries remain in `app/src/main/jniLibs/`; original C/C++ sources are not recoverable from stripped binaries.',
      '',
    ].join('\n'),
    { encoding: 'utf8', mode: 0o644 }
  );

  const report: AndroidProjectReport = {
    archiveFilename,
    projectDir: 'android_studio_project',
    generatedAt: new Date().toISOString(),
    metadata: {
      packageName,
      packageNameSource,
      minSdkVersion,
      targetSdkVersion,
      compileSdkVersion,
      versionCode,
      versionName,
      kotlinDetected,
      kotlinVersion,
      useAndroidX,
      multidex,
      dexCount,
    },
    counts: {
      javaFiles: includedJavaRels.length,
      excludedGeneratedJavaFiles,
      originalKotlinFiles,
      kotlinSignatureRefFiles,
      resourceFiles,
      assetFiles,
      nativeLibFiles,
      nativeAbis: Array.from(abiSet).sort(),
    },
    verifiedDependencies,
    unresolvedPackages,
    missingFiles,
    warnings,
    gradleValidation: null,
  };

  writeAndroidProjectReports(outputDir, report);
  logger.info('android_project.built', {
    archive: archiveFilename,
    packageName,
    javaFiles: includedJavaRels.length,
    verifiedDeps: verifiedDependencies.length,
    unresolvedPackages: unresolvedPackages.length,
    resourceFiles,
    nativeLibFiles,
  });

  return report;
}

function parseGradleDiagnostics(
  combinedOutput: string,
  projectDir: string
): {
  missingDependencies: string[];
  missingSdkComponents: string[];
  compilationErrors: GradleValidationError[];
  resourceErrors: GradleValidationError[];
  otherErrors: string[];
  allErrors: GradleValidationError[];
} {
  const missingDependencies: string[] = [];
  const missingSdkComponents: string[] = [];
  const compilationErrors: GradleValidationError[] = [];
  const resourceErrors: GradleValidationError[] = [];
  const otherErrors: string[] = [];
  const allErrors: GradleValidationError[] = [];

  const seenDep = new Set<string>();
  const seenSdk = new Set<string>();
  const seenErr = new Set<string>();
  const normRoot = path.resolve(projectDir).replace(/\\/g, '/');

  const pushUnique = (list: string[], seen: Set<string>, msg: string) => {
    const cleaned = msg.replace(/^>\s*/, '').trim().slice(0, 260);
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      list.push(cleaned);
    }
  };

  for (const rawLine of combinedOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    // 1. javac / kotlinc errors: /path/Foo.java:42: error: cannot find symbol
    const javacMatch = line.match(/^(.+\.(?:java|kt|kts)):(\d+):\s*error:\s*(.+)$/i);
    if (javacMatch) {
      const relFile = javacMatch[1].replace(/\\/g, '/').replace(`${normRoot}/`, '');
      const lineNum = Number(javacMatch[2]);
      const msg = javacMatch[3].slice(0, 260);
      const key = `${relFile}:${lineNum}:${msg}`;
      if (!seenErr.has(key)) {
        seenErr.add(key);
        const item: GradleValidationError = { file: relFile, line: lineNum, message: msg };
        compilationErrors.push(item);
        allErrors.push(item);
      }
      continue;
    }

    // 2. XML / AAPT2 / Manifest merger errors
    const xmlErrMatch = line.match(/^(.+\.xml):(\d+)(?::\d+)?:\s*(?:AAPT:\s*)?error:\s*(.+)$/i);
    if (xmlErrMatch) {
      const relFile = xmlErrMatch[1].replace(/\\/g, '/').replace(`${normRoot}/`, '');
      const lineNum = Number(xmlErrMatch[2]);
      const msg = xmlErrMatch[3].slice(0, 260);
      const key = `xml:${relFile}:${lineNum}:${msg}`;
      if (!seenErr.has(key)) {
        seenErr.add(key);
        const item: GradleValidationError = { file: relFile, line: lineNum, message: msg };
        resourceErrors.push(item);
        allErrors.push(item);
      }
      continue;
    }

    if (
      line.startsWith('AAPT: error:') ||
      line.includes('Manifest merger failed') ||
      line.includes('Namespace not specified') ||
      line.includes('package="') && line.includes('AndroidManifest.xml')
    ) {
      const cleaned = line.replace(/^>\s*/, '').slice(0, 260);
      if (!seenErr.has(`res:${cleaned}`)) {
        seenErr.add(`res:${cleaned}`);
        const item: GradleValidationError = { message: cleaned };
        resourceErrors.push(item);
        allErrors.push(item);
      }
      continue;
    }

    // 3. Missing Android SDK components / licenses
    if (
      /Failed to find target with hash string/i.test(line) ||
      /Failed to find Build Tools revision/i.test(line) ||
      /SDK location not found/i.test(line) ||
      /licenses? (?:for the following.*)?have not been accepted/i.test(line) ||
      /Could not determine java version|Unsupported class file major version|requires Java \d+/i.test(line)
    ) {
      pushUnique(missingSdkComponents, seenSdk, line);
      const cleaned = line.replace(/^>\s*/, '').slice(0, 260);
      if (!seenErr.has(`sdk:${cleaned}`)) {
        seenErr.add(`sdk:${cleaned}`);
        allErrors.push({ message: cleaned });
      }
      continue;
    }

    // 4. Missing Maven / Gradle plugin dependencies
    if (
      /^>?\s*Could not resolve\s+/i.test(line) ||
      /^>?\s*Could not find\s+/i.test(line) ||
      /^>?\s*No cached version of\s+/i.test(line) ||
      /^>?\s*Plugin \[id:/i.test(line)
    ) {
      pushUnique(missingDependencies, seenDep, line);
      const cleaned = line.replace(/^>\s*/, '').slice(0, 260);
      if (!seenErr.has(`dep:${cleaned}`)) {
        seenErr.add(`dep:${cleaned}`);
        allErrors.push({ message: cleaned });
      }
      continue;
    }

    // 5. Other Gradle task / script / plugin failures
    if (
      line.startsWith('> Execution failed for task ') ||
      line.startsWith('> Failed to apply plugin ') ||
      line.startsWith('Execution failed for task ') ||
      line.startsWith('> Compilation failed; see the compiler error output') ||
      line.startsWith('> Could not compile build file')
    ) {
      const cleaned = line.replace(/^>\s*/, '').slice(0, 260);
      if (!seenErr.has(`other:${cleaned}`)) {
        seenErr.add(`other:${cleaned}`);
        otherErrors.push(cleaned);
        allErrors.push({ message: cleaned });
      }
    }
  }

  return {
    missingDependencies: missingDependencies.slice(0, 80),
    missingSdkComponents: missingSdkComponents.slice(0, 40),
    compilationErrors: compilationErrors.slice(0, 120),
    resourceErrors: resourceErrors.slice(0, 80),
    otherErrors: otherErrors.slice(0, 60),
    allErrors: allErrors.slice(0, 150),
  };
}

function readRequiredCompileSdk(outputDir: string, projectDir: string): number | null {
  const buildGradle = safeReadUtf8(path.join(projectDir, 'app', 'build.gradle'), 128 * 1024);
  if (buildGradle) {
    const m = buildGradle.match(/\bcompileSdk(?:Version)?\s+(\d{1,3})\b/);
    if (m?.[1]) return Number(m[1]);
  }
  const reportJson = safeReadUtf8(path.join(outputDir, 'reports', 'android_project_report.json'), 256 * 1024);
  if (reportJson) {
    try {
      const parsed = JSON.parse(reportJson) as AndroidProjectReport;
      return parsed.metadata.compileSdkVersion ?? parsed.metadata.targetSdkVersion ?? null;
    } catch {
      // ignore
    }
  }
  return null;
}

function writeGradleValidationArtifacts(
  outputDir: string,
  result: GradleValidationResult,
  rawLogText: string
): void {
  const reportsDir = path.join(outputDir, 'reports');
  fs.mkdirSync(reportsDir, { recursive: true, mode: 0o755 });

  fs.writeFileSync(path.join(outputDir, result.logPath), rawLogText, {
    encoding: 'utf8',
    mode: 0o644,
  });

  fs.writeFileSync(
    path.join(outputDir, result.reportJsonPath),
    JSON.stringify(result, null, 2) + '\n',
    { encoding: 'utf8', mode: 0o644 }
  );

  const env = result.sdkEnvironment;
  const md: string[] = [
    '# ReCode AI — Gradle Build Validation Report',
    '',
    `- **Status**: \`${result.status.toUpperCase()}\``,
    `- **Executed**: ${result.executed ? 'Yes' : 'No'}`,
    `- **Mode**: ${result.offline ? 'Offline (`--offline`)' : 'Network-enabled'}`,
    `- **Command**: ${result.command ? `\`${result.command}\`` : 'N/A'}`,
    `- **Exit Code**: ${result.exitCode !== null ? result.exitCode : 'N/A'}`,
    `- **Duration**: ${(result.durationMs / 1000).toFixed(2)}s (${result.durationMs} ms)`,
    `- **Timestamp**: ${result.ranAt}`,
    `- **Summary**: ${result.summary}`,
    `- **Raw Log**: \`${result.logPath}\``,
    '',
    '## Build Toolchain & Android SDK Environment',
    '',
    '| Component | Value |',
    '| --- | --- |',
    `| Java | ${env.javaVersion ?? 'Not found'} |`,
    `| JDK \`javac\` | ${env.javacInstalled ? 'Installed' : 'Missing'} |`,
    `| Gradle | ${env.gradleVersion ?? 'Not found'} |`,
    `| Android SDK Path | ${env.sdkPath ? `\`${env.sdkPath}\`` : 'Not configured'} |`,
    `| Installed Platforms | ${env.installedPlatforms.length > 0 ? env.installedPlatforms.map((p) => `\`${p}\``).join(', ') : 'None'} |`,
    `| Installed Build Tools | ${env.installedBuildTools.length > 0 ? env.installedBuildTools.map((b) => `\`${b}\``).join(', ') : 'None'} |`,
    `| Project \`compileSdk\` | ${env.requiredCompileSdk ?? 'Unknown'} |`,
    '',
  ];

  if (result.configuredActions.length > 0) {
    md.push('## Automatic Configuration Actions', '');
    for (const a of result.configuredActions) md.push(`- ${a}`);
    md.push('');
  }

  if (result.missingPrerequisites.length > 0) {
    md.push('## Missing Host Prerequisites', '');
    for (const mp of result.missingPrerequisites) md.push(`- ${mp}`);
    md.push('');
  }

  if (result.missingSdkComponents.length > 0) {
    md.push(`## Missing Android SDK Components (${result.missingSdkComponents.length})`, '');
    for (const s of result.missingSdkComponents) md.push(`- \`${s}\``);
    md.push('');
  }

  if (result.missingDependencies.length > 0) {
    md.push(`## Missing Dependencies (${result.missingDependencies.length})`, '');
    for (const d of result.missingDependencies) md.push(`- \`${d}\``);
    md.push('');
  }

  if (result.compilationErrors.length > 0) {
    md.push(`## Java / Kotlin Compilation Errors (${result.compilationErrors.length})`, '');
    for (const e of result.compilationErrors) {
      const loc = e.file ? `${e.file}${e.line ? `:${e.line}` : ''}: ` : '';
      md.push(`- \`${loc}${e.message}\``);
    }
    md.push('');
  }

  if (result.resourceErrors.length > 0) {
    md.push(`## Android Resource / Manifest Errors (${result.resourceErrors.length})`, '');
    for (const e of result.resourceErrors) {
      const loc = e.file ? `${e.file}${e.line ? `:${e.line}` : ''}: ` : '';
      md.push(`- \`${loc}${e.message}\``);
    }
    md.push('');
  }

  if (result.otherErrors.length > 0) {
    md.push(`## Other Gradle / Task Errors (${result.otherErrors.length})`, '');
    for (const e of result.otherErrors) md.push(`- \`${e}\``);
    md.push('');
  }

  if (result.status === 'success') {
    md.push(
      '## Verification Result',
      '',
      'Gradle exited with code `0` for `:app:compileDebugJavaWithJavac`. All included Java sources and Android resources compiled cleanly against the configured Android SDK.',
      ''
    );
  }

  fs.writeFileSync(path.join(outputDir, result.reportMarkdownPath), md.join('\n'), {
    encoding: 'utf8',
    mode: 0o644,
  });
}

export async function validateAndroidProjectBuild(
  outputDir: string,
  toolchains: ToolchainStatus,
  timeoutSec: number,
  options?: GradleValidationOptions
): Promise<GradleValidationResult> {
  const projectDir = path.join(outputDir, 'android_studio_project');
  const logRel = 'reports/gradle_build_validation.txt';
  const mdRel = 'reports/gradle_build_validation.md';
  const jsonRel = 'reports/gradle_build_validation.json';
  const ranAt = new Date().toISOString();
  const allowNetwork =
    options?.allowNetwork !== undefined
      ? options.allowNetwork
      : process.env.RECODE_GRADLE_ALLOW_NETWORK === 'true';
  const offline = !allowNetwork;
  const autoInstallSdk =
    options?.autoInstallSdk !== undefined
      ? options.autoInstallSdk
      : process.env.RECODE_ANDROID_AUTO_INSTALL_SDK === 'true';

  fs.mkdirSync(path.join(outputDir, 'reports'), { recursive: true, mode: 0o755 });

  const configuredActions: string[] = [];
  const missingPrerequisites: string[] = [];
  const missingSdkComponents: string[] = [];

  const requiredCompileSdk = readRequiredCompileSdk(outputDir, projectDir);
  const sdkDetails = toolchains.androidSdkDetails ?? {
    path: toolchains.androidSdk.path,
    sdkManagerPath: null,
    platformToolsInstalled: false,
    platforms: [],
    buildTools: [],
    licensesAccepted: false,
  };
  let installedPlatforms = [...sdkDetails.platforms];
  let installedBuildTools = [...sdkDetails.buildTools];

  if (!fs.existsSync(projectDir)) {
    missingPrerequisites.push(
      'android_studio_project/ directory does not exist for this job (only generated for APK analyses).'
    );
  }
  if (!toolchains.java.installed) {
    missingPrerequisites.push(`Java runtime missing (${toolchains.java.reason ?? 'not found'}).`);
  }
  if (toolchains.javac && !toolchains.javac.installed) {
    missingPrerequisites.push(
      `JDK compiler (javac) missing (${toolchains.javac.reason ?? 'install openjdk-17-jdk-headless'}).`
    );
  }
  if (!toolchains.gradle.installed || !toolchains.gradle.path) {
    missingPrerequisites.push(
      `Gradle CLI missing (${toolchains.gradle.reason ?? 'not found in PATH'}).`
    );
  }
  if (!toolchains.androidSdk.installed || !toolchains.androidSdk.path) {
    missingPrerequisites.push(
      `Android SDK missing (${toolchains.androidSdk.reason ?? 'ANDROID_HOME not set'}).`
    );
  }

  const persistIntoReport = (result: GradleValidationResult) => {
    const jsonPath = path.join(outputDir, 'reports', 'android_project_report.json');
    if (fs.existsSync(jsonPath)) {
      try {
        const existing = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as AndroidProjectReport;
        existing.gradleValidation = result;
        writeAndroidProjectReports(outputDir, existing);
      } catch {
        // Keep existing report intact if unreadable
      }
    }
  };

  // Detect & optionally auto-install missing Android SDK platform / build-tools
  if (missingPrerequisites.length === 0 && toolchains.androidSdk.path) {
    const neededPlatform =
      requiredCompileSdk !== null ? `android-${requiredCompileSdk}` : null;
    if (neededPlatform && !installedPlatforms.includes(neededPlatform)) {
      const pkgId = `platforms;${neededPlatform}`;
      if (autoInstallSdk && allowNetwork && sdkDetails.sdkManagerPath) {
        const installRes = await ensureAndroidSdkComponent(sdkDetails, pkgId, timeoutSec);
        configuredActions.push(installRes.message);
        if (installRes.installed) {
          installedPlatforms.push(neededPlatform);
          installedPlatforms.sort();
        } else {
          missingSdkComponents.push(
            `${pkgId} is not installed (available: ${installedPlatforms.join(', ') || 'none'}).`
          );
        }
      } else {
        missingSdkComponents.push(
          `${pkgId} is not installed (available: ${installedPlatforms.join(', ') || 'none'}).` +
            (sdkDetails.sdkManagerPath
              ? ' Set RECODE_ANDROID_AUTO_INSTALL_SDK=true and RECODE_GRADLE_ALLOW_NETWORK=true to auto-install via sdkmanager.'
              : '')
        );
      }
    }

    if (installedBuildTools.length === 0 && sdkDetails.sdkManagerPath) {
      const btPkg = `build-tools;${requiredCompileSdk ?? 34}.0.0`;
      if (autoInstallSdk && allowNetwork) {
        const installRes = await ensureAndroidSdkComponent(sdkDetails, btPkg, timeoutSec);
        configuredActions.push(installRes.message);
        if (installRes.installed) {
          installedBuildTools.push(`${requiredCompileSdk ?? 34}.0.0`);
        } else {
          missingSdkComponents.push(`${btPkg} is not installed in ${toolchains.androidSdk.path}.`);
        }
      } else {
        missingSdkComponents.push(
          `No Android SDK build-tools installed in ${toolchains.androidSdk.path}/build-tools.`
        );
      }
    }
  }

  const sdkEnvironment = {
    gradleVersion: toolchains.gradle.version,
    javaVersion: toolchains.java.version,
    javacInstalled: toolchains.javac ? toolchains.javac.installed : false,
    sdkPath: toolchains.androidSdk.path,
    installedPlatforms,
    installedBuildTools,
    requiredCompileSdk,
  };

  if (missingPrerequisites.length > 0) {
    const result: GradleValidationResult = {
      status: 'skipped',
      executed: false,
      offline,
      command: null,
      durationMs: 0,
      exitCode: null,
      summary:
        'Gradle build validation skipped because required host build tools are not installed.',
      configuredActions,
      missingPrerequisites,
      missingSdkComponents,
      missingDependencies: [],
      compilationErrors: [],
      resourceErrors: [],
      otherErrors: [],
      errorCount: 0,
      errors: [],
      sdkEnvironment,
      logPath: logRel,
      reportMarkdownPath: mdRel,
      reportJsonPath: jsonRel,
      ranAt,
    };
    const rawLog = [
      'ReCode AI — Gradle Build Validation Report',
      `Timestamp : ${ranAt}`,
      'Status    : SKIPPED',
      '',
      'Missing Prerequisites:',
      ...missingPrerequisites.map((m) => `  - ${m}`),
      '',
      'To enable Gradle build validation, run scripts/install-android-sdk.sh (included in Dockerfile)',
      'and ensure ANDROID_HOME points to the installed SDK.',
      '',
    ].join('\n');
    writeGradleValidationArtifacts(outputDir, result, rawLog);
    persistIntoReport(result);
    return result;
  }

  // Auto-configure local.properties so Gradle locates the Android SDK cleanly
  const localPropsPath = path.join(projectDir, 'local.properties');
  const escapedSdkDir = toolchains.androidSdk.path!.replace(/\\/g, '\\\\').replace(/:/g, '\\:');
  fs.writeFileSync(
    localPropsPath,
    `# Auto-configured by ReCode AI for build validation\nsdk.dir=${escapedSdkDir}\n`,
    { encoding: 'utf8', mode: 0o644 }
  );
  configuredActions.push(`Configured local.properties with sdk.dir=${toolchains.androidSdk.path}`);

  const gradleUserHome =
    (process.env.GRADLE_USER_HOME || '').trim() ||
    (fs.existsSync('/opt/gradle-cache') ? '/opt/gradle-cache' : path.join(os.homedir(), '.gradle'));
  fs.mkdirSync(gradleUserHome, { recursive: true, mode: 0o755 });

  const args = ['--no-daemon', '--console=plain'];
  if (offline) args.push('--offline');
  args.push(':app:compileDebugJavaWithJavac');

  const cmdDisplay = `gradle ${args.join(' ')}`;
  const started = Date.now();
  logger.info('gradle.validation_started', {
    projectDir: path.basename(outputDir),
    offline,
    timeoutSec,
    requiredCompileSdk,
  });

  let stdout = '';
  let stderr = '';
  let exitCode: number | null = 0;
  let timedOut = false;

  try {
    const res = await execFileAsync(toolchains.gradle.path!, args, {
      cwd: projectDir,
      timeout: Math.min(Math.max(timeoutSec, 90) * 1000, 420_000),
      maxBuffer: 16 * 1024 * 1024,
      env: {
        ...process.env,
        ANDROID_HOME: toolchains.androidSdk.path!,
        ANDROID_SDK_ROOT: toolchains.androidSdk.path!,
        GRADLE_USER_HOME: gradleUserHome,
        GRADLE_OPTS:
          process.env.RECODE_GRADLE_OPTS ||
          process.env.GRADLE_OPTS ||
          '-Xmx1280m -Dorg.gradle.daemon=false',
      },
    });
    stdout = res.stdout || '';
    stderr = res.stderr || '';
  } catch (err: unknown) {
    const e = err as {
      code?: number;
      killed?: boolean;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    stdout = e.stdout || '';
    stderr = e.stderr || e.message || String(err);
    exitCode = typeof e.code === 'number' ? e.code : 1;
    timedOut = Boolean(e.killed);
  }

  const durationMs = Date.now() - started;
  const combined = `${stdout}\n${stderr}`;
  const parsed = parseGradleDiagnostics(combined, projectDir);

  // Merge pre-flight missing SDK components with runtime-detected SDK errors (deduplicated)
  const mergedMissingSdk = Array.from(
    new Set([...missingSdkComponents, ...parsed.missingSdkComponents])
  );

  // Strictly report 'success' ONLY when Gradle actually executed and exited with code 0
  const succeeded = exitCode === 0 && !timedOut;
  const totalErrorCount = parsed.allErrors.length;

  const summary = succeeded
    ? `Gradle compilation succeeded in ${(durationMs / 1000).toFixed(1)}s.`
    : timedOut
      ? `Gradle build validation timed out after ${timeoutSec}s.`
      : `Gradle compilation failed with exit code ${exitCode} (` +
        `${parsed.compilationErrors.length} compile, ` +
        `${parsed.resourceErrors.length} resource, ` +
        `${parsed.missingDependencies.length} missing dep, ` +
        `${mergedMissingSdk.length} missing SDK component error(s)).`;

  const result: GradleValidationResult = {
    status: succeeded ? 'success' : 'failed',
    executed: true,
    offline,
    command: cmdDisplay,
    durationMs,
    exitCode,
    summary,
    configuredActions,
    missingPrerequisites: [],
    missingSdkComponents: mergedMissingSdk,
    missingDependencies: parsed.missingDependencies,
    compilationErrors: parsed.compilationErrors,
    resourceErrors: parsed.resourceErrors,
    otherErrors: parsed.otherErrors,
    errorCount: totalErrorCount,
    errors: parsed.allErrors,
    sdkEnvironment,
    logPath: logRel,
    reportMarkdownPath: mdRel,
    reportJsonPath: jsonRel,
    ranAt,
  };

  const rawLog = [
    'ReCode AI — Gradle Build Validation Log',
    `Timestamp : ${ranAt}`,
    `Command   : ${cmdDisplay}`,
    `Mode      : ${offline ? 'offline' : 'network-enabled'}`,
    `Status    : ${result.status.toUpperCase()} (exitCode=${exitCode}, duration=${durationMs}ms)`,
    `Summary   : ${summary}`,
    ...(configuredActions.length > 0
      ? ['', '--- AUTO-CONFIGURATION ---', ...configuredActions.map((a) => `  - ${a}`)]
      : []),
    '',
    '--- STDOUT ---',
    stdout.slice(0, 250_000),
    '',
    '--- STDERR ---',
    stderr.slice(0, 250_000),
    '',
  ].join('\n');

  writeGradleValidationArtifacts(outputDir, result, rawLog);
  persistIntoReport(result);
  logger.info('gradle.validation_completed', {
    status: result.status,
    durationMs,
    errorCount: result.errorCount,
    missingDeps: result.missingDependencies.length,
    missingSdk: result.missingSdkComponents.length,
  });

  return result;
}
