#!/usr/bin/env bash
# Builds cubby-ffi for iOS device, iOS simulator, and macOS (Apple Silicon),
# generates the UniFFI Swift bindings from the host (macOS) build, and stages
# both into apps/apple/CubbyKit: the xcframework (required on disk for SPM's
# `binaryTarget(path:)`) and the `cubby_ffi.swift` shim. Both are gitignored.
#
# This script is the builder only. `tools/ensure.ts apple-ffi` is the entry
# point: it keys an Nx-cached target (project.json `apple-ffi`) on the Rust
# content fingerprint, so an unchanged tree — including a fresh worktree —
# restores the xcframework and shim instead of running this. There is
# deliberately no stamp or early exit here: a "nothing changed" guess that
# disagreed with the fingerprint would let Nx cache a stale artifact for every
# checkout, and cargo's own fingerprints already make a direct rerun a no-op
# at the compile step (bindgen + -create-xcframework cost seconds).
#
# Flags:
#   --profile ci|release|dist   Default `release` (plain, fast inner-loop build).
#                         `ci` is unoptimized for compile and test checks.
#                         `dist` is the size-tuned profile (LTO, one codegen
#                         unit) meant for a framework that actually ships —
#                         use it before a device install, not every rebuild.
#   --targets all|<list>   Default `all` (device,sim,mac). Otherwise a
#                         comma-separated subset of sim, device and mac, e.g.
#                         `sim,mac` to cover both the simulator build and the
#                         macOS host tests locally. The resulting xcframework
#                         only contains the slice(s) built, which is fine for
#                         simulator/Mac checks but not for a real device or App
#                         Store archive — run `--targets all` (or `device`)
#                         for those.
#
# CUBBY_UNIFFI_BINDGEN, when set, is where the uniffi-bindgen executable lives:
# an existing file there is run as is (CI restores it from a cache keyed on
# `tools/ensure.ts apple-ffi --bindgen-fingerprint`); otherwise the freshly
# built tool is copied there. Unset, the tool comes from the Cargo target dir.
#
# Bindgen always runs from a host (macOS, no --target) build regardless of
# --targets: the generated Swift API surface is architecture-independent, so
# introspecting one cdylib is enough, and the host is the one guaranteed to
# both build and run locally. On Apple Silicon that host build is pinned to
# `--target aarch64-apple-darwin` — the same triple the `mac` slice below
# uses — so cargo treats them as the same build graph and reuses every
# dependency artifact between them instead of compiling twice; see the "host
# (bindgen)" section further down. Intel keeps the old untargeted host build.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
CUBBY_FFI_MANIFEST="$ROOT/crates/cubby-ffi/Cargo.toml" # workspace member
APPLE_ROOT="$ROOT/apps/apple"
CUBBYKIT_ROOT="$APPLE_ROOT/CubbyKit"
XCFRAMEWORK_OUT="$CUBBYKIT_ROOT/Frameworks/CubbyFFI.xcframework"
SWIFT_SHIM_DEST="$CUBBYKIT_ROOT/Sources/CubbyFFI/cubby_ffi.swift"

CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/.cache/cubby/cargo-target}"
export CARGO_TARGET_DIR
if [[ -z "${CI:-}" ]]; then
  export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-3}"
fi

PROFILE="release"
TARGETS_ARG="all"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile)
      PROFILE="${2:-}"
      shift 2
      ;;
    --profile=*)
      PROFILE="${1#*=}"
      shift
      ;;
    --targets)
      TARGETS_ARG="${2:-}"
      shift 2
      ;;
    --targets=*)
      TARGETS_ARG="${1#*=}"
      shift
      ;;
    *)
      echo "error: unknown argument '$1'" >&2
      exit 1
      ;;
  esac
done

case "$PROFILE" in
  ci | release | dist) ;;
  *)
    echo "error: --profile must be 'ci', 'release', or 'dist', got '$PROFILE'" >&2
    exit 1
    ;;
esac

# Maps a --targets key to its Rust target triple. A plain function (not an
# associative array) so this stays portable to bash 3.2 (macOS's /bin/bash).
triple_for() {
  case "$1" in
    sim) echo "aarch64-apple-ios-sim" ;;
    device) echo "aarch64-apple-ios" ;;
    mac) echo "aarch64-apple-darwin" ;;
  esac
}

if [[ "$TARGETS_ARG" == all ]]; then
  SELECTED_KEYS=(device sim mac)
else
  IFS=, read -r -a SELECTED_KEYS <<<"$TARGETS_ARG"
fi
seen=","
for key in "${SELECTED_KEYS[@]}"; do
  if [[ -z "$(triple_for "$key")" || "$seen" == *",$key,"* ]]; then
    echo "error: --targets must be all or a comma-separated subset of sim,device,mac, got '$TARGETS_ARG'" >&2
    exit 1
  fi
  seen="$seen$key,"
done

echo "==> cubby-ffi: profile=$PROFILE targets=$TARGETS_ARG"

# One invocation for every requested triple: cargo builds the shared host
# artifacts (build scripts, proc-macros) once and schedules all targets under
# one job budget, where separate per-target processes would redo that work
# and oversubscribe the cores. Each slice still lands in its own
# `$CARGO_TARGET_DIR/<triple>/$PROFILE/`.
#
# The uniffi-bindgen tool is a separate package (crates/cubby-ffi/bindgen) built
# below in its own invocation, so its `uniffi/cli` features never unify into,
# and recompile, this graph.
target_args=()
for key in "${SELECTED_KEYS[@]}"; do
  target_args+=(--target "$(triple_for "$key")")
done
start=$(date +%s)
cargo build --manifest-path "$CUBBY_FFI_MANIFEST" --profile "$PROFILE" "${target_args[@]}"
elapsed=$(($(date +%s) - start))
echo "==> cubby-ffi: ${SELECTED_KEYS[*]} ($PROFILE) built in ${elapsed}s"

# The bindgen introspection target: always a host build, run unconditionally
# even when `mac` is not among --targets. On Apple Silicon this is
# architecturally identical to the aarch64-apple-darwin slice above, but
# cargo does not share build products between a `--target`-qualified build
# and a plain untargeted one even on the same hardware — so without an
# explicit --target here, this would be a second, separate compile. Pinning
# it to the same `--target aarch64-apple-darwin` triple as the mac slice
# makes cargo treat both as the same build graph, and a run that already
# built the mac slice finishes here in seconds. Intel has no such shared
# slice, so it keeps the old implicit host build.
HOST_TARGET_ARGS=()
HOST_TARGET_DIR=""
if [[ "$(uname -m)" == "arm64" ]]; then
  HOST_TARGET_ARGS=(--target aarch64-apple-darwin)
  HOST_TARGET_DIR="aarch64-apple-darwin/"
fi

# When `mac` is already in --targets, reuse that same profile so the host build
# is a ~0s cache hit. Otherwise build the host introspection cdylib under the
# unoptimized `ci` profile (no LTO): UniFFI metadata is identical across
# optimization levels, saving ~40-55s on single-slice `device --profile dist`
# release builds.
BINDGEN_PROFILE="ci"
if [[ "$seen" == *,mac,* ]]; then
  BINDGEN_PROFILE="$PROFILE"
fi

start=$(date +%s)
cargo build --manifest-path "$CUBBY_FFI_MANIFEST" --profile "$BINDGEN_PROFILE" "${HOST_TARGET_ARGS[@]}"
elapsed=$(($(date +%s) - start))
echo "==> cubby-ffi: host (bindgen) ($BINDGEN_PROFILE) built in ${elapsed}s"

HOST_DYLIB="$CARGO_TARGET_DIR/${HOST_TARGET_DIR}$BINDGEN_PROFILE/libcubby_ffi.dylib"
if [[ ! -f "$HOST_DYLIB" ]]; then
  echo "error: expected host cdylib at $HOST_DYLIB (did the cdylib crate-type build?)" >&2
  exit 1
fi

# The generator only reads the cdylib's metadata, so its own optimization level
# never changes the output: build it unoptimized under the `ci` profile, which
# compiled it locally in 44s against 72s for release (uniffi_bindgen alone is
# one ~36s serial crate). Independent of --profile, so dist and release share
# one tool.
BINDGEN="${CUBBY_UNIFFI_BINDGEN:-}"
if [[ -n "$BINDGEN" && -x "$BINDGEN" ]]; then
  echo "==> cubby-ffi: using cached uniffi-bindgen at $BINDGEN"
else
  start=$(date +%s)
  cargo build --manifest-path "$ROOT/crates/cubby-ffi/bindgen/Cargo.toml" --profile ci --bin uniffi-bindgen
  elapsed=$(($(date +%s) - start))
  echo "==> cubby-ffi: uniffi-bindgen (ci) built in ${elapsed}s"
  if [[ -n "$BINDGEN" ]]; then
    mkdir -p "$(dirname "$BINDGEN")"
    cp "$CARGO_TARGET_DIR/ci/uniffi-bindgen" "$BINDGEN"
  else
    BINDGEN="$CARGO_TARGET_DIR/ci/uniffi-bindgen"
  fi
fi

BINDINGS_DIR="$(mktemp -d)"
trap 'rm -rf "$BINDINGS_DIR"' EXIT

echo "==> cubby-ffi: generating Swift bindings from the host build"
# uniffi-bindgen's `generate --library` mode shells out to `cargo metadata`
# using the process's current directory to find cubby-ffi's uniffi.toml — so
# this step alone runs from crates/cubby-ffi/, scoped to a subshell so it
# doesn't change this script's own directory.
(
  cd "$ROOT/crates/cubby-ffi"
  "$BINDGEN" generate --library "$HOST_DYLIB" --language swift --out-dir "$BINDINGS_DIR"
)

GENERATED_SWIFT="$(find "$BINDINGS_DIR" -maxdepth 1 -name '*.swift' | head -n1)"
GENERATED_HEADER="$(find "$BINDINGS_DIR" -maxdepth 1 -name '*.h' | head -n1)"
GENERATED_MODULEMAP="$(find "$BINDINGS_DIR" -maxdepth 1 -name '*.modulemap' | head -n1)"
if [[ -z "$GENERATED_SWIFT" || -z "$GENERATED_HEADER" || -z "$GENERATED_MODULEMAP" ]]; then
  echo "error: uniffi-bindgen did not produce the expected .swift/.h/.modulemap trio in $BINDINGS_DIR:" >&2
  ls -la "$BINDINGS_DIR" >&2
  exit 1
fi

# Stage the Swift shim and headers from the same bindgen invocation.
mkdir -p "$(dirname "$SWIFT_SHIM_DEST")"
cp "$GENERATED_SWIFT" "$SWIFT_SHIM_DEST"
echo "==> cubby-ffi: wrote $SWIFT_SHIM_DEST"

# xcodebuild -create-xcframework refuses to write into an existing directory.
# The xcframework is a gitignored build artifact, so a stale copy is safe to
# discard. Note this means a `--targets sim` run replaces a full 3-slice
# framework with a 1-slice one — intentional for fast simulator iteration,
# but run `--targets all` again before a device build or archive.
rm -rf "$XCFRAMEWORK_OUT"
mkdir -p "$(dirname "$XCFRAMEWORK_OUT")"

# Every platform slice shares the same headers: the C ABI does not vary
# across targets, only the compiled code does. Each slice gets its own copy
# of the headers directory because -create-xcframework wants one per
# -library argument; the modulemap uniffi-bindgen wrote is renamed to the
# name Xcode looks for (module.modulemap) so the binary target's headers
# resolve as a Clang module.
HEADERS_STAGE="$BINDINGS_DIR/Headers"
mkdir -p "$HEADERS_STAGE"
cp "$GENERATED_HEADER" "$HEADERS_STAGE/"
cp "$GENERATED_MODULEMAP" "$HEADERS_STAGE/module.modulemap"

xcframework_args=()
for key in "${SELECTED_KEYS[@]}"; do
  triple="$(triple_for "$key")"
  static_lib="$CARGO_TARGET_DIR/$triple/$PROFILE/libcubby_ffi.a"
  if [[ ! -f "$static_lib" ]]; then
    echo "error: expected static lib at $static_lib" >&2
    exit 1
  fi
  xcframework_args+=(-library "$static_lib" -headers "$HEADERS_STAGE")
done

echo "==> cubby-ffi: creating $XCFRAMEWORK_OUT (${SELECTED_KEYS[*]})"
xcodebuild -create-xcframework "${xcframework_args[@]}" -output "$XCFRAMEWORK_OUT"

echo "==> cubby-ffi: done"
