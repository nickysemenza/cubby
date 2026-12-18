#!/usr/bin/env node
// One artifact entrypoint for scripts and configs. The task graph
// (root vite.config.ts) owns cached generation, builds and restoration; a
// command running inside a task skips this, because the graph already ran the
// task's prerequisites.
import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./rust-fingerprint.ts";

const usage =
  "Usage: ensure.ts web | generate [--force] | wasm [--build [artifact]|--fingerprint [artifact]|--validate] | capture-web [--build|--fingerprint] | apple-ffi [--build|--fingerprint|--bindgen-fingerprint] | safari-extension";

function runTarget(name: string, force = false) {
  if (process.env.CUBBY_TASK) return false;
  execFileSync(
    join(ROOT, "node_modules/.bin/vp"),
    ["run", ...(force ? ["--no-cache"] : []), name],
    { cwd: ROOT, stdio: "inherit" },
  );
  return true;
}

export function prepareWebArtifacts(
  marker?: "CUBBY_VITE_ENSURED" | "CUBBY_VITEST_ENSURED",
) {
  if (marker && process.env[marker] !== undefined) return;
  if (runTarget("prepare-web") && marker) process.env[marker] = "1";
}

if (import.meta.main) {
  const [target, mode, artifact, ...extra] = process.argv.slice(2);
  if (target === "wasm" && mode === "--keys") {
    const { wasmFingerprint } = await import("./wasm.ts");
    mkdirSync(join(ROOT, ".cubby-tasks"), { recursive: true });
    for (const artifact of ["capture-web", "wasm"]) {
      const key = join(ROOT, ".cubby-tasks", artifact + ".key");
      const temp = key + "." + process.pid;
      writeFileSync(temp, wasmFingerprint(artifact));
      renameSync(temp, key);
    }
    process.exit(0);
  }
  const validMode =
    target === "generate"
      ? mode === undefined || mode === "--force"
      : ((target === "web" || target === "safari-extension") &&
          mode === undefined) ||
        ((target === "wasm" ||
          target === "capture-web" ||
          target === "apple-ffi") &&
          [undefined, "--build", "--fingerprint"].includes(mode)) ||
        (target === "wasm" && mode === "--validate") ||
        (target === "apple-ffi" && mode === "--bindgen-fingerprint");
  if (
    !validMode ||
    extra.length > 0 ||
    (artifact !== undefined &&
      (target !== "wasm" || mode === undefined || mode === "--validate"))
  )
    throw new Error(usage);

  if (target === "web") {
    prepareWebArtifacts();
  } else if (target === "generate") {
    runTarget("contracts", mode === "--force");
  } else if (target === "wasm" || target === "capture-web") {
    if (mode === undefined) runTarget(target === "wasm" ? "modules" : target);
    else {
      const { prepareWasm } = await import("./wasm.ts");
      prepareWasm(mode, artifact ?? target);
    }
  } else if (target === "safari-extension") {
    execFileSync("pnpm", ["run", "safari-extension"], {
      cwd: ROOT,
      stdio: "inherit",
    });
  } else {
    const { prepareAppleFfi } = await import("./apple-ffi.ts");
    prepareAppleFfi(mode);
  }
}
