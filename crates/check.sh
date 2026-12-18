#!/bin/sh

export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/.cache/cubby/cargo-target}"
export CARGO_BUILD_WARNINGS=deny
if [ -z "${CI:-}" ]; then
  export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-3}"
fi

failed=0
cargo fmt --all --check || failed=1

# Lint packages separately so Cargo cannot unify their features. In
# particular, cubby-ffi uses media without codecs and recipebridge without WASM.
for package in recipebridge cubby-media cubby-html cubby-capture; do
  cargo clippy --locked --profile ci --all-targets -p "$package" --features wasm || failed=1
  cargo clippy --locked --profile ci --all-targets -p "$package" --no-default-features || failed=1
  cargo test --locked --profile ci -p "$package" || failed=1
done

cargo clippy --locked --profile ci --all-targets -p cubby-ffi || failed=1
cargo clippy --locked --profile ci --all-targets -p cubby-ffi-bindgen || failed=1
cargo test --locked --profile ci -p cubby-ffi || failed=1
cargo clippy --locked --profile ci --all-targets -p recipebridge-cookbook || failed=1

exit "$failed"
