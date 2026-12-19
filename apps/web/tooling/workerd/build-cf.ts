import {
  getWorkerAssetsDir,
  getWorkerBundleDir,
  readBuildOutput,
  writeWorkerConfig,
} from "@cloudflare/build-output-utils";
import { execFile, execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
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

  // `checkClientBundle` checks assets, wasm, dev routes, and that no client
  // `.map` files remain; it never reads server `.map` files, so it can overlap
  // with rewriting server maps once both debug-ID injections finish.
  const serverMapsRewritten = serverInjectedPromise.then(async () => {
    const bundleMaps = walkFiles(bundleDir).filter((file) =>
      file.endsWith(".map"),
    );
    await runBatched(bundleMaps, 64, rewriteMapSources);
  });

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
    serverMapsRewritten.then(() => checkServerClosure(webRoot, false)),
  ]);
}

async function buildCloudflare() {
  // Prepare before clearing the previous build. Vite shares the same marker.
  await prepareWebArtifacts("CUBBY_VITE_ENSURED");
  clearPreviewBuildStamp(webRoot);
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
