import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, vi } from "vite-plus/test";
import {
  ROOT,
  cargoMetadata,
  command,
  rustFingerprint,
  rustFingerprintForGraph,
  sourceDigest,
  sourceInputs,
} from "./rust-fingerprint.ts";
import { wasmFingerprints } from "./wasm.ts";

test("WASM inputs follow contents across checkouts, including local dependency assets", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cubby-wasm-inputs-"));
  t.onTestFinished(() =>
    rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
  );
  const first = join(root, "first");
  const second = join(root, "second");
  for (const path of [first, second]) {
    mkdirSync(path);
    writeFileSync(join(path, "lib.rs"), "pub fn example() {}\n");
    writeFileSync(join(path, "data.json"), '{"value":1}');
  }
  const original = sourceDigest(first);
  utimesSync(join(second, "lib.rs"), 1, 1);
  assert.equal(sourceDigest(second), original);
  const dependency = join(root, "middle");
  mkdirSync(dependency);
  writeFileSync(join(dependency, "lib.rs"), "pub fn dependency() {}\n");
  assert.equal(
    sourceInputs([first, dependency], first),
    sourceInputs([dependency, second], second),
  );
  writeFileSync(join(second, "data.json"), '{"value":2}');
  utimesSync(join(second, "data.json"), 1, 1);
  assert.notEqual(sourceDigest(second), original);
  rmSync(join(second, "data.json"));
  assert.notEqual(sourceDigest(second), original);
  mkdirSync(join(first, "target"));
  writeFileSync(join(first, "target", "artifact.wasm"), "ignored build output");
  assert.equal(sourceDigest(first), original);
  // Finder and Claude Code state must not perturb the key (see PRUNE).
  writeFileSync(join(first, ".DS_Store"), "finder");
  mkdirSync(join(first, ".claude"));
  writeFileSync(join(first, ".claude", "settings.local.json"), "{}");
  assert.equal(sourceDigest(first), original);
  assert.throws(() => sourceDigest(join(root, "missing")));
});

test("artifact keys isolate dependency graphs, workspace profiles, and build env", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cubby-artifact-graph-"));
  t.onTestFinished(() =>
    rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
  );
  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  vi.stubEnv("RUST_LOG", undefined);
  vi.stubEnv("RUSTFLAGS", undefined);
  const put = (path: string, value: string) =>
    writeFileSync(join(root, path), value);
  const manifest =
    '[workspace]\nresolver = "3"\nmembers = ["core", "ffi", "cookbook", "binding", "test-only", "wasm-only"]\n';
  put(
    "Cargo.toml",
    manifest + '\n[profile.dist]\ninherits = "release"\nopt-level = "s"\n',
  );
  for (const name of [
    "core",
    "ffi",
    "cookbook",
    "binding",
    "test-only",
    "wasm-only",
  ]) {
    mkdirSync(join(root, name, "src"), { recursive: true });
    const deps =
      name === "ffi"
        ? '[dependencies]\ncore = { path = "../core" }\nbinding = { path = "../binding" }\n'
        : name === "core"
          ? '[dev-dependencies]\ntest-only = { path = "../test-only" }\n[dependencies]\nwasm-only = { path = "../wasm-only", optional = true }\n[features]\nwasm = ["dep:wasm-only"]\n'
          : "";
    put(
      `${name}/Cargo.toml`,
      `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2024"\n${deps}`,
    );
    put(`${name}/src/lib.rs`, "pub fn example() {}\n");
  }
  const key = (roots: string[], features: string[] = []) =>
    rustFingerprint(join(root, "Cargo.toml"), roots, [], features);
  const wasm = () => key(["core", "cookbook"], ["core/wasm"]);
  const apple = () => key(["ffi"]);
  const originalWasm = wasm();
  const originalApple = apple();
  put("ffi/src/lib.rs", "pub fn native_edit() {}\n");
  assert.equal(wasm(), originalWasm);
  assert.notEqual(apple(), originalApple);
  const editedApple = apple();
  put("cookbook/src/lib.rs", "pub fn epub_edit() {}\n");
  assert.equal(apple(), editedApple);
  assert.notEqual(wasm(), originalWasm);
  const editedWasm = wasm();
  put(
    "binding/Cargo.toml",
    '[package]\nname = "binding"\nversion = "0.2.0"\nedition = "2024"\n',
  );
  assert.equal(wasm(), editedWasm);
  assert.notEqual(apple(), editedApple);
  const bindingApple = apple();
  put("test-only/src/lib.rs", "pub fn test_helper_edit() {}\n");
  assert.equal(wasm(), editedWasm);
  assert.equal(apple(), bindingApple);
  put("wasm-only/src/lib.rs", "pub fn optional_binding_edit() {}\n");
  assert.notEqual(wasm(), editedWasm);
  assert.equal(apple(), bindingApple);
  put(
    "Cargo.toml",
    manifest + '\n[profile.dist]\ninherits = "release"\nopt-level = "z"\n',
  );
  assert.notEqual(apple(), bindingApple);
  const profileApple = apple();
  const profileWasm = wasm();
  put(
    "Cargo.toml",
    manifest +
      '\n[profile.dist]\ninherits = "release"\nopt-level = "z"\n[workspace.package]\nedition = "2024"\n[workspace.lints.clippy]\nunwrap_used = "deny"\n',
  );
  const lintApple = apple();
  const lintWasm = wasm();
  assert.notEqual(lintApple, profileApple);
  assert.notEqual(lintWasm, profileWasm);
  vi.stubEnv("RUST_LOG", "debug");
  assert.equal(apple(), lintApple);
  assert.equal(wasm(), lintWasm);
  vi.stubEnv("RUSTFLAGS", "-C debuginfo=1");
  assert.notEqual(apple(), lintApple);
  assert.notEqual(wasm(), lintWasm);
});

test("shared Cargo graph matches standalone rustFingerprint and isolates crates", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cubby-shared-graph-"));
  t.onTestFinished(() =>
    rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
  );
  const put = (path: string, value: string) =>
    writeFileSync(join(root, path), value);
  put(
    "Cargo.toml",
    '[workspace]\nresolver = "3"\nmembers = ["alpha", "beta", "shared"]\n',
  );
  for (const name of ["alpha", "beta", "shared"]) {
    mkdirSync(join(root, name, "src"), { recursive: true });
    const deps =
      name === "shared"
        ? ""
        : '[dependencies]\nshared = { path = "../shared" }\n';
    put(
      `${name}/Cargo.toml`,
      `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2024"\n${deps}`,
    );
    put(`${name}/src/lib.rs`, `pub fn ${name}() {}\n`);
  }
  const manifest = join(root, "Cargo.toml");
  const rustcVersion = command("rustc", ["-vV"]);
  const computeShared = () => {
    const graph = cargoMetadata(manifest, [], true);
    return {
      alpha: rustFingerprintForGraph(
        graph,
        ["alpha"],
        ["tool-v1", "a"],
        [],
        rustcVersion,
      ),
      beta: rustFingerprintForGraph(
        graph,
        ["beta"],
        ["tool-v1", "b"],
        [],
        rustcVersion,
      ),
    };
  };
  const first = computeShared();
  assert.equal(
    first.alpha,
    rustFingerprint(manifest, ["alpha"], ["tool-v1", "a"], [], [], true),
  );
  assert.equal(
    first.beta,
    rustFingerprint(manifest, ["beta"], ["tool-v1", "b"], [], [], true),
  );
  put("alpha/src/lib.rs", "pub fn alpha_changed() {}\n");
  const afterAlpha = computeShared();
  assert.notEqual(afterAlpha.alpha, first.alpha);
  assert.equal(afterAlpha.beta, first.beta);
  put("shared/src/lib.rs", "pub fn shared_changed() {}\n");
  const afterShared = computeShared();
  assert.notEqual(afterShared.alpha, afterAlpha.alpha);
  assert.notEqual(afterShared.beta, afterAlpha.beta);
});

test("wasmFingerprints matches standalone Cargo resolution for both artifacts", (t) => {
  const buildEnvKeys = [
    "CARGO_TARGET_DIR",
    "CARGO_BUILD_JOBS",
    "CARGO_PROFILE_RELEASE_OPT_LEVEL",
    "CARGO_PROFILE_RELEASE_LTO",
    "CARGO_PROFILE_RELEASE_CODEGEN_UNITS",
    "CARGO_PROFILE_RELEASE_PANIC",
    "CARGO_PROFILE_RELEASE_INCREMENTAL",
  ] as const;
  const savedEnv = new Map(buildEnvKeys.map((key) => [key, process.env[key]]));
  t.onTestFinished(() => {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const keys = wasmFingerprints();
  const tools = [command("wasm-pack", ["--version"])];
  try {
    tools.push(command("wasm-opt", ["--version"]));
  } catch {
    tools.push("wasm-pack-managed optimizer");
  }
  const standaloneCaptureWeb = rustFingerprint(
    join(ROOT, "crates/cubby-capture/Cargo.toml"),
    ["cubby-capture"],
    [...tools, "capture-web"],
    ["cubby-capture/wasm"],
    ["CARGO_TARGET_DIR"],
    true,
  );
  const standaloneWasm = rustFingerprint(
    join(ROOT, "Cargo.toml"),
    [
      "recipebridge",
      "cubby-media",
      "cubby-html",
      "cubby-capture",
      "recipebridge-cookbook",
    ],
    [...tools, "wasm"],
    [
      "recipebridge/wasm",
      "cubby-media/wasm",
      "cubby-html/wasm",
      "cubby-capture/wasm",
    ],
    ["CARGO_TARGET_DIR"],
    true,
  );
  assert.equal(keys["capture-web"], standaloneCaptureWeb);
  assert.equal(keys.wasm, standaloneWasm);
  assert.notEqual(keys["capture-web"], keys.wasm);
});
