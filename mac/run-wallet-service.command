#!/usr/bin/env bash
# Double-click this file on a Mac to start the LiteDoge chain service (server/index.mjs)
# next to the local full node. It reads the RPC settings from
# ~/.config/litedoge/wallet-service.env, which mac/install-litedoge-mac.sh creates.
set -euo pipefail

cd "$(dirname "$0")/.."

ENV_FILE="${LITEDOGE_ENV_FILE:-$HOME/.config/litedoge/wallet-service.env}"
pause_exit() {
  # Keep the Terminal window open when the script is double-clicked.
  read -r -p "Press Enter to close..." _ || true
  exit "${1:-0}"
}

if [ ! -f "$ENV_FILE" ]; then
  echo "Missing $ENV_FILE."
  echo "Run mac/install-litedoge-mac.sh first (it installs the node and writes this file)."
  pause_exit 1
fi

set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 22 or newer is needed for the chain service."
  echo "Install it from https://nodejs.org or with: brew install node"
  pause_exit 1
fi

if [ ! -d node_modules ]; then
  echo "Installing chain service dependencies (first run only)..."
  npm ci --omit=dev || pause_exit 1
fi

PORT_NUM="${PORT:-8787}"
LAN_IP="$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || true)"

echo "LiteDoge chain service is starting."
echo "  Node RPC : ${LITEDOGE_RPC_URL:-not set}"
echo "  On this Mac open            : http://127.0.0.1:${PORT_NUM}"
if [ -n "$LAN_IP" ]; then
  echo "  On a phone on the same Wi-Fi: http://${LAN_IP}:${PORT_NUM}"
  echo "  (iPhone app: Settings > Chain source > Chain service > this address)"
fi
echo "Keep this window open while a wallet uses this service. Press Ctrl+C to stop."
echo

exec node server/index.mjs
