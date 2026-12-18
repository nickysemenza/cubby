#!/usr/bin/env node
// One artifact entrypoint for scripts and configs. The task graph
// (root vite.config.ts) owns cached generation, builds and restoration; a
// command running inside a task skips this, because the graph already ran the
// task's prerequisites.
import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnToExit } from "./lib/run.ts";
import { ROOT } from "./rust-fingerprint.ts";

const usage =
  "Usage: ensure.ts web | generate [--force] | wasm [--keys|--build|--validate] | capture-web [--build] | apple-ffi [--build|--bindgen-fingerprint] | safari-extension";

async function runTarget(name: string, force = false) {
  if (process.env.CUBBY_TASK) return false;
  // Two simultaneous Vite Task restores can unpack over the same snapshot
  // or WASM file. Serialize direct callers in this checkout only.
  const { default: lockfile } = await import("proper-lockfile");
  const directory = join(ROOT, ".cubby-tasks");
  mkdirSync(directory, { recursive: true });
  const release = await lockfile.lock(directory, {
    lockfilePath: join(directory, "prepare.lock"),
    retries: { forever: true, minTimeout: 50, maxTimeout: 500 },
  });
  try {
    const status = await spawnToExit(
      join(ROOT, "node_modules/.bin/vp"),
      ["run", ...(force ? ["--no-cache"] : []), name],
      { cwd: ROOT, stdio: "inherit" },
    );
    if (status !== 0) throw new Error(`vp run ${name} exited with ${status}`);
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
    const keysDir = join(ROOT, ".cubby-tasks");
    mkdirSync(keysDir, { recursive: true });
    const keys = await wasmFingerprints();
    for (const artifact of ["capture-web", "wasm"] as const) {
      const key = join(keysDir, `${artifact}.key`);
      const temp = `${key}.${process.pid}`;
      writeFileSync(temp, keys[artifact]);
      renameSync(temp, key);
    }
  } else if (
    (target === "wasm" &&
      (mode === undefined || mode === "--build" || mode === "--validate")) ||
    (target === "capture-web" && (mode === undefined || mode === "--build"))
  ) {
    if (mode === undefined)
      await runTarget(target === "wasm" ? "modules" : target);
    else {
      const { prepareWasm } = await import("./wasm.ts");
      prepareWasm(mode, target);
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
