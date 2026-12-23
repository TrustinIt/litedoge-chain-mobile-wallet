#!/usr/bin/env bash
# Build the LiteDoge-Chain Mobile Wallet Android APK without Gradle.
# Usage: bash scripts/build-android.sh [debug|release]
# Needs: JDK 17+, Android SDK platform 34 and build-tools 34.0.0.
# Set ANDROID_SDK_ROOT (or ANDROID_HOME) and JAVA_HOME first.
# Debug builds a self-signed LiteDogePocket-debug.apk in the project root.
# Release builds LiteDogePocket-release.apk and needs:
#   ANDROID_KEYSTORE       path to your release keystore
#   ANDROID_KEYSTORE_PASS  store password (and key password unless ANDROID_KEY_PASS is set)
#   ANDROID_KEY_ALIAS      key alias (default: litedoge)
# Optional: ANDROID_KEY_PASS, APP_VERSION, VERSION_CODE.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

MODE="${1:-debug}"
if [ "$MODE" != "debug" ] && [ "$MODE" != "release" ]; then
  echo "Usage: bash scripts/build-android.sh [debug|release]" >&2
  exit 1
fi

# Find the Android SDK.
if [ -n "${ANDROID_SDK_ROOT:-}" ] && [ -d "${ANDROID_SDK_ROOT}/platforms/android-34" ]; then
  SDK="$ANDROID_SDK_ROOT"
elif [ -n "${ANDROID_HOME:-}" ] && [ -d "${ANDROID_HOME}/platforms/android-34" ]; then
  SDK="$ANDROID_HOME"
elif [ -d "$ROOT/.toolchain/sdk/platforms/android-34" ]; then
  SDK="$ROOT/.toolchain/sdk"
else
  echo "Android SDK not found. Install platform android-34 and build-tools 34.0.0, then set ANDROID_SDK_ROOT." >&2
  exit 1
fi
BUILD_TOOLS="$SDK/build-tools/34.0.0"
ANDROID_JAR="$SDK/platforms/android-34/android.jar"
if [ ! -x "$BUILD_TOOLS/aapt2" ] || [ ! -f "$ANDROID_JAR" ]; then
  echo "Missing platform android-34 or build-tools 34.0.0 in $SDK." >&2
  exit 1
fi

# Find a JDK.
if [ -z "${JAVA_HOME:-}" ]; then
  for candidate in "$ROOT/.toolchain/jdk" "$ROOT"/.toolchain/jdk-*; do
    if [ -x "$candidate/bin/javac" ]; then
      export JAVA_HOME="$candidate"
      break
    fi
  done
fi
if [ -n "${JAVA_HOME:-}" ]; then
  export PATH="$JAVA_HOME/bin:$PATH"
fi
if ! command -v javac >/dev/null 2>&1; then
  echo "javac not found. Install JDK 17 and set JAVA_HOME." >&2
  exit 1
fi

VERSION_NAME="${APP_VERSION:-$(node -p "require('./package.json').version")}"
VERSION_CODE="${VERSION_CODE:-16}"
if ! [[ "$VERSION_CODE" =~ ^[0-9]+$ ]]; then
  echo "VERSION_CODE must be a whole number." >&2
  exit 1
fi

if [ "$MODE" = "release" ]; then
  if [ -z "${ANDROID_KEYSTORE:-}" ] || [ -z "${ANDROID_KEYSTORE_PASS:-}" ]; then
    echo "Release signing needs ANDROID_KEYSTORE and ANDROID_KEYSTORE_PASS." >&2
    echo "Also set ANDROID_KEY_ALIAS (default litedoge) and ANDROID_KEY_PASS when the key password differs from the store password." >&2
    echo "Without a keystore, use the debug build: npm run build:android" >&2
    exit 1
  fi
  if [ ! -f "$ANDROID_KEYSTORE" ]; then
    echo "Keystore file not found: $ANDROID_KEYSTORE" >&2
    exit 1
  fi
  export ANDROID_KEY_ALIAS="${ANDROID_KEY_ALIAS:-litedoge}"
  export ANDROID_KEY_PASS="${ANDROID_KEY_PASS:-$ANDROID_KEYSTORE_PASS}"
fi

echo "==> Building web app"
npm run build

BUILD="$ROOT/android/build"
rm -rf "$BUILD"
mkdir -p "$BUILD/assets/www" "$BUILD/res/mipmap-xxhdpi" "$BUILD/classes" "$BUILD/dex"
cp -R dist/. "$BUILD/assets/www/"
cp public/icons/icon-192.png "$BUILD/res/mipmap-xxhdpi/ic_launcher.png"

echo "==> Packaging resources and assets (version $VERSION_NAME, code $VERSION_CODE)"
"$BUILD_TOOLS/aapt2" compile --dir "$BUILD/res" -o "$BUILD/res.zip"
"$BUILD_TOOLS/aapt2" link \
  -o "$BUILD/base.apk" \
  -I "$ANDROID_JAR" \
  --manifest "$ROOT/android/AndroidManifest.xml" \
  -A "$BUILD/assets" \
  --min-sdk-version 24 \
  --target-sdk-version 34 \
  --version-code "$VERSION_CODE" \
  --version-name "$VERSION_NAME" \
  "$BUILD/res.zip"

echo "==> Compiling Java"
javac -source 8 -target 8 -Xlint:-options \
  -classpath "$ANDROID_JAR" \
  -d "$BUILD/classes" \
  "$ROOT"/android/java/org/litedoge/pocket/*.java

echo "==> Building classes.dex"
"$BUILD_TOOLS/d8" --lib "$ANDROID_JAR" --min-api 24 --output "$BUILD/dex" \
  $(find "$BUILD/classes" -name '*.class')

echo "==> Assembling and aligning APK"
cp "$BUILD/base.apk" "$BUILD/unsigned.apk"
(cd "$BUILD/dex" && zip -q -u "$BUILD/unsigned.apk" classes.dex)
"$BUILD_TOOLS/zipalign" -f 4 "$BUILD/unsigned.apk" "$BUILD/aligned.apk"

if [ "$MODE" = "release" ]; then
  OUT="$ROOT/LiteDogePocket-release.apk"
  echo "==> Signing release APK"
  "$BUILD_TOOLS/apksigner" sign \
    --ks "$ANDROID_KEYSTORE" \
    --ks-key-alias "$ANDROID_KEY_ALIAS" \
    --ks-pass env:ANDROID_KEYSTORE_PASS \
    --key-pass env:ANDROID_KEY_PASS \
    --out "$OUT" "$BUILD/aligned.apk"
else
  # Keep the debug key outside the build folder, so every debug build has the same signature
  # and a newer debug APK can install over an older one.
  KEYSTORE="${ANDROID_KEYSTORE:-$ROOT/android/debug.keystore}"
  if [ ! -f "$KEYSTORE" ]; then
    echo "==> Creating debug keystore"
    keytool -genkeypair -keystore "$KEYSTORE" -storepass android -keypass android \
      -alias androiddebugkey -dname "CN=Android Debug,O=Android,C=US" \
      -keyalg RSA -keysize 2048 -validity 10000 >/dev/null 2>&1
  fi
  OUT="$ROOT/LiteDogePocket-debug.apk"
  echo "==> Signing debug APK"
  "$BUILD_TOOLS/apksigner" sign --ks "$KEYSTORE" --ks-pass pass:android --key-pass pass:android \
    --out "$OUT" "$BUILD/aligned.apk"
fi

"$BUILD_TOOLS/apksigner" verify --verbose "$OUT" | head -n 5
"$BUILD_TOOLS/aapt2" dump badging "$OUT" | grep -E "^(package|application-label|launchable-activity|sdkVersion|targetSdkVersion|uses-permission)"
ls -lh "$OUT"
