#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
WEB_ASSETS_DIR="${SCRIPT_DIR}/app/src/main/assets/web"

VARIANT="debug"
BACKEND_URL="${RECODE_BACKEND_URL:-}"
CHECK_ONLY=0
BUILD_WEB=0

usage() {
  cat <<'EOF'
Usage: android/build-apk.sh [options]

Options:
  --debug                 Build debug APK (default: assembleDebug, no keystore required)
  --release               Build release APK (assembleRelease)
  --backend-url <url>     Compile-time default backend URL (passed via -PRECODE_BACKEND_URL)
  --with-web              Rebuild React dist/ (npm run build) and sync to app/src/main/assets/web/
  --check                 Verify JDK 17+, Android SDK 34, Gradle wrapper, and bundled web assets only
  -h, --help              Show this help message

Optional release signing environment variables:
  RECODE_KEYSTORE_PATH, RECODE_KEYSTORE_PASSWORD, RECODE_KEY_ALIAS, RECODE_KEY_PASSWORD
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --debug)
      VARIANT="debug"
      shift
      ;;
    --release)
      VARIANT="release"
      shift
      ;;
    --backend-url)
      if [[ $# -lt 2 ]]; then
        echo "ERROR: --backend-url requires a value." >&2
        exit 2
      fi
      BACKEND_URL="$2"
      shift 2
      ;;
    --with-web)
      BUILD_WEB=1
      shift
      ;;
    --check)
      CHECK_ONLY=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: Unknown option: $1" >&2
      usage
      exit 2
      ;;
  esac
done

sync_web_assets() {
  local dist_dir="${ROOT_DIR}/dist"
  if [[ "$BUILD_WEB" -eq 1 ]]; then
    if [[ ! -f "${ROOT_DIR}/package.json" ]]; then
      echo "ERROR: --with-web requires package.json in ${ROOT_DIR}." >&2
      exit 1
    fi
    echo "==> Building React production bundle in ${ROOT_DIR}..."
    (cd "$ROOT_DIR" && npm run build)
  fi

  if [[ -f "${dist_dir}/index.html" ]]; then
    echo "==> Syncing React production bundle into ${WEB_ASSETS_DIR}..."
    rm -rf "$WEB_ASSETS_DIR"
    mkdir -p "$WEB_ASSETS_DIR"
    cp -R "${dist_dir}/." "${WEB_ASSETS_DIR}/"
  fi

  if [[ ! -f "${WEB_ASSETS_DIR}/index.html" ]]; then
    echo "ERROR: Bundled React assets missing at ${WEB_ASSETS_DIR}/index.html." >&2
    echo "Run 'npm run build' in the repo root or pass '--with-web'." >&2
    exit 1
  fi
}

echo "==> Checking Android APK build prerequisites..."

if ! command -v java >/dev/null 2>&1; then
  echo "MISSING PREREQUISITE: JDK 17+ ('java' not found in PATH)." >&2
  exit 1
fi

JAVA_VER_RAW="$(java -version 2>&1 | head -n 1)"
JAVA_MAJOR="$(printf '%s' "$JAVA_VER_RAW" | sed -E 's/.*version "([0-9]+).*/\1/' || true)"
if [[ -z "${JAVA_MAJOR:-}" ]] || [[ "$JAVA_MAJOR" -lt 17 ]]; then
  echo "MISSING PREREQUISITE: JDK 17+ is required (found: ${JAVA_VER_RAW})." >&2
  exit 1
fi
echo "    Java: ${JAVA_VER_RAW}"

SDK_DIR="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
if [[ -z "$SDK_DIR" ]] && [[ -f "${SCRIPT_DIR}/local.properties" ]]; then
  SDK_DIR="$(grep -E '^sdk\.dir=' "${SCRIPT_DIR}/local.properties" | head -n 1 | cut -d= -f2- | sed 's/\\:/:/g' || true)"
fi
if [[ -z "$SDK_DIR" ]]; then
  for candidate in "$HOME/Android/Sdk" "$HOME/Library/Android/sdk" "/opt/android-sdk" "/usr/lib/android-sdk"; do
    if [[ -d "$candidate" ]]; then
      SDK_DIR="$candidate"
      break
    fi
  done
fi

if [[ -z "$SDK_DIR" ]] || [[ ! -d "$SDK_DIR" ]]; then
  echo "MISSING PREREQUISITE: Android SDK not configured (set ANDROID_HOME or ANDROID_SDK_ROOT, or create android/local.properties with sdk.dir=...)." >&2
  exit 1
fi
if [[ ! -d "${SDK_DIR}/platforms/android-34" ]]; then
  echo "MISSING PREREQUISITE: Android SDK Platform 34 not found at ${SDK_DIR}/platforms/android-34." >&2
  exit 1
fi
if ! compgen -G "${SDK_DIR}/build-tools/34.*" >/dev/null 2>&1; then
  echo "MISSING PREREQUISITE: Android SDK Build-Tools 34.x not found under ${SDK_DIR}/build-tools/." >&2
  exit 1
fi
export ANDROID_HOME="$SDK_DIR"
export ANDROID_SDK_ROOT="$SDK_DIR"
echo "    Android SDK: ${SDK_DIR}"

GRADLE_CMD=""
if [[ -x "${SCRIPT_DIR}/gradlew" ]] && [[ -f "${SCRIPT_DIR}/gradle/wrapper/gradle-wrapper.jar" ]]; then
  GRADLE_CMD="${SCRIPT_DIR}/gradlew"
elif command -v gradle >/dev/null 2>&1; then
  GRADLE_CMD="$(command -v gradle)"
else
  echo "MISSING PREREQUISITE: Neither Gradle wrapper (${SCRIPT_DIR}/gradlew + gradle-wrapper.jar) nor system 'gradle' (8.7+) was found." >&2
  exit 1
fi
echo "    Gradle: ${GRADLE_CMD}"

sync_web_assets
echo "    Web Assets: ${WEB_ASSETS_DIR}/index.html"

if [[ "$CHECK_ONLY" -eq 1 ]]; then
  echo "OK: All Android APK build prerequisites are satisfied."
  exit 0
fi

TASK="assembleDebug"
if [[ "$VARIANT" == "release" ]]; then
  TASK="assembleRelease"
fi

GRADLE_ARGS=("$TASK" "--no-daemon")
if [[ -n "$BACKEND_URL" ]]; then
  GRADLE_ARGS+=("-PRECODE_BACKEND_URL=${BACKEND_URL}")
fi

echo "==> Running ${GRADLE_CMD} ${GRADLE_ARGS[*]} in ${SCRIPT_DIR}..."
(cd "$SCRIPT_DIR" && "$GRADLE_CMD" "${GRADLE_ARGS[@]}")

APK_DIR="${SCRIPT_DIR}/app/build/outputs/apk/${VARIANT}"
APK_PATH="$(find "$APK_DIR" -maxdepth 1 -type f -name '*.apk' | head -n 1 || true)"
if [[ -z "$APK_PATH" ]] || [[ ! -f "$APK_PATH" ]]; then
  echo "ERROR: Gradle completed without producing an APK under ${APK_DIR}." >&2
  exit 1
fi

APK_SIZE="$(wc -c < "$APK_PATH" | tr -d ' ')"
if command -v sha256sum >/dev/null 2>&1; then
  APK_SHA="$(sha256sum "$APK_PATH" | awk '{print $1}')"
elif command -v shasum >/dev/null 2>&1; then
  APK_SHA="$(shasum -a 256 "$APK_PATH" | awk '{print $1}')"
else
  APK_SHA="unavailable"
fi

echo "==> APK build succeeded:"
echo "    Path:   ${APK_PATH}"
echo "    Size:   ${APK_SIZE} bytes"
echo "    SHA256: ${APK_SHA}"
