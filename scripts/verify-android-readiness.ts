import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';

interface CheckItem {
  name: string;
  status: 'PASS' | 'FAIL' | 'BLOCKED';
  detail: string;
}

const root = process.cwd();
const androidRoot = path.join(root, 'android');
const ktRoot = path.join(androidRoot, 'app', 'src', 'main', 'java', 'com', 'recodeai', 'android');

const checks: CheckItem[] = [];

function check(name: string, fn: () => { status?: 'PASS' | 'BLOCKED'; detail: string }): void {
  try {
    const out = fn();
    const status = out.status ?? 'PASS';
    checks.push({ name, status, detail: out.detail });
    console.log(`${status.padEnd(7)} ${name} — ${out.detail}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    checks.push({ name, status: 'FAIL', detail: msg });
    console.error(`FAIL    ${name} — ${msg}`);
  }
}

function read(relFromRoot: string): string {
  return fs.readFileSync(path.join(root, relFromRoot), 'utf8');
}

function commandExists(cmd: string): string | null {
  try {
    const out = execFileSync('which', [cmd], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return out || null;
  } catch {
    return null;
  }
}

// 1. Required Android project files & Gradle 8.7 wrapper
check('1. Android project & Gradle 8.7 wrapper completeness', () => {
  const required = [
    'android/gradlew',
    'android/gradlew.bat',
    'android/gradle/wrapper/gradle-wrapper.jar',
    'android/gradle/wrapper/gradle-wrapper.properties',
    'android/settings.gradle.kts',
    'android/build.gradle.kts',
    'android/gradle.properties',
    'android/build-apk.sh',
    'android/README.md',
    'android/app/build.gradle.kts',
    'android/app/proguard-rules.pro',
    'android/app/src/main/AndroidManifest.xml',
    'android/app/src/debug/AndroidManifest.xml',
    'android/app/src/debug/res/xml/network_security_config.xml',
    'android/app/src/main/res/xml/network_security_config.xml',
    'android/app/src/main/res/xml/backup_rules.xml',
    'android/app/src/main/res/xml/data_extraction_rules.xml',
    'android/app/src/main/res/layout/activity_main.xml',
    'android/app/src/main/res/layout/dialog_server_url.xml',
    'android/app/src/main/res/values/colors.xml',
    'android/app/src/main/res/values/strings.xml',
    'android/app/src/main/res/values/themes.xml',
    'android/app/src/main/res/drawable/bg_card_dark.xml',
    'android/app/src/main/res/drawable/ic_launcher_background.xml',
    'android/app/src/main/res/drawable/ic_launcher_foreground.xml',
    'android/app/src/main/res/mipmap-anydpi-v26/ic_launcher.xml',
    'android/app/src/main/res/mipmap-anydpi-v26/ic_launcher_round.xml',
    'android/app/src/main/assets/web/index.html',
    'android/app/src/main/java/com/recodeai/android/MainActivity.kt',
    'android/app/src/main/java/com/recodeai/android/ReCodeJsBridge.kt',
    'android/app/src/main/java/com/recodeai/android/ReCodeWebViewClient.kt',
    'android/app/src/main/java/com/recodeai/android/ReCodeWebChromeClient.kt',
    'android/app/src/main/java/com/recodeai/android/NativeDownloadHandler.kt',
    'android/app/src/main/java/com/recodeai/android/LocalDeviceStorage.kt',
    'android/app/src/main/java/com/recodeai/android/ServerConfigStore.kt',
  ];
  for (const rel of required) {
    assert.ok(fs.existsSync(path.join(root, rel)), `Missing required file: ${rel}`);
  }
  const stScript = fs.statSync(path.join(root, 'android/build-apk.sh'));
  assert.ok((stScript.mode & 0o111) !== 0, 'android/build-apk.sh must be executable (+x)');
  const stGradlew = fs.statSync(path.join(root, 'android/gradlew'));
  assert.ok((stGradlew.mode & 0o111) !== 0, 'android/gradlew must be executable (+x)');

  const wrapperZip = new AdmZip(path.join(root, 'android/gradle/wrapper/gradle-wrapper.jar'));
  const entryNames = wrapperZip.getEntries().map((e) => e.entryName);
  assert.ok(
    entryNames.includes('org/gradle/wrapper/GradleWrapperMain.class'),
    'gradle-wrapper.jar missing GradleWrapperMain.class'
  );

  return { detail: `${required.length} files + valid Gradle 8.7 wrapper JAR & scripts verified` };
});

// 2. Gradle, AGP, Kotlin, SDK 34, Package ID & zero-keystore debug build check
check('2. JDK 17, AGP 8.5.2, Kotlin 1.9.24, SDK 34 & Keystore-Free Debug Config', () => {
  const settings = read('android/settings.gradle.kts');
  const rootBuild = read('android/build.gradle.kts');
  const appBuild = read('android/app/build.gradle.kts');
  const wrapper = read('android/gradle/wrapper/gradle-wrapper.properties');
  const storageKt = read('android/app/src/main/java/com/recodeai/android/LocalDeviceStorage.kt');

  assert.ok(settings.includes('include(":app")'));
  assert.ok(rootBuild.includes('com.android.application") version "8.5.2"'));
  assert.ok(rootBuild.includes('org.jetbrains.kotlin.android") version "1.9.24"'));
  assert.ok(wrapper.includes('gradle-8.7-bin.zip'));
  assert.ok(wrapper.includes('distributionSha256Sum=544c35d6bd849ae8a5ed0bcea39ba677dc40f49df7d1835561582da2009b961d'));
  assert.ok(appBuild.includes('namespace = "com.recodeai.android"'));
  assert.ok(appBuild.includes('applicationId = "com.recodeai.android"'));
  assert.ok(appBuild.includes('compileSdk = 34'));
  assert.ok(appBuild.includes('minSdk = 26'));
  assert.ok(appBuild.includes('targetSdk = 34'));
  assert.ok(appBuild.includes('JavaVersion.VERSION_17'));
  assert.ok(appBuild.includes('jvmTarget = "17"'));
  assert.ok(appBuild.includes('buildConfigField("int", "MAX_UPLOAD_MB", "2048")'));
  assert.ok(!storageKt.includes('const val MAX_UPLOAD_MB = BuildConfig.MAX_UPLOAD_MB'));
  assert.ok(storageKt.includes('val MAX_UPLOAD_MB: Int = BuildConfig.MAX_UPLOAD_MB'));

  // Confirm debug build block does not assign a custom release keystore
  const debugBlockMatch = appBuild.match(/debug\s*\{([\s\S]*?)\n\s{8}\}/);
  assert.ok(debugBlockMatch, 'Missing debug buildType block');
  assert.ok(
    !debugBlockMatch[1].includes('signingConfig'),
    'debug buildType must not require a custom signing keystore'
  );

  return { detail: 'AGP 8.5.2 + Kotlin 1.9.24 + Gradle 8.7 + SDK 26..34 + JDK 17 aligned; debug requires no keystore' };
});

// 3. XML Resources & Kotlin R.* / ViewBinding Cross-Check
check('3. Android XML resources & Kotlin reference integrity', () => {
  const stringsXml = read('android/app/src/main/res/values/strings.xml');
  const colorsXml = read('android/app/src/main/res/values/colors.xml');
  const themesXml = read('android/app/src/main/res/values/themes.xml');
  const activityXml = read('android/app/src/main/res/layout/activity_main.xml');
  const dialogXml = read('android/app/src/main/res/layout/dialog_server_url.xml');

  const definedStrings = new Set([...stringsXml.matchAll(/<string name="([^"]+)"/g)].map((m) => m[1]));
  const definedColors = new Set([...colorsXml.matchAll(/<color name="([^"]+)"/g)].map((m) => m[1]));
  const definedStyles = new Set([...themesXml.matchAll(/<style name="([^"]+)"/g)].map((m) => m[1].replace(/\./g, '_')));
  const definedIds = new Set([
    ...[...activityXml.matchAll(/android:id="@\+id\/([^"]+)"/g)].map((m) => m[1]),
    ...[...dialogXml.matchAll(/android:id="@\+id\/([^"]+)"/g)].map((m) => m[1]),
  ]);

  const ktFiles = fs.readdirSync(ktRoot).filter((f) => f.endsWith('.kt'));
  for (const kf of ktFiles) {
    const content = fs.readFileSync(path.join(ktRoot, kf), 'utf8');
    for (const m of content.matchAll(/(?<!android\.)R\.string\.([a-zA-Z0-9_]+)/g)) {
      assert.ok(definedStrings.has(m[1]), `${kf} references missing R.string.${m[1]}`);
    }
    for (const m of content.matchAll(/(?<!android\.)R\.color\.([a-zA-Z0-9_]+)/g)) {
      assert.ok(definedColors.has(m[1]), `${kf} references missing R.color.${m[1]}`);
    }
    for (const m of content.matchAll(/(?<!android\.)R\.id\.([a-zA-Z0-9_]+)/g)) {
      assert.ok(definedIds.has(m[1]), `${kf} references missing R.id.${m[1]}`);
    }
    for (const m of content.matchAll(/(?<!android\.)R\.style\.([a-zA-Z0-9_]+)/g)) {
      assert.ok(definedStyles.has(m[1]), `${kf} references missing R.style.${m[1]}`);
    }
  }

  for (const xmlPath of [
    'android/app/src/main/AndroidManifest.xml',
    'android/app/src/main/res/layout/activity_main.xml',
    'android/app/src/main/res/layout/dialog_server_url.xml',
    'android/app/src/main/res/values/themes.xml',
  ]) {
    const xml = read(xmlPath);
    for (const m of xml.matchAll(/@string\/([a-zA-Z0-9_]+)/g)) {
      assert.ok(definedStrings.has(m[1]), `${xmlPath} references missing @string/${m[1]}`);
    }
    for (const m of xml.matchAll(/@color\/([a-zA-Z0-9_]+)/g)) {
      assert.ok(definedColors.has(m[1]), `${xmlPath} references missing @color/${m[1]}`);
    }
  }

  return { detail: `${definedStrings.size} strings, ${definedColors.size} colors, ${definedIds.size} view IDs verified with 0 dangling refs` };
});

// 4. WebView Security, JS Bridge Parity & Permissions
check('4. WebView security, origin checks & JS-Kotlin bridge parity', () => {
  const mainKt = read('android/app/src/main/java/com/recodeai/android/MainActivity.kt');
  const bridgeKt = read('android/app/src/main/java/com/recodeai/android/ReCodeJsBridge.kt');
  const webViewClientKt = read('android/app/src/main/java/com/recodeai/android/ReCodeWebViewClient.kt');
  const proguard = read('android/app/proguard-rules.pro');
  const nativeBridgeTs = read('src/nativeBridge.ts');
  const manifestMain = read('android/app/src/main/AndroidManifest.xml');
  const manifestDebug = read('android/app/src/debug/AndroidManifest.xml');
  const netSecMain = read('android/app/src/main/res/xml/network_security_config.xml');

  assert.ok(mainKt.includes('allowFileAccess = false'));
  assert.ok(mainKt.includes('allowUniversalAccessFromFileURLs = false'));
  assert.ok(mainKt.includes('mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW'));
  assert.ok(mainKt.includes('removeJavascriptInterface(ReCodeJsBridge.JS_OBJECT_NAME)'));
  assert.ok(webViewClientKt.includes('handler.cancel()'));
  assert.ok(webViewClientKt.includes('request.isForMainFrame && scheme == "https"'));
  assert.ok(manifestMain.includes('android:usesCleartextTraffic="false"'));
  assert.ok(manifestMain.includes('WRITE_EXTERNAL_STORAGE'));
  assert.ok(manifestMain.includes('android:maxSdkVersion="28"'));
  assert.ok(manifestDebug.includes('android:usesCleartextTraffic="true"'));
  assert.ok(netSecMain.includes('<base-config cleartextTrafficPermitted="false">'));
  assert.ok(proguard.includes('@android.webkit.JavascriptInterface'));

  const ktMethods = new Set(
    [...bridgeKt.matchAll(/@JavascriptInterface\s+fun\s+([a-zA-Z0-9_]+)\s*\(/g)].map((m) => m[1])
  );
  const tsMethods = [...nativeBridgeTs.matchAll(/^\s{2}([a-zA-Z0-9_]+)\?:\s*\(/gm)].map((m) => m[1]);
  assert.ok(tsMethods.length >= 8, 'Expected bridge interface methods in src/nativeBridge.ts');
  for (const m of tsMethods) {
    assert.ok(ktMethods.has(m), `src/nativeBridge.ts declares "${m}" missing in ReCodeJsBridge.kt`);
  }
  assert.ok(bridgeKt.includes('isTrustedCallerOrigin()'));

  return { detail: `${tsMethods.length} bridge methods match @JavascriptInterface; release cleartext disabled, ProGuard & lifecycle hardened` };
});

// 5. React production bundle bundled in Android assets
check('5. React production bundle synced in android/app/src/main/assets/web/', () => {
  const distIndex = path.join(root, 'dist', 'index.html');
  const androidWebIndex = path.join(androidRoot, 'app', 'src', 'main', 'assets', 'web', 'index.html');
  assert.ok(fs.existsSync(distIndex), 'dist/index.html missing — run npm run build');
  assert.ok(fs.existsSync(androidWebIndex), 'android/app/src/main/assets/web/index.html missing');

  const distHtml = fs.readFileSync(distIndex, 'utf8');
  const assetHtml = fs.readFileSync(androidWebIndex, 'utf8');
  assert.equal(assetHtml, distHtml, 'Bundled Android assets/web/index.html is out of sync with dist/index.html');

  const assetRefs = [...assetHtml.matchAll(/\/assets\/([a-zA-Z0-9._-]+)/g)].map((m) => m[1]);
  assert.ok(assetRefs.length >= 2, 'Expected bundled JS & CSS assets referenced in index.html');
  for (const file of assetRefs) {
    assert.ok(
      fs.existsSync(path.join(androidRoot, 'app', 'src', 'main', 'assets', 'web', 'assets', file)),
      `Missing bundled web asset in Android assets: assets/${file}`
    );
  }
  return { detail: `index.html + ${assetRefs.length} built JS/CSS bundles verified inside app/src/main/assets/web/` };
});

// 6. Native toolchain & actual APK build attempt
check('6. Native Android APK build (JDK 17 + ./gradlew + Android SDK 34)', () => {
  const javaPath = commandExists('java');
  const gradlewExists =
    fs.existsSync(path.join(androidRoot, 'gradlew')) &&
    fs.existsSync(path.join(androidRoot, 'gradle/wrapper/gradle-wrapper.jar'));
  const gradlePath = gradlewExists ? path.join(androidRoot, 'gradlew') : commandExists('gradle');
  const sdkDir = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || '';

  const missing: string[] = [];
  if (!javaPath) missing.push('JDK 17+ (java)');
  if (!gradlePath) missing.push('Gradle 8.7+');
  if (!sdkDir || !fs.existsSync(sdkDir)) missing.push('Android SDK (ANDROID_HOME / ANDROID_SDK_ROOT)');

  if (missing.length > 0) {
    return {
      status: 'BLOCKED',
      detail: `Unavailable in container: ${missing.join(', ')}. Gradle 8.7 wrapper is installed; run "./android/build-apk.sh --debug" on a machine with JDK 17 + Android SDK 34.`,
    };
  }

  execFileSync('bash', [path.join(androidRoot, 'build-apk.sh'), '--debug'], {
    cwd: root,
    stdio: 'inherit',
  });
  return { detail: 'Debug APK built via android/build-apk.sh' };
});

const failed = checks.filter((c) => c.status === 'FAIL').length;
const blocked = checks.filter((c) => c.status === 'BLOCKED').length;
const passed = checks.filter((c) => c.status === 'PASS').length;
console.log(`\nANDROID READINESS SUMMARY: ${passed} PASS, ${blocked} BLOCKED, ${failed} FAIL`);
if (failed > 0) process.exit(1);
