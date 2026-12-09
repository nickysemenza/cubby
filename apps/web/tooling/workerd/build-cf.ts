import {
  getWorkerAssetsDir,
  getWorkerBundleDir,
  readBuildOutput,
  writeWorkerConfig,
} from "@cloudflare/build-output-utils";
import { execFile, execFileSync } from "node:child_process";
import { type FSWatcher, rmSync, watch } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import { runOrThrow } from "cubby/tooling/run";
import { walkFiles } from "cubby/tooling/tree-digest";
import { checkClientBundle } from "../checks/check-client-bundle.ts";
import { checkServerClosure } from "../checks/check-server-closure.ts";
import { resolveSentryCliPath } from "./sentry-cli-path.ts";

const execFileAsync = promisify(execFile);

const webRoot = path.resolve(import.meta.dirname, "../..");
const repoRoot = path.resolve(webRoot, "../..");
const run = (command: string, args: string[], env = process.env) => {
  execFileSync(command, args, { cwd: webRoot, stdio: "inherit", env });
};

const sourceMapSchema = z
  .object({
    sources: z.array(z.unknown()).optional(),
  })
  .loose();

async function rewriteMapSources(mapFile: string): Promise<void> {
  const mapDir = path.dirname(mapFile);
  const parsed = sourceMapSchema.safeParse(
    JSON.parse(await readFile(mapFile, "utf8")),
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
  if (changed) await writeFile(mapFile, JSON.stringify(parsed.data));
}

async function runBatched<T>(
  items: readonly T[],
  batchSize: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  for (let offset = 0; offset < items.length; offset += batchSize) {
    await Promise.all(items.slice(offset, offset + batchSize).map(worker));
  }
}

const injectSummarySchema = z.object({
  modified: z.number(),
  skipped: z.number(),
});

async function injectDebugIds(
  sentryBin: string,
  directory: string,
): Promise<number> {
  const { stdout } = await execFileAsync(
    process.execPath,
    [sentryBin, "sourcemap", "inject", "--json", directory],
    {
      cwd: webRoot,
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
    },
  );
  const parsed = injectSummarySchema.safeParse(JSON.parse(stdout));
  return parsed.success ? parsed.data.modified : 0;
}

async function prepareSentrySourcemaps(): Promise<void> {
  const assetsDir = getWorkerAssetsDir(webRoot);
  const bundleDir = getWorkerBundleDir(webRoot);
  const clientMapsDir = path.join(webRoot, ".cloudflare/sourcemaps/client");
  const sentryBin = resolveSentryCliPath(webRoot);

  // Inject deterministic debug IDs offline so PR CI's cached build output is
  // identical to production and needs no rebuild on main deploy.
  const [clientInjected, serverInjected] = await Promise.all([
    injectDebugIds(sentryBin, assetsDir),
    injectDebugIds(sentryBin, bundleDir),
  ]);
  console.log(
    `[build-cf] injected Sentry debug IDs (${clientInjected} client, ${serverInjected} server)`,
  );

  // Rewrite relative map sources repo-relative so one Sentry code mapping
  // resolves both apps/web and workspace package frames.
  const bundleMaps = walkFiles(bundleDir).filter((file) =>
    file.endsWith(".map"),
  );
  const clientMaps = walkFiles(assetsDir).filter((file) =>
    file.endsWith(".map"),
  );
  await mkdir(clientMapsDir, { recursive: true });
  const clientMapDirs = new Set(
    clientMaps.map((mapFile) =>
      path.dirname(path.join(clientMapsDir, path.relative(assetsDir, mapFile))),
    ),
  );
  await Promise.all(
    [...clientMapDirs].map((dir) => mkdir(dir, { recursive: true })),
  );
  await Promise.all([
    runBatched(bundleMaps, 64, rewriteMapSources),
    runBatched(clientMaps, 64, async (mapFile) => {
      await rewriteMapSources(mapFile);
      const destination = path.join(
        clientMapsDir,
        path.relative(assetsDir, mapFile),
      );
      await rename(mapFile, destination);
    }),
  ]);
}

async function buildCloudflare() {
  if (
    process.env.NX_TASK_TARGET_PROJECT === undefined ||
    process.env.CI !== "true"
  )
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
  await prepareSentrySourcemaps();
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
  const previewBuild = process.env.CUBBY_DEV_PREVIEW_BUILD === "true";
  await Promise.all([
    checkClientBundle(webRoot, previewBuild),
    Promise.resolve().then(() => checkServerClosure(webRoot, previewBuild)),
  ]);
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
    "crates/recipebridge",
    "crates/cubby-media",
    "crates/cubby-html",
    "crates/cookbook-wasm",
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
