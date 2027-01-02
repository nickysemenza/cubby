import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, vi } from "vite-plus/test";
import { normalizeEnsureEnv } from "./ensure.ts";
import { prepareAppleFfiWithCache } from "./apple-ffi.ts";
import {
  ROOT,
  cargoMetadata,
  command,
  rustFingerprint,
  rustFingerprintForGraph,
  sourceDigest,
  sourceInputs,
} from "./rust-fingerprint.ts";
import {
  buildWasmWithMachineCache,
  wasmBuildEnv,
  wasmFingerprints,
  wasmMachineCacheKey,
} from "./wasm.ts";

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
  const graph = cargoMetadata(join(root, "Cargo.toml"), ["core/wasm"]);
  const captureKey = () => rustFingerprintForGraph(graph, ["core"], []);
  const originalCapture = captureKey();
  assert.equal(originalCapture, key(["core"], ["core/wasm"]));
  put("ffi/src/lib.rs", "pub fn native_edit() {}\n");
  assert.equal(wasm(), originalWasm);
  assert.notEqual(apple(), originalApple);
  const editedApple = apple();
  put("cookbook/src/lib.rs", "pub fn epub_edit() {}\n");
  assert.equal(apple(), editedApple);
  assert.notEqual(wasm(), originalWasm);
  assert.equal(captureKey(), originalCapture);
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
  assert.notEqual(captureKey(), originalCapture);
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

test("wasmFingerprints matches standalone Cargo resolution for both artifacts", async (t) => {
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
  const keys = await wasmFingerprints();
  // Computing WASM keys must never mutate process.env.
  for (const [key, value] of savedEnv) {
    assert.equal(
      process.env[key],
      value,
      `wasmFingerprints must not mutate process.env.${key}`,
    );
  }
  const buildEnv = wasmBuildEnv(process.env);
  assert.equal(wasmBuildEnv({}).CARGO_BUILD_JOBS, "3");
  assert.equal(wasmBuildEnv({ CI: "1" }).CARGO_BUILD_JOBS, undefined);
  const tools = [command("wasm-pack", ["--version"], buildEnv)];
  try {
    tools.push(command("wasm-opt", ["--version"], buildEnv));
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
    buildEnv,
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
    buildEnv,
  );
  assert.equal(keys["capture-web"], standaloneCaptureWeb);
  assert.equal(keys.wasm, standaloneWasm);
  assert.notEqual(keys["capture-web"], keys.wasm);
});

test("normalizeEnsureEnv strips only pnpm's injected NODE_PATH ESM hook from NODE_OPTIONS", () => {
  const pnpmHook =
    "--import=data:text/javascript,const%20isEntryPointUnknownToEsm%20%3D%201";
  assert.equal(
    normalizeEnsureEnv({ NODE_OPTIONS: pnpmHook }).NODE_OPTIONS,
    undefined,
  );
  assert.equal(
    normalizeEnsureEnv({
      NODE_OPTIONS: `--max-old-space-size=4096 ${pnpmHook}`,
    }).NODE_OPTIONS,
    "--max-old-space-size=4096",
  );
  assert.equal(
    normalizeEnsureEnv({ NODE_OPTIONS: "--conditions=custom" }).NODE_OPTIONS,
    "--conditions=custom",
  );
});

// Minimal valid WebAssembly module header (magic + version 1).
const VALID_WASM = Uint8Array.of(
  0x00,
  0x61,
  0x73,
  0x6d,
  0x01,
  0x00,
  0x00,
  0x00,
);

test("WASM machine cache restores full output directories across checkouts, invalidates on recipe change, recovers corrupt entries, and prunes stale entries", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "cubby-wasm-cache-"));
  t.onTestFinished(() =>
    rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
  );
  const cacheRoot = join(root, "cache");
  const checkoutA = join(root, "checkout-a");
  const checkoutB = join(root, "checkout-b");
  mkdirSync(checkoutA, { recursive: true });
  mkdirSync(checkoutB, { recursive: true });

  let buildCalls = 0;
  const fakeBuild =
    (checkout: string, glueMarker: string) =>
    async (builds: readonly { crate: string; output: string }[]) => {
      buildCalls += 1;
      for (const { crate, output } of builds) {
        const outDir = join(checkout, "packages/wasm", output);
        mkdirSync(outDir, { recursive: true });
        writeFileSync(
          join(outDir, `${crate.replaceAll("-", "_")}_bg.wasm`),
          VALID_WASM,
        );
        const stem = crate.replaceAll("-", "_");
        writeFileSync(join(outDir, `${stem}.js`), glueMarker);
        writeFileSync(join(outDir, `${stem}.d.ts`), "export {};");
      }
    };

  // Cold miss in checkout A populates the machine cache.
  assert.equal(
    await buildWasmWithMachineCache("capture-web", {
      root: checkoutA,
      cacheRoot,
      env: {},
      fingerprint: "fp-1",
      recipeSource: "recipe-v1",
      maxEntries: 2,
      build: fakeBuild(checkoutA, "glue-v1"),
    }),
    "built",
  );
  assert.equal(buildCalls, 1);

  // Fresh checkout B with stale leftover file gets a clean full-directory restore.
  const staleFile = join(checkoutB, "packages/wasm/capture-web/stale.js");
  mkdirSync(join(checkoutB, "packages/wasm/capture-web"), { recursive: true });
  writeFileSync(staleFile, "stale");
  assert.equal(
    await buildWasmWithMachineCache("capture-web", {
      root: checkoutB,
      cacheRoot,
      env: {},
      fingerprint: "fp-1",
      recipeSource: "recipe-v1",
      maxEntries: 2,
      build: fakeBuild(checkoutB, "should-not-run"),
    }),
    "restored",
  );
  assert.equal(buildCalls, 1);
  assert.equal(existsSync(staleFile), false);
  assert.equal(
    readFileSync(
      join(checkoutB, "packages/wasm/capture-web/cubby_capture.js"),
      "utf8",
    ),
    "glue-v1",
  );

  // Recipe change changes the machine cache key and triggers a rebuild.
  assert.equal(
    await buildWasmWithMachineCache("capture-web", {
      root: checkoutB,
      cacheRoot,
      env: {},
      fingerprint: "fp-1",
      recipeSource: "recipe-v2",
      maxEntries: 2,
      build: fakeBuild(checkoutB, "glue-v2"),
    }),
    "built",
  );
  assert.equal(buildCalls, 2);

  // Corrupt cached wasm binary triggers a rebuild instead of restoring invalid bytes.
  const key2 = wasmMachineCacheKey("capture-web", "fp-1", "recipe-v2");
  const entry2 = join(cacheRoot, `capture-web-${key2.slice(0, 32)}`);
  writeFileSync(
    join(entry2, "capture-web/cubby_capture_bg.wasm"),
    Uint8Array.of(0x00),
  );
  assert.equal(
    await buildWasmWithMachineCache("capture-web", {
      root: checkoutB,
      cacheRoot,
      env: {},
      fingerprint: "fp-1",
      recipeSource: "recipe-v2",
      maxEntries: 2,
      build: fakeBuild(checkoutB, "glue-v2-rebuilt"),
    }),
    "built",
  );
  assert.equal(buildCalls, 3);
  assert.equal(
    readFileSync(
      join(checkoutB, "packages/wasm/capture-web/cubby_capture.js"),
      "utf8",
    ),
    "glue-v2-rebuilt",
  );

  // A good binary without its generated declarations also needs a rebuild.
  rmSync(join(entry2, "capture-web/cubby_capture.d.ts"));
  assert.equal(
    await buildWasmWithMachineCache("capture-web", {
      root: checkoutB,
      cacheRoot,
      env: {},
      fingerprint: "fp-1",
      recipeSource: "recipe-v2",
      maxEntries: 2,
      build: fakeBuild(checkoutB, "glue-v2-rebuilt"),
    }),
    "built",
  );
  assert.equal(buildCalls, 4);

  // CI and CUBBY_FRESH bypass the machine cache completely.
  assert.equal(
    await buildWasmWithMachineCache("capture-web", {
      root: checkoutB,
      cacheRoot,
      env: { CI: "true" },
      fingerprint: "fp-1",
      recipeSource: "recipe-v2",
      build: fakeBuild(checkoutB, "ci"),
    }),
    "bypassed",
  );
  assert.equal(
    await buildWasmWithMachineCache("capture-web", {
      root: checkoutB,
      cacheRoot,
      env: { CUBBY_FRESH: "1" },
      fingerprint: "fp-1",
      recipeSource: "recipe-v2",
      build: fakeBuild(checkoutB, "fresh"),
    }),
    "bypassed",
  );
  assert.equal(buildCalls, 6);

  // A third distinct entry prunes the oldest entry down to maxEntries=2.
  const key1 = wasmMachineCacheKey("capture-web", "fp-1", "recipe-v1");
  const entry1 = join(cacheRoot, `capture-web-${key1.slice(0, 32)}`);
  utimesSync(entry1, 1, 1);
  const unrelated = join(cacheRoot, "personal-files");
  mkdirSync(unrelated);
  writeFileSync(join(unrelated, "keep.txt"), "keep");
  utimesSync(unrelated, 1, 1);
  assert.equal(
    await buildWasmWithMachineCache("capture-web", {
      root: checkoutB,
      cacheRoot,
      env: {},
      fingerprint: "fp-3",
      recipeSource: "recipe-v3",
      maxEntries: 2,
      build: fakeBuild(checkoutB, "glue-v3"),
    }),
    "built",
  );
  const dirs = readdirSync(cacheRoot).filter(
    (name) => !name.startsWith(".") && !name.endsWith(".lock"),
  );
  assert.equal(dirs.length, 3);
  assert.equal(readFileSync(join(unrelated, "keep.txt"), "utf8"), "keep");
  assert.equal(existsSync(entry1), false);
});

test("Apple FFI cache prunes oldest entries down to maxEntries while keeping unrelated directories", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cubby-apple-ffi-cache-"));
  t.onTestFinished(() =>
    rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
  );
  const cacheRoot = join(root, "cache");
  const checkout = join(root, "checkout");
  mkdirSync(checkout, { recursive: true });

  const fakeBuild = () => {
    const frameworkDir = join(
      checkout,
      "apps/apple/CubbyKit/Frameworks/CubbyFFI.xcframework",
    );
    const macDir = join(frameworkDir, "macos-arm64");
    const headersDir = join(macDir, "Headers");
    mkdirSync(headersDir, { recursive: true });
    writeFileSync(join(frameworkDir, "Info.plist"), "<plist/>");
    writeFileSync(join(macDir, "libcubby_ffi.a"), "archive");
    writeFileSync(join(headersDir, "module.modulemap"), "module CubbyFFI {}");
    writeFileSync(join(headersDir, "cubby_ffi.h"), "// header");
    const shimPath = join(
      checkout,
      "apps/apple/CubbyKit/Sources/CubbyFFI/cubby_ffi.swift",
    );
    mkdirSync(join(checkout, "apps/apple/CubbyKit/Sources/CubbyFFI"), {
      recursive: true,
    });
    writeFileSync(shimPath, "// swift shim");
  };

  const key1 = "1".repeat(64);
  const key2 = "2".repeat(64);
  const key3 = "3".repeat(64);

  assert.equal(
    prepareAppleFfiWithCache(undefined, {
      root: checkout,
      cacheRoot,
      env: {},
      key: key1,
      targets: "mac",
      maxEntries: 2,
      build: fakeBuild,
    }),
    "built",
  );
  const entry1 = join(cacheRoot, key1.slice(0, 32));
  utimesSync(entry1, 1, 1);

  const unrelated = join(cacheRoot, "not-a-hash");
  mkdirSync(unrelated);
  writeFileSync(join(unrelated, "keep.txt"), "keep");
  utimesSync(unrelated, 1, 1);

  assert.equal(
    prepareAppleFfiWithCache(undefined, {
      root: checkout,
      cacheRoot,
      env: {},
      key: key2,
      targets: "mac",
      maxEntries: 2,
      build: fakeBuild,
    }),
    "built",
  );
  assert.equal(
    prepareAppleFfiWithCache(undefined, {
      root: checkout,
      cacheRoot,
      env: {},
      key: key3,
      targets: "mac",
      maxEntries: 2,
      build: fakeBuild,
    }),
    "built",
  );

  assert.equal(existsSync(entry1), false);
  assert.equal(existsSync(join(cacheRoot, key2.slice(0, 32))), true);
  assert.equal(existsSync(join(cacheRoot, key3.slice(0, 32))), true);
  assert.equal(readFileSync(join(unrelated, "keep.txt"), "utf8"), "keep");
});
