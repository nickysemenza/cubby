import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "vite-plus/test";

import {
  buildWasmKeysStampSpec,
  buildWasmValidatedStampSpec,
  normalizeEnsureEnv,
} from "../../../../tools/ensure.ts";
import { writeArtifactStamp } from "../../../../tools/lib/artifact-stamp.ts";
import {
  PUBLISH_STAMP_REL,
  buildContractsPublishStampSpec,
} from "../../generator/publish.ts";
import {
  devProcessEnvironment,
  resolveDevProfile,
  type DevProfile,
} from "../dev-services/dev-profile.ts";
import {
  buildPreviewStampSpec,
  clearPreviewBuildStamp,
  isPreviewBuildCurrent,
  previewBuildStampPath,
  recordPreviewBuildStamp,
} from "./preview-build-stamp.ts";

function createSyntheticCheckout(root: string): void {
  const write = (rel: string, content: string | Buffer = "") => {
    const abs = path.join(root, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  };
  write("package.json", '{"name":"cubby"}\n');
  write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  write("vite.config.ts", "export default {};\n");
  write("tools/vite/tasks.ts", "export const run = {};\n");
  write("Cargo.toml", "[workspace]\nmembers = []\n");
  write("Cargo.lock", "version = 4\n");
  write("README.md", "# Cubby\n");
  write("apps/web/DESIGN.md", "# Design\n");
  write("apps/web/package.json", '{"name":"@cubby/web"}\n');
  write("apps/web/tsconfig.json", "{}\n");
  write("apps/web/src/routeTree.gen.ts", "// generated\n");
  write(
    "apps/web/src/server/ai/policy/prompts/purchase-import-prompt-text.gen.ts",
    "// generated\n",
  );
  write("apps/web/src/server/generated/playbooks.gen.ts", "// generated\n");
  write("apps/web/src/app.ts", "export const app = 1;\n");
  write("packages/schemas/package.json", '{"name":"@cubby/schemas"}\n');
  write("packages/schemas/src/index.ts", "export const s = 1;\n");
  write(".cubby-tasks/contracts.json", "[]\n");
  write(".cubby-tasks/capture-web.key", "k1\n");
  write(".cubby-tasks/wasm.key", "k2\n");
  write(".cubby-tasks/wasm-roots.json", "[]\n");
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
  const fakeRustc = path.join(root, ".fake-toolchain/bin/rustc");
  mkdirSync(path.dirname(fakeRustc), { recursive: true });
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
      ],
      outputDirs: [
        "apps/web/src",
        "apps/web/src/server/ai/policy/prompts",
        "apps/web/src/server/generated",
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
    write(`packages/wasm/${dir}/${file}`, minimalWasm);
  }
  write("apps/web/.cloudflare/output/worker/index.js", "export default {};\n");
  write("apps/web/.cloudflare/output/assets/app.js", "console.log(1);\n");
}

function certifyInnerStamps(root: string, env: NodeJS.ProcessEnv): void {
  const stampEnv = normalizeEnsureEnv(env);
  const keysSpec = buildWasmKeysStampSpec(root, stampEnv);
  assert.ok(keysSpec);
  assert.equal(
    writeArtifactStamp(
      path.join(root, ".cubby-tasks/wasm-keys-stamp.json"),
      keysSpec,
      stampEnv,
    ),
    true,
  );
  const validatedSpec = buildWasmValidatedStampSpec(root);
  assert.ok(validatedSpec);
  assert.equal(
    writeArtifactStamp(
      path.join(root, ".cubby-tasks/wasm-validated-stamp.json"),
      validatedSpec,
      stampEnv,
    ),
    true,
  );
  const contractsSpec = buildContractsPublishStampSpec(root);
  assert.ok(contractsSpec);
  assert.equal(
    writeArtifactStamp(
      path.join(root, PUBLISH_STAMP_REL),
      contractsSpec,
      stampEnv,
    ),
    true,
  );
}

function previewEnvFor(
  profile: DevProfile,
  extra: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const { R2_PUBLIC_URL: _origin, ...buildEnv } =
    devProcessEnvironment(profile);
  return {
    ...buildEnv,
    CUBBY_DEV_PREVIEW_BUILD: "true",
    ...extra,
  };
}

test("preview build stamp isolates checkout, instance, profile, production builds, source edits, and output corruption while reusing across ports", (t) => {
  const sandbox = realpathSync(
    mkdtempSync(path.join(tmpdir(), "cubby-preview-stamp-")),
  );
  t.onTestFinished(() =>
    rmSync(sandbox, { recursive: true, force: true, maxRetries: 5 }),
  );
  const checkoutA = path.join(sandbox, "checkout-a");
  const checkoutB = path.join(sandbox, "checkout-b");
  createSyntheticCheckout(checkoutA);
  createSyntheticCheckout(checkoutB);

  const profileA = resolveDevProfile(checkoutA, {
    CUBBY_DEV_INSTANCE: "alpha",
    CUBBY_DEV_PORT: "3100",
    CUBBY_DEV_INSPECTOR_PORT: "9300",
  });
  const envA = previewEnvFor(profileA, { CUBBY_DEV_INSTANCE: "alpha" });
  certifyInnerStamps(checkoutA, envA);

  // Missing stamp fails closed.
  assert.equal(isPreviewBuildCurrent(profileA, envA), false);
  assert.equal(recordPreviewBuildStamp(profileA, envA), true);
  assert.equal(isPreviewBuildCurrent(profileA, envA), true);

  // Port invariance: a different port / inspector port / origin still reuses the preview build.
  const profileDifferentPort = resolveDevProfile(checkoutA, {
    CUBBY_DEV_INSTANCE: "alpha",
    CUBBY_DEV_PORT: "3199",
    CUBBY_DEV_INSPECTOR_PORT: "9399",
  });
  const envDifferentPort = previewEnvFor(profileDifferentPort, {
    CUBBY_DEV_INSTANCE: "alpha",
  });
  assert.equal(
    isPreviewBuildCurrent(profileDifferentPort, envDifferentPort),
    true,
  );

  // Instance isolation: a different CUBBY_DEV_INSTANCE must miss.
  const profileBeta = resolveDevProfile(checkoutA, {
    CUBBY_DEV_INSTANCE: "beta",
  });
  const envBeta = previewEnvFor(profileBeta, { CUBBY_DEV_INSTANCE: "beta" });
  assert.equal(isPreviewBuildCurrent(profileBeta, envBeta), false);

  // Checkout isolation: another checkout cannot reuse checkoutA's stamp.
  const profileB = resolveDevProfile(checkoutB, {
    CUBBY_DEV_INSTANCE: "alpha",
  });
  const envB = previewEnvFor(profileB, { CUBBY_DEV_INSTANCE: "alpha" });
  certifyInnerStamps(checkoutB, envB);
  assert.equal(isPreviewBuildCurrent(profileB, envB), false);

  // Production vs preview isolation: production env (without CUBBY_DEV_PREVIEW_BUILD=true) refuses stamp.
  const prodEnv = { ...envA };
  delete prodEnv.CUBBY_DEV_PREVIEW_BUILD;
  assert.equal(buildPreviewStampSpec(profileA, prodEnv), null);
  assert.equal(isPreviewBuildCurrent(profileA, prodEnv), false);

  // CUBBY_FRESH always forces a miss.
  assert.equal(
    isPreviewBuildCurrent(profileA, { ...envA, CUBBY_FRESH: "1" }),
    false,
  );

  // Telemetry flag flip invalidates.
  assert.equal(
    isPreviewBuildCurrent(profileA, {
      ...envA,
      CUBBY_DEV_TELEMETRY: "true",
    }),
    false,
  );

  // Source edit invalidates.
  const sourceFile = path.join(checkoutA, "apps/web/src/app.ts");
  writeFileSync(sourceFile, "export const app = 2;\n");
  assert.equal(isPreviewBuildCurrent(profileA, envA), false);
  assert.equal(recordPreviewBuildStamp(profileA, envA), true);
  assert.equal(isPreviewBuildCurrent(profileA, envA), true);

  // Adding a .env file invalidates.
  const dotEnv = path.join(checkoutA, "apps/web/.env.local");
  writeFileSync(dotEnv, "EXTRA=1\n");
  assert.equal(isPreviewBuildCurrent(profileA, envA), false);
  rmSync(dotEnv);
  assert.equal(isPreviewBuildCurrent(profileA, envA), true);

  // Output corruption (even with identical size and backdated mtime) invalidates.
  const workerFile = path.join(
    checkoutA,
    "apps/web/.cloudflare/output/worker/index.js",
  );
  utimesSync(workerFile, 1_700_000_000, 1_700_000_000);
  assert.equal(recordPreviewBuildStamp(profileA, envA), true);
  writeFileSync(workerFile, "export default {x};");
  utimesSync(workerFile, 1_700_000_000, 1_700_000_000);
  assert.equal(isPreviewBuildCurrent(profileA, envA), false);

  // Extra stale output file invalidates.
  assert.equal(recordPreviewBuildStamp(profileA, envA), true);
  const staleChunk = path.join(
    checkoutA,
    "apps/web/.cloudflare/output/assets/stale.js",
  );
  writeFileSync(staleChunk, "stale");
  assert.equal(isPreviewBuildCurrent(profileA, envA), false);
  rmSync(staleChunk);
  assert.equal(isPreviewBuildCurrent(profileA, envA), true);

  // Clearing stamp (as build-cf does before a production build) invalidates.
  clearPreviewBuildStamp(profileA.webRoot);
  assert.equal(isPreviewBuildCurrent(profileA, envA), false);

  // Corrupt stamp JSON fails closed.
  writeFileSync(previewBuildStampPath(profileA.webRoot), "{corrupt");
  assert.equal(isPreviewBuildCurrent(profileA, envA), false);

  // Missing .cloudflare/output fails closed and refuses to record a stamp.
  rmSync(path.join(checkoutA, "apps/web/.cloudflare/output"), {
    recursive: true,
    force: true,
  });
  assert.equal(recordPreviewBuildStamp(profileA, envA), false);
});
