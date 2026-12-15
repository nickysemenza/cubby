#!/usr/bin/env bash
# One-time setup for Cubby Capture on macOS (zero dev tools required).
#
#   curl -fsSL https://raw.githubusercontent.com/nickysemenza/cubby/main/apps/chrome/updater/install.sh | bash
#
# Downloads the Developer-ID-signed universal `cubby-capture-updater` binary,
# cryptographically verifies its Apple Developer ID signature BEFORE execution,
# registers Chrome's native messaging host, downloads & verifies the latest
# Ed25519-signed extension into `Extension/`, and reveals it in Finder.
set -euo pipefail

BASE_URL="https://github.com/nickysemenza/cubby/releases/download/chrome-latest"
SUPPORT_DIR="$HOME/Library/Application Support/Cubby Capture"
BIN_DIR="$SUPPORT_DIR/bin"
BIN_PATH="$BIN_DIR/cubby-capture-updater"
TMP_BIN="$BIN_DIR/.cubby-capture-updater.tmp.$$"
CODESIGN_REQ='=identifier "com.nickysemenza.cubby.capture-updater" and anchor apple generic and certificate leaf[subject.OU] = "Y9A97FXT63"'

mkdir -p "$BIN_DIR"
trap 'rm -f "$TMP_BIN"' EXIT

echo "Downloading Cubby Capture updater..."
curl -fsSL "$BASE_URL/cubby-capture-updater" -o "$TMP_BIN"

echo "Verifying Apple Developer ID signature..."
if ! codesign --verify --strict -R "$CODESIGN_REQ" "$TMP_BIN" 2>/dev/null; then
  echo "Error: downloaded updater binary failed Apple Developer ID signature verification." >&2
  exit 1
fi

chmod +x "$TMP_BIN"
mv "$TMP_BIN" "$BIN_PATH"

echo "Registering Chrome native updater host..."
"$BIN_PATH" --install-host >/dev/null

echo "Fetching and verifying latest Cubby Capture release..."
if ! "$BIN_PATH" --cli check >/dev/null; then
  echo "Error: could not fetch or verify the latest Cubby Capture release." >&2
  exit 1
fi

EXT_DIR="$SUPPORT_DIR/Extension"
if ! "$BIN_PATH" --cli activate >/dev/null; then
  echo "Error: could not activate the downloaded Cubby Capture release." >&2
  exit 1
fi

if [[ ! -f "$EXT_DIR/manifest.json" ]]; then
  echo "Error: extension directory is incomplete ($EXT_DIR/manifest.json missing)." >&2
  exit 1
fi

open -R "$EXT_DIR" 2>/dev/null || true

cat <<EOF

Cubby Capture is ready!

One-time Chrome setup:
  1. Open chrome://extensions in Chrome and turn on Developer mode.
  2. Click "Load unpacked" and choose:
     $EXT_DIR
  3. Open Cubby Capture in Chrome's toolbar and click "Connect to Cubby".

Future updates will install and reload automatically when Chrome is idle.
EOF
