#!/usr/bin/env bash
set -euo pipefail

# Reproducible installer for OpenJDK 17 JDK, Gradle, and Android SDK command-line tools
# Keeps toolchains installed in persistent system paths (/opt/gradle, /opt/android-sdk).
#
# Environment overrides:
#   GRADLE_VERSION=8.7
#   ANDROID_CMDLINE_TOOLS_REV=11076708
#   ANDROID_SDK_ROOT=/opt/android-sdk
#   ANDROID_PLATFORMS="android-34"        (space-separated list)
#   ANDROID_BUILD_TOOLS="34.0.0"          (space-separated list)

GRADLE_VERSION="${GRADLE_VERSION:-8.7}"
ANDROID_CMDLINE_TOOLS_REV="${ANDROID_CMDLINE_TOOLS_REV:-11076708}"
ANDROID_SDK_ROOT="${ANDROID_SDK_ROOT:-/opt/android-sdk}"
ANDROID_PLATFORMS="${ANDROID_PLATFORMS:-android-34}"
ANDROID_BUILD_TOOLS="${ANDROID_BUILD_TOOLS:-34.0.0}"

# 1. Ensure full OpenJDK 17 JDK (javac is required for Gradle Android compilation)
if ! command -v javac >/dev/null 2>&1; then
  echo "Installing openjdk-17-jdk-headless..."
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends \
    openjdk-17-jdk-headless \
    curl \
    unzip \
    ca-certificates
  rm -rf /var/lib/apt/lists/*
fi

# 2. Install pinned Gradle distribution
if [ ! -x "/opt/gradle/gradle-${GRADLE_VERSION}/bin/gradle" ]; then
  echo "Installing Gradle ${GRADLE_VERSION} to /opt/gradle..."
  rm -rf /opt/gradle /tmp/gradle.zip
  mkdir -p /opt/gradle
  curl -fsSL "https://services.gradle.org/distributions/gradle-${GRADLE_VERSION}-bin.zip" -o /tmp/gradle.zip
  unzip -qo /tmp/gradle.zip -d /opt/gradle
  chmod +x "/opt/gradle/gradle-${GRADLE_VERSION}/bin/gradle"
  ln -sfn "/opt/gradle/gradle-${GRADLE_VERSION}" /opt/gradle/current
  ln -sf /opt/gradle/current/bin/gradle /usr/local/bin/gradle
  rm -f /tmp/gradle.zip
else
  echo "Gradle ${GRADLE_VERSION} already installed."
  ln -sfn "/opt/gradle/gradle-${GRADLE_VERSION}" /opt/gradle/current
  ln -sf /opt/gradle/current/bin/gradle /usr/local/bin/gradle
fi

# 3. Install Android SDK command-line tools (latest)
CMDLINE_DIR="${ANDROID_SDK_ROOT}/cmdline-tools/latest"
SDKMANAGER="${CMDLINE_DIR}/bin/sdkmanager"
if [ ! -x "${SDKMANAGER}" ]; then
  echo "Installing Android SDK cmdline-tools rev ${ANDROID_CMDLINE_TOOLS_REV} to ${ANDROID_SDK_ROOT}..."
  rm -rf "${ANDROID_SDK_ROOT}/cmdline-tools" /tmp/cmdline-tools.zip
  mkdir -p "${ANDROID_SDK_ROOT}/cmdline-tools"
  curl -fsSL "https://dl.google.com/android/repository/commandlinetools-linux-${ANDROID_CMDLINE_TOOLS_REV}_latest.zip" \
    -o /tmp/cmdline-tools.zip
  unzip -qo /tmp/cmdline-tools.zip -d "${ANDROID_SDK_ROOT}/cmdline-tools"
  mv "${ANDROID_SDK_ROOT}/cmdline-tools/cmdline-tools" "${CMDLINE_DIR}"
  chmod +x "${CMDLINE_DIR}/bin/"*
  rm -f /tmp/cmdline-tools.zip
else
  echo "Android SDK cmdline-tools already installed at ${CMDLINE_DIR}."
fi

ln -sf "${SDKMANAGER}" /usr/local/bin/sdkmanager

export ANDROID_HOME="${ANDROID_SDK_ROOT}"
export ANDROID_SDK_ROOT="${ANDROID_SDK_ROOT}"

# 4. Accept Android SDK licenses non-interactively
echo "Accepting Android SDK licenses..."
set +o pipefail
yes | "${SDKMANAGER}" --sdk_root="${ANDROID_SDK_ROOT}" --licenses >/dev/null
set -o pipefail

# 5. Install platform-tools, build-tools, and platform SDKs
PACKAGES=("platform-tools")
for bt in ${ANDROID_BUILD_TOOLS}; do
  PACKAGES+=("build-tools;${bt}")
done
for plat in ${ANDROID_PLATFORMS}; do
  PACKAGES+=("platforms;${plat}")
done

echo "Installing Android SDK packages: ${PACKAGES[*]}..."
"${SDKMANAGER}" --sdk_root="${ANDROID_SDK_ROOT}" "${PACKAGES[@]}"

echo "Android build toolchain installed:"
javac -version
gradle --version | head -n 4
ls -1 "${ANDROID_SDK_ROOT}/platforms"
ls -1 "${ANDROID_SDK_ROOT}/build-tools"
