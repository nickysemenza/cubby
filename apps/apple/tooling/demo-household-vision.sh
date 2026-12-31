#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" != Darwin ]]; then
  echo "Demo household food detection requires macOS." >&2
  exit 1
fi

root="$(dirname "$0")/../../.."
temp="$(mktemp -d)"
trap 'rm -rf "$temp"' EXIT
swiftc -swift-version 6   "$root/apps/apple/CubbyKit/Sources/CubbyKitPhoto/Photo/PhotoClassifier.swift"   "$root/apps/apple/tooling/demo-household-vision.swift"   -o "$temp/vision"
"$temp/vision" "$root/fixtures/demo-household/story.json" "$@"
