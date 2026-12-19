import {
  getWorkerAssetsDir,
  getWorkerBundleDir,
  readBuildOutput,
  writeWorkerConfig,
} from "@cloudflare/build-output-utils";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import { prepareWebArtifacts } from "../../../../tools/ensure.ts";
import { runOrThrow } from "cubby/tooling/run";
import { walkFiles } from "cubby/tooling/tree-digest";
import { checkClientBundle } from "../checks/check-client-bundle.ts";
import { checkServerClosure } from "../checks/check-server-closure.ts";
import { clearPreviewBuildStamp } from "../dev/preview-build-stamp.ts";
import { resolveSentryCliPath } from "./sentry-cli-path.ts";

const execFileAsync = promisify(execFile);

const webRoot = path.resolve(import.meta.dirname, "../..");
const repoRoot = path.resolve(webRoot, "../..");
const run = (command: string, args: string[], env = process.env) => {
  execFileSync(command, args, { cwd: webRoot, stdio: "inherit", env });
};

function resolveCfBin(): string {
  const localBin = path.join(webRoot, "node_modules/.bin/cf");
  if (existsSync(localBin)) return localBin;
  const rootBin = path.join(repoRoot, "node_modules/.bin/cf");
  if (existsSync(rootBin)) return rootBin;
  return "cf";
}

async function rewriteMapSources(mapFile: string): Promise<string[] | null> {
  const mapDir = path.dirname(mapFile);
  const parsed: unknown = JSON.parse(await readFile(mapFile, "utf8"));
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("sources" in parsed) ||
    !Array.isArray((parsed as { sources?: unknown }).sources)
  ) {
    return null;
  }
  const mapRecord = parsed as { sources: unknown[] };
  let changed = false;
  const rewritten = mapRecord.sources.map((entry) => {
    if (typeof entry !== "string" || !/^\.\.?\//u.test(entry)) return entry;
    changed = true;
    return path
      .relative(repoRoot, path.resolve(mapDir, entry))
      .split(path.sep)
      .join("/");
  });
  if (changed) {
    mapRecord.sources = rewritten;
    await writeFile(mapFile, JSON.stringify(mapRecord));
  }
  return rewritten
    .filter((source): source is string => typeof source === "string")
    .map((source) => source.replaceAll("\\", "/"));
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

async function prepareClientSourcemaps(
  sentryBin: string,
  assetsDir: string,
  clientMapsDir: string,
): Promise<number> {
  const clientInjected = await injectDebugIds(sentryBin, assetsDir);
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
  await runBatched(clientMaps, 64, async (mapFile) => {
    await rewriteMapSources(mapFile);
    const destination = path.join(
      clientMapsDir,
      path.relative(assetsDir, mapFile),
    );
    await rename(mapFile, destination);
  });
  return clientInjected;
}

async function stripSourcemapsFromWorkerConfig(): Promise<void> {
  // Sentry owns maps. Keep bundle maps for Sentry/diagnostics, but do not
  // upload them again through cf (the combined map exceeds Cloudflare's limit).
  const output = await readBuildOutput(webRoot);
  await Promise.all(
    Object.entries(output.workers).map(async ([directoryName, worker]) => {
      const { manifest, ...config } = worker.config;
      if (!manifest) return;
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
    }),
  );
}

async function finalizeProductionOutput(): Promise<void> {
  const assetsDir = getWorkerAssetsDir(webRoot);
  const bundleDir = getWorkerBundleDir(webRoot);
  const clientMapsDir = path.join(webRoot, ".cloudflare/sourcemaps/client");
  const sentryBin = resolveSentryCliPath(webRoot);

  // Inject deterministic debug IDs offline so PR CI's cached build output is
  // identical to production and needs no rebuild on main deploy. Rewrite
  // relative map sources repo-relative so one Sentry code mapping resolves both
  // apps/web and workspace package frames.
  const clientMapsReady = prepareClientSourcemaps(
    sentryBin,
    assetsDir,
    clientMapsDir,
  );
  const serverInjectedPromise = injectDebugIds(sentryBin, bundleDir);
  const configStripped = stripSourcemapsFromWorkerConfig();
  // Attach noop rejection handlers to background promises that are awaited
  // after `clientMapsReady` / `readChunksAsync` so an early failure never
  // triggers Node's `unhandledRejection` while still rejecting `Promise.all`.
  configStripped.catch(() => {});

  // Rewrite server map sources repo-relative while collecting each chunk's
  // rewritten sources in memory so `checkServerClosure` can overlap `.js`
  // scanning with map rewriting and verify bans without re-reading `.map` files.
  const serverMapsRewritten = serverInjectedPromise.then(async () => {
    const bundleMaps = walkFiles(bundleDir).filter((file) =>
      file.endsWith(".map"),
    );
    const rewrittenSources = new Map<string, readonly string[]>();
    await runBatched(bundleMaps, 64, async (mapFile) => {
      const sources = await rewriteMapSources(mapFile);
      if (sources) {
        const jsRel = path
          .relative(bundleDir, mapFile.slice(0, -".map".length))
          .split(path.sep)
          .join("/");
        rewrittenSources.set(jsRel, sources);
      }
    });
    return rewrittenSources;
  });
  serverMapsRewritten.catch(() => {});

  // Start Worker chunk reading + Faker/Orchestrion/closure graph tracing as
  // soon as server debug IDs are injected, overlapping with `rewriteMapSources`.
  const serverClosureChecked = serverInjectedPromise.then(() =>
    checkServerClosure(webRoot, false, {
      mapSourcesPromise: serverMapsRewritten,
    }),
  );
  serverClosureChecked.catch(() => {});

  const [clientInjected, serverInjected] = await Promise.all([
    clientMapsReady,
    serverInjectedPromise,
  ]);
  console.log(
    `[build-cf] injected Sentry debug IDs (${clientInjected} client, ${serverInjected} server)`,
  );

  await Promise.all([
    configStripped,
    checkClientBundle(webRoot, false),
    serverClosureChecked,
  ]);
}

async function buildCloudflare() {
  // Prepare before clearing the previous build. Vite shares the same marker.
  await prepareWebArtifacts("CUBBY_VITE_ENSURED");
  clearPreviewBuildStamp(webRoot);
  // Under `vp run build-cf`, the `clean-worker` prerequisite already removed
  // `.cloudflare/output` and `.cloudflare/sourcemaps`; keep cleanup for direct
  // `build:cf` invocations outside the task graph.
  if (process.env.CUBBY_TASK !== "1") {
    rmSync(path.join(webRoot, ".cloudflare/output"), {
      recursive: true,
      force: true,
    });
    rmSync(path.join(webRoot, ".cloudflare/sourcemaps"), {
      recursive: true,
      force: true,
    });
  }
  run(resolveCfBin(), ["build"], {
    ...process.env,
    DEPLOY_TARGET: "cloudflare",
    NODE_ENV: "production",
  });
  const previewBuild = process.env.CUBBY_DEV_PREVIEW_BUILD === "true";
  if (previewBuild) {
    await checkClientBundle(webRoot, true);
  } else {
    await finalizeProductionOutput();
  }
}

/**
 * Make the built Worker current. The build-cf task owns staleness: its key is
 * the build's content inputs, so a current build is a cache hit (restored
 * into cleared outputs) and any input change rebuilds the complete
 * client/Worker pair.
 */
export const buildWebWorker = (signal?: AbortSignal) =>
  runOrThrow("pnpm", ["run", "build"], {
    cwd: repoRoot,
    stdio: "inherit",
    signal,
    describe: (status) => `Web build failed with exit ${status}`,
  });

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  await buildCloudflare();
}
