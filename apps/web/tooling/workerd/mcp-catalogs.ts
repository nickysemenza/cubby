import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  Worker,
  isMainThread,
  parentPort,
  workerData,
} from "node:worker_threads";
import { gzipSync } from "node:zlib";
import { build, type Plugin } from "vite-plus";
import { z } from "zod";

const webRoot = path.resolve(import.meta.dirname, "../..");
const repoRoot = path.resolve(webRoot, "../..");
const defaultCachePath = path.join(
  webRoot,
  "node_modules/.cache/cubby/mcp-catalogs.json",
);

const CACHE_VERSION = 1;
const CACHE_SEED = `cubby-mcp-catalogs-v${CACHE_VERSION}`;

const META_INPUT_FILES = [
  "pnpm-lock.yaml",
  "tsconfig.json",
  "apps/web/tsconfig.base.json",
  "apps/web/tsconfig.json",
  "apps/web/tooling/workerd/mcp-catalogs.ts",
  "apps/web/tooling/workerd/catalog-input.ts",
] as const;

const cacheEntrySchema = z.object({
  version: z.literal(CACHE_VERSION),
  digest: z.string().min(1),
  files: z.array(z.string().min(1)).min(1),
  listing: z.string(),
  agent: z.string(),
});

interface McpCatalogData {
  readonly listing: string;
  readonly agent: string;
}

interface ComputedMcpCatalogs extends McpCatalogData {
  readonly files: readonly string[];
}

interface ResolveMcpCatalogsOptions {
  readonly cachePath?: string;
  readonly repoRoot?: string;
  readonly webRoot?: string;
  readonly fresh?: boolean;
  readonly metaFiles?: readonly string[];
  readonly compute?: () => Promise<ComputedMcpCatalogs>;
}

function normalizeRepoFile(root: string, rawId: string): string | null {
  if (!rawId || rawId.includes("\0")) return null;
  const clean = rawId.replace(/[?#].*$/u, "");
  const absolute = path.isAbsolute(clean) ? clean : path.resolve(root, clean);
  let real: string;
  try {
    real = realpathSync(absolute);
  } catch {
    return null;
  }
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(real);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  const relative = path.relative(root, real).split(path.sep).join("/");
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    return null;
  }
  // Third-party packages are pinned by pnpm-lock.yaml; workspace symlinks
  // already resolved via realpathSync into packages/* or apps/*.
  if (
    relative.startsWith("node_modules/") ||
    relative.includes("/node_modules/")
  ) {
    return null;
  }
  return relative;
}

/** Normalize loaded Vite module IDs and meta files to sorted repo-relative paths. */
export function collectTrackedCatalogFiles(
  root: string,
  loadedIds: Iterable<string>,
  metaFiles: readonly string[] = META_INPUT_FILES,
): string[] {
  const realRoot = existsSync(root) ? realpathSync(root) : path.resolve(root);
  const tracked = new Set<string>();
  for (const id of loadedIds) {
    const normalized = normalizeRepoFile(realRoot, id);
    if (normalized) tracked.add(normalized);
  }
  for (const meta of metaFiles) {
    const normalized = normalizeRepoFile(
      realRoot,
      path.resolve(realRoot, meta),
    );
    if (normalized) tracked.add(normalized);
  }
  return [...tracked].sort();
}

/**
 * SHA-256 over every tracked file's relative path and bytes. Returns `null` if
 * any tracked file is missing or no longer a regular file, forcing a cache miss.
 */
function hashTrackedFiles(
  root: string,
  relativeFiles: readonly string[],
): string | null {
  if (relativeFiles.length === 0) return null;
  const realRoot = existsSync(root) ? realpathSync(root) : path.resolve(root);
  const hash = createHash("sha256");
  hash.update(CACHE_SEED).update("\0");
  for (const relative of relativeFiles) {
    const absolute = path.resolve(realRoot, relative);
    let content: Buffer;
    try {
      if (!lstatSync(absolute).isFile()) return null;
      content = readFileSync(absolute);
    } catch {
      return null;
    }
    hash.update(relative).update("\0").update(content).update("\0");
  }
  return hash.digest("hex");
}

function readCachedCatalogs(
  cachePath: string,
  root: string,
  metaFiles: readonly string[],
): (McpCatalogData & { fileCount: number }) | null {
  if (!existsSync(cachePath)) return null;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(readFileSync(cachePath, "utf8"));
  } catch {
    return null;
  }
  const parsed = cacheEntrySchema.safeParse(parsedJson);
  if (!parsed.success) return null;

  const realRoot = existsSync(root) ? realpathSync(root) : path.resolve(root);
  const trackedSet = new Set(parsed.data.files);
  for (const meta of metaFiles) {
    const normalized = normalizeRepoFile(
      realRoot,
      path.resolve(realRoot, meta),
    );
    if (normalized && !trackedSet.has(normalized)) return null;
  }

  const currentDigest = hashTrackedFiles(realRoot, parsed.data.files);
  if (!currentDigest || currentDigest !== parsed.data.digest) return null;
  return {
    listing: parsed.data.listing,
    agent: parsed.data.agent,
    fileCount: parsed.data.files.length,
  };
}

function writeCachedCatalogs(
  cachePath: string,
  root: string,
  files: readonly string[],
  data: McpCatalogData,
): void {
  const digest = hashTrackedFiles(root, files);
  if (!digest) return;
  mkdirSync(path.dirname(cachePath), { recursive: true });
  const tempPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(
    tempPath,
    JSON.stringify({
      version: CACHE_VERSION,
      digest,
      files,
      listing: data.listing,
      agent: data.agent,
    }),
  );
  renameSync(tempPath, cachePath);
}

/**
 * Bundle and evaluate the real catalogs once with Rolldown SSR. MCP handlers
 * use import.meta.glob, TS paths, and WASM, so a bare Node import cannot load
 * them; bundling in Rust avoids Vite dev's per-module transform overhead while
 * tracking every module in the graph. No HTTP listener, credentials, or
 * database are needed.
 */
async function computeCatalogs(
  root: string,
  appRoot: string,
  metaFiles: readonly string[],
): Promise<ComputedMcpCatalogs> {
  const loadedIds = new Set<string>();
  const outDir = mkdtempSync(path.join(tmpdir(), "cubby-mcp-catalogs-"));
  try {
    await build({
      root: appRoot,
      configFile: false,
      envDir: false,
      logLevel: "silent",
      resolve: { tsconfigPaths: true },
      plugins: [
        {
          name: "cubby-mcp-catalogs-track-inputs",
          load(id) {
            loadedIds.add(id);
          },
          transform(_code, id) {
            loadedIds.add(id);
          },
          buildEnd() {
            for (const id of this.getModuleIds()) loadedIds.add(id);
          },
        },
      ],
      define: {
        __CF_WORKERS__: "true",
        "process.env.R2_BUCKET_NAME": JSON.stringify("build"),
        "process.env.R2_PUBLIC_URL": JSON.stringify("https://example.invalid"),
        "process.env.BETTER_AUTH_SECRET": JSON.stringify(
          "catalog-build-only-no-real-identity",
        ),
      },
      build: {
        ssr: "/tooling/workerd/catalog-input.ts",
        ssrEmitAssets: true,
        outDir,
        emptyOutDir: true,
        minify: false,
        sourcemap: false,
        write: true,
        reportCompressedSize: false,
        rolldownOptions: {
          external: [/^cloudflare:/u],
        },
      },
    });
    const entry = (await import(
      pathToFileURL(path.join(outDir, "catalog-input.js")).href
    )) as {
      catalogInput: () => Promise<{ listing: string; agent: string }>;
    };
    const { listing, agent } = await entry.catalogInput();
    return {
      listing: gzipSync(listing).toString("base64"),
      agent,
      files: collectTrackedCatalogFiles(root, loadedIds, metaFiles),
    };
  } finally {
    rmSync(outDir, { recursive: true, force: true, maxRetries: 5 });
  }
}

/**
 * Resolve precomputed MCP catalogs, reusing the local content-hashed cache when
 * every tracked module and lockfile input is unchanged.
 */
export async function resolveMcpCatalogs(
  options: ResolveMcpCatalogsOptions = {},
): Promise<McpCatalogData & { cached: boolean; fileCount: number }> {
  const root = options.repoRoot ?? repoRoot;
  const appRoot = options.webRoot ?? webRoot;
  const cachePath = options.cachePath ?? defaultCachePath;
  const fresh = options.fresh ?? Boolean(process.env.CUBBY_FRESH);
  const metaFiles = options.metaFiles ?? META_INPUT_FILES;

  if (!fresh) {
    const cached = readCachedCatalogs(cachePath, root, metaFiles);
    if (cached) {
      return { ...cached, cached: true };
    }
  }

  const computed = options.compute
    ? await options.compute()
    : await computeCatalogs(root, appRoot, metaFiles);
  const trackedFiles = collectTrackedCatalogFiles(
    root,
    computed.files,
    metaFiles,
  );
  writeCachedCatalogs(cachePath, root, trackedFiles, {
    listing: computed.listing,
    agent: computed.agent,
  });
  return {
    listing: computed.listing,
    agent: computed.agent,
    cached: false,
    fileCount: trackedFiles.length,
  };
}

type WorkerResultMessage =
  | {
      readonly ok: true;
      readonly result: McpCatalogData & { cached: boolean; fileCount: number };
    }
  | {
      readonly ok: false;
      readonly message: string;
      readonly stack?: string;
    };

function resolveMcpCatalogsInWorker(
  fresh: boolean,
): Promise<McpCatalogData & { cached: boolean; fileCount: number }> {
  const workerScript = pathToFileURL(
    path.join(webRoot, "tooling/workerd/mcp-catalogs.ts"),
  );
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerScript, {
      workerData: { cubbyMcpCatalogsWorker: true, fresh },
    });
    let settled = false;
    worker.on("message", (msg: WorkerResultMessage) => {
      if (settled) return;
      settled = true;
      if (msg.ok) {
        resolve(msg.result);
      } else {
        const err = new Error(msg.message);
        if (msg.stack) err.stack = msg.stack;
        reject(err);
      }
    });
    worker.on("error", (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err instanceof Error ? err : new Error(String(err)));
    });
    worker.on("exit", (code) => {
      if (settled) return;
      settled = true;
      reject(
        new Error(
          `[mcp-catalogs] worker exited unexpectedly with code ${code}`,
        ),
      );
    });
  });
}

if (
  !isMainThread &&
  workerData &&
  typeof workerData === "object" &&
  (workerData as { cubbyMcpCatalogsWorker?: unknown })
    .cubbyMcpCatalogsWorker === true
) {
  const fresh = Boolean((workerData as { fresh?: unknown }).fresh);
  resolveMcpCatalogs({ fresh })
    .then((result) => {
      parentPort?.postMessage(
        {
          ok: true,
          result,
        } satisfies WorkerResultMessage,
        [],
      );
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      const stack = error instanceof Error ? error.stack : undefined;
      parentPort?.postMessage(
        {
          ok: false,
          message,
          stack,
        } satisfies WorkerResultMessage,
        [],
      );
    });
}

/** Development and tests compile live data. The Worker ships only the results. */
export function precomputeMcpCatalogs(): Plugin {
  let data: Promise<McpCatalogData> | undefined;
  const loadCatalogs = () => {
    data ??= (async () => {
      const started = performance.now();
      const fresh = Boolean(process.env.CUBBY_FRESH);
      if (!fresh) {
        const cached = readCachedCatalogs(
          defaultCachePath,
          repoRoot,
          META_INPUT_FILES,
        );
        if (cached) {
          const elapsedMs = Math.round(performance.now() - started);
          console.log(
            `[mcp-catalogs] cache hit (${elapsedMs} ms, ${cached.fileCount} tracked files)`,
          );
          return { listing: cached.listing, agent: cached.agent };
        }
      }
      // Run cache-miss / CUBBY_FRESH recomputation on a dedicated worker thread
      // so createServer + ssrLoadModule overlaps with the client build and SSR
      // transform without contending for Vite's main-thread event loop.
      const resolved = await resolveMcpCatalogsInWorker(fresh);
      const elapsedMs = Math.round(performance.now() - started);
      console.log(
        `[mcp-catalogs] ${resolved.cached ? "cache hit" : "computed"} (${elapsedMs} ms, ${resolved.fileCount} tracked files)`,
      );
      return { listing: resolved.listing, agent: resolved.agent };
    })();
    return data;
  };
  return {
    name: "cubby-mcp-catalogs",
    apply: "build",
    enforce: "pre",
    applyToEnvironment: (environment) => environment.name === "ssr",
    configResolved() {
      // Kick off catalog resolution before the client build begins so fresh
      // builds finish off the critical path before the SSR load hook needs it.
      void loadCatalogs().catch(() => {
        // Error is surfaced when the SSR load hook awaits `loadCatalogs()`.
      });
    },
    load: {
      filter: {
        id: /\/src\/server\/mcp\/(?:agent-tool-catalog\.compile|tools\/tool-list-data)\.ts$/,
      },
      async handler(id) {
        if (this.environment.name !== "ssr") return;
        if (id.endsWith("/src/server/mcp/agent-tool-catalog.compile.ts")) {
          const { agent } = await loadCatalogs();
          return `export function compileAgentToolCatalog(){return JSON.parse(${JSON.stringify(agent)})}`;
        }
        if (id.endsWith("/src/server/mcp/tools/tool-list-data.ts")) {
          const { listing } = await loadCatalogs();
          return `export const packedToolList = ${JSON.stringify(listing)};`;
        }
      },
    },
  };
}
