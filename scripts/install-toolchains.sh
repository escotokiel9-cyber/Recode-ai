#!/usr/bin/env bash
set -euo pipefail

# Reproducible installer for OpenJDK 17, JADX, and APKTool (Debian/Ubuntu)
# Usage: sudo bash scripts/install-toolchains.sh

JADX_VERSION="${JADX_VERSION:-1.5.7}"
APKTOOL_VERSION="${APKTOOL_VERSION:-2.11.1}"

if ! command -v java >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends openjdk-17-jre-headless curl unzip ca-certificates
  rm -rf /var/lib/apt/lists/*
fi

echo "Installing JADX v${JADX_VERSION} to /opt/jadx..."
rm -rf /opt/jadx /tmp/jadx.zip
mkdir -p /opt/jadx
curl -fsSL "https://github.com/skylot/jadx/releases/download/v${JADX_VERSION}/jadx-${JADX_VERSION}.zip" -o /tmp/jadx.zip
unzip -qo /tmp/jadx.zip -d /opt/jadx
chmod +x /opt/jadx/bin/jadx
ln -sf /opt/jadx/bin/jadx /usr/local/bin/jadx
rm -f /tmp/jadx.zip

echo "Installing APKTool v${APKTOOL_VERSION} to /opt/apktool..."
rm -rf /opt/apktool
mkdir -p /opt/apktool
curl -fsSL "https://github.com/iBotPeaches/Apktool/releases/download/v${APKTOOL_VERSION}/apktool_${APKTOOL_VERSION}.jar" -o /opt/apktool/apktool.jar
cat <<'EOF' > /usr/local/bin/apktool
#!/usr/bin/env bash
exec java ${JAVA_OPTS:--Xmx1024m} -Djava.awt.headless=true -jar /opt/apktool/apktool.jar "$@"
EOF
chmod +x /usr/local/bin/apktool

echo "Installed versions:"
java -version 2>&1 | head -n 1
jadx --version
apktool --version
