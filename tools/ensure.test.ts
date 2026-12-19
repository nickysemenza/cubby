import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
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
import { buildPrepareWebStampSpec, normalizeEnsureEnv } from "./ensure.ts";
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
  t.onTestFinished(() =>
    rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
  );
  assert.equal(buildPrepareWebStampSpec(root), null);
  mkdirSync(join(root, ".cubby-tasks"), { recursive: true });
  writeFileSync(join(root, ".cubby-tasks/wasm-roots.json"), "{bad");
  assert.equal(buildPrepareWebStampSpec(root), null);
  writeFileSync(
    join(root, ".cubby-tasks/wasm-roots.json"),
    JSON.stringify([join(root, "crates/cubby-capture"), "/tmp/external-crate"]),
  );
  const spec = buildPrepareWebStampSpec(root);
  assert.ok(spec);
  assert.ok(spec.trees.some((tree) => tree.root === "/tmp/external-crate"));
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
  write("crates/cubby-capture/src/lib.rs", "pub fn capture() {}\n");
  write(".agents/skills/purchase-import/SKILL.md", "# Purchase import\n");
  for (const [dir, file] of [
    ["capture-web", "cubby_capture_bg.wasm"],
    ["capture", "cubby_capture_bg.wasm"],
    ["recipebridge", "recipebridge_bg.wasm"],
    ["media", "cubby_media_bg.wasm"],
    ["html", "cubby_html_bg.wasm"],
    ["cookbook", "recipebridge_cookbook_bg.wasm"],
  ]) {
    write(`packages/wasm/${dir}/${file}`, "wasm-bytes");
  }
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
    const spec = buildPrepareWebStampSpec(root, env);
    assert.ok(spec);
    assert.equal(writeArtifactStamp(stampPath, spec, env), true);
  };
  const isHit = () => {
    const spec = buildPrepareWebStampSpec(root, env);
    assert.ok(spec);
    return verifyArtifactStamp(stampPath, spec, env);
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
