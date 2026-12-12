#!/usr/bin/env node
// One artifact entrypoint; Nx owns cached generation/builds and restoration.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { ROOT } from "./rust-fingerprint.ts";

const usage =
  "Usage: ensure.ts generate [--force|--postinstall] | wasm [--build|--fingerprint] | apple-ffi [--build|--fingerprint|--bindgen-fingerprint]";
const [target, mode, ...extra] = process.argv.slice(2);
const validMode =
  target === "generate"
    ? [undefined, "--force", "--postinstall"].includes(mode)
    : ((target === "wasm" || target === "apple-ffi") &&
        [undefined, "--build", "--fingerprint"].includes(mode)) ||
      (target === "apple-ffi" && mode === "--bindgen-fingerprint");
if (!validMode || extra.length > 0) throw new Error(usage);

// Enclosing Nx tasks already declare `wasm` / `generate` in `dependsOn`, and
// parent scripts (e.g. `pnpm typecheck`) set `CUBBY_ENSURED_GENERATE=1` after
// ensuring once, so a nested no-mode `ensure.ts` is a pure no-op.
if (
  mode === undefined &&
  (process.env.NX_TASK_TARGET_PROJECT !== undefined ||
    (target === "generate" && process.env.CUBBY_ENSURED_GENERATE === "1"))
) {
  process.exit(0);
}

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

if (target === "generate") {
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
    runNx(
      "run-many",
      "--projects=cubby-checks",
      "--targets=gen-content,gen-apple",
      "--nxBail",
      ...nxFlags,
    );
    // Cache restoration writes expected files but cannot remove retired outputs.
    const { ARTIFACT_MANIFEST, removeExtraArtifacts } =
      await import("../apps/web/generator/artifacts.ts");
    const { APPLE_ARTIFACT_MANIFEST } =
      await import("../apps/web/generator/http-api/native-ir.ts");
    const { CONTENT_ARTIFACT_MANIFEST } =
      await import("../apps/web/generator/gen-content.ts");
    const manifests = [
      ARTIFACT_MANIFEST,
      APPLE_ARTIFACT_MANIFEST,
      CONTENT_ARTIFACT_MANIFEST,
    ].map((file) => join(ROOT, file));
    if (manifests.every((file) => existsSync(file))) {
      const paths: string[] = manifests.flatMap((file) =>
        JSON.parse(readFileSync(file, "utf8")),
      );
      for (const path of await removeExtraArtifacts(
        ROOT,
        paths.map((relativePath) => ({ relativePath })),
      ))
        console.log(`generate: removed stale ${path}`);
    }
  }
} else if (target === "wasm") {
  const { prepareWasm } = await import("./wasm.ts");
  prepareWasm(mode, () => runNx("run", "cubby-checks:wasm"));
} else {
  const { prepareAppleFfi } = await import("./apple-ffi.ts");
  prepareAppleFfi(mode, () => runNx("run", "cubby-checks:apple-ffi"));
}
