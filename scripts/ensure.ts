#!/usr/bin/env node
// One artifact entrypoint; Nx owns cached generation/builds and restoration.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { ROOT } from "./rust-fingerprint.ts";

const usage =
  "Usage: ensure.ts web | generate [--force|--postinstall] | wasm [--build|--fingerprint] | apple-ffi [--build|--fingerprint|--bindgen-fingerprint] | safari-extension";
const [target, mode, ...extra] = process.argv.slice(2);
const validMode =
  target === "generate"
    ? [undefined, "--force", "--postinstall"].includes(mode)
    : ((target === "web" || target === "safari-extension") &&
        mode === undefined) ||
      ((target === "wasm" || target === "apple-ffi") &&
        [undefined, "--build", "--fingerprint"].includes(mode)) ||
      (target === "apple-ffi" && mode === "--bindgen-fingerprint");
if (!validMode || extra.length > 0) throw new Error(usage);

function runNx(...args: string[]) {
  // Enclosing Nx tasks declare their prerequisites; nested Nx is refused.
  if (process.env.NX_TASK_TARGET_PROJECT !== undefined) return;
  let nx: string;
  try {
    nx = fileURLToPath(import.meta.resolve("nx/bin/nx.js"));
  } catch {
    throw new Error(
      `cannot resolve nx; run \`pnpm install --frozen-lockfile\` before ${target}`,
    );
  }
  execFileSync(process.execPath, [nx, ...args], {
    cwd: ROOT,
    stdio: "inherit",
    env: { ...process.env, NX_DAEMON: "false" },
  });
}

if (target === "web") {
  runNx("run-many", "--projects=cubby-checks", "--targets=wasm,generate");
} else if (target === "generate") {
  // Full web installs and native schema-only installs both own generation.
  // Root-only tooling installs leave the schema runtime dependencies absent.
  if (
    mode === "--postinstall" &&
    !existsSync(join(ROOT, "apps/web/node_modules")) &&
    !existsSync(join(ROOT, "packages/schemas/node_modules"))
  ) {
    console.log(
      "generate: skipped (filtered install without generator dependencies)",
    );
  } else if (
    mode === "--postinstall" &&
    process.env.CUBBY_SKIP_POSTINSTALL_GENERATE === "1"
  ) {
    console.log("generate: skipped (CUBBY_SKIP_POSTINSTALL_GENERATE)");
  } else {
    const nxFlags = mode === "--force" ? ["--skip-nx-cache"] : [];
    runNx("run", "cubby-checks:generate", ...nxFlags);
  }
} else if (target === "wasm") {
  if (mode === undefined) runNx("run", "cubby-checks:wasm");
  else {
    const { prepareWasm } = await import("./wasm.ts");
    prepareWasm(mode);
  }
} else if (target === "safari-extension") {
  runNx("run", "cubby-checks:safari-extension");
} else {
  const { prepareAppleFfi } = await import("./apple-ffi.ts");
  prepareAppleFfi(mode, () => runNx("run", "cubby-checks:apple-ffi"));
}
