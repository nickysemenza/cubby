#!/usr/bin/env bash
# One-time setup for Cubby Capture on macOS (zero dev tools required).
#
#   bash apps/chrome/updater/install.sh  # from a trusted checkout
#
# Downloads the universal `cubby-capture-updater` binary, registers Chrome's
# native messaging host, downloads & verifies the latest extension into
# `Extension/`, and reveals it in Finder.
set -euo pipefail

BASE_URL="https://github.com/nickysemenza/cubby/releases/download/chrome-latest"
SUPPORT_DIR="$HOME/Library/Application Support/Cubby Capture"
BIN_DIR="$SUPPORT_DIR/bin"
BIN_PATH="$BIN_DIR/cubby-capture-updater"
mkdir -p "$BIN_DIR"
stage="$(mktemp -d "$BIN_DIR/.bootstrap.XXXXXXXX")"
trap 'rm -f "$stage/release.json" "$stage/updater"; rmdir "$stage"' EXIT
TMP_BIN="$stage/updater"

echo "Downloading Cubby Capture updater..."
curl -fsSL --proto '=https' "https://api.github.com/repos/nickysemenza/cubby/releases/tags/chrome-latest" -o "$stage/release.json"
assets="$(plutil -extract assets raw -o - "$stage/release.json")"
digest=""
for ((i=0; i<assets; i++)); do
  name="$(plutil -extract "assets.$i.name" raw -o - "$stage/release.json")"
  if [[ "$name" == "cubby-capture-updater" ]]; then
    digest="$(plutil -extract "assets.$i.digest" raw -o - "$stage/release.json")"
    break
  fi
done
if [[ ! "$digest" =~ ^sha256:[a-f0-9]{64}$ ]]; then
  echo "Error: no SHA-256 digest for the updater in the release." >&2
  exit 1
fi
curl -fsSL --proto '=https' "$BASE_URL/cubby-capture-updater" -o "$TMP_BIN"
actual="$(shasum -a 256 "$TMP_BIN" | cut -d ' ' -f1)"
if [[ "sha256:$actual" != "$digest" ]]; then
  echo "Error: updater digest differs from the release. Try again after publication finishes." >&2
  exit 1
fi
chmod +x "$TMP_BIN"
mv "$TMP_BIN" "$BIN_PATH"

echo "Registering Chrome native updater host..."
"$BIN_PATH" --install-host >/dev/null

echo "Fetching latest Cubby Capture release..."
if ! "$BIN_PATH" --cli check >/dev/null; then
  echo "Error: could not fetch the latest Cubby Capture release." >&2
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
  3. Open Cubby Capture in Chrome's toolbar and click "Sign in to Cubby".

Future updates will install and reload automatically when Chrome is idle.
EOF
