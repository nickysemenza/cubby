import { mkdirSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

import {
  buildPrepareWebStampSpec,
  normalizeEnsureEnv,
} from "../../../../tools/ensure.ts";
import {
  type ArtifactStampSpec,
  verifyArtifactStamp,
  writeArtifactStamp,
} from "../../../../tools/lib/artifact-stamp.ts";
import type { DevProfile } from "../dev-services/dev-profile.ts";

const PREVIEW_STAMP_RELATIVE = ".cloudflare/preview-build-stamp.json";

const WORKER_SOURCE_SKIP_DIRS = new Set([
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

const isNoiseDir = (name: string) =>
  WORKER_SOURCE_SKIP_DIRS.has(name) || name.startsWith(".lint-fixture-");

const isNoiseFile = (name: string) =>
  name === ".DS_Store" ||
  name === "tsconfig.vitest-temp.json" ||
  name === ".vitest-results.json" ||
  name.endsWith(".log") ||
  name.endsWith(".tsbuildinfo") ||
  name.startsWith(".lint-fixture-");

function listDotEnvFiles(directory: string): string[] {
  try {
    return readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.startsWith(".env"))
      .map((entry) => path.join(directory, entry.name))
      .sort();
  } catch {
    return [];
  }
}

function listAppPackageJsonFiles(repoRoot: string): string[] {
  const appsDir = path.join(repoRoot, "apps");
  try {
    return readdirSync(appsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(appsDir, entry.name, "package.json"))
      .sort();
  } catch {
    return [];
  }
}

export function previewBuildStampPath(webRoot: string): string {
  return path.join(webRoot, PREVIEW_STAMP_RELATIVE);
}

/** Remove any preview stamp before rebuilding so production and preview builds never alias. */
export function clearPreviewBuildStamp(webRoot: string): void {
  rmSync(previewBuildStampPath(webRoot), { force: true });
}

/**
 * Build a fail-closed stamp spec for local `pnpm dev preview` Worker output.
 *
 * Isolates checkout (`repoRoot`), profile/instance (`profile.id`, `name`,
 * `databaseUrl`, `profile`, `CUBBY_DEV_INSTANCE`), preview vs production mode,
 * telemetry/report flags, all `workerSource` inputs, Cargo/WASM inputs, and
 * every output file under `apps/web/.cloudflare/output`.
 *
 * Intentionally excludes runtime port/origin (`port`, `inspectorPort`,
 * `R2_PUBLIC_URL`, `APP_ORIGIN`, `BETTER_AUTH_URL`) because one preview build
 * serves any local port, including port-collision retries.
 */
export function buildPreviewStampSpec(
  profile: Pick<
    DevProfile,
    "id" | "repoRoot" | "webRoot" | "name" | "databaseUrl" | "profile" | "vars"
  >,
  env: NodeJS.ProcessEnv = process.env,
): ArtifactStampSpec | null {
  if (env.CUBBY_DEV_PREVIEW_BUILD !== "true") return null;
  const webSpec = buildPrepareWebStampSpec(profile.repoRoot, env);
  if (!webSpec) return null;

  const extraOptionalFiles = [
    path.join(profile.repoRoot, "tsconfig.json"),
    path.join(profile.repoRoot, "pnpm-workspace.yaml"),
    path.join(profile.repoRoot, ".gitignore"),
    path.join(profile.repoRoot, ".npmrc"),
    ...listAppPackageJsonFiles(profile.repoRoot),
    ...listDotEnvFiles(profile.repoRoot),
    ...listDotEnvFiles(profile.webRoot),
  ];

  // Merge prepare-web trees with full workerSource coverage (`apps/web`,
  // `packages`) so Tailwind scans, tooling/workerd, and Cloudflare configs all
  // invalidate on edit.
  const extraTrees = [
    {
      root: profile.webRoot,
      skipDir: (name: string) =>
        isNoiseDir(name) || name === ".auth" || name === ".cache",
      skipFile: isNoiseFile,
    },
    {
      root: path.join(profile.repoRoot, "packages"),
      skipDir: isNoiseDir,
      skipFile: isNoiseFile,
    },
  ];
  const coveredPrefixes = [
    `${path.resolve(profile.webRoot)}/`,
    `${path.resolve(profile.repoRoot, "packages")}/`,
  ];
  const remainingWebTrees = webSpec.trees.filter((tree) => {
    const abs = path.resolve(tree.root);
    return !coveredPrefixes.some(
      (prefix) => abs === prefix.slice(0, -1) || abs.startsWith(prefix),
    );
  });

  return {
    scope: "preview-build-cf",
    repoRoot: profile.repoRoot,
    meta: {
      profileId: profile.id,
      databaseName: profile.name,
      databaseUrl: profile.databaseUrl,
      devProfile: profile.profile,
      instance: env.CUBBY_DEV_INSTANCE ?? "",
      previewBuild: true,
      localTelemetry: env.CUBBY_DEV_TELEMETRY === "true",
      bundleReport: env.CUBBY_BUNDLE_REPORT === "1",
      previewOrigin: profile.vars.CUBBY_DEV_PREVIEW_ORIGIN ?? "",
    },
    envNames: [
      ...(webSpec.envNames ?? []),
      "NODE_ENV",
      "CUBBY_DEV_PREVIEW_BUILD",
      "CUBBY_DEV_TELEMETRY",
      "CUBBY_BUNDLE_REPORT",
      "CUBBY_DEV_ID",
      "CUBBY_DEV_INSTANCE",
      "R2_BUCKET_NAME",
    ],
    envPatterns: webSpec.envPatterns,
    envExclude: webSpec.envExclude,
    executables: webSpec.executables,
    optionalFiles: [...(webSpec.optionalFiles ?? []), ...extraOptionalFiles],
    requiredFiles: webSpec.requiredFiles,
    trees: [...extraTrees, ...remainingWebTrees],
    requiredTrees: [
      {
        root: path.join(profile.webRoot, ".cloudflare/output"),
      },
    ],
  };
}

export function isPreviewBuildCurrent(
  profile: Pick<
    DevProfile,
    "id" | "repoRoot" | "webRoot" | "name" | "databaseUrl" | "profile" | "vars"
  >,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const normalized = normalizeEnsureEnv(env);
  const spec = buildPreviewStampSpec(profile, normalized);
  if (!spec) return false;
  return verifyArtifactStamp(
    previewBuildStampPath(profile.webRoot),
    spec,
    normalized,
  );
}

export function recordPreviewBuildStamp(
  profile: Pick<
    DevProfile,
    "id" | "repoRoot" | "webRoot" | "name" | "databaseUrl" | "profile" | "vars"
  >,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const normalized = normalizeEnsureEnv(env);
  const spec = buildPreviewStampSpec(profile, normalized);
  if (!spec) {
    clearPreviewBuildStamp(profile.webRoot);
    return false;
  }
  return writeArtifactStamp(
    previewBuildStampPath(profile.webRoot),
    spec,
    normalized,
  );
}

/** Serialize preview build verification and rebuilds within one checkout. */
export async function acquirePreviewBuildLock(
  repoRoot: string,
): Promise<() => Promise<void>> {
  const { default: lockfile } = await import("proper-lockfile");
  const tasksDir = path.join(repoRoot, ".cubby-tasks");
  mkdirSync(tasksDir, { recursive: true });
  return lockfile.lock(tasksDir, {
    lockfilePath: path.join(tasksDir, "preview-build.lock"),
    retries: { forever: true, minTimeout: 50, maxTimeout: 500 },
  });
}
