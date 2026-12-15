#!/usr/bin/env bash
# Compiles the universal macOS `cubby-capture-updater` CLI binary (arm64 + x86_64).
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
OUT_DIR="$DIR/../out"
BIN_PATH="$OUT_DIR/cubby-capture-updater"

mkdir -p "$OUT_DIR"
rm -f "$BIN_PATH"

ARM_BIN="$OUT_DIR/cubby-capture-updater-arm64"
X64_BIN="$OUT_DIR/cubby-capture-updater-x86_64"
swiftc -O -target arm64-apple-macos13.0 \
  -framework CryptoKit -framework Foundation \
  "$DIR/CubbyCaptureUpdater.swift" -o "$ARM_BIN"
swiftc -O -target x86_64-apple-macos13.0 \
  -framework CryptoKit -framework Foundation \
  "$DIR/CubbyCaptureUpdater.swift" -o "$X64_BIN"
lipo -create "$ARM_BIN" "$X64_BIN" -output "$BIN_PATH"
rm -f "$ARM_BIN" "$X64_BIN"
chmod +x "$BIN_PATH"

echo "Built: $BIN_PATH"
