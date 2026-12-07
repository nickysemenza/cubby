import {
  getWorkerAssetsDir,
  getWorkerBundleDir,
  readBuildOutput,
  writeWorkerConfig,
} from "@cloudflare/build-output-utils";
import { execFileSync } from "node:child_process";
import {
  type FSWatcher,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  watch,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { runOrThrow } from "cubby/tooling/run";
import { walkFiles } from "cubby/tooling/tree-digest";
import { resolveSentryCliPath } from "./sentry-cli-path.ts";

const webRoot = path.resolve(import.meta.dirname, "..");
const repoRoot = path.resolve(webRoot, "../..");
const run = (command: string, args: string[], env = process.env) => {
  execFileSync(command, args, { cwd: webRoot, stdio: "inherit", env });
};

const sourceMapSchema = z
  .object({
    sources: z.array(z.unknown()).optional(),
  })
  .loose();

function rewriteMapSources(mapFile: string): void {
  const mapDir = path.dirname(mapFile);
  const parsed = sourceMapSchema.safeParse(
    JSON.parse(readFileSync(mapFile, "utf8")),
  );
  if (!parsed.success || !parsed.data.sources) return;
  let changed = false;
  parsed.data.sources = parsed.data.sources.map((entry) => {
    if (typeof entry !== "string" || !/^\.\.?\//u.test(entry)) return entry;
    changed = true;
    return path
      .relative(repoRoot, path.resolve(mapDir, entry))
      .split(path.sep)
      .join("/");
  });
  if (changed) writeFileSync(mapFile, JSON.stringify(parsed.data));
}

const injectSummarySchema = z.object({
  modified: z.number(),
  skipped: z.number(),
});

function injectDebugIds(sentryBin: string, directory: string): number {
  const stdout = execFileSync(
    process.execPath,
    [sentryBin, "sourcemap", "inject", "--json", directory],
    {
      cwd: webRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
      maxBuffer: 20 * 1024 * 1024,
    },
  );
  const parsed = injectSummarySchema.safeParse(JSON.parse(stdout));
  return parsed.success ? parsed.data.modified : 0;
}

function prepareSentrySourcemaps(): void {
  const assetsDir = getWorkerAssetsDir(webRoot);
  const bundleDir = getWorkerBundleDir(webRoot);
  const clientMapsDir = path.join(webRoot, ".cloudflare/sourcemaps/client");
  const sentryBin = resolveSentryCliPath(webRoot);

  // Inject deterministic debug IDs offline so PR CI's cached build output is
  // identical to production and needs no rebuild on main deploy.
  const clientInjected = injectDebugIds(sentryBin, assetsDir);
  const serverInjected = injectDebugIds(sentryBin, bundleDir);
  console.log(
    `[build-cf] injected Sentry debug IDs (${clientInjected} client, ${serverInjected} server)`,
  );

  // Rewrite relative map sources repo-relative so one Sentry code mapping
  // resolves both apps/web and workspace package frames.
  for (const mapFile of walkFiles(bundleDir)) {
    if (mapFile.endsWith(".map")) rewriteMapSources(mapFile);
  }
  mkdirSync(clientMapsDir, { recursive: true });
  for (const mapFile of walkFiles(assetsDir)) {
    if (!mapFile.endsWith(".map")) continue;
    rewriteMapSources(mapFile);
    const relative = path.relative(assetsDir, mapFile);
    const destination = path.join(clientMapsDir, relative);
    mkdirSync(path.dirname(destination), { recursive: true });
    renameSync(mapFile, destination);
  }
}

async function buildCloudflare() {
  run(process.execPath, ["../../scripts/ensure.ts", "wasm"]);
  rmSync(path.join(webRoot, ".cloudflare/output"), {
    recursive: true,
    force: true,
  });
  rmSync(path.join(webRoot, ".cloudflare/sourcemaps"), {
    recursive: true,
    force: true,
  });
  run("pnpm", ["exec", "cf", "build"], {
    ...process.env,
    DEPLOY_TARGET: "cloudflare",
    NODE_ENV: "production",
  });
  prepareSentrySourcemaps();
  // Sentry owns maps. Keep bundle maps for Sentry/diagnostics, but do not
  // upload them again through cf (the combined map exceeds Cloudflare's limit).
  const output = await readBuildOutput(webRoot);
  for (const [directoryName, worker] of Object.entries(output.workers)) {
    const { manifest, ...config } = worker.config;
    if (!manifest) continue;
    await writeWorkerConfig({
      root: webRoot,
      directoryName,
      config,
      manifest: {
        ...manifest,
        modules: Object.fromEntries(
          Object.entries(manifest.modules).filter(
            ([, module]) => module.type !== "sourcemap",
          ),
        ),
      },
    });
  }
  run("pnpm", ["exec", "tsx", "tooling/checks/check-client-bundle.ts"]);
  run("pnpm", ["exec", "tsx", "tooling/checks/check-server-closure.ts"]);
}

/**
 * Make the built Worker current. Nx owns staleness: its build-cf key is the
 * build's content inputs, so a current build is a cache hit (restored or left
 * in place) and any input change rebuilds the complete client/Worker pair.
 */
export const buildWebWorker = (signal?: AbortSignal) =>
  runOrThrow(
    "pnpm",
    ["exec", "nx", "run", "@cubby/web:build-cf", "--outputStyle=stream"],
    {
      cwd: repoRoot,
      stdio: "inherit",
      signal,
      describe: (status) => `Web build failed with exit ${status}`,
    },
  );

// Outputs, caches and test evidence; edits here never change the build.
const IGNORED_PARTS = new Set([
  ".cloudflare",
  ".cubby-dev",
  ".git",
  ".nx",
  ".vitest",
  "artifacts",
  "blob-report",
  "dist",
  "node_modules",
  "playwright-report",
  "target",
  "test-results",
  "tests",
]);

/**
 * Rerun the Nx build after each burst of source edits. Every run produces the
 * complete client/Worker pair (never a partial Vite watch cycle), and an edit
 * outside build-cf's inputs is a cache hit. A test started mid-rebuild can see
 * the output being replaced; rerun it after `[web watch] current`.
 */
async function watchWebBuild(signal: AbortSignal) {
  let changed: () => void = () => {};
  let pending = false;
  const notify = (_event: string, file: string | Buffer | null) => {
    if (
      file &&
      String(file)
        .split(path.sep)
        .some((part) => IGNORED_PARTS.has(part))
    )
      return;
    pending = true;
    changed();
  };
  const watchers: FSWatcher[] = [
    "apps/web",
    "packages",
    "recipebridge",
    "cookbook-wasm",
    "scripts",
    "docs",
    ".agents/skills",
  ].map((root) =>
    watch(path.join(repoRoot, root), { recursive: true, signal }, notify),
  );
  try {
    while (!signal.aborted) {
      await new Promise<void>((resolve) => {
        changed = resolve;
        signal.addEventListener("abort", () => resolve(), { once: true });
        if (pending) resolve();
      });
      // Coalesce a save burst (formatters, multi-file edits) into one build.
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (signal.aborted) break;
      pending = false;
      try {
        await buildWebWorker(signal);
        console.log("[web watch] current");
      } catch (error) {
        // An unchanged failure waits for the next edit instead of looping.
        if (!signal.aborted) console.error(error);
      }
    }
  } finally {
    for (const watcher of watchers) watcher.close();
  }
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  if (process.argv.includes("--watch")) {
    const controller = new AbortController();
    process.once("SIGINT", () => controller.abort());
    process.once("SIGTERM", () => controller.abort());
    await watchWebBuild(controller.signal);
  } else await buildCloudflare();
}
