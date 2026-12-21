import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  globSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, vi } from "vite-plus/test";
import {
  type ArtifactStampSpec,
  verifyArtifactStamp,
  writeArtifactStamp,
} from "./lib/artifact-stamp.ts";
import {
  PUBLISH_MANIFEST_REL,
  PUBLISH_STAMP_REL,
  buildContractsPublishStampSpec,
  publishContracts,
} from "../apps/web/generator/publish.ts";
import {
  EXTRA_ARTIFACT_GLOBS,
  discoverExtraArtifactTargets,
  generatedHeader,
} from "../apps/web/generator/artifacts.ts";
import {
  buildCaptureWebStampSpec,
  buildPrepareWebStampSpec,
  buildWasmKeysStampSpec,
  buildWasmValidatedStampSpec,
  ensureWasmKeys,
  ensureWasmValidated,
  normalizeEnsureEnv,
} from "./ensure.ts";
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
  WASM_MODULE_FILES,
  hashWasmBuffers,
  wasmBuildEnv,
  wasmFingerprints,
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

test("artifact stamp invalidates on missing, edited, backdated, extra, env, toolchain, or CUBBY_FRESH changes", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cubby-stamp-"));
  t.onTestFinished(() =>
    rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
  );
  const srcDir = join(root, "src");
  const outDir = join(root, "out");
  const binDir = join(root, "bin");
  const extraBinDir = join(root, "extra-bin");
  const stampPath = join(root, ".cubby-tasks/ready.json");
  mkdirSync(srcDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(extraBinDir, { recursive: true });

  const inputFile = join(srcDir, "schema.ts");
  const outputFile = join(outDir, "generated.gen.ts");
  const optionalConfig = join(root, ".cargo/config.toml");
  const toolPath = join(binDir, "fake-rustc");
  writeFileSync(inputFile, "export const v = 1;\n");
  writeFileSync(outputFile, "// generated\nexport const v = 1;\n");
  writeFileSync(toolPath, "#!/bin/sh\necho 1.0.0\n");
  chmodSync(toolPath, 0o755);

  const baseEnv: NodeJS.ProcessEnv = {
    PATH: binDir,
    NODE_OPTIONS: "--max-old-space-size=4096",
  };
  const spec: ArtifactStampSpec = {
    scope: "test-web",
    repoRoot: root,
    meta: { profile: "default", preview: true },
    envNames: ["NODE_OPTIONS"],
    envPatterns: [/^(?:CARGO_|RUST)/u],
    envExclude: new Set(["RUST_LOG", "CARGO_TARGET_DIR"]),
    executables: ["fake-rustc"],
    optionalFiles: [optionalConfig],
    requiredFiles: [outputFile],
    trees: [{ root: srcDir }, { root: outDir }],
  };

  // Missing stamp fails closed.
  assert.equal(verifyArtifactStamp(stampPath, spec, baseEnv), false);
  assert.equal(writeArtifactStamp(stampPath, spec, baseEnv), true);
  assert.equal(verifyArtifactStamp(stampPath, spec, baseEnv), true);

  // Ignored env vars and unrelated PATH prefixes resolving the same binary stay valid.
  assert.equal(
    verifyArtifactStamp(stampPath, spec, {
      ...baseEnv,
      PATH: `${extraBinDir}:${binDir}`,
      RUST_LOG: "debug",
      CARGO_TARGET_DIR: "/tmp/other-target",
    }),
    true,
  );

  // CUBBY_FRESH always forces a miss.
  assert.equal(
    verifyArtifactStamp(stampPath, spec, { ...baseEnv, CUBBY_FRESH: "1" }),
    false,
  );

  // Tracked env changes invalidate.
  assert.equal(
    verifyArtifactStamp(stampPath, spec, {
      ...baseEnv,
      RUSTFLAGS: "-C debuginfo=1",
    }),
    false,
  );
  assert.equal(
    verifyArtifactStamp(stampPath, spec, {
      ...baseEnv,
      NODE_OPTIONS: "--max-old-space-size=2048",
    }),
    false,
  );

  // Different checkout root or isolation metadata invalidates.
  assert.equal(
    verifyArtifactStamp(
      stampPath,
      { ...spec, repoRoot: `${root}-other` },
      baseEnv,
    ),
    false,
  );
  assert.equal(
    verifyArtifactStamp(
      stampPath,
      { ...spec, meta: { profile: "default", preview: false } },
      baseEnv,
    ),
    false,
  );

  // In-place output edit even with identical size and backdated mtime invalidates (via ctime).
  utimesSync(outputFile, 1_700_000_000, 1_700_000_000);
  assert.equal(writeArtifactStamp(stampPath, spec, baseEnv), true);
  writeFileSync(outputFile, "// generated\nexport const v = 2;\n");
  utimesSync(outputFile, 1_700_000_000, 1_700_000_000);
  assert.equal(verifyArtifactStamp(stampPath, spec, baseEnv), false);

  // Refresh stamp, then test stale extraneous file in output dir.
  assert.equal(writeArtifactStamp(stampPath, spec, baseEnv), true);
  const staleFile = join(outDir, "stale.gen.ts");
  writeFileSync(staleFile, "// stale\n");
  assert.equal(verifyArtifactStamp(stampPath, spec, baseEnv), false);
  rmSync(staleFile);
  assert.equal(verifyArtifactStamp(stampPath, spec, baseEnv), true);

  // Adding optional cargo config invalidates.
  mkdirSync(join(root, ".cargo"), { recursive: true });
  writeFileSync(optionalConfig, "[patch.crates-io]\n");
  assert.equal(verifyArtifactStamp(stampPath, spec, baseEnv), false);
  rmSync(optionalConfig);
  assert.equal(verifyArtifactStamp(stampPath, spec, baseEnv), true);

  // Replacing toolchain executable on PATH invalidates.
  const shadowingTool = join(extraBinDir, "fake-rustc");
  writeFileSync(shadowingTool, "#!/bin/sh\necho 2.0.0\n");
  chmodSync(shadowingTool, 0o755);
  assert.equal(
    verifyArtifactStamp(stampPath, spec, {
      ...baseEnv,
      PATH: `${extraBinDir}:${binDir}`,
    }),
    false,
  );

  // Deleting required output invalidates and writeArtifactStamp refuses to write.
  rmSync(outputFile);
  assert.equal(verifyArtifactStamp(stampPath, spec, baseEnv), false);
  assert.equal(writeArtifactStamp(stampPath, spec, baseEnv), false);

  // Corrupt stamp JSON fails closed.
  writeFileSync(outputFile, "// restored\n");
  writeFileSync(stampPath, "{corrupt");
  assert.equal(verifyArtifactStamp(stampPath, spec, baseEnv), false);
});

test("buildPrepareWebStampSpec fails closed when wasm-roots.json is absent or invalid", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cubby-prepare-spec-"));
  const externalCrate = mkdtempSync(join(tmpdir(), "cubby-ext-spec-"));
  t.onTestFinished(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    rmSync(externalCrate, { recursive: true, force: true, maxRetries: 5 });
  });
  assert.equal(buildPrepareWebStampSpec(root), null);
  createSyntheticPrepareWebCheckout(root);
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH };
  writeFileSync(join(root, ".cubby-tasks/wasm-roots.json"), "{bad");
  assert.equal(buildPrepareWebStampSpec(root, env), null);
  writeFileSync(join(externalCrate, "Cargo.toml"), '[package]\nname = "ext"\n');
  writeFileSync(
    join(root, ".cubby-tasks/wasm-roots.json"),
    JSON.stringify([join(root, "crates/cubby-capture"), externalCrate]),
  );
  certifySyntheticInnerStamps(root, env);
  const spec = buildPrepareWebStampSpec(root, env);
  assert.ok(spec);
  assert.ok(spec.trees.some((tree) => tree.root === externalCrate));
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

function createSyntheticPrepareWebCheckout(root: string): void {
  const write = (rel: string, content = "// fixture\n") => {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  };
  write("package.json", '{"name":"cubby"}\n');
  write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  write("vite.config.ts", "export default {};\n");
  write("tools/vite/tasks.ts", "export const run = {};\n");
  write("Cargo.toml", "[workspace]\nmembers = []\n");
  write("apps/web/package.json", '{"name":"@cubby/web"}\n');
  write("apps/web/tsconfig.json", "{}\n");
  write(
    "apps/web/cloudflare.config.ts",
    "export const productionWorker = {};\n",
  );
  write("apps/web/worker-identity.json", "{}\n");
  write(
    "apps/web/tooling/web-paths.ts",
    "export const isServerModule = () => false;\n",
  );
  write("packages/schemas/package.json", '{"name":"@cubby/schemas"}\n');
  write(
    "packages/schemas/src/entity-definitions/00-product.entity.ts",
    "export default { key: 'product' };\n",
  );
  write("packages/design-tokens/tokens.json", '{"color":{}}\n');
  write(".cubby-tasks/contracts.json", "[]\n");
  write(".cubby-tasks/capture-web.key", "k1\n");
  write(".cubby-tasks/wasm.key", "k2\n");
  write(".cubby-tasks/wasm-roots.json", "[]\n");
  write("apps/web/generator/main.ts", "export const gen = 1;\n");
  write("apps/web/src/routeTree.gen.ts", "// generated\n");
  write(
    "apps/web/src/server/ai/policy/prompts/purchase-import-prompt-text.gen.ts",
    "// generated\n",
  );
  write("apps/web/src/server/generated/playbooks.gen.ts", "// generated\n");
  write("apps/web/src/entity/generated/entity-routes.gen.ts", "// generated\n");
  write("apps/web/src/ui/icons/search.gen.ts", "// generated\n");
  write("apps/web/src/ui/domain/option-glyphs.gen.ts", "// generated\n");
  write(
    "apps/web/src/contracts/entity-list.contract.ts",
    "export const c = 1;\n",
  );
  write(
    "apps/web/src/domains/purchase/purchase.contract.ts",
    "export const purchaseContract = 1;\n",
  );
  write(
    "apps/web/src/domains/purchase/server/operations/purchase.server.ts",
    "export const purchaseHandlers = 1;\n",
  );
  write(
    "apps/web/src/domains/purchase/server/operations.server.ts",
    "export const rootHandlers = 1;\n",
  );
  write(
    "apps/web/src/domains/purchase/ui/slots.tsx",
    "export const PurchaseSlots = () => null;\n",
  );
  write(
    "apps/web/src/domains/purchase/server/repo/purchase.ts",
    "export const getPurchase = () => null;\n",
  );
  write(
    "apps/web/src/domains/purchase/server/service/summary.ts",
    "export const summarize = () => null;\n",
  );
  write(
    "apps/web/src/domains/purchase/server/policy/rules.ts",
    "export const allow = () => true;\n",
  );
  write(
    "apps/web/src/ui/primitives/button.tsx",
    "export const Button = () => null;\n",
  );
  write(
    "apps/web/src/entity/components/card.tsx",
    "export const EntityCard = () => null;\n",
  );
  write(
    "apps/web/src/server/generic/search/operations/search.server.ts",
    "export const searchHandlers = 1;\n",
  );
  write(
    "apps/web/src/server/operation-runtime/operation-handlers.server.ts",
    "export const modules = {};\n",
  );
  write(
    "apps/web/src/routes/_authenticated/purchases.index.tsx",
    "export const Route = {};\n",
  );
  write("apps/web/src/server/db/retained-tables.ts", "export const t = 1;\n");
  write("apps/web/src/entity/model/list-contracts.ts", "export const l = 1;\n");
  write(
    "apps/web/src/server/entity-reads/list-contracts.ts",
    "export const r = 1;\n",
  );
  write(
    "apps/web/src/server/entity-kernel/contracts.ts",
    "export const k = 1;\n",
  );
  write(
    "apps/web/src/integrations/tanstack-query/operation-overrides/entityList.ts",
    "export const entityListOverrides = {};\n",
  );
  write(
    "apps/web/src/ui/forms/select-options.ts",
    "export const options = [];\n",
  );
  write(
    "apps/web/src/lib/public-manual-pickup.ts",
    "export const publicManualIdentity = {};\n",
  );
  write("Cargo.lock", "version = 4\n");
  write("apps/web/DESIGN.md", "# Design\n");
  write("README.md", "# Cubby\n");
  for (const rel of [
    "apps/web/generator/publish.ts",
    "apps/web/generator/artifacts.ts",
    "apps/web/generator/agent-prompts.ts",
    "apps/web/generator/playbooks.ts",
    "apps/web/generator/playbook-skills.ts",
    "tools/ensure.ts",
    "tools/wasm.ts",
    "tools/rust-fingerprint.ts",
    "tools/lib/tree-digest.ts",
    "tools/lib/artifact-stamp.ts",
  ]) {
    write(rel, "// stub\n");
  }
  const fakeRustc = join(root, ".fake-toolchain/bin/rustc");
  mkdirSync(dirname(fakeRustc), { recursive: true });
  writeFileSync(fakeRustc, "#!/bin/sh\necho 1.85.0\n");
  chmodSync(fakeRustc, 0o755);
  write(
    ".cubby-tasks/wasm-toolchain.json",
    `${JSON.stringify({ rustcBinary: fakeRustc })}\n`,
  );
  write(
    ".cubby-tasks/contracts-published-manifest.json",
    `${JSON.stringify({
      artifactPaths: [
        "apps/web/src/routeTree.gen.ts",
        "apps/web/src/server/ai/policy/prompts/purchase-import-prompt-text.gen.ts",
        "apps/web/src/server/generated/playbooks.gen.ts",
        "apps/web/src/entity/generated/entity-routes.gen.ts",
      ],
      outputDirs: [
        "apps/web/src",
        "apps/web/src/server/ai/policy/prompts",
        "apps/web/src/server/generated",
        "apps/web/src/entity/generated",
      ],
      playbookInputFiles: [
        ".agents/skills/purchase-import/SKILL.md",
        "README.md",
      ],
      playbookCheckedTargets: ["apps/web/DESIGN.md"],
    })}\n`,
  );
  write("crates/cubby-capture/src/lib.rs", "pub fn capture() {}\n");
  write(".agents/skills/purchase-import/SKILL.md", "# Purchase import\n");
  write("packages/wasm/capture-web/cubby_capture.js", "export default {};\n");
  // Valid minimal WebAssembly binary (\0asm v1).
  const minimalWasm = Buffer.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  ]);
  for (const [dir, file] of [
    ["capture-web", "cubby_capture_bg.wasm"],
    ["capture", "cubby_capture_bg.wasm"],
    ["recipebridge", "recipebridge_bg.wasm"],
    ["media", "cubby_media_bg.wasm"],
    ["html", "cubby_html_bg.wasm"],
    ["cookbook", "recipebridge_cookbook_bg.wasm"],
  ]) {
    const abs = join(root, `packages/wasm/${dir}/${file}`);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, minimalWasm);
  }
}

function certifySyntheticInnerStamps(
  root: string,
  env: NodeJS.ProcessEnv,
): void {
  const keysSpec = buildWasmKeysStampSpec(root, env);
  assert.ok(keysSpec);
  assert.equal(
    writeArtifactStamp(
      join(root, ".cubby-tasks/wasm-keys-stamp.json"),
      keysSpec,
      env,
    ),
    true,
  );
  const validatedSpec = buildWasmValidatedStampSpec(root);
  assert.ok(validatedSpec);
  assert.equal(
    writeArtifactStamp(
      join(root, ".cubby-tasks/wasm-validated-stamp.json"),
      validatedSpec,
      env,
    ),
    true,
  );
  const contractsSpec = buildContractsPublishStampSpec(root);
  assert.ok(contractsSpec);
  assert.equal(
    writeArtifactStamp(join(root, PUBLISH_STAMP_REL), contractsSpec, env),
    true,
  );
}

test("buildPrepareWebStampSpec invalidates on every real generator/WASM input and hits on leaf UI/domain edits", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cubby-prepare-narrow-"));
  t.onTestFinished(() =>
    rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
  );
  createSyntheticPrepareWebCheckout(root);

  const stampPath = join(root, ".cubby-tasks/web-ready.json");
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH };
  const writeStamp = () => {
    certifySyntheticInnerStamps(root, env);
    const spec = buildPrepareWebStampSpec(root, env);
    assert.ok(spec);
    assert.equal(writeArtifactStamp(stampPath, spec, env), true);
  };
  const isHit = () => {
    const spec = buildPrepareWebStampSpec(root, env);
    return spec !== null && verifyArtifactStamp(stampPath, spec, env);
  };

  writeStamp();
  assert.equal(isHit(), true);

  // Unrelated leaf UI and domain implementation edits MUST stay cache hits.
  const leafEdits = [
    "apps/web/src/domains/purchase/ui/slots.tsx",
    "apps/web/src/domains/purchase/ui/new-panel.tsx",
    "apps/web/src/domains/purchase/server/repo/purchase.ts",
    "apps/web/src/domains/purchase/server/service/summary.ts",
    "apps/web/src/domains/purchase/server/policy/rules.ts",
    "apps/web/src/ui/primitives/button.tsx",
    "apps/web/src/entity/components/card.tsx",
  ];
  for (const rel of leafEdits) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, `// leaf edit to ${rel}\n`);
    assert.equal(
      isHit(),
      true,
      `Expected prepare-web cache HIT after editing ${rel}`,
    );
  }

  // Every real generator, contract, route, schema, config, WASM, or generated
  // output change MUST invalidate the stamp (zero false cache hits).
  const invalidatingEdits = [
    "packages/schemas/src/entity-definitions/00-product.entity.ts",
    "apps/web/src/contracts/entity-list.contract.ts",
    "apps/web/src/domains/purchase/purchase.contract.ts",
    "apps/web/src/domains/new-domain/new-domain.contract.ts",
    "apps/web/src/domains/purchase/server/operations/purchase.server.ts",
    "apps/web/src/domains/purchase/server/operations.server.ts",
    "apps/web/src/server/generic/search/operations/search.server.ts",
    "apps/web/src/server/operation-runtime/operation-handlers.server.ts",
    "apps/web/src/routes/_authenticated/purchases.index.tsx",
    "apps/web/src/routes/_authenticated/new-page.tsx",
    "apps/web/generator/main.ts",
    "apps/web/src/server/db/retained-tables.ts",
    "apps/web/src/entity/model/list-contracts.ts",
    "apps/web/src/server/entity-reads/list-contracts.ts",
    "apps/web/src/server/entity-kernel/contracts.ts",
    "apps/web/src/integrations/tanstack-query/operation-overrides/entityList.ts",
    "apps/web/src/ui/forms/select-options.ts",
    "apps/web/src/lib/public-manual-pickup.ts",
    "apps/web/cloudflare.config.ts",
    "apps/web/tooling/web-paths.ts",
    "packages/design-tokens/tokens.json",
    "crates/cubby-capture/src/lib.rs",
    ".agents/skills/purchase-import/SKILL.md",
    "apps/web/src/ui/icons/search.gen.ts",
    "apps/web/src/ui/domain/option-glyphs.gen.ts",
    "apps/web/src/entity/generated/entity-routes.gen.ts",
  ];
  for (const rel of invalidatingEdits) {
    writeStamp();
    assert.equal(
      isHit(),
      true,
      `Baseline stamp should hit before editing ${rel}`,
    );
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, `// changed ${rel}\n`);
    assert.equal(
      isHit(),
      false,
      `Expected prepare-web cache MISS after editing ${rel}`,
    );
  }
});

test("wasm-keys and wasm-validated stamps hit on leaf UI edits and invalidate on Cargo, Rust, WASM, key, env, toolchain, or CUBBY_FRESH changes", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cubby-wasm-stamps-"));
  const externalCrate = mkdtempSync(join(tmpdir(), "cubby-ext-crate-"));
  const binDir = join(root, "bin");
  const shadowBinDir = join(root, "shadow-bin");
  t.onTestFinished(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    rmSync(externalCrate, { recursive: true, force: true, maxRetries: 5 });
  });
  createSyntheticPrepareWebCheckout(root);
  const write = (abs: string, content: string) => {
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  };
  write(join(root, "Cargo.lock"), "version = 4\n");
  write(join(root, "tools/ensure.ts"), "// ensure\n");
  write(join(root, "tools/wasm.ts"), "// wasm\n");
  write(join(root, "tools/rust-fingerprint.ts"), "// fp\n");
  write(join(root, "tools/lib/tree-digest.ts"), "// digest\n");
  write(join(root, "tools/lib/artifact-stamp.ts"), "// stamp\n");
  write(join(externalCrate, "Cargo.toml"), '[package]\nname = "ext"\n');
  write(join(externalCrate, "src/lib.rs"), "pub fn ext() {}\n");
  const rustupHome = join(root, "rustup-home");
  const realRustc = join(rustupHome, "toolchains/stable/bin/rustc");
  write(join(rustupHome, "settings.toml"), 'default_toolchain = "stable"\n');
  write(realRustc, "#!/bin/sh\necho 1.85.0\n");
  chmodSync(realRustc, 0o755);
  write(
    join(root, ".cubby-tasks/wasm-roots.json"),
    `${JSON.stringify([join(root, "crates/cubby-capture"), externalCrate])}\n`,
  );
  write(
    join(root, ".cubby-tasks/wasm-toolchain.json"),
    `${JSON.stringify({ rustcBinary: realRustc })}\n`,
  );
  mkdirSync(binDir, { recursive: true });
  mkdirSync(shadowBinDir, { recursive: true });
  for (const tool of ["rustc", "wasm-pack", "wasm-opt", "cargo"]) {
    const p = join(binDir, tool);
    writeFileSync(p, "#!/bin/sh\necho 1.0\n");
    chmodSync(p, 0o755);
  }

  const baseEnv: NodeJS.ProcessEnv = { PATH: binDir, RUSTUP_HOME: rustupHome };
  const keysStamp = join(root, ".cubby-tasks/wasm-keys-stamp.json");
  const valStamp = join(root, ".cubby-tasks/wasm-validated-stamp.json");

  const writeKeysStamp = () => {
    const spec = buildWasmKeysStampSpec(root, baseEnv);
    assert.ok(spec);
    assert.equal(writeArtifactStamp(keysStamp, spec, baseEnv), true);
  };
  const keysHit = (env: NodeJS.ProcessEnv = baseEnv) => {
    const spec = buildWasmKeysStampSpec(root, env);
    assert.ok(spec);
    return verifyArtifactStamp(keysStamp, spec, env);
  };
  const writeValStamp = () => {
    const spec = buildWasmValidatedStampSpec(root);
    assert.ok(spec);
    assert.equal(writeArtifactStamp(valStamp, spec, baseEnv), true);
  };
  const valHit = (env: NodeJS.ProcessEnv = baseEnv) => {
    const spec = buildWasmValidatedStampSpec(root);
    return spec !== null && verifyArtifactStamp(valStamp, spec, env);
  };

  // Missing stamps fail closed.
  assert.equal(keysHit(), false);
  assert.equal(valHit(), false);
  writeKeysStamp();
  writeValStamp();
  assert.equal(keysHit(), true);
  assert.equal(valHit(), true);

  // Leaf UI edits keep both stamps warm.
  write(
    join(root, "apps/web/src/domains/purchase/ui/slots.tsx"),
    "// leaf ui edit\n",
  );
  assert.equal(keysHit(), true);
  assert.equal(valHit(), true);

  // CUBBY_FRESH forces both stamps to miss.
  assert.equal(keysHit({ ...baseEnv, CUBBY_FRESH: "1" }), false);
  assert.equal(valHit({ ...baseEnv, CUBBY_FRESH: "1" }), false);

  // wasm-keys invalidates on Cargo.toml, Cargo.lock, crates/**, external crate,
  // .cargo/config.toml, RUSTFLAGS, shadowed executable, or missing key file.
  const keysInvalidators: Array<[string, () => void]> = [
    [
      "Cargo.toml",
      () => write(join(root, "Cargo.toml"), "[workspace]\nmembers = ['a']\n"),
    ],
    [
      "Cargo.lock",
      () => write(join(root, "Cargo.lock"), "version = 4\n# changed\n"),
    ],
    [
      "crates/cubby-capture/src/lib.rs",
      () =>
        write(
          join(root, "crates/cubby-capture/src/lib.rs"),
          "pub fn capture_v2() {}\n",
        ),
    ],
    [
      "external [patch] crate",
      () => write(join(externalCrate, "src/lib.rs"), "pub fn ext_v2() {}\n"),
    ],
    [
      ".cargo/config.toml",
      () => write(join(root, ".cargo/config.toml"), "[build]\njobs = 2\n"),
    ],
    [
      ".cubby-tasks/wasm.key",
      () => write(join(root, ".cubby-tasks/wasm.key"), "k3\n"),
    ],
    [
      "rustup settings.toml",
      () =>
        write(
          join(rustupHome, "settings.toml"),
          'default_toolchain = "nightly"\n',
        ),
    ],
    [
      "rust-toolchain.toml",
      () =>
        write(
          join(root, "rust-toolchain.toml"),
          '[toolchain]\nchannel = "1.86.0"\n',
        ),
    ],
    [
      "active rustc binary (past rustup shim)",
      () => {
        write(realRustc, "#!/bin/sh\necho 1.86.0\n");
        chmodSync(realRustc, 0o755);
      },
    ],
  ];
  for (const [label, mutate] of keysInvalidators) {
    writeKeysStamp();
    assert.equal(keysHit(), true, `Expected hit before ${label}`);
    mutate();
    assert.equal(keysHit(), false, `Expected wasm-keys miss after ${label}`);
  }
  writeKeysStamp();
  assert.equal(
    keysHit({ ...baseEnv, CI: "1" }),
    false,
    "Expected wasm-keys miss when CI changes",
  );
  assert.equal(
    keysHit({ ...baseEnv, RUSTUP_TOOLCHAIN: "nightly" }),
    false,
    "Expected wasm-keys miss when RUSTUP_TOOLCHAIN changes",
  );
  assert.equal(
    keysHit({ ...baseEnv, RUSTFLAGS: "-C target-cpu=native" }),
    false,
  );
  const shadowRustc = join(shadowBinDir, "rustc");
  writeFileSync(shadowRustc, "#!/bin/sh\necho 2.0\n");
  chmodSync(shadowRustc, 0o755);
  assert.equal(
    keysHit({ ...baseEnv, PATH: `${shadowBinDir}:${binDir}` }),
    false,
  );

  // wasm-validated invalidates on stale, truncated, backdated, or deleted WASM binary or key edit.
  const wasmFile = join(
    root,
    "packages/wasm/cookbook/recipebridge_cookbook_bg.wasm",
  );
  // Restoring identical WASM bytes with a fresh mtime (as `vp` cache replay does) stays a hit.
  writeFileSync(wasmFile, "wasm-bytes");
  writeValStamp();
  utimesSync(wasmFile, 1_700_000_123, 1_700_000_123);
  assert.equal(valHit(), true);

  // Same-length in-place corruption with backdated mtime must still miss (via content hash).
  utimesSync(wasmFile, 1_700_000_000, 1_700_000_000);
  writeValStamp();
  assert.equal(valHit(), true);
  writeFileSync(wasmFile, "corrupt-00");
  utimesSync(wasmFile, 1_700_000_000, 1_700_000_000);
  assert.equal(valHit(), false);

  writeValStamp();
  writeFileSync(wasmFile, "");
  assert.equal(valHit(), false);

  writeValStamp();
  rmSync(wasmFile);
  assert.equal(valHit(), false);

  write(wasmFile, "wasm-bytes");
  writeValStamp();
  write(join(root, ".cubby-tasks/capture-web.key"), "k-new\n");
  assert.equal(valHit(), false);
});

test("ensureWasmKeys hits on back-to-back runs in an ordinary environment without mutating env", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "cubby-wasm-keys-b2b-"));
  const binDir = join(root, "bin");
  const rustupHome = join(root, "rustup");
  const realRustc = join(rustupHome, "toolchains/stable/bin/rustc");
  t.onTestFinished(() =>
    rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
  );
  createSyntheticPrepareWebCheckout(root);
  const write = (abs: string, content: string) => {
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  };
  write(join(root, "Cargo.lock"), "version = 4\n");
  write(join(root, "tools/ensure.ts"), "// ensure\n");
  write(join(root, "tools/wasm.ts"), "// wasm\n");
  write(join(root, "tools/rust-fingerprint.ts"), "// fp\n");
  write(join(root, "tools/lib/tree-digest.ts"), "// digest\n");
  write(join(root, "tools/lib/artifact-stamp.ts"), "// stamp\n");
  write(join(rustupHome, "settings.toml"), 'default_toolchain = "stable"\n');
  write(realRustc, "#!/bin/sh\necho 1.85.0\n");
  chmodSync(realRustc, 0o755);
  mkdirSync(binDir, { recursive: true });
  for (const tool of ["rustc", "wasm-pack", "wasm-opt", "cargo"]) {
    const p = join(binDir, tool);
    writeFileSync(p, "#!/bin/sh\necho 1.0\n");
    chmodSync(p, 0o755);
  }
  // Remove pre-existing keys/metadata so run 1 starts cold in an ordinary env.
  rmSync(join(root, ".cubby-tasks"), { recursive: true, force: true });

  const ordinaryEnv: NodeJS.ProcessEnv = {
    PATH: binDir,
    RUSTUP_HOME: rustupHome,
  };
  const envBefore = { ...ordinaryEnv };
  let calls = 0;
  const computeKeys = async (baseEnv: NodeJS.ProcessEnv) => {
    calls++;
    const effective = wasmBuildEnv(baseEnv);
    assert.equal(effective.CARGO_BUILD_JOBS, baseEnv.CI ? undefined : "3");
    assert.equal(effective.CARGO_PROFILE_RELEASE_LTO, "true");
    return {
      keys: { "capture-web": "cap-key-1\n", wasm: "wasm-key-1\n" },
      localRoots: [join(root, "crates/cubby-capture")],
      rustcBinary: realRustc,
    };
  };

  // Cold run discovers realRustc (not previously cached), so it runs discovery
  // + one stability pass before certifying the stamp.
  const first = await ensureWasmKeys(root, ordinaryEnv, computeKeys);
  assert.equal(first.cached, false);
  assert.equal(calls, 2);
  assert.deepEqual(ordinaryEnv, envBefore);

  const second = await ensureWasmKeys(root, ordinaryEnv, computeKeys);
  assert.equal(second.cached, true);
  assert.equal(calls, 2);

  // Toggling CI invalidates the stamp immediately (warm roots/compiler -> 1 pass).
  const ciRun = await ensureWasmKeys(
    root,
    { ...ordinaryEnv, CI: "1" },
    computeKeys,
  );
  assert.equal(ciRun.cached, false);
  assert.equal(calls, 3);

  // TOCTOU #1: transient mid-flight Rust mutation retries cleanly before
  // publishing keys; persistent instability across bounded retries throws
  // WITHOUT writing/publishing uncertified keys or certifying the stamp.
  rmSync(join(root, ".cubby-tasks/wasm-keys-stamp.json"), { force: true });
  const rustSrc = join(root, "crates/cubby-capture/src/lib.rs");
  let transientDone = false;
  const transientRun = await ensureWasmKeys(
    root,
    ordinaryEnv,
    async (baseEnv) => {
      const result = await computeKeys(baseEnv);
      if (!transientDone) {
        transientDone = true;
        write(rustSrc, "pub fn capture_mutated_transient() {}\n");
      }
      return result;
    },
  );
  assert.equal(transientRun.cached, false);
  assert.equal(
    existsSync(join(root, ".cubby-tasks/wasm-keys-stamp.json")),
    true,
  );
  assert.equal(
    (await ensureWasmKeys(root, ordinaryEnv, computeKeys)).cached,
    true,
  );

  // TOCTOU #2: mutating a Rust source file AFTER verification and immediately
  // BEFORE writeArtifactStamp still binds the pre-captured inputDigest into
  // the stamp, so the next ensureWasmKeys call is guaranteed to miss.
  rmSync(join(root, ".cubby-tasks/wasm-keys-stamp.json"), { force: true });
  const callsBeforeRace = calls;
  const raceRun = await ensureWasmKeys(root, ordinaryEnv, computeKeys, {
    onBeforeWriteStamp: () => {
      write(rustSrc, "pub fn capture_mutated_before_stamp_write() {}\n");
    },
  });
  assert.equal(raceRun.cached, false);
  assert.equal(calls, callsBeforeRace + 1);
  assert.equal(
    existsSync(join(root, ".cubby-tasks/wasm-keys-stamp.json")),
    true,
  );
  const afterRace = await ensureWasmKeys(root, ordinaryEnv, computeKeys);
  assert.equal(
    afterRace.cached,
    false,
    "Stamp written with pre-captured inputDigest must miss after post-verify mutation",
  );
  assert.equal(calls, callsBeforeRace + 2);

  // TOCTOU #3 (output tamper before writeArtifactStamp): replacing wasm.key
  // with another 64-char hex string right before writeArtifactStamp must NOT
  // stamp the tampered file as valid — the next call must miss and restore
  // canonical wasm.key.
  const canonicalWasmKey = `${"a".repeat(64)}\n`;
  const tamperedWasmKey = `${"f".repeat(64)}\n`;
  const canonicalCompute = async () => ({
    keys: { "capture-web": `${"b".repeat(64)}\n`, wasm: canonicalWasmKey },
    localRoots: [join(root, "crates/cubby-capture")],
    rustcBinary: realRustc,
  });
  rmSync(join(root, ".cubby-tasks/wasm-keys-stamp.json"), { force: true });
  const outputTamperRun = await ensureWasmKeys(
    root,
    ordinaryEnv,
    canonicalCompute,
    {
      onBeforeWriteStamp: () => {
        writeFileSync(join(root, ".cubby-tasks/wasm.key"), tamperedWasmKey);
      },
    },
  );
  assert.equal(outputTamperRun.cached, false);
  assert.equal(
    readFileSync(join(root, ".cubby-tasks/wasm.key"), "utf8"),
    tamperedWasmKey,
  );
  const afterOutputTamper = await ensureWasmKeys(
    root,
    ordinaryEnv,
    canonicalCompute,
  );
  assert.equal(
    afterOutputTamper.cached,
    false,
    "Tampered wasm.key before writeArtifactStamp must miss on next call",
  );
  assert.equal(
    readFileSync(join(root, ".cubby-tasks/wasm.key"), "utf8"),
    canonicalWasmKey,
  );
  assert.equal(
    (await ensureWasmKeys(root, ordinaryEnv, canonicalCompute)).cached,
    true,
  );

  // TOCTOU #4: persistently unstable `[patch]` crate root or compiler identity
  // during cold discovery throws WITHOUT publishing uncertified key files.
  const externalPatch = mkdtempSync(join(tmpdir(), "cubby-new-patch-"));
  t.onTestFinished(() =>
    rmSync(externalPatch, { recursive: true, force: true, maxRetries: 5 }),
  );
  write(join(externalPatch, "Cargo.toml"), '[package]\nname = "patch-ext"\n');
  write(join(externalPatch, "src/lib.rs"), "pub fn patch_v1() {}\n");
  rmSync(join(root, ".cubby-tasks"), { recursive: true, force: true });
  let patchCalls = 0;
  const unstablePatchCompute = async () => {
    patchCalls++;
    // Mutate the newly discovered patch root on every pass so it never stabilizes.
    write(
      join(externalPatch, "src/lib.rs"),
      `pub fn patch_mutated_${patchCalls}() {}\n`,
    );
    return {
      keys: {
        "capture-web": `cap-patch-${patchCalls}\n`,
        wasm: `wasm-patch-${patchCalls}\n`,
      },
      localRoots: [join(root, "crates/cubby-capture"), externalPatch],
      rustcBinary: realRustc,
    };
  };
  await assert.rejects(
    ensureWasmKeys(root, ordinaryEnv, unstablePatchCompute),
    /refusing to publish uncertified keys/i,
  );
  assert.equal(patchCalls, 3);
  assert.equal(existsSync(join(root, ".cubby-tasks/wasm.key")), false);
  assert.equal(existsSync(join(root, ".cubby-tasks/capture-web.key")), false);
  assert.equal(existsSync(join(root, ".cubby-tasks/wasm-roots.json")), false);
  assert.equal(
    existsSync(join(root, ".cubby-tasks/wasm-toolchain.json")),
    false,
  );
  assert.equal(
    existsSync(join(root, ".cubby-tasks/wasm-keys-stamp.json")),
    false,
  );

  // Once the newly discovered patch root stabilizes, ensureWasmKeys succeeds
  // and hits on the subsequent run.
  let stablePatchCalls = 0;
  const stablePatchCompute = async () => {
    stablePatchCalls++;
    return {
      keys: {
        "capture-web": `${"c".repeat(64)}\n`,
        wasm: `${"d".repeat(64)}\n`,
      },
      localRoots: [join(root, "crates/cubby-capture"), externalPatch],
      rustcBinary: realRustc,
    };
  };
  const coldStable = await ensureWasmKeys(
    root,
    ordinaryEnv,
    stablePatchCompute,
  );
  assert.equal(coldStable.cached, false);
  assert.equal(stablePatchCalls, 2);
  assert.equal(
    (await ensureWasmKeys(root, ordinaryEnv, stablePatchCompute)).cached,
    true,
  );
  assert.equal(stablePatchCalls, 2);
});

test("outer readiness stamps (prepare-web and capture-web) require valid inner prerequisite stamps", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cubby-outer-readiness-"));
  t.onTestFinished(() =>
    rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
  );
  createSyntheticPrepareWebCheckout(root);

  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH };
  const webReadyStamp = join(root, ".cubby-tasks/web-ready.json");
  const captureReadyStamp = join(root, ".cubby-tasks/capture-web-ready.json");
  const fakeRustc = join(root, ".fake-toolchain/bin/rustc");
  const cargoLock = join(root, "Cargo.lock");
  const designMd = join(root, "apps/web/DESIGN.md");
  const captureWasm = join(
    root,
    "packages/wasm/capture-web/cubby_capture_bg.wasm",
  );
  const cookbookWasm = join(
    root,
    "packages/wasm/cookbook/recipebridge_cookbook_bg.wasm",
  );

  // Without inner stamps certified, outer readiness refuses to build a spec
  // (cannot falsely hit AND cannot be certified post-run).
  assert.equal(buildPrepareWebStampSpec(root, env), null);
  assert.equal(buildCaptureWebStampSpec(root, env), null);

  const certifyOuter = () => {
    certifySyntheticInnerStamps(root, env);
    const webSpec = buildPrepareWebStampSpec(root, env);
    const capSpec = buildCaptureWebStampSpec(root, env);
    assert.ok(webSpec);
    assert.ok(capSpec);
    assert.equal(writeArtifactStamp(webReadyStamp, webSpec, env), true);
    assert.equal(writeArtifactStamp(captureReadyStamp, capSpec, env), true);
  };
  const webHit = () => {
    const spec = buildPrepareWebStampSpec(root, env);
    return spec !== null && verifyArtifactStamp(webReadyStamp, spec, env);
  };
  const capHit = () => {
    const spec = buildCaptureWebStampSpec(root, env);
    return spec !== null && verifyArtifactStamp(captureReadyStamp, spec, env);
  };

  certifyOuter();
  assert.equal(webHit(), true);
  assert.equal(capHit(), true);

  // 1. Removing the active compiler binary invalidates both outer stamps.
  rmSync(fakeRustc);
  assert.equal(webHit(), false);
  assert.equal(capHit(), false);
  writeFileSync(fakeRustc, "#!/bin/sh\necho 1.85.0\n");
  chmodSync(fakeRustc, 0o755);

  // 2. Removing Cargo.lock invalidates both outer stamps.
  certifyOuter();
  rmSync(cargoLock);
  assert.equal(webHit(), false);
  assert.equal(capHit(), false);
  writeFileSync(cargoLock, "version = 4\n");

  // 3. Removing a checked playbook target (apps/web/DESIGN.md) invalidates prepare-web.
  certifyOuter();
  rmSync(designMd);
  assert.equal(webHit(), false);
  writeFileSync(designMd, "# Design\n");

  // 4. Replacing a .wasm binary after validation (even same-length with backdated
  // mtime) invalidates prepare-web (and capture-web for cubby_capture_bg.wasm).
  const validWasmA = Buffer.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x00, 0x02, 0x01, 0x61,
  ]);
  const validWasmB = Buffer.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x00, 0x02, 0x01, 0x62,
  ]);
  writeFileSync(cookbookWasm, validWasmA);
  utimesSync(cookbookWasm, 1_700_000_000, 1_700_000_000);
  writeFileSync(captureWasm, validWasmA);
  utimesSync(captureWasm, 1_700_000_000, 1_700_000_000);
  certifyOuter();
  assert.equal(webHit(), true);
  assert.equal(capHit(), true);

  writeFileSync(cookbookWasm, validWasmB);
  utimesSync(cookbookWasm, 1_700_000_000, 1_700_000_000);
  assert.equal(webHit(), false);

  certifyOuter();
  writeFileSync(captureWasm, validWasmB);
  utimesSync(captureWasm, 1_700_000_000, 1_700_000_000);
  assert.equal(webHit(), false);
  assert.equal(capHit(), false);

  // 5. Missing any single inner stamp prevents certifying the outer stamp.
  certifyOuter();
  rmSync(join(root, PUBLISH_STAMP_REL));
  assert.equal(buildPrepareWebStampSpec(root, env), null);
  certifyOuter();
  rmSync(join(root, ".cubby-tasks/wasm-validated-stamp.json"));
  assert.equal(buildPrepareWebStampSpec(root, env), null);
  certifyOuter();
  rmSync(join(root, ".cubby-tasks/wasm-keys-stamp.json"));
  assert.equal(buildPrepareWebStampSpec(root, env), null);
  assert.equal(buildCaptureWebStampSpec(root, env), null);
});

test("ensureWasmValidated stamps the exact validated bytes instead of re-reading mutated disk files (TOCTOU)", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "cubby-wasm-toctou-"));
  t.onTestFinished(() =>
    rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
  );
  createSyntheticPrepareWebCheckout(root);
  const write = (abs: string, content: string) => {
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  };
  write(join(root, "tools/ensure.ts"), "// ensure\n");
  write(join(root, "tools/wasm.ts"), "// wasm\n");
  write(join(root, "tools/lib/artifact-stamp.ts"), "// stamp\n");

  const wasmModules = WASM_MODULE_FILES.map((file) =>
    join(root, file.slice(ROOT.length + 1)),
  );
  const targetModule = wasmModules[0]!;
  for (const file of wasmModules) write(file, "wasm-v1");

  let validateCalls = 0;
  const first = await ensureWasmValidated(root, {}, async () => {
    validateCalls++;
    const validatedDigest = hashWasmBuffers(
      wasmModules.map((file) => [file, readFileSync(file)] as const),
    );
    // Simulate a concurrent writer mutating a .wasm file after validation
    // succeeded but before the stamp is persisted.
    writeFileSync(targetModule, "wasm-v2-unvalidated");
    return validatedDigest;
  });
  assert.equal(first.cached, false);
  assert.equal(validateCalls, 1);

  // The stamp must record the validated v1 digest, so the next run sees the
  // unvalidated v2 file on disk, misses, and re-validates.
  const second = await ensureWasmValidated(root, {}, async () => {
    validateCalls++;
    return hashWasmBuffers(
      wasmModules.map((file) => [file, readFileSync(file)] as const),
    );
  });
  assert.equal(second.cached, false);
  assert.equal(validateCalls, 2);

  // Once disk bytes match the validated digest, run 3 hits cleanly.
  const third = await ensureWasmValidated(root, {}, async () => {
    validateCalls++;
    return "should-not-run";
  });
  assert.equal(third.cached, true);
  assert.equal(validateCalls, 2);
});

test("publishContracts hits stamp on leaf UI edits and invalidates/repairs on snapshot, skill, missing, edited, extra, or CUBBY_FRESH changes", async (t) => {
  const { PLAYBOOK_SKILLS } =
    await import("../apps/web/generator/playbook-skills.ts");
  const root = mkdtempSync(join(tmpdir(), "cubby-publish-stamp-"));
  t.onTestFinished(() =>
    rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
  );
  const write = (rel: string, content: string) => {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  };
  // Required generator files tracked by the stamp.
  for (const rel of [
    "apps/web/generator/publish.ts",
    "apps/web/generator/artifacts.ts",
    "apps/web/generator/agent-prompts.ts",
    "apps/web/generator/playbooks.ts",
    "apps/web/generator/playbook-skills.ts",
    "tools/lib/artifact-stamp.ts",
  ]) {
    write(rel, "// stub\n");
  }
  // Prompt and playbook inputs.
  write(
    ".agents/skills/purchase-import/references/extraction.md",
    "# Extraction\n\n## Discounts and tender\nKeep discounts exact.\n\n## Next\nDone.\n",
  );
  write(
    ".agents/skills/purchase-import/references/extraction-output.md",
    "# Output\n",
  );
  write(
    ".agents/skills/purchase-import/references/receipt-extraction.md",
    "Follow [discounts and tender](extraction.md#discounts-and-tender).\n",
  );
  write("README.md", "# Cubby README v1\n\nSee [web](apps/web) for the app.\n");
  for (const skill of PLAYBOOK_SKILLS) {
    const linked =
      skill === "garden-plan-import"
        ? "\nSee [Repo README](../../../README.md) for context.\n"
        : "";
    write(
      `.agents/skills/${skill}/SKILL.md`,
      `---\nname: ${skill}\ndescription: Synthetic ${skill}\n---\n# ${skill}\n${linked}`,
    );
  }
  write("docs/guide/index.md", "# Guide\n");
  write("apps/web/src/routes/_authenticated/index.tsx", "export {};\n");
  const artifactRel = "apps/web/src/entity/generated/sample.gen.ts";
  const artifactBody = `${generatedHeader}export const sample = 1;\n`;
  const routeTreeRel = "apps/web/src/routeTree.gen.ts";
  const routeTreeBody = `${generatedHeader}export const routeTree = {};\n`;
  write(
    ".cubby-tasks/contracts.json",
    JSON.stringify([
      { relativePath: artifactRel, source: artifactBody },
      { relativePath: routeTreeRel, source: routeTreeBody },
    ]),
  );

  // Missing manifest fails closed.
  assert.equal(buildContractsPublishStampSpec(root), null);

  // 1. Cold publish writes artifacts and stamp.
  const first = await publishContracts(root, {});
  assert.equal(first.cached, false);
  assert.ok(first.changed.includes(artifactRel));
  assert.ok(buildContractsPublishStampSpec(root));

  // 2. Immediate repeat is a stamp hit.
  const second = await publishContracts(root, {});
  assert.equal(second.cached, true);
  assert.deepEqual(second.changed, []);

  // 3. Unrelated leaf UI edit and vp-style snapshot restore with identical bytes stay stamp hits.
  write("apps/web/src/domains/purchase/ui/slots.tsx", "// leaf edit\n");
  utimesSync(
    join(root, ".cubby-tasks/contracts.json"),
    1_700_000_555,
    1_700_000_555,
  );
  const afterLeaf = await publishContracts(root, {});
  assert.equal(afterLeaf.cached, true);

  // 4. CUBBY_FRESH forces republish.
  const fresh = await publishContracts(root, { CUBBY_FRESH: "1" });
  assert.equal(fresh.cached, false);

  // 5. Deleting a published file misses and repairs it.
  rmSync(join(root, artifactRel));
  const afterDelete = await publishContracts(root, {});
  assert.equal(afterDelete.cached, false);
  assert.deepEqual(afterDelete.changed, [artifactRel]);

  // 6. Editing a published file in place (even backdated) misses and repairs it.
  const artifactAbs = join(root, artifactRel);
  utimesSync(artifactAbs, 1_700_000_000, 1_700_000_000);
  await publishContracts(root, { CUBBY_FRESH: "1" });
  writeFileSync(artifactAbs, `${generatedHeader}export const sample = 2;\n`);
  utimesSync(artifactAbs, 1_700_000_000, 1_700_000_000);
  const afterTamper = await publishContracts(root, {});
  assert.equal(afterTamper.cached, false);
  assert.deepEqual(afterTamper.changed, [artifactRel]);

  // 7. Extraneous stale generated file in output dir misses and is removed.
  const staleRel = "apps/web/src/entity/generated/retired.gen.ts";
  write(staleRel, `${generatedHeader}export const retired = 1;\n`);
  const afterStale = await publishContracts(root, {});
  assert.equal(afterStale.cached, false);
  assert.deepEqual(afterStale.removed, [staleRel]);

  // 8. Snapshot change invalidates and updates the output.
  const updatedBody = `${generatedHeader}export const sample = 3;\n`;
  write(
    ".cubby-tasks/contracts.json",
    JSON.stringify([{ relativePath: artifactRel, source: updatedBody }]),
  );
  const afterSnapshot = await publishContracts(root, {});
  assert.equal(afterSnapshot.cached, false);
  assert.deepEqual(afterSnapshot.changed, [artifactRel]);

  // 9. Skill reference change invalidates and updates prompt artifact.
  write(
    ".agents/skills/purchase-import/references/extraction-output.md",
    "# Output v2\n",
  );
  const afterSkill = await publishContracts(root, {});
  assert.equal(afterSkill.cached, false);
  assert.ok(
    afterSkill.changed.includes(
      "apps/web/src/server/ai/policy/prompts/purchase-import-prompt-text.gen.ts",
    ),
  );

  // 10. Mutating a linked Markdown file outside .agents/skills (README.md)
  // invalidates the stamp and updates playbooks.gen.ts.
  const manifestData = JSON.parse(
    readFileSync(
      join(root, ".cubby-tasks/contracts-published-manifest.json"),
      "utf8",
    ),
  ) as { playbookInputFiles: string[] };
  assert.ok(manifestData.playbookInputFiles.includes("README.md"));
  assert.equal((await publishContracts(root, {})).cached, true);
  write("README.md", "# Cubby README v2\n");
  const afterReadme = await publishContracts(root, {});
  assert.equal(afterReadme.cached, false);
  assert.ok(
    afterReadme.changed.includes(
      "apps/web/src/server/generated/playbooks.gen.ts",
    ),
  );

  // 11. Stray generated files in retired nested schema/Apple directories
  // (including under dist/ and target/ subdirs) matched by EXTRA_ARTIFACT_GLOBS
  // invalidate the stamp and get pruned via shared discovery, while dot
  // directories (like `.backup/`) stay excluded to match glob `dot: false`.
  const retiredSchemaRel = "packages/schemas/src/generated/retired/old.gen.ts";
  const retiredDistRel = "packages/schemas/src/generated/dist/old.gen.ts";
  const retiredTargetRel = "apps/web/src/entity/generated/target/old.gen.ts";
  const retiredAppleRel = "apps/apple/Generated/Retired/Old.swift";
  const hiddenBackupRel = "packages/schemas/src/.backup/old.gen.ts";
  write(retiredSchemaRel, `${generatedHeader}export const old = 1;\n`);
  write(retiredDistRel, `${generatedHeader}export const oldDist = 1;\n`);
  write(retiredTargetRel, `${generatedHeader}export const oldTarget = 1;\n`);
  write(retiredAppleRel, `${generatedHeader}public enum Old {}\n`);
  write(hiddenBackupRel, `${generatedHeader}export const keepHidden = 1;\n`);
  const discoveredTargets = discoverExtraArtifactTargets(root);
  assert.equal(discoveredTargets.includes(hiddenBackupRel), false);
  assert.deepEqual(
    discoveredTargets,
    [
      ...new Set(
        globSync([...EXTRA_ARTIFACT_GLOBS], { cwd: root }).map((rel) =>
          rel.replaceAll("\\", "/"),
        ),
      ),
    ].sort(),
  );
  const afterRetired = await publishContracts(root, {});
  assert.equal(afterRetired.cached, false);
  assert.ok(afterRetired.removed.includes(retiredSchemaRel));
  assert.ok(afterRetired.removed.includes(retiredDistRel));
  assert.ok(afterRetired.removed.includes(retiredTargetRel));
  assert.ok(afterRetired.removed.includes(retiredAppleRel));
  assert.equal(afterRetired.removed.includes(hiddenBackupRel), false);
  assert.equal(existsSync(join(root, retiredSchemaRel)), false);
  assert.equal(existsSync(join(root, retiredDistRel)), false);
  assert.equal(existsSync(join(root, retiredTargetRel)), false);
  assert.equal(existsSync(join(root, retiredAppleRel)), false);
  assert.equal(existsSync(join(root, hiddenBackupRel)), true);

  // 12. TOCTOU on contracts.json: mid-publish snapshot mutation leaves stamp
  // uncertified so the next publish misses and publishes the newer snapshot.
  const snapshotA = JSON.stringify([
    {
      relativePath: artifactRel,
      source: `${generatedHeader}export const sample = 4;\n`,
    },
  ]);
  const snapshotB = JSON.stringify([
    {
      relativePath: artifactRel,
      source: `${generatedHeader}export const sample = 5;\n`,
    },
  ]);
  write(".cubby-tasks/contracts.json", snapshotA);
  const toctouRun = await publishContracts(
    root,
    {},
    {
      onAfterReadSnapshot: () => {
        write(".cubby-tasks/contracts.json", snapshotB);
      },
    },
  );
  assert.equal(toctouRun.cached, false);
  assert.equal(
    toctouRun.snapshotSha256,
    createHash("sha256").update(snapshotA).digest("hex"),
  );
  assert.equal(
    existsSync(join(root, PUBLISH_STAMP_REL)),
    false,
    "Mid-flight contracts.json edit must leave contracts stamp uncertified",
  );
  assert.equal(
    readFileSync(join(root, artifactRel), "utf8"),
    `${generatedHeader}export const sample = 4;\n`,
  );
  const nextRun = await publishContracts(root, {});
  assert.equal(nextRun.cached, false);
  assert.equal(
    readFileSync(join(root, artifactRel), "utf8"),
    `${generatedHeader}export const sample = 5;\n`,
  );

  // 13. TOCTOU on linked README.md: mutating README.md mid-flight during
  // publishContracts leaves the stamp uncertified so the next call misses and
  // updates playbooks.gen.ts with the newer README content.
  write("README.md", "# Cubby README v3\n");
  const midFlightReadmeRun = await publishContracts(
    root,
    {},
    {
      onAfterReadSnapshot: () => {
        write("README.md", "# Cubby README v4\n");
      },
    },
  );
  assert.equal(midFlightReadmeRun.cached, false);
  assert.equal(
    existsSync(join(root, PUBLISH_STAMP_REL)),
    false,
    "Mid-flight README.md edit must leave contracts stamp uncertified",
  );
  const afterMidFlightReadme = await publishContracts(root, {});
  assert.equal(afterMidFlightReadme.cached, false);
  assert.ok(
    afterMidFlightReadme.changed.includes(
      "apps/web/src/server/generated/playbooks.gen.ts",
    ),
  );
  assert.ok(
    readFileSync(
      join(root, "apps/web/src/server/generated/playbooks.gen.ts"),
      "utf8",
    ).includes("Cubby README v4"),
  );
  assert.equal((await publishContracts(root, {})).cached, true);
  assert.ok(existsSync(join(root, PUBLISH_MANIFEST_REL)));

  // 14. Race between input verification and writeArtifactStamp: mutating
  // README.md right before writeArtifactStamp still writes the consumed v4
  // digest into the stamp, guaranteeing the next publishContracts call misses
  // and updates playbooks.gen.ts to v5.
  write("README.md", "# Cubby README v4b\n");
  const stampWriteRaceRun = await publishContracts(
    root,
    {},
    {
      onBeforeWriteStamp: () => {
        write("README.md", "# Cubby README v5\n");
      },
    },
  );
  assert.equal(stampWriteRaceRun.cached, false);
  assert.equal(existsSync(join(root, PUBLISH_STAMP_REL)), true);
  const afterStampWriteRace = await publishContracts(root, {});
  assert.equal(
    afterStampWriteRace.cached,
    false,
    "Stamp written with pre-computed input digests must miss after post-verify mutation",
  );
  assert.ok(
    readFileSync(
      join(root, "apps/web/src/server/generated/playbooks.gen.ts"),
      "utf8",
    ).includes("Cubby README v5"),
  );
  assert.equal((await publishContracts(root, {})).cached, true);

  // 15. Output tamper right before writeArtifactStamp: replacing
  // playbooks.gen.ts with wrong content via onBeforeWriteStamp must NOT stamp
  // the tampered output as valid — the next call must miss and restore the
  // canonical playbooks.gen.ts.
  const playbooksRel = "apps/web/src/server/generated/playbooks.gen.ts";
  const canonicalPlaybooks = readFileSync(join(root, playbooksRel), "utf8");
  rmSync(join(root, PUBLISH_STAMP_REL), { force: true });
  const outputRaceRun = await publishContracts(
    root,
    {},
    {
      onBeforeWriteStamp: () => {
        write(
          playbooksRel,
          `${generatedHeader}export const TAMPERED = true;\n`,
        );
      },
    },
  );
  assert.equal(outputRaceRun.cached, false);
  assert.ok(
    readFileSync(join(root, playbooksRel), "utf8").includes("TAMPERED"),
  );
  const afterOutputRace = await publishContracts(root, {});
  assert.equal(
    afterOutputRace.cached,
    false,
    "Tampered playbooks.gen.ts before writeArtifactStamp must miss on next call",
  );
  assert.equal(
    readFileSync(join(root, playbooksRel), "utf8"),
    canonicalPlaybooks,
  );
  assert.equal((await publishContracts(root, {})).cached, true);
});
