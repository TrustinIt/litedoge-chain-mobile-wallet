#!/usr/bin/env bash
# Builds the iPhone app on a Mac with Xcode.
#
#   bash scripts/build-ios.sh            build for the iPhone Simulator (no Apple team needed)
#   bash scripts/build-ios.sh device     build for a real iPhone (needs a team in Xcode first)
#
# Run this on macOS only. It builds the web app, copies dist/ into ios/LiteDogeWallet/www,
# then calls xcodebuild. It does not install the app on a phone.
set -euo pipefail

cd "$(dirname "$0")/.."

MODE="${1:-simulator}"

if [ "$(uname -s)" != "Darwin" ]; then
  echo "The iPhone app builds only on macOS with Xcode. This machine is not a Mac."
  echo "On a Mac: install Xcode, open ios/LiteDogeWallet.xcodeproj, or run: npm run build:ios"
  exit 1
fi

if ! command -v xcodebuild >/dev/null 2>&1; then
  echo "xcodebuild was not found. Install Xcode from the App Store, then run: sudo xcode-select -s /Applications/Xcode.app"
  exit 1
fi

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "Node.js and npm are needed to build the web app. Install Node 22 or newer."
  exit 1
fi

if [ ! -d node_modules ]; then
  echo "Installing web dependencies from the lockfile..."
  npm ci
fi

echo "Building the web app..."
npm run build

echo "Copying the web app into ios/LiteDogeWallet/www..."
node scripts/ios-sync-web.mjs

DERIVED="${IOS_DERIVED_DATA:-ios/build}"
mkdir -p "$DERIVED"

if [ "$MODE" = "device" ]; then
  echo "Building for iPhone. Xcode signs the app with your Apple team."
  xcodebuild \
    -project ios/LiteDogeWallet.xcodeproj \
    -scheme LiteDogeWallet \
    -configuration Debug \
    -destination 'generic/platform=iOS' \
    -derivedDataPath "$DERIVED" \
    -allowProvisioningUpdates \
    build
  echo "Done. Open ios/LiteDogeWallet.xcodeproj in Xcode and press Run to install on your iPhone."
else
  echo "Building for the iPhone Simulator (no signing needed)..."
  xcodebuild \
    -project ios/LiteDogeWallet.xcodeproj \
    -scheme LiteDogeWallet \
    -configuration Debug \
    -destination 'generic/platform=iOS Simulator' \
    -derivedDataPath "$DERIVED" \
    CODE_SIGNING_ALLOWED=NO \
    build
  echo "Done. Open ios/LiteDogeWallet.xcodeproj in Xcode and press Run to start the Simulator,"
  echo "or choose your iPhone as the run target (select your team under Signing & Capabilities)."
fi
