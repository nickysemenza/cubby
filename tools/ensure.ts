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
  type ArtifactStampSpec,
  verifyArtifactStamp,
  writeArtifactStamp,
} from "./lib/artifact-stamp.ts";
import { spawnToExit } from "./lib/run.ts";
import { ROOT } from "./rust-fingerprint.ts";
import { CAPTURE_WEB_MODULE_FILE, WASM_MODULE_FILES } from "./wasm.ts";

const usage =
  "Usage: ensure.ts web | generate [--force] | wasm [--keys|--build|--validate] | capture-web [--build] | apple-ffi [--build|--bindgen-fingerprint] | safari-extension";

const TASKS_DIR = join(ROOT, ".cubby-tasks");
const WASM_ROOTS_FILE = join(TASKS_DIR, "wasm-roots.json");
const WASM_KEYS_STAMP = join(TASKS_DIR, "wasm-keys-stamp.json");
const WASM_VALIDATED_STAMP = join(TASKS_DIR, "wasm-validated-stamp.json");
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
  const raw = env.NODE_OPTIONS;
  if (!raw || !raw.includes("isEntryPointUnknownToEsm")) return env;
  const cleaned = raw.replace(PNPM_NODE_OPTIONS_HOOK, "").trim();
  const next = { ...env };
  if (cleaned) next.NODE_OPTIONS = cleaned;
  else delete next.NODE_OPTIONS;
  return next;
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
    const cratesPrefix = `${resolve(root, "crates")}/`;
    const cratesRoot = resolve(root, "crates");
    return parsed
      .map((entry) => resolve(entry))
      .filter(
        (entry) => entry !== cratesRoot && !entry.startsWith(cratesPrefix),
      )
      .sort();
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

export function buildPrepareWebStampSpec(
  root = ROOT,
  env: NodeJS.ProcessEnv = process.env,
): ArtifactStampSpec | null {
  const tasksDir = join(root, ".cubby-tasks");
  const rootsFile = join(tasksDir, "wasm-roots.json");
  const externalRoots = readExternalCargoRoots(rootsFile, root);
  if (externalRoots === null) return null;
  const wasmModules =
    root === ROOT
      ? WASM_MODULE_FILES
      : WASM_MODULE_FILES.map((file) =>
          join(root, file.slice(ROOT.length + 1)),
        );
  return {
    scope: "prepare-web",
    repoRoot: root,
    envNames: [
      "CI",
      "ImageVersion",
      "TZ",
      "LANG",
      "LC_ALL",
      "NODE_OPTIONS",
      "CARGO_HOME",
    ],
    envPatterns: RUST_ENV_PATTERNS,
    envExclude: RUST_ENV_EXCLUDE,
    executables: WASM_EXECUTABLES,
    optionalFiles: [
      join(root, ".nvmrc"),
      join(root, "rust-toolchain.toml"),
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
      join(root, "Cargo.toml"),
      join(root, "apps/web/package.json"),
      join(root, "apps/web/tsconfig.json"),
      join(root, "packages/schemas/package.json"),
      join(tasksDir, "contracts.json"),
      join(tasksDir, "capture-web.key"),
      join(tasksDir, "wasm.key"),
      rootsFile,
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

export function buildWasmKeysStampSpec(
  root = ROOT,
  env: NodeJS.ProcessEnv = process.env,
): ArtifactStampSpec | null {
  const tasksDir = join(root, ".cubby-tasks");
  const rootsFile = join(tasksDir, "wasm-roots.json");
  const externalRoots = readExternalCargoRoots(rootsFile, root);
  if (externalRoots === null) return null;
  return {
    scope: "wasm-keys",
    repoRoot: root,
    envNames: ["CARGO_HOME"],
    envPatterns: RUST_ENV_PATTERNS,
    envExclude: RUST_ENV_EXCLUDE,
    executables: WASM_EXECUTABLES,
    optionalFiles: [
      join(root, "Cargo.lock"),
      join(root, "rust-toolchain.toml"),
      ...cargoConfigFiles(root, env),
    ],
    requiredFiles: [
      join(root, "Cargo.toml"),
      join(root, "tools/ensure.ts"),
      join(root, "tools/wasm.ts"),
      join(root, "tools/rust-fingerprint.ts"),
      join(root, "tools/lib/tree-digest.ts"),
      join(root, "tools/lib/artifact-stamp.ts"),
      join(tasksDir, "capture-web.key"),
      join(tasksDir, "wasm.key"),
      rootsFile,
    ],
    trees: cargoTrees(root, externalRoots),
  };
}

function hashWasmModules(files: readonly string[]): string | null {
  const hash = createHash("sha256");
  for (const file of files) {
    try {
      hash.update(file).update("\0").update(readFileSync(file)).update("\0");
    } catch {
      return null;
    }
  }
  return hash.digest("hex");
}

export function buildWasmValidatedStampSpec(
  root = ROOT,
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
  // or mutated binary fails closed.
  const wasmSha256 = hashWasmModules(wasmModules);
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
  const captureModule =
    root === ROOT
      ? CAPTURE_WEB_MODULE_FILE
      : join(root, CAPTURE_WEB_MODULE_FILE.slice(ROOT.length + 1));
  return {
    scope: "capture-web",
    repoRoot: root,
    envNames: ["CARGO_HOME"],
    envPatterns: RUST_ENV_PATTERNS,
    envExclude: RUST_ENV_EXCLUDE,
    executables: WASM_EXECUTABLES,
    optionalFiles: [
      join(root, "rust-toolchain.toml"),
      ...cargoConfigFiles(root, env),
    ],
    requiredFiles: [
      join(root, "vite.config.ts"),
      join(root, "Cargo.toml"),
      join(root, "tools/ensure.ts"),
      join(root, "tools/wasm.ts"),
      join(root, "tools/rust-fingerprint.ts"),
      join(root, "tools/lib/tree-digest.ts"),
      join(root, "tools/lib/artifact-stamp.ts"),
      join(tasksDir, "capture-web.key"),
      rootsFile,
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
  buildSpec: () => ArtifactStampSpec | null;
} | null {
  if (name === "prepare-web") {
    return {
      stampPath: WEB_READY_STAMP,
      buildSpec: () => buildPrepareWebStampSpec(ROOT, process.env),
    };
  }
  if (name === "capture-web") {
    return {
      stampPath: CAPTURE_WEB_READY_STAMP,
      buildSpec: () => buildCaptureWebStampSpec(ROOT, process.env),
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
      const spec = stampConfig.buildSpec();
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
      const spec = stampConfig.buildSpec();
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
    const stampEnv = normalizeEnsureEnv(process.env);
    const existingSpec = buildWasmKeysStampSpec(ROOT, stampEnv);
    if (
      !existingSpec ||
      !verifyArtifactStamp(WASM_KEYS_STAMP, existingSpec, stampEnv)
    ) {
      const { wasmArtifactKeys } = await import("./wasm.ts");
      mkdirSync(TASKS_DIR, { recursive: true });
      const { keys, localRoots } = await wasmArtifactKeys();
      for (const artifact of ["capture-web", "wasm"] as const) {
        writeAtomicIfChanged(
          join(TASKS_DIR, `${artifact}.key`),
          keys[artifact],
        );
      }
      writeAtomicIfChanged(WASM_ROOTS_FILE, `${JSON.stringify(localRoots)}\n`);
      const nextSpec = buildWasmKeysStampSpec(ROOT, stampEnv);
      if (nextSpec) writeArtifactStamp(WASM_KEYS_STAMP, nextSpec, stampEnv);
      else rmSync(WASM_KEYS_STAMP, { force: true });
    }
  } else if (
    (target === "wasm" &&
      (mode === undefined || mode === "--build" || mode === "--validate")) ||
    (target === "capture-web" && (mode === undefined || mode === "--build"))
  ) {
    if (mode === undefined)
      await runTarget(target === "wasm" ? "modules" : target);
    else if (target === "wasm" && mode === "--validate") {
      const stampEnv = normalizeEnsureEnv(process.env);
      const spec = buildWasmValidatedStampSpec(ROOT);
      if (!spec || !verifyArtifactStamp(WASM_VALIDATED_STAMP, spec, stampEnv)) {
        const { prepareWasm } = await import("./wasm.ts");
        await prepareWasm(mode, target);
        const postSpec = buildWasmValidatedStampSpec(ROOT);
        if (postSpec)
          writeArtifactStamp(WASM_VALIDATED_STAMP, postSpec, stampEnv);
        else rmSync(WASM_VALIDATED_STAMP, { force: true });
      }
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
