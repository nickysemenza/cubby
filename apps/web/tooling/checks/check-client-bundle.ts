/**
 * Verifies no server-only code leaked into the client bundle (native Build Output assets).
 *
 * The only remaining guard (after the service worker's removal) that
 * drizzle/HYPERDRIVE never reach a browser — the isomorphic transport split
 * must strip them from every client-bound chunk.
 */

import {
  getWorkerAssetsDir,
  getWorkerBundleDir,
} from "@cloudflare/build-output-utils";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { walkFiles } from "cubby/tooling/tree-digest";

const SERVER_ONLY_MARKERS = ["drizzle-orm", "HYPERDRIVE"];
const READ_CONCURRENCY = 64;

async function mapBatched<T, R>(
  items: readonly T[],
  batchSize: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (let offset = 0; offset < items.length; offset += batchSize) {
    const batchResults = await Promise.all(
      items.slice(offset, offset + batchSize).map(worker),
    );
    results.push(...batchResults);
  }
  return results;
}

interface ScannedDirectory {
  readonly jsFiles: readonly string[];
  readonly wasmFiles: readonly string[];
  readonly mapFiles: readonly string[];
}

function scanDirectory(directory: string): ScannedDirectory {
  const jsFiles: string[] = [];
  const wasmFiles: string[] = [];
  const mapFiles: string[] = [];
  for (const file of walkFiles(directory, { includeSymlinks: true })) {
    if (file.endsWith(".js")) jsFiles.push(file);
    else if (file.endsWith(".wasm")) wasmFiles.push(file);
    else if (file.endsWith(".map")) mapFiles.push(file);
  }
  return { jsFiles, wasmFiles, mapFiles };
}

// Each recipebridge package carries exports the others lack
// (tools/ensure.ts wasm --build). Hashed asset names do not say which build an asset
// is, so match on an export name in the binary instead.
const WASM_EXCLUSIONS = [
  { directory: "Worker", forbidden: "open_book" },
  { directory: "client", forbidden: "compact_email_html" },
  { directory: "client", forbidden: "prepare_model_image" },
] as const;

async function checkWasmSplitFiles(
  clientWasmFiles: readonly string[],
  workerWasmFiles: readonly string[],
): Promise<void> {
  const files = [
    ...clientWasmFiles.map((file) => ({ file, directory: "client" })),
    ...workerWasmFiles.map((file) => ({ file, directory: "Worker" })),
  ];
  const results = await mapBatched(
    files,
    READ_CONCURRENCY,
    async ({ file, directory }) => {
      const bytes = await readFile(file);
      const module = new WebAssembly.Module(bytes);
      const names = new Set(
        WebAssembly.Module.exports(module).map(({ name }) => name),
      );
      return WASM_EXCLUSIONS.filter(
        (rule) => rule.directory === directory && names.has(rule.forbidden),
      ).map(
        ({ forbidden }) =>
          `${directory} ${path.basename(file)} exports ${forbidden}`,
      );
    },
  );
  const leaks = results.flat();
  if (leaks.length === 0) return;
  throw new Error(
    `A recipebridge wasm package landed in the wrong bundle:\n  ${leaks.join("\n  ")}`,
  );
}

const DEV_ONLY_ROUTES = ["/__dev/", "/__local-storage/s3/", "/cdn-cgi/local/"];

const hasDevRoute = (code: string) =>
  DEV_ONLY_ROUTES.some((route) => code.includes(route));

function assertNoDevRoute(leaked: string | null | undefined): void {
  if (leaked)
    throw new Error(
      `Local development route leaked into production bundle: ${leaked}`,
    );
}

async function checkNoDevRoutesInFiles(
  jsFiles: readonly string[],
): Promise<void> {
  const hits = await mapBatched(jsFiles, READ_CONCURRENCY, async (file) =>
    hasDevRoute(await readFile(file, "utf8")) ? file : null,
  );
  assertNoDevRoute(hits.find((file) => file !== null));
}

function assertNoSourcemaps(mapFiles: readonly string[]): void {
  if (mapFiles.length === 0) return;
  throw new Error(
    `Client source maps leaked into public assets:\n  ${mapFiles.slice(0, 10).join("\n  ")}`,
  );
}

export async function checkClientBundle(
  cwd: string,
  previewBuild: boolean,
): Promise<void> {
  const clientDir = getWorkerAssetsDir(cwd);
  const workerDir = getWorkerBundleDir(cwd);
  // Single directory walk per root and a single read per client/worker JS file.
  const clientScan = scanDirectory(clientDir);
  const workerScan = scanDirectory(workerDir);
  assertNoSourcemaps(clientScan.mapFiles);

  const clientJsCheck = mapBatched(
    clientScan.jsFiles,
    READ_CONCURRENCY,
    async (file) => {
      const code = await readFile(file, "utf8");
      const serverLeaks: string[] = [];
      for (const marker of SERVER_ONLY_MARKERS) {
        if (code.includes(marker))
          serverLeaks.push(`${path.basename(file)} contains "${marker}"`);
      }
      const devRouteLeak = hasDevRoute(code) ? file : null;
      return { serverLeaks, devRouteLeak };
    },
  ).then((results) => {
    const serverLeaks = results.flatMap((result) => result.serverLeaks);
    if (serverLeaks.length > 0) {
      throw new Error(
        `Server-only code leaked into the client bundle:\n  ${serverLeaks.join("\n  ")}\n` +
          "The isomorphic transport split is not being stripped.",
      );
    }
    const devRouteLeak = results.find(
      (result) => result.devRouteLeak !== null,
    )?.devRouteLeak;
    assertNoDevRoute(devRouteLeak);
  });

  await Promise.all([
    clientJsCheck,
    checkWasmSplitFiles(clientScan.wasmFiles, workerScan.wasmFiles),
    ...(previewBuild ? [] : [checkNoDevRoutesInFiles(workerScan.jsFiles)]),
  ]);
  console.log(
    "[check-client-bundle] no server-only code, misplaced wasm, or dev routes in production output",
  );
}

const invokedPath = process.argv[1]
  ? pathToFileURL(path.resolve(process.argv[1])).href
  : undefined;
if (invokedPath === import.meta.url) {
  await checkClientBundle(
    process.cwd(),
    process.env.CUBBY_DEV_PREVIEW_BUILD === "true",
  );
}
