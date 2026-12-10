# ReCode AI — Native Android Application (Kotlin + WebView)

This directory contains the native Android wrapper project for **ReCode AI**. It hosts the existing React web interface inside a security-hardened `WebView`, prioritizes **local app-private device storage** (`filesDir/recode/`), enforces a **2 GB (2048 MB)** maximum upload limit with `StatFs` available-storage checks, integrates Android's native Storage Access Framework file picker for APK/ZIP uploads, delegates exports to Android's native `DownloadManager`, and exposes an origin-verified JavaScript-to-Kotlin bridge (`window.ReCodeNative`).

---

## Storage Architecture (Local-First)

- **Permanent user data** (`context.filesDir/recode/` — never auto-evicted by Android):
  - `projects/` — saved project manifests and metadata
  - `uploads/` — permanent copies of imported APK/ZIP archives (never stored solely in cache)
  - `extracted/` — extracted local workspace contents
  - `downloads/` — app-private exported bundles
  - `metadata/` — local index and settings
- **Temporary files & cache** (`context.cacheDir/recode_tmp/` — safely clearable via `clearTempCache()`):
  - `staging/` — atomic write staging during SAF stream import
  - `chunks/` — transient chunk buffers
- **Maximum upload limit:** **2 GB (`2048` MB / `2,147,483,648` bytes)** with a **256 MiB** free-space headroom check (`StatFs`) before uploads/processing.
- **Cloud storage (GCS):** Optional for future backups/synchronization; internet connectivity is used for backend analysis and AI-powered code explanation.

---

## Configuring the Backend URL

No fake backend URL is hardcoded. You can configure the backend URL in either way:

1. **At runtime (default):** Leave `RECODE_BACKEND_URL` empty; the app displays a dark native setup card on first launch to enter your Cloud Run `https://` URL or local development URL.
2. **At build time (optional):**
   - Pass `-PRECODE_BACKEND_URL="https://your-service.run.app"` to Gradle, **or**
   - Export `RECODE_BACKEND_URL="https://your-service.run.app"`, **or**
   - Add `recode.backend.url=https://your-service.run.app` to untracked `android/local.properties`.

> **TLS Policy:** Release builds strictly require `https://`. Debug builds permit cleartext `http://` only for local development hosts (`localhost`, `127.0.0.1`, Android emulator `10.0.2.2`, and private LAN IPs).

---

## Building the APK

**Prerequisites:** JDK 17 and Android SDK (`platforms;android-34`, `build-tools;34.0.0`, `platform-tools`). Gradle 8.7 is included via `./gradlew` (`gradle/wrapper/gradle-wrapper.jar`).

The compiled React production bundle is included under `android/app/src/main/assets/web/`. Debug builds (`assembleDebug`) require **no signing keystore**.

Using the reproducible build script from the repository root (or inside the extracted project folder):

```bash
# Preflight toolchain & asset check
./android/build-apk.sh --check

# Build debug APK (runs ./gradlew assembleDebug with no signing keystore required)
./android/build-apk.sh --debug

# Rebuild React production bundle and build debug APK with a pre-configured backend URL
./android/build-apk.sh --debug --with-web --backend-url "https://your-service.run.app"

# Build release APK (set RECODE_KEYSTORE_* env vars for signed release)
RECODE_KEYSTORE_PATH=/path/to/release.jks \
RECODE_KEYSTORE_PASSWORD=... \
RECODE_KEY_ALIAS=recode \
RECODE_KEY_PASSWORD=... \
./android/build-apk.sh --release
```

Or run the Gradle wrapper directly inside `android/`:

```bash
cd android
./gradlew assembleDebug
# Windows: gradlew.bat assembleDebug
# Output: android/app/build/outputs/apk/debug/app-debug.apk
```

---

## JavaScript-to-Kotlin Bridge (`window.ReCodeNative`)

Every method validates on the Android main thread that `webView.url` matches the configured backend origin:

| Method | Description |
| :--- | :--- |
| `getAppInfo()` | JSON with platform, bridge version, app version, API level |
| `getBackendUrl()` | Configured backend origin string |
| `downloadFile(url, filename, mimeType)` | Enqueues verified same-origin or GCS HTTPS download in Android `DownloadManager` |
| `openServerSettings()` | Opens native server URL configuration dialog |
| `showToast(message)` | Displays short native Android toast |
| `shareText(title, text)` | Opens native Android share sheet |
| `getStorageStats()` | JSON `StatFs` available/total bytes, permanent vs. cache usage, `maxUploadMb: 2048` |
| `checkStorageForUpload(fileSize, extractedSize)` | Validates 2 GB cap and 256 MiB free-space headroom |
| `listLocalProjects()` | JSON array of local app-private project manifests |
| `clearTempCache()` | Clears only `cacheDir/recode_tmp/` without touching permanent user data |
