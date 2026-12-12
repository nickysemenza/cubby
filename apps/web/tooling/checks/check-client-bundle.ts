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

async function serverCodeLeaks(files: readonly string[]): Promise<string[]> {
  const leaks: string[] = [];
  for (const file of files) {
    if (path.extname(file) !== ".js") continue;
    const code = await readFile(file, "utf8");
    for (const marker of SERVER_ONLY_MARKERS) {
      if (code.includes(marker))
        leaks.push(`${path.basename(file)} contains "${marker}"`);
    }
  }
  return leaks;
}

export async function assertNoServerCodeInClient(
  clientDirectory: string,
): Promise<void> {
  const leaks = await serverCodeLeaks(
    walkFiles(clientDirectory, { includeSymlinks: true }),
  );
  if (leaks.length === 0) return;
  throw new Error(
    `Server-only code leaked into the client bundle:\n  ${leaks.join("\n  ")}\n` +
      "The isomorphic transport split is not being stripped.",
  );
}

// Each recipebridge package carries exports the others lack
// (scripts/ensure.ts wasm --build). Hashed asset names do not say which build an asset
// is, so match on an export name in the binary instead.
const WASM_EXCLUSIONS = [
  { directory: "Worker", forbidden: "open_book" },
  { directory: "client", forbidden: "receipt_verdict" },
  { directory: "client", forbidden: "compact_email_html" },
  { directory: "client", forbidden: "prepare_model_image" },
] as const;

export async function assertWasmSplit(
  clientDirectory: string,
  workerDirectory: string,
): Promise<void> {
  const roots = { client: clientDirectory, Worker: workerDirectory };
  const leaks: string[] = [];
  for (const { directory, forbidden } of WASM_EXCLUSIONS) {
    for (const file of walkFiles(roots[directory], { includeSymlinks: true })) {
      if (path.extname(file) !== ".wasm") continue;
      if ((await readFile(file)).includes(forbidden))
        leaks.push(`${directory} ${path.basename(file)} exports ${forbidden}`);
    }
  }
  if (leaks.length === 0) return;
  throw new Error(
    `A recipebridge wasm package landed in the wrong bundle:\n  ${leaks.join("\n  ")}`,
  );
}

const DEV_ONLY_ROUTES = ["/__dev/", "/__local-storage/s3/", "/cdn-cgi/local/"];

export async function assertNoDevRoutes(directory: string): Promise<void> {
  for (const file of walkFiles(directory, { includeSymlinks: true })) {
    if (path.extname(file) !== ".js") continue;
    const code = await readFile(file, "utf8");
    if (DEV_ONLY_ROUTES.some((route) => code.includes(route))) {
      throw new Error(
        `Local development route leaked into production bundle: ${file}`,
      );
    }
  }
}

function assertNoSourcemapsInClient(clientDirectory: string): void {
  const leaked = walkFiles(clientDirectory, { includeSymlinks: true }).filter(
    (file) => file.endsWith(".map"),
  );
  if (leaked.length === 0) return;
  throw new Error(
    `Client source maps leaked into public assets:\n  ${leaked.slice(0, 10).join("\n  ")}`,
  );
}

export async function checkClientBundle(
  cwd: string,
  previewBuild: boolean,
): Promise<void> {
  const clientDir = getWorkerAssetsDir(cwd);
  const workerDir = getWorkerBundleDir(cwd);
  await Promise.all([
    assertNoServerCodeInClient(clientDir),
    assertWasmSplit(clientDir, workerDir),
    Promise.resolve().then(() => assertNoSourcemapsInClient(clientDir)),
    assertNoDevRoutes(clientDir),
    ...(previewBuild ? [] : [assertNoDevRoutes(workerDir)]),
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
