#!/usr/bin/env node
// One artifact entrypoint for scripts and configs. The task graph
// (root vite.config.ts) owns cached generation, builds and restoration; a
// command running inside a task skips this, because the graph already ran the
// task's prerequisites. Native CI runs this before installing dependencies, so
// import packages only inside the commands that need them.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnToExit } from "./lib/run.ts";
import { ROOT } from "./rust-fingerprint.ts";

const usage =
  "Usage: ensure.ts web | generate [--force] | wasm [--keys|--build|--validate] | capture-web [--build|--validate] | apple-ffi [--build|--bindgen-fingerprint] | safari-extension";

const TASKS_DIR = join(ROOT, ".cubby-tasks");

const PNPM_NODE_OPTIONS_HOOK =
  /--import=data:text\/javascript,\S*isEntryPointUnknownToEsm\S*/gu;

/** pnpm injects an import into NODE_OPTIONS, which the snapshot task keys on. */
export function normalizeEnsureEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const next = { ...env };
  const cleaned = next.NODE_OPTIONS?.replace(PNPM_NODE_OPTIONS_HOOK, "").trim();
  if (cleaned) next.NODE_OPTIONS = cleaned;
  else delete next.NODE_OPTIONS;
  return next;
}

/**
 * Serialize direct `vp run` callers in this checkout. Two simultaneous
 * restores can unpack over the same snapshot or WASM file, and two Worker
 * builds delete each other's output.
 */
export async function lockCheckout(): Promise<() => Promise<void>> {
  const { default: lockfile } = await import("proper-lockfile");
  mkdirSync(TASKS_DIR, { recursive: true });
  return lockfile.lock(TASKS_DIR, {
    lockfilePath: join(TASKS_DIR, "prepare.lock"),
    retries: { forever: true, minTimeout: 50, maxTimeout: 500 },
  });
}

async function runTarget(name: string, force = false) {
  if (process.env.CUBBY_TASK) return false;
  const release = await lockCheckout();
  try {
    const status = await spawnToExit(
      join(ROOT, "node_modules/.bin/vp"),
      ["run", ...(force ? ["--no-cache"] : []), name],
      { cwd: ROOT, stdio: "inherit", env: normalizeEnsureEnv() },
    );
    if (status !== 0) throw new Error(`vp run ${name} exited with ${status}`);
    return true;
  } finally {
    await release();
  }
}

export async function prepareWebArtifacts(
  marker?: "CUBBY_VITE_ENSURED" | "CUBBY_VITEST_ENSURED",
  target: "prepare-web" | "contracts" = "prepare-web",
) {
  const current = marker ? process.env[marker] : undefined;
  if (
    current !== undefined &&
    (target === "contracts" || current !== "contracts")
  )
    return;
  if ((await runTarget(target)) && marker) {
    process.env[marker] = target === "contracts" ? "contracts" : "1";
  }
}

function writeAtomicIfChanged(path: string, content: string) {
  try {
    if (readFileSync(path, "utf8") === content) return;
  } catch {
    // Missing or unreadable: write fresh.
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
    const { wasmFingerprints } = await import("./wasm.ts");
    const keys = await wasmFingerprints();
    mkdirSync(TASKS_DIR, { recursive: true });
    for (const [artifact, key] of Object.entries(keys))
      writeAtomicIfChanged(join(TASKS_DIR, `${artifact}.key`), key);
  } else if (
    (target === "wasm" || target === "capture-web") &&
    (mode === undefined || mode === "--build" || mode === "--validate")
  ) {
    if (mode === undefined)
      await runTarget(target === "wasm" ? "modules" : target);
    else {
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
