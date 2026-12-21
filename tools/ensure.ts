#!/usr/bin/env node
// One artifact entrypoint for scripts and configs. The task graph
// (root vite.config.ts) owns cached generation, builds and restoration; a
// command running inside a task skips this, because the graph already ran the
// task's prerequisites.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  PUBLISH_MANIFEST_REL,
  PUBLISH_STAMP_REL,
  buildContractsPublishStampSpec,
} from "../apps/web/generator/publish.ts";
import {
  type ArtifactStampSpec,
  computeArtifactStampDigest,
  readVerifiedArtifactStampDigest,
  verifyArtifactStamp,
  writeArtifactStamp,
} from "./lib/artifact-stamp.ts";
import { spawnToExit } from "./lib/run.ts";
import { ROOT } from "./rust-fingerprint.ts";
import {
  CAPTURE_WEB_MODULE_FILE,
  WASM_MODULE_FILES,
  type WasmArtifactKeys,
  hashWasmBuffers,
} from "./wasm.ts";

const usage =
  "Usage: ensure.ts web | generate [--force] | wasm [--keys|--build|--validate] | capture-web [--build] | apple-ffi [--build|--bindgen-fingerprint] | safari-extension";

const TASKS_DIR = join(ROOT, ".cubby-tasks");
const WEB_READY_STAMP = join(TASKS_DIR, "web-ready.json");
const CAPTURE_WEB_READY_STAMP = join(TASKS_DIR, "capture-web-ready.json");

const NOISE_DIRS = new Set([
  "node_modules",
  ".git",
  "target",
  ".cloudflare",
  ".wrangler",
  ".tanstack",
  ".vinxi",
  "dist",
  "dist-ssr",
  "coverage",
  "test-results",
  "playwright-report",
  "blob-report",
  ".e2e",
  ".bundle-cache",
  ".vitest",
  "artifacts",
  ".impeccable",
  ".claude",
  ".DS_Store",
]);

const CARGO_PRUNE_DIRS = new Set([
  "target",
  ".git",
  "node_modules",
  ".claude",
  ".DS_Store",
]);

const CARGO_PRUNE_FILES = new Set(["Cargo.lock", ".DS_Store"]);

const RUST_ENV_PATTERNS = [/^(?:CARGO_|RUST|WASM_|CC$|CFLAGS$|AR$)/u];
const RUST_ENV_EXCLUDE = new Set(["RUST_LOG", "CARGO_TARGET_DIR"]);
const WASM_EXECUTABLES = ["rustc", "wasm-pack", "wasm-opt", "cargo"] as const;

const isNoiseDir = (name: string) =>
  NOISE_DIRS.has(name) || name.startsWith(".lint-fixture-");

// Subdirectories inside `apps/web/src/domains/*` and `apps/web/src/server/generic/*`
// that never hold operation contracts (`*.contract.ts`) or operation handler
// tables (`operations.server.ts`, `operations/*.server.ts`).
const DOMAIN_NON_GENERATOR_DIRS = new Set([
  "ui",
  "repo",
  "service",
  "policy",
  "components",
  "hooks",
  "queries",
  "pages",
  "charts",
  "sections",
  "testing",
  "tests",
  "test",
  "fixtures",
  "__fixtures__",
]);

const isNonGeneratorDomainDir = (name: string) =>
  isNoiseDir(name) || DOMAIN_NON_GENERATOR_DIRS.has(name);

const isNonSourceTestFile = (name: string) =>
  name === ".DS_Store" ||
  name.startsWith(".lint-fixture-") ||
  /\.(?:test|spec|stories|fixtures|live-eval)\.[^.]+$/u.test(name);

const isNonContractOrHandlerFile = (name: string) =>
  isNonSourceTestFile(name) ||
  (!name.endsWith(".contract.ts") && !name.endsWith(".server.ts"));

const isNonServerHandlerFile = (name: string) =>
  isNonSourceTestFile(name) || !name.endsWith(".server.ts");

const PNPM_NODE_OPTIONS_HOOK =
  /--import=data:text\/javascript,\S*isEntryPointUnknownToEsm\S*/gu;

export function normalizeEnsureEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  // Always return a snapshot copy so downstream env adjustments never perturb
  // a caller's pre- and post-execution stamp digests.
  const next = { ...env };
  const raw = next.NODE_OPTIONS;
  if (!raw || !raw.includes("isEntryPointUnknownToEsm")) return next;
  const cleaned = raw.replace(PNPM_NODE_OPTIONS_HOOK, "").trim();
  if (cleaned) next.NODE_OPTIONS = cleaned;
  else delete next.NODE_OPTIONS;
  return next;
}

function rustToolchainFiles(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const rustupHome = env.RUSTUP_HOME ?? join(homedir(), ".rustup");
  const files: string[] = [join(rustupHome, "settings.toml")];
  for (let current = root; ; current = dirname(current)) {
    files.push(
      join(current, "rust-toolchain"),
      join(current, "rust-toolchain.toml"),
    );
    if (dirname(current) === current) break;
  }
  return files;
}

function readWasmToolchainMeta(
  toolchainFile: string,
): { readonly rustcBinary: string | null } | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(toolchainFile, "utf8"));
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("rustcBinary" in parsed)
    ) {
      return null;
    }
    const { rustcBinary } = parsed as Record<string, unknown>;
    if (rustcBinary !== null && typeof rustcBinary !== "string") return null;
    return { rustcBinary };
  } catch {
    return null;
  }
}

function cargoConfigFiles(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const directories = new Set<string>([
    env.CARGO_HOME ?? join(homedir(), ".cargo"),
  ]);
  for (let current = root; ; current = dirname(current)) {
    directories.add(join(current, ".cargo"));
    if (dirname(current) === current) break;
  }
  const files: string[] = [];
  for (const directory of [...directories].sort()) {
    files.push(join(directory, "config"), join(directory, "config.toml"));
  }
  return files;
}

function extractExternalCargoRoots(
  localRoots: readonly string[],
  root: string,
): string[] {
  const cratesPrefix = `${resolve(root, "crates")}/`;
  const cratesRoot = resolve(root, "crates");
  return localRoots
    .map((entry) => resolve(entry))
    .filter((entry) => entry !== cratesRoot && !entry.startsWith(cratesPrefix))
    .sort();
}

function readExternalCargoRoots(
  rootsFile: string,
  root: string,
): string[] | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(rootsFile, "utf8"));
    if (
      !Array.isArray(parsed) ||
      !parsed.every((entry) => typeof entry === "string")
    ) {
      return null;
    }
    return extractExternalCargoRoots(parsed, root);
  } catch {
    return null;
  }
}

function cargoTrees(root: string, externalRoots: readonly string[]) {
  const roots = [join(root, "crates"), ...externalRoots];
  return roots.map((treeRoot) => ({
    root: treeRoot,
    skipDirs: CARGO_PRUNE_DIRS,
    skipFile: (name: string) => CARGO_PRUNE_FILES.has(name),
  }));
}

function verifyInnerPrerequisiteStamp(
  stampPath: string,
  spec: ArtifactStampSpec | null,
  env: NodeJS.ProcessEnv,
): string | null {
  if (!spec) return null;
  return readVerifiedArtifactStampDigest(stampPath, spec, env, {
    ignoreFresh: true,
  });
}

export function buildPrepareWebStampSpec(
  root = ROOT,
  env: NodeJS.ProcessEnv = process.env,
): ArtifactStampSpec | null {
  const tasksDir = join(root, ".cubby-tasks");
  const rootsFile = join(tasksDir, "wasm-roots.json");
  const externalRoots = readExternalCargoRoots(rootsFile, root);
  if (externalRoots === null) return null;

  // Outer readiness may only hit (or be certified post-run) when every inner
  // prerequisite stamp is currently valid on disk.
  const wasmKeysStamp = join(tasksDir, "wasm-keys-stamp.json");
  const wasmValidatedStamp = join(tasksDir, "wasm-validated-stamp.json");
  const contractsStamp = join(root, PUBLISH_STAMP_REL);
  const wasmKeysDigest = verifyInnerPrerequisiteStamp(
    wasmKeysStamp,
    buildWasmKeysStampSpec(root, env),
    env,
  );
  const wasmValidatedDigest = verifyInnerPrerequisiteStamp(
    wasmValidatedStamp,
    buildWasmValidatedStampSpec(root),
    env,
  );
  const contractsPublishedDigest = verifyInnerPrerequisiteStamp(
    contractsStamp,
    buildContractsPublishStampSpec(root),
    env,
  );
  if (!wasmKeysDigest || !wasmValidatedDigest || !contractsPublishedDigest) {
    return null;
  }

  const wasmModules =
    root === ROOT
      ? WASM_MODULE_FILES
      : WASM_MODULE_FILES.map((file) =>
          join(root, file.slice(ROOT.length + 1)),
        );
  return {
    scope: "prepare-web",
    repoRoot: root,
    meta: {
      wasmKeysDigest,
      wasmValidatedDigest,
      contractsPublishedDigest,
    },
    envNames: [
      "CI",
      "ImageVersion",
      "TZ",
      "LANG",
      "LC_ALL",
      "NODE_OPTIONS",
      "CARGO_HOME",
      "RUSTUP_HOME",
      "RUSTUP_TOOLCHAIN",
    ],
    envPatterns: RUST_ENV_PATTERNS,
    envExclude: RUST_ENV_EXCLUDE,
    executables: WASM_EXECUTABLES,
    optionalFiles: [
      join(root, ".nvmrc"),
      join(root, "README.md"),
      ...rustToolchainFiles(root, env),
      ...cargoConfigFiles(root, env),
      // Non-src generator inputs traced from apps/web/generator/main.ts and publish.ts.
      join(root, "apps/web/cloudflare.config.ts"),
      join(root, "apps/web/worker-identity.json"),
      join(root, "apps/web/tooling/web-paths.ts"),
      join(root, "apps/web/tooling/workerd/cloudflare-public-config.ts"),
      join(root, "apps/web/tooling/workerd/source-identity.ts"),
      join(root, "apps/web/tooling/dev/config.ts"),
      join(root, "apps/web/tooling/dev-services/dev-profile.ts"),
      join(root, "packages/design-tokens/tokens.json"),
      // Individual apps/web/src modules imported or matched directly by the generator.
      join(root, "apps/web/src/lib/http/route-handler.ts"),
      join(root, "apps/web/src/lib/operation-wire.ts"),
      join(root, "apps/web/src/lib/public-manual-pickup.ts"),
      join(root, "apps/web/src/server/entity-kernel/contracts.ts"),
      join(root, "apps/web/src/ui/forms/select-options.ts"),
      join(root, "apps/web/src/ui/domain/option-glyphs.gen.ts"),
      join(root, "apps/web/src/server/ai/chatgpt/chatgpt.server.ts"),
      join(root, "apps/web/src/server/http/oauth/oauth.server.ts"),
      join(root, "apps/web/src/server/mcp/mcp.server.ts"),
      join(root, "apps/web/src/server/mcp/playbooks.server.ts"),
    ],
    requiredFiles: [
      join(root, "package.json"),
      join(root, "pnpm-lock.yaml"),
      join(root, "vite.config.ts"),
      join(root, "tools/vite/tasks.ts"),
      join(root, "Cargo.toml"),
      join(root, "apps/web/package.json"),
      join(root, "apps/web/tsconfig.json"),
      join(root, "packages/schemas/package.json"),
      join(tasksDir, "contracts.json"),
      join(tasksDir, "capture-web.key"),
      join(tasksDir, "wasm.key"),
      rootsFile,
      join(tasksDir, "wasm-toolchain.json"),
      wasmKeysStamp,
      wasmValidatedStamp,
      contractsStamp,
      join(root, PUBLISH_MANIFEST_REL),
      join(root, "apps/web/src/routeTree.gen.ts"),
      join(
        root,
        "apps/web/src/server/ai/policy/prompts/purchase-import-prompt-text.gen.ts",
      ),
      join(root, "apps/web/src/server/generated/playbooks.gen.ts"),
      ...wasmModules,
    ],
    trees: [
      {
        root: join(root, "apps/web/generator"),
        skipDir: isNoiseDir,
        skipFile: isNonSourceTestFile,
      },
      // Narrowed apps/web/src inputs and generated outputs read/written by
      // generator/main.ts, generator/publish.ts, and TanStack Router codegen.
      // Leaf UI, repo, service, and policy modules stay out so leaf edits
      // keep a prepare-web cache hit.
      {
        root: join(root, "apps/web/src/contracts"),
        skipDir: isNoiseDir,
        skipFile: isNonSourceTestFile,
      },
      {
        root: join(root, "apps/web/src/domains"),
        skipDir: isNonGeneratorDomainDir,
        skipFile: isNonContractOrHandlerFile,
      },
      {
        root: join(root, "apps/web/src/entity/model"),
        skipDir: isNoiseDir,
        skipFile: isNonSourceTestFile,
      },
      {
        root: join(root, "apps/web/src/entity/generated"),
        skipDir: isNoiseDir,
        skipFile: isNonSourceTestFile,
      },
      {
        root: join(
          root,
          "apps/web/src/integrations/tanstack-query/operation-overrides",
        ),
        skipDir: isNoiseDir,
        skipFile: isNonSourceTestFile,
      },
      {
        root: join(root, "apps/web/src/integrations/tanstack-query/generated"),
        skipDir: isNoiseDir,
        skipFile: isNonSourceTestFile,
      },
      {
        root: join(root, "apps/web/src/lib/generated"),
        skipDir: isNoiseDir,
        skipFile: isNonSourceTestFile,
      },
      {
        root: join(root, "apps/web/src/routes"),
        skipDir: isNoiseDir,
        skipFile: isNonSourceTestFile,
      },
      {
        root: join(root, "apps/web/src/server/db"),
        skipDir: isNoiseDir,
        skipFile: isNonSourceTestFile,
      },
      {
        root: join(root, "apps/web/src/server/entity-reads"),
        skipDir: isNoiseDir,
        skipFile: isNonSourceTestFile,
      },
      {
        root: join(root, "apps/web/src/server/generated"),
        skipDir: isNoiseDir,
        skipFile: isNonSourceTestFile,
      },
      {
        root: join(root, "apps/web/src/server/generic"),
        skipDir: isNonGeneratorDomainDir,
        skipFile: isNonServerHandlerFile,
      },
      {
        root: join(root, "apps/web/src/server/ai/operations"),
        skipDir: isNoiseDir,
        skipFile: isNonSourceTestFile,
      },
      {
        root: join(root, "apps/web/src/server/http/routes"),
        skipDir: isNoiseDir,
        skipFile: isNonSourceTestFile,
      },
      {
        root: join(root, "apps/web/src/server/operation-runtime"),
        skipDir: isNoiseDir,
        skipFile: isNonSourceTestFile,
      },
      {
        root: join(root, "apps/web/src/ui/icons"),
        skipDir: isNoiseDir,
        skipFile: isNonSourceTestFile,
      },
      {
        root: join(root, "packages/schemas/src"),
        skipDir: isNoiseDir,
        skipFile: isNonSourceTestFile,
      },
      {
        root: join(root, "packages/wasm"),
        skipDir: isNoiseDir,
        skipFile: (name) => name === ".DS_Store",
      },
      {
        root: join(root, "tools"),
        skipDir: (name) => isNoiseDir(name) || name === "oxlint",
        skipFile: isNonSourceTestFile,
      },
      {
        root: join(root, ".agents/skills"),
        skipDir: isNoiseDir,
        skipFile: (name) => name === ".DS_Store",
      },
      {
        root: join(root, "docs/guide"),
        skipDir: isNoiseDir,
        skipFile: (name) => name === ".DS_Store",
      },
      {
        root: join(root, "apps/apple/CubbyKit/Sources"),
        skipDir: isNoiseDir,
        skipFile: (name) => name === ".DS_Store",
      },
      {
        root: join(root, "apps/apple/Generated"),
        skipDir: isNoiseDir,
        skipFile: (name) => name === ".DS_Store",
      },
      ...cargoTrees(root, externalRoots),
    ],
  };
}

function buildWasmKeysInputSpec(
  root: string,
  env: NodeJS.ProcessEnv,
  externalRoots: readonly string[],
  rustcBinary: string | null,
): ArtifactStampSpec {
  return {
    scope: "wasm-keys-inputs",
    repoRoot: root,
    envNames: ["CI", "CARGO_HOME", "RUSTUP_HOME", "RUSTUP_TOOLCHAIN"],
    envPatterns: RUST_ENV_PATTERNS,
    envExclude: RUST_ENV_EXCLUDE,
    executables: WASM_EXECUTABLES,
    optionalFiles: [
      join(root, "Cargo.lock"),
      ...rustToolchainFiles(root, env),
      ...cargoConfigFiles(root, env),
    ],
    requiredFiles: [
      join(root, "Cargo.toml"),
      join(root, "tools/ensure.ts"),
      join(root, "tools/wasm.ts"),
      join(root, "tools/rust-fingerprint.ts"),
      join(root, "tools/lib/tree-digest.ts"),
      join(root, "tools/lib/artifact-stamp.ts"),
      ...(rustcBinary ? [rustcBinary] : []),
    ],
    trees: cargoTrees(root, externalRoots),
  };
}

export function buildWasmKeysStampSpec(
  root = ROOT,
  env: NodeJS.ProcessEnv = process.env,
  precomputed: {
    readonly inputDigest?: string;
    readonly precomputedFileDigests?: Readonly<Record<string, string>>;
  } = {},
): ArtifactStampSpec | null {
  const tasksDir = join(root, ".cubby-tasks");
  const rootsFile = join(tasksDir, "wasm-roots.json");
  const toolchainFile = join(tasksDir, "wasm-toolchain.json");
  let inputDigest = precomputed.inputDigest;
  if (inputDigest === undefined) {
    const externalRoots = readExternalCargoRoots(rootsFile, root);
    if (externalRoots === null) return null;
    const toolchain = readWasmToolchainMeta(toolchainFile);
    if (toolchain === null) return null;
    inputDigest =
      computeArtifactStampDigest(
        buildWasmKeysInputSpec(root, env, externalRoots, toolchain.rustcBinary),
        env,
      ) ?? undefined;
  }
  if (!inputDigest) return null;
  // Outputs are verified by SHA-256 content hash. On writes, `ensureWasmKeys`
  // supplies `precomputedFileDigests` from the exact in-memory bytes it wrote
  // so `writeArtifactStamp` never re-reads inputs or outputs from disk.
  const contentFiles = [
    join(tasksDir, "capture-web.key"),
    join(tasksDir, "wasm.key"),
    rootsFile,
    toolchainFile,
  ].sort();
  return {
    scope: "wasm-keys",
    repoRoot: root,
    meta: { inputDigest },
    contentFiles,
    precomputedFileDigests: precomputed.precomputedFileDigests,
    trees: [],
  };
}

function hashWasmModulesFromDisk(files: readonly string[]): string | null {
  const entries: (readonly [string, Buffer])[] = [];
  for (const file of files) {
    try {
      entries.push([file, readFileSync(file)] as const);
    } catch {
      return null;
    }
  }
  return hashWasmBuffers(entries);
}

export function buildWasmValidatedStampSpec(
  root = ROOT,
  precomputedWasmSha256?: string,
): ArtifactStampSpec | null {
  const tasksDir = join(root, ".cubby-tasks");
  const wasmModules =
    root === ROOT
      ? WASM_MODULE_FILES
      : WASM_MODULE_FILES.map((file) =>
          join(root, file.slice(ROOT.length + 1)),
        );
  // Content-hash the 6 WASM binaries so `vp` cache restores (which rewrite
  // inodes/mtimes with identical bytes) stay hits while any missing, truncated,
  // or mutated binary fails closed. Post-validation callers pass the exact
  // digest of the validated buffers to prevent TOCTOU re-reads.
  const wasmSha256 =
    precomputedWasmSha256 ?? hashWasmModulesFromDisk(wasmModules);
  if (!wasmSha256) return null;
  return {
    scope: "wasm-validated",
    repoRoot: root,
    meta: { wasmSha256 },
    requiredFiles: [
      join(tasksDir, "capture-web.key"),
      join(tasksDir, "wasm.key"),
      join(root, "tools/ensure.ts"),
      join(root, "tools/wasm.ts"),
      join(root, "tools/lib/artifact-stamp.ts"),
    ],
    trees: [],
  };
}

export function buildCaptureWebStampSpec(
  root = ROOT,
  env: NodeJS.ProcessEnv = process.env,
): ArtifactStampSpec | null {
  const tasksDir = join(root, ".cubby-tasks");
  const rootsFile = join(tasksDir, "wasm-roots.json");
  const externalRoots = readExternalCargoRoots(rootsFile, root);
  if (externalRoots === null) return null;

  // Outer readiness requires a currently valid `wasm-keys` inner stamp and a
  // valid capture-web WASM binary whose exact bytes are bound into the stamp.
  const wasmKeysStamp = join(tasksDir, "wasm-keys-stamp.json");
  const wasmKeysDigest = verifyInnerPrerequisiteStamp(
    wasmKeysStamp,
    buildWasmKeysStampSpec(root, env),
    env,
  );
  if (!wasmKeysDigest) return null;

  const captureModule =
    root === ROOT
      ? CAPTURE_WEB_MODULE_FILE
      : join(root, CAPTURE_WEB_MODULE_FILE.slice(ROOT.length + 1));
  let captureModuleBytes: Buffer;
  try {
    captureModuleBytes = readFileSync(captureModule);
  } catch {
    return null;
  }
  if (!WebAssembly.validate(captureModuleBytes)) return null;
  const captureWebWasmSha256 = hashWasmBuffers([
    [captureModule, captureModuleBytes],
  ]);

  return {
    scope: "capture-web",
    repoRoot: root,
    meta: { wasmKeysDigest, captureWebWasmSha256 },
    envNames: ["CI", "CARGO_HOME", "RUSTUP_HOME", "RUSTUP_TOOLCHAIN"],
    envPatterns: RUST_ENV_PATTERNS,
    envExclude: RUST_ENV_EXCLUDE,
    executables: WASM_EXECUTABLES,
    optionalFiles: [
      ...rustToolchainFiles(root, env),
      ...cargoConfigFiles(root, env),
    ],
    requiredFiles: [
      join(root, "vite.config.ts"),
      join(root, "tools/vite/tasks.ts"),
      join(root, "Cargo.toml"),
      join(root, "tools/ensure.ts"),
      join(root, "tools/wasm.ts"),
      join(root, "tools/rust-fingerprint.ts"),
      join(root, "tools/lib/tree-digest.ts"),
      join(root, "tools/lib/artifact-stamp.ts"),
      join(tasksDir, "capture-web.key"),
      rootsFile,
      join(tasksDir, "wasm-toolchain.json"),
      wasmKeysStamp,
      captureModule,
      join(root, "packages/wasm/capture-web/cubby_capture.js"),
    ],
    trees: [
      {
        root: join(root, "packages/wasm/capture-web"),
        skipDir: isNoiseDir,
        skipFile: (name) => name === ".DS_Store",
      },
      ...cargoTrees(root, externalRoots),
    ],
  };
}

function stampConfigForTarget(name: string): {
  stampPath: string;
  buildSpec: (env: NodeJS.ProcessEnv) => ArtifactStampSpec | null;
} | null {
  if (name === "prepare-web") {
    return {
      stampPath: WEB_READY_STAMP,
      buildSpec: (env) => buildPrepareWebStampSpec(ROOT, env),
    };
  }
  if (name === "capture-web") {
    return {
      stampPath: CAPTURE_WEB_READY_STAMP,
      buildSpec: (env) => buildCaptureWebStampSpec(ROOT, env),
    };
  }
  return null;
}

async function runTarget(name: string, force = false) {
  if (process.env.CUBBY_TASK) return false;
  // Two simultaneous Vite Task restores can unpack over the same snapshot
  // or WASM file. Serialize direct callers in this checkout only.
  const { default: lockfile } = await import("proper-lockfile");
  mkdirSync(TASKS_DIR, { recursive: true });
  const release = await lockfile.lock(TASKS_DIR, {
    lockfilePath: join(TASKS_DIR, "prepare.lock"),
    retries: { forever: true, minTimeout: 50, maxTimeout: 500 },
  });
  try {
    const stampConfig = stampConfigForTarget(name);
    const stampEnv = normalizeEnsureEnv(process.env);
    if (stampConfig && !force && !process.env.CUBBY_FRESH) {
      const spec = stampConfig.buildSpec(stampEnv);
      if (spec && verifyArtifactStamp(stampConfig.stampPath, spec, stampEnv)) {
        return true;
      }
    }
    if (name === "contracts") {
      rmSync(WEB_READY_STAMP, { force: true });
    }
    const status = await spawnToExit(
      join(ROOT, "node_modules/.bin/vp"),
      ["run", ...(force ? ["--no-cache"] : []), name],
      { cwd: ROOT, stdio: "inherit", env: stampEnv },
    );
    if (status !== 0) throw new Error(`vp run ${name} exited with ${status}`);
    if (stampConfig) {
      const spec = stampConfig.buildSpec(stampEnv);
      if (spec) writeArtifactStamp(stampConfig.stampPath, spec, stampEnv);
      else rmSync(stampConfig.stampPath, { force: true });
    }
    return true;
  } finally {
    await release();
  }
}

export async function prepareWebArtifacts(
  marker?: "CUBBY_VITE_ENSURED" | "CUBBY_VITEST_ENSURED",
) {
  if (marker && process.env[marker] !== undefined) return;
  if ((await runTarget("prepare-web")) && marker) process.env[marker] = "1";
}

function writeAtomicIfChanged(path: string, content: string) {
  try {
    if (readFileSync(path, "utf8") === content) return;
  } catch {
    // Missing or unreadable — write fresh.
  }
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, content);
  renameSync(temp, path);
}

function sameStringList(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length &&
    left.every((entry, index) => entry === right[index])
  );
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

const MAX_WASM_KEYS_STABILITY_ATTEMPTS = 3;

export async function ensureWasmKeys(
  root = ROOT,
  env: NodeJS.ProcessEnv = process.env,
  computeKeys?: (baseEnv: NodeJS.ProcessEnv) => Promise<WasmArtifactKeys>,
  options: { readonly onBeforeWriteStamp?: () => void } = {},
): Promise<{ cached: boolean }> {
  const tasksDir = join(root, ".cubby-tasks");
  const stampPath = join(tasksDir, "wasm-keys-stamp.json");
  const rootsFile = join(tasksDir, "wasm-roots.json");
  const toolchainFile = join(tasksDir, "wasm-toolchain.json");
  const captureWebKeyFile = join(tasksDir, "capture-web.key");
  const wasmKeyFile = join(tasksDir, "wasm.key");
  const stampEnv = normalizeEnsureEnv(env);
  const existingSpec = buildWasmKeysStampSpec(root, stampEnv);
  if (existingSpec && verifyArtifactStamp(stampPath, existingSpec, stampEnv)) {
    return { cached: true };
  }
  const resolveKeys =
    computeKeys ?? (await import("./wasm.ts")).wasmArtifactKeys;

  // Verify input, external `[patch]` root, and active compiler stability in
  // memory BEFORE publishing any key/metadata files to disk. On persistent
  // instability after bounded retries, clear any stale stamp and throw so
  // downstream cached WASM tasks never consume uncertified keys.
  let coveredExternalRoots = readExternalCargoRoots(rootsFile, root) ?? [];
  let coveredRustcBinary =
    readWasmToolchainMeta(toolchainFile)?.rustcBinary ?? null;
  let stable: {
    readonly result: WasmArtifactKeys;
    readonly preInputDigest: string;
  } | null = null;

  for (let attempt = 0; attempt < MAX_WASM_KEYS_STABILITY_ATTEMPTS; attempt++) {
    const preInputSpec = buildWasmKeysInputSpec(
      root,
      stampEnv,
      coveredExternalRoots,
      coveredRustcBinary,
    );
    const preInputDigest = computeArtifactStampDigest(preInputSpec, stampEnv);
    const result = await resolveKeys(stampEnv);
    const discoveredExternalRoots = extractExternalCargoRoots(
      result.localRoots,
      root,
    );
    const discoveredRustcBinary = result.rustcBinary;

    if (
      !sameStringList(discoveredExternalRoots, coveredExternalRoots) ||
      discoveredRustcBinary !== coveredRustcBinary
    ) {
      coveredExternalRoots = discoveredExternalRoots;
      coveredRustcBinary = discoveredRustcBinary;
      continue;
    }

    const postInputDigest = computeArtifactStampDigest(preInputSpec, stampEnv);
    if (preInputDigest !== null && postInputDigest === preInputDigest) {
      stable = { result, preInputDigest };
      break;
    }
  }

  if (!stable) {
    rmSync(stampPath, { force: true });
    throw new Error(
      "WASM key inputs changed during computation; refusing to publish uncertified keys",
    );
  }

  const captureWebKeyContent = stable.result.keys["capture-web"];
  const wasmKeyContent = stable.result.keys.wasm;
  const rootsContent = `${JSON.stringify(stable.result.localRoots)}\n`;
  const toolchainContent = `${JSON.stringify({ rustcBinary: stable.result.rustcBinary })}\n`;

  mkdirSync(tasksDir, { recursive: true });
  writeAtomicIfChanged(captureWebKeyFile, captureWebKeyContent);
  writeAtomicIfChanged(wasmKeyFile, wasmKeyContent);
  writeAtomicIfChanged(rootsFile, rootsContent);
  writeAtomicIfChanged(toolchainFile, toolchainContent);

  const precomputedFileDigests: Record<string, string> = {
    [captureWebKeyFile]: sha256Text(captureWebKeyContent),
    [wasmKeyFile]: sha256Text(wasmKeyContent),
    [rootsFile]: sha256Text(rootsContent),
    [toolchainFile]: sha256Text(toolchainContent),
  };

  // Bind BOTH the pre-captured inputDigest AND the exact in-memory expected
  // output digests into the stamp so `writeArtifactStamp` never re-reads inputs
  // or outputs from disk.
  options.onBeforeWriteStamp?.();
  const nextSpec = buildWasmKeysStampSpec(root, stampEnv, {
    inputDigest: stable.preInputDigest,
    precomputedFileDigests,
  });
  if (nextSpec) writeArtifactStamp(stampPath, nextSpec, stampEnv);
  else rmSync(stampPath, { force: true });
  return { cached: false };
}

export async function ensureWasmValidated(
  root = ROOT,
  env: NodeJS.ProcessEnv = process.env,
  validate?: (baseEnv: NodeJS.ProcessEnv) => Promise<string>,
): Promise<{ cached: boolean; wasmSha256?: string }> {
  const tasksDir = join(root, ".cubby-tasks");
  const stampPath = join(tasksDir, "wasm-validated-stamp.json");
  const stampEnv = normalizeEnsureEnv(env);
  const spec = buildWasmValidatedStampSpec(root);
  if (spec && verifyArtifactStamp(stampPath, spec, stampEnv)) {
    return { cached: true };
  }
  const runValidate =
    validate ?? (await import("./wasm.ts")).validateWasmWithDigest;
  const validatedSha256 = await runValidate(stampEnv);
  // Stamp the exact SHA-256 of the buffers passed to WebAssembly.validate
  // without re-reading `.wasm` files from disk (prevents TOCTOU).
  const postSpec = buildWasmValidatedStampSpec(root, validatedSha256);
  if (postSpec) writeArtifactStamp(stampPath, postSpec, stampEnv);
  else rmSync(stampPath, { force: true });
  return { cached: false, wasmSha256: validatedSha256 };
}

if (import.meta.main) {
  const [target, mode, ...extra] = process.argv.slice(2);
  if (extra.length > 0) throw new Error(usage);

  if (target === "web" && mode === undefined) {
    await prepareWebArtifacts();
  } else if (
    target === "generate" &&
    (mode === undefined || mode === "--force")
  ) {
    await runTarget("contracts", mode === "--force");
  } else if (target === "wasm" && mode === "--keys") {
    await ensureWasmKeys(ROOT, process.env);
  } else if (
    (target === "wasm" &&
      (mode === undefined || mode === "--build" || mode === "--validate")) ||
    (target === "capture-web" && (mode === undefined || mode === "--build"))
  ) {
    if (mode === undefined)
      await runTarget(target === "wasm" ? "modules" : target);
    else if (target === "wasm" && mode === "--validate") {
      await ensureWasmValidated(ROOT, process.env);
    } else {
      const { prepareWasm } = await import("./wasm.ts");
      await prepareWasm(mode, target);
    }
  } else if (target === "safari-extension" && mode === undefined) {
    execFileSync("pnpm", ["run", "safari-extension"], {
      cwd: ROOT,
      stdio: "inherit",
    });
  } else if (
    target === "apple-ffi" &&
    (mode === undefined ||
      mode === "--build" ||
      mode === "--bindgen-fingerprint")
  ) {
    const { prepareAppleFfi } = await import("./apple-ffi.ts");
    prepareAppleFfi(mode);
  } else {
    throw new Error(usage);
  }
}
