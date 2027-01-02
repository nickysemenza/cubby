#!/usr/bin/env bash
# Backs `pnpm apple check` and Apple CI. Run from the workspace root.
#
#   host    CubbyKit, CLI and design system tests on macOS (Apple PRs and manual CI)
#   safari  Compile and verify CubbySafariExtension-macOS and CubbySafariExtension-iOS (Apple PRs)
#   app     generic-simulator build of Cubby-iOS and its test targets (manual CI only, no tests run)
#   lint    native formatting
#
set -euo pipefail

mode="${1:-}"
case "$mode" in
  host | safari | app | lint) ;;
  *)
    echo "usage: $0 host|safari|app|lint" >&2
    exit 2
    ;;
esac

# Needs only a Swift toolchain, so CI runs it on Linux.
if [ "$mode" = lint ]; then
# swift-format's --recursive can't exclude a subdirectory, and
# CubbyKit/Sources/CubbyKit/Generated is emitter-owned (apps/apple/AGENTS.md)
# and must never be reformatted or linted; Sources/CubbyAPI (the whole
# generated native models target) is a sibling of Sources/CubbyKit and is
# never enumerated either — it is generated end to end.
kit_dir="apps/apple/CubbyKit/Sources/CubbyKit"
targets=()
for entry in "$kit_dir"/*; do
  name="$(basename "$entry")"
  [ "$name" = "Generated" ] && continue
  targets+=("$entry")
done
targets+=(apps/apple/App apps/apple/CubbyFeatures/Package.swift apps/apple/CubbyFeatures/Sources apps/apple/CubbyFeatures/Tests apps/apple/CubbyKit/Package.swift apps/apple/CubbyKit/Sources/cubby apps/apple/CubbyKit/Sources/CubbyAPISupport apps/apple/CubbyKit/Sources/CubbyHTTP apps/apple/CubbyKit/Sources/CubbyKitPhoto apps/apple/CubbyKit/Sources/CubbyKitWorkflows apps/apple/CubbyKit/Sources/CubbyKitUmbrella apps/apple/CubbyKit/Tests)
# Keep local format checks single-process across large Swift workspaces.
lint_args=(--strict)
if [ -n "${CI:-}" ]; then lint_args+=(--parallel); fi
swift format lint "${lint_args[@]}" --configuration apps/apple/.swift-format --recursive "${targets[@]}"

# Generated id enums carry every manifest and wire vocabulary; a string compare on
# their raw value compiles after a rename and silently stops matching.
if grep -rnE --include='*.swift' 'rawValue [!=]= "' "${targets[@]}" | grep -v '/Tests/'; then
  echo "Match the generated enum case instead of comparing rawValue to a string literal." >&2
  exit 1
fi

# Icons come from the generated `CubbyIcon` (packages/schemas/src/values/icons.ts), never a symbol literal.
if ! find "${targets[@]}" -name '*.swift' -print0 | xargs -0 perl apps/apple/tooling/check-icon-names.pl; then
  echo "Draw icons with Image(_ icon:), Label(_:icon:) or systemImage: icon.systemName; add new ones to packages/schemas/src/values/icons.ts." >&2
  exit 1
fi

# Fails when a source line matches $2, saying $3. A deliberate exception says why in
# `// $1: <reason>` on its line or the comment line above.
exempt_check() {
  local hits tag="$1" pattern="$2" message="$3"
  hits="$(grep -rnE --include='*.swift' "$pattern" "${targets[@]}" \
    | grep -vE "/(Tests|Generated)/|/Format/DatePresentation\.swift:|/API/(CubbyAPIError|ErrorDiagnostic)\.swift:|^[^:]+:[0-9]+:[[:space:]]*//|$tag: " \
    | while IFS=: read -r file line text; do
      { [ "$line" -gt 1 ] && sed -n "$((line - 1))p" "$file" | grep -q "^[[:space:]]*// $tag: "; } || echo "$file:$line:$text"
    done || true)"
  [ -z "$hits" ] && return
  printf '%s\n%s\n' "$hits" "$message" >&2
  exit 1
}
# Display text goes through DatePresentation (dates) and ValueFormat (money).
exempt_check display-format-ok '(^|[^[:alnum:]_)?!])\.dateTime\b|\.formatted\((date:|\.relative|\.iso8601)|Date\.FormatStyle\(' \
  "Format dates with DatePresentation."
exempt_check display-format-ok '\b(DateFormatter|NumberFormatter|RelativeDateTimeFormatter)\(|\.localizedString\(' \
  "Format through DatePresentation or ValueFormat instead of a Foundation formatter."
exempt_check display-format-ok '\.currency\(code:|numberStyle\s*=\s*\.currency' \
  "Use Rust ValueFormat.currency (.usd) instead of Foundation currency styles."
# A server error's `localizedDescription` drops the code and body the household relies on.
exempt_check device-error-ok '(^|[^.[:alnum:]_])([a-z][[:alnum:]_]*[?!]?\.)+localizedDescription' \
  "Show errors with userMessage; an error that never leaves the device may keep localizedDescription."

if grep -rnE --include='*.swift' --exclude-dir=CubbyTestSupport '\bURLProtocol\b' apps/apple/CubbyKit/Tests apps/apple/CubbyFeatures/Tests apps/apple/App/Tests \
  | grep -vE '^[^:]+:[0-9]+:[[:space:]]*//'; then
  echo "Stub the network with CubbyTestSupport's StubURLProtocol." >&2
  exit 1
fi

if grep -rnE --include='*.swift' '^\s*import\s+XCTest\b' "${targets[@]}"; then
  echo "Use Swift Testing (import Testing, @Test, #expect) instead of XCTest." >&2
  exit 1
fi

if grep -rnE --include='*.swift' '^\s*import\s+Combine\b' apps/apple/App apps/apple/CubbyFeatures/Sources; then
  echo "Use @Observable instead of Combine in the app and CubbyFeatures." >&2
  exit 1
fi

if grep -rnE --include='*.swift' '^\s*import\s+Sentry\b' apps/apple/CubbyKit; then
  echo "Sentry is an app-target dependency only; CubbyKit must not import Sentry." >&2
  exit 1
fi

if grep -rnE --include='*.swift' '\bTask\.sleep\b' apps/apple/CubbyKit/Tests apps/apple/CubbyFeatures/Tests apps/apple/App/Tests | grep -v 'clock-watchdog'; then
  echo "Tests must await Gate or model hooks instead of sleeping on the clock." >&2
  exit 1
fi

if grep -rnE --include='*.swift' 'api/operations/' "${targets[@]}" | grep -v '/Tests/' | grep -v '^apps/apple/CubbyKit/Sources/CubbyHTTP/OperationHTTPClient\.swift:'; then
  echo "Only CubbyHTTP/OperationHTTPClient.swift may construct operation URLs." >&2
  exit 1
fi

if grep -rnE --include='*.swift' '(\.environment|environment)\(\\\.colorScheme\s*,' "${targets[@]}" | grep -v '/Tests/' | grep -v 'ScreenStyle\.swift'; then
  echo "Do not call .environment(\\.colorScheme, ...) directly in production views; use darkChromeOverMedia() or restorePresentationColorScheme() in ScreenStyle.swift." >&2
  exit 1
fi

if grep -rnE --include='*.swift' '\b(SharedSchema[0-9]+|Schema[0-9a-fA-F]{6,})\b' "${targets[@]}"; then
  echo "Do not reference anonymous generated schema names in handwritten Swift; add an explicit .meta({ id }) on the Zod schema instead." >&2
  exit 1
fi

# Design-token and SwiftUI view-hygiene lint rules (PROPOSAL.md §5 item 7).
# Checks App/ and CubbyFeatures/Sources/ outside Tokens, KitchenSink, LiveActivity, and Tests.
# A deliberate one-off states why in `// token-ok: <reason>` on its line or the line above.
ui_token_check() {
  local hits pattern="$1" message="$2"
  hits="$(grep -rnE --include='*.swift' "$pattern" apps/apple/App apps/apple/CubbyFeatures/Sources \
    | grep -vE '/(Tests|Generated|CubbyDesignSystemKitchenSink)/|/CubbyDesignSystem/Tokens/|/App/LiveActivity/|^[^:]+:[0-9]+:[[:space:]]*//|token-ok: ' \
    | while IFS=: read -r file line text; do
      { [ "$line" -gt 1 ] && sed -n "$((line - 1))p" "$file" | grep -q '^[[:space:]]*// token-ok: '; } || echo "$file:$line:$text"
    done || true)"
  [ -z "$hits" ] && return
  printf '%s\n%s\n' "$hits" "$message" >&2
  exit 1
}

ui_token_check 'spacing:[[:space:]]*([1-9][0-9]*|0\.[0-9]+)\b' \
  "Use CubbyTokens.Space.* instead of numeric spacing literals (or explain a one-off with // token-ok: <reason>)."
ui_token_check '\.padding\([[:space:]]*(([1-9][0-9]*|0\.[0-9]+)|\.[a-z]+,[[:space:]]*([1-9][0-9]*|0\.[0-9]+)|\))' \
  "Use CubbyTokens.Space.* instead of numeric or bare .padding() (or explain a one-off with // token-ok: <reason>)."
ui_token_check 'cornerRadius:[[:space:]]*([1-9][0-9]*|0\.[0-9]+)\b' \
  "Use CubbyTokens.Radius.* instead of numeric cornerRadius literals (or explain a one-off with // token-ok: <reason>)."
ui_token_check 'Color\((hex|red|white|hue):|Color\.(red|orange|green|blue|yellow|purple|pink|teal|indigo|mint|cyan|brown|gray)\b|(foregroundStyle|tint|fill|background)\(\.(red|orange|green|blue|yellow|purple|pink|teal|indigo|mint|cyan|brown|gray)\b' \
  "Use CubbyTokens semantic colours instead of raw SwiftUI colours (or explain a one-off with // token-ok: <reason>)."

if grep -rnE --include='*.swift' '\bProgressView\(\)' apps/apple/App apps/apple/CubbyFeatures/Sources \
  | grep -vE '/(Tests|Generated)/|ScreenStyle\.swift:|^[^:]+:[0-9]+:[[:space:]]*//'; then
  echo "Use LoadingIndicator (or ProgressView(\"...\") in LiveActivity) instead of an unlabelled ProgressView()." >&2
  exit 1
fi

if grep -rnE --include='*.swift' 'id:[[:space:]]*\\\.offset\b' apps/apple/App apps/apple/CubbyFeatures/Sources \
  | grep -vE '/(Tests|Generated)/|^[^:]+:[0-9]+:[[:space:]]*//'; then
  echo "Use stable list identity (StableItem / stableKeyed(by:)) instead of id: \\.offset." >&2
  exit 1
fi

exit 0
fi

if ! xcode-select -p >/dev/null 2>&1; then
  echo "Apple checks require Xcode (xcode-select -p failed)." >&2
  exit 1
fi

if [ "$mode" != safari ]; then
  xcodegen generate --spec apps/apple/project.yml --use-cache
fi

# The build-check runner uses only Node builtins so macOS CI needs no pnpm install.
node apps/apple/tooling/apple-build-check.ts "$mode"
