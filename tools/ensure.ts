#!/usr/bin/env node
// One artifact entrypoint; Nx owns cached generation/builds and restoration.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { ROOT } from "./rust-fingerprint.ts";

const usage =
  "Usage: ensure.ts web | generate [--force] | wasm [--build|--fingerprint [artifact]] | capture-web [--build|--fingerprint] | apple-ffi [--build|--fingerprint|--bindgen-fingerprint] | safari-extension";
function runNx(...args: string[]) {
  // Enclosing Nx tasks declare their prerequisites; nested Nx is refused.
  if (process.env.NX_TASK_TARGET_PROJECT !== undefined) return false;
  let nx: string;
  try {
    nx = fileURLToPath(import.meta.resolve("nx/bin/nx.js"));
  } catch {
    throw new Error(
      `cannot resolve nx; run \`pnpm install --frozen-lockfile\` before ${args.join(" ")}`,
    );
  }
  execFileSync(process.execPath, [nx, ...args], {
    cwd: ROOT,
    stdio: "inherit",
    env: { ...process.env, NX_DAEMON: "false" },
  });
  return true;
}

export function prepareWebArtifacts(
  marker?: "CUBBY_VITE_ENSURED" | "CUBBY_VITEST_ENSURED",
) {
  if (marker && process.env[marker] !== undefined) return;
  if (
    runNx("run-many", "--projects=cubby-checks", "--targets=wasm,generate") &&
    marker
  )
    process.env[marker] = "1";
}

if (import.meta.main) {
  const [target, mode, artifact, ...extra] = process.argv.slice(2);
  const validMode =
    target === "generate"
      ? mode === undefined || mode === "--force"
      : ((target === "web" || target === "safari-extension") &&
          mode === undefined) ||
        ((target === "wasm" ||
          target === "capture-web" ||
          target === "apple-ffi") &&
          [undefined, "--build", "--fingerprint"].includes(mode)) ||
        (target === "apple-ffi" && mode === "--bindgen-fingerprint");
  if (
    !validMode ||
    extra.length > 0 ||
    (artifact !== undefined && (target !== "wasm" || mode === undefined))
  )
    throw new Error(usage);

  if (target === "web") {
    prepareWebArtifacts();
  } else if (target === "generate") {
    runNx(
      "run",
      "cubby-checks:generate",
      ...(mode === "--force" ? ["--skip-nx-cache"] : []),
    );
  } else if (target === "wasm" || target === "capture-web") {
    if (mode === undefined) runNx("run", `cubby-checks:${target}`);
    else {
      const { prepareWasm } = await import("./wasm.ts");
      prepareWasm(mode, artifact ?? target);
    }
  } else if (target === "safari-extension") {
    runNx("run", "cubby-checks:safari-extension");
  } else {
    const { prepareAppleFfi } = await import("./apple-ffi.ts");
    prepareAppleFfi(mode, () => runNx("run", "cubby-checks:apple-ffi"));
  }
}
