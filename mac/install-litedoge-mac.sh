#!/usr/bin/env bash
# Installs the official LiteDoge 3.6.1.10 Mac build from GitHub:
#   - LiteDoge-Qt (the desktop wallet, same release as the Windows wallet) -> /Applications
#   - litedoged (the LiteDoge Core full node)                             -> /usr/local/bin (or ~/.local/bin)
#   - litedoge.conf with a random RPC password                             -> ~/Library/Application Support/LiteDoge
#   - a launchd agent that starts litedoged at login and keeps it running
#   - ~/.config/litedoge/wallet-service.env for mac/run-wallet-service.command
#
# Run on a Mac:  bash mac/install-litedoge-mac.sh
# This script was not run on macOS by the project author (no Mac was available). Read it first.
set -euo pipefail

RELEASE="3.6.1.10"
BASE_URL="https://github.com/nerdlabs-dev/LDOGE-DEV-2/releases/download/${RELEASE}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
LABEL="com.litedoge.litedoged"

if [ "$(uname -s)" != "Darwin" ]; then
  echo "This installer is for macOS only."
  exit 1
fi

case "$(uname -m)" in
  arm64)
    CHIP="arm64"
    DMG="LiteDoge-Qt-${RELEASE}-macos-arm64.dmg"
    DMG_SHA256="9b0c35264588fb630b0ddc5c968481080fe6aeb44422762d732be8599b666278"
    ZIP="litedoged-${RELEASE}-macos-arm64.zip"
    ZIP_SHA256="bede8833ca49f77532025059c946f272960da988f7972d794ad837d858a6eca2"
    ;;
  x86_64)
    CHIP="x86_64"
    DMG="LiteDoge-Qt-${RELEASE}-macos-x86_64.dmg"
    DMG_SHA256="a0b0af44cef487310a49d2b42406d6ef66dcfcde7ac109cab8d0795deaaccc00"
    ZIP="litedoged-${RELEASE}-macos-x86_64.zip"
    ZIP_SHA256="2774593816b1befb3e2fafcf39430dded20783b1de67660bf6ed39faaf079a1a"
    ;;
  *)
    echo "This Mac has an unknown chip ($(uname -m)). Only Apple chips (arm64) and Intel Macs (x86_64) are supported."
    exit 1
    ;;
esac

DATADIR="$HOME/Library/Application Support/LiteDoge"
CONF="$DATADIR/litedoge.conf"
LAUNCH_AGENTS="$HOME/Library/LaunchAgents"
PLIST="$LAUNCH_AGENTS/${LABEL}.plist"
ENV_DIR="$HOME/.config/litedoge"
ENV_FILE="$ENV_DIR/wallet-service.env"

TMP="$(mktemp -d)"
MOUNT="$TMP/mnt"
CLEANED=0

cleanup() {
  if [ "$CLEANED" = "1" ]; then return; fi
  CLEANED=1
  if [ -d "$MOUNT" ]; then
    hdiutil detach "$MOUNT" -quiet -force >/dev/null 2>&1 || true
  fi
  rm -rf "$TMP"
}
trap cleanup EXIT

echo "LiteDoge ${RELEASE} installer for macOS (${CHIP})"
echo

check_sha256() {
  local file="$1"
  local expected="$2"
  local actual
  actual="$(shasum -a 256 "$file" | awk '{print $1}')"
  if [ "$actual" != "$expected" ]; then
    echo "Checksum mismatch for $(basename "$file")."
    echo "  expected: $expected"
    echo "  actual:   $actual"
    echo "The download is broken or changed. Nothing was installed."
    exit 1
  fi
}

echo "1/6 Downloading the LiteDoge-Qt wallet and litedoged..."
curl -fL --retry 3 --retry-delay 2 -o "$TMP/$DMG" "${BASE_URL}/${DMG}"
curl -fL --retry 3 --retry-delay 2 -o "$TMP/$ZIP" "${BASE_URL}/${ZIP}"

echo "2/6 Checking SHA-256 checksums..."
check_sha256 "$TMP/$DMG" "$DMG_SHA256"
check_sha256 "$TMP/$ZIP" "$ZIP_SHA256"

echo "3/6 Installing the LiteDoge-Qt wallet to /Applications..."
mkdir -p "$MOUNT"
hdiutil attach -nobrowse -readonly -mountpoint "$MOUNT" "$TMP/$DMG" >/dev/null
APP_SRC="$(find "$MOUNT" -maxdepth 2 -name '*.app' -print -quit)"
if [ -z "$APP_SRC" ]; then
  echo "No .app was found inside $DMG. Nothing was installed."
  exit 1
fi
APP_NAME="$(basename "$APP_SRC")"
APP_DEST="/Applications/$APP_NAME"
if [ -e "$APP_DEST" ]; then
  echo "   Replacing the old $APP_DEST"
  rm -rf "$APP_DEST"
fi
ditto "$APP_SRC" "$APP_DEST"
xattr -dr com.apple.quarantine "$APP_DEST" 2>/dev/null || true
hdiutil detach "$MOUNT" -quiet -force
rmdir "$MOUNT" 2>/dev/null || true

echo "4/6 Installing litedoged (the full node)..."
mkdir -p "$TMP/bin"
ditto -x -k "$TMP/$ZIP" "$TMP/bin"
BIN_SRC="$(find "$TMP/bin" -type f -name litedoged -print -quit)"
if [ -z "$BIN_SRC" ] || [ ! -s "$BIN_SRC" ]; then
  echo "litedoged was not found inside $ZIP. The wallet app is installed, but the full node is not."
  exit 1
fi
if [ -d /usr/local/bin ] && [ -w /usr/local/bin ]; then
  BIN_DIR="/usr/local/bin"
elif mkdir -p /usr/local/bin 2>/dev/null && [ -w /usr/local/bin ]; then
  BIN_DIR="/usr/local/bin"
else
  BIN_DIR="$HOME/.local/bin"
fi
mkdir -p "$BIN_DIR"
install -m 755 "$BIN_SRC" "$BIN_DIR/litedoged"
xattr -d com.apple.quarantine "$BIN_DIR/litedoged" 2>/dev/null || true
LITEDOGED="$BIN_DIR/litedoged"
echo "   Installed $LITEDOGED"

echo "5/6 Writing the node config and starting the background node..."
mkdir -p "$DATADIR" "$LAUNCH_AGENTS" "$ENV_DIR"
chmod 700 "$DATADIR" "$ENV_DIR"
if [ ! -f "$CONF" ]; then
  RPCPASS="$(openssl rand -hex 24)"
  sed "s|^rpcpassword=.*|rpcpassword=${RPCPASS}|" "$SCRIPT_DIR/litedoge.conf.sample" > "$CONF"
  chmod 600 "$CONF"
  echo "   Created $CONF with a new random RPC password."
else
  echo "   Keeping the existing $CONF."
fi
conf_value() {
  awk -v key="$1" 'index($0, key "=") == 1 { print substr($0, length(key) + 2); exit }' "$CONF"
}
RPC_USER="$(conf_value rpcuser)"
RPC_PASS="$(conf_value rpcpassword)"
RPC_PORT="$(conf_value rpcport)"
RPC_PORT="${RPC_PORT:-17015}"
if [ -z "$RPC_USER" ] || [ -z "$RPC_PASS" ]; then
  echo "rpcuser or rpcpassword is missing in $CONF. Add both lines, then run this script again."
  exit 1
fi

# XML-escape nothing here: these paths hold no &, < or > on a normal Mac.
sed -e "s|__LITEDOGED__|${LITEDOGED}|g" \
    -e "s|__CONF__|${CONF}|g" \
    -e "s|__DATADIR__|${DATADIR}|g" \
    "$SCRIPT_DIR/${LABEL}.plist" > "$PLIST"
plutil -lint "$PLIST" >/dev/null

UID_NUM="$(id -u)"
launchctl bootout "gui/${UID_NUM}/${LABEL}" >/dev/null 2>&1 || true
launchctl bootstrap "gui/${UID_NUM}" "$PLIST"
launchctl enable "gui/${UID_NUM}/${LABEL}" >/dev/null 2>&1 || true
echo "   litedoged now starts at login and restarts if it stops."

cat > "$ENV_FILE" <<EOF
# Settings for mac/run-wallet-service.command (reads the RPC details from litedoge.conf).
LITEDOGE_RPC_URL=http://127.0.0.1:${RPC_PORT}
LITEDOGE_RPC_USER=${RPC_USER}
LITEDOGE_RPC_PASSWORD=${RPC_PASS}
PORT=8787
HOST=0.0.0.0
EOF
chmod 600 "$ENV_FILE"

echo "6/6 Almost done."
if [ "$BIN_DIR" = "$HOME/.local/bin" ]; then
  case ":$PATH:" in
    *":$HOME/.local/bin:"*) ;;
    *) echo "   Note: add $HOME/.local/bin to your PATH to run 'litedoged' by name." ;;
  esac
fi
echo
echo "Installed:"
echo "  Wallet app : $APP_DEST"
echo "  Full node  : $LITEDOGED (starts now and at every login)"
echo "  Data folder: $DATADIR"
echo "  Config     : $CONF"
echo "  RPC        : http://127.0.0.1:${RPC_PORT} (local only)"
echo
echo "Next steps:"
echo "  1. Open $APP_NAME. Let it sync. The first sync of the full chain can take a long time."
echo "  2. Wait until the node is in sync. Check with:"
echo "       \"$LITEDOGED\" -conf=\"$CONF\" getinfo"
echo "  3. Start the wallet chain service for phones and the web widget:"
echo "       double-click mac/run-wallet-service.command"
echo "  4. See mac/README.md for Gatekeeper help and phone setup."
