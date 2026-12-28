import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { globSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vite-plus/test";
import { typeChecker } from "cubby/tooling/type-checker";

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function listProgramFiles(tsconfigName: string): string[] {
  return execFileSync(
    process.execPath,
    [typeChecker, "--listFilesOnly", "-p", resolve(webRoot, tsconfigName)],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  )
    .split("\n")
    .filter((line) => line.length > 0);
}

const toWebRelative = (files: readonly string[]): Set<string> =>
  new Set(
    files
      .map((file) => relative(webRoot, file).replaceAll("\\", "/"))
      .filter((rel) => !rel.startsWith("../")),
  );

// Pure contract, metadata, and Start middleware modules reachable from browser
// code without pulling Drizzle, Better Auth server runtime, MCP, or Worker Env.
const ALLOWED_BROWSER_SERVER_FILES = new Set([
  "src/domains/product/server/repo/catalog-table-finalize.ts",
  "src/domains/product/server/repo/identity-review-reason.ts",
  "src/domains/run/server/repo/import-review-expiry.ts",
  "src/domains/run/server/repo/purpose-policy-rules.ts",
  "src/domains/run/server/repo/report-run.ts",
  "src/domains/run/server/repo/run-report-types.ts",
  "src/domains/run/server/run-phrases.ts",
  "src/server/entity-kernel/contracts.ts",
  "src/server/entity-kernel/metadata/immutable-slice.ts",
  "src/server/entity-kernel/metadata/loaders.ts",
  "src/server/generated/entity-bindings.gen.ts",
  "src/server/generated/entity-kernel-entities.gen.ts",
  "src/server/generated/entity-relation-contracts.gen.ts",
  "src/server/generic/entity-report/repo/record-items.ts",
  "src/server/generic/problems/repo/problem-filter-semantics.ts",
  "src/server/http/apple-client-gate.ts",
  "src/server/http/routes/route-stubs.gen.ts",
  "src/server/lib/apple-app-version.ts",
  "src/server/observability/span.ts",
  "src/server/observability/tracing.ts",
  "src/server/operation-runtime/middleware/native-workspace.ts",
  "src/server/operation-runtime/middleware/private-server-functions.ts",
  "src/server/operation-runtime/middleware/tracing.ts",
  "src/server/worker/response-headers.ts",
  "src/start.ts",
]);

// Shrink-only baseline of pre-existing `.tsx` tests shadowed by same-basename
// `.ts` siblings in the same tsconfig (`src/domains/plot/ui`).
const SHADOWED_SIBLING_TSX = new Set([
  "src/domains/plot/ui/plot-facets.unit.test.tsx",
  "src/domains/plot/ui/plot-highlight.unit.test.tsx",
  "src/domains/plot/ui/plot-ledger.unit.test.tsx",
  "src/domains/plot/ui/plot-relationship.unit.test.tsx",
]);

test("split browser and server tsconfigs cover every apps/web source file and stay decoupled", () => {
  const browserFiles = listProgramFiles("tsconfig.browser.json");
  const serverFiles = listProgramFiles("tsconfig.server.json");

  const browserRel = toWebRelative(browserFiles);
  const serverRel = toWebRelative(serverFiles);

  // 1. Complete coverage of every .ts/.tsx file under apps/web.
  const allWebSources = globSync(["**/*.ts", "**/*.tsx"], {
    cwd: webRoot,
    exclude: ["node_modules/**", "dist/**", "artifacts/**", ".cloudflare/**"],
  })
    .map((file) => file.replaceAll("\\", "/"))
    .sort();
  const allWebSourceSet = new Set(allWebSources);
  const staleShadowed = [...SHADOWED_SIBLING_TSX].filter(
    (file) =>
      !allWebSourceSet.has(file) || browserRel.has(file) || serverRel.has(file),
  );
  assert.deepEqual(
    staleShadowed,
    [],
    `Remove obsolete entries from SHADOWED_SIBLING_TSX:\n${staleShadowed.join("\n")}`,
  );
  const uncovered = allWebSources.filter(
    (file) =>
      !browserRel.has(file) &&
      !serverRel.has(file) &&
      !SHADOWED_SIBLING_TSX.has(file),
  );
  assert.deepEqual(
    uncovered,
    [],
    `Files in apps/web not covered by tsconfig.browser.json or tsconfig.server.json:\n${uncovered.join("\n")}`,
  );

  // 2. Browser program must not reach Drizzle, Workers types, or server implementations.
  const leakedBrowserServer = [...browserRel]
    .filter(
      (file) =>
        /^src\/(?:server\/|domains\/[^/]+\/server\/|start\.ts$|server\.ts$|env\.ts$)/u.test(
          file,
        ) && !ALLOWED_BROWSER_SERVER_FILES.has(file),
    )
    .sort();
  assert.deepEqual(
    leakedBrowserServer,
    [],
    `Server implementations leaked into tsconfig.browser.json (put behind a #web/* boundary or move the test to tsconfig.server.json):\n${leakedBrowserServer.join("\n")}`,
  );

  const leakedBrowserPackages = browserFiles.filter(
    (file) =>
      file.includes("/drizzle-orm/") ||
      file.includes("/@modelcontextprotocol/") ||
      file.includes("/miniflare/") ||
      file.includes("/wrangler/"),
  );
  assert.deepEqual(
    leakedBrowserPackages,
    [],
    `Server-only packages leaked into tsconfig.browser.json:\n${leakedBrowserPackages.slice(0, 10).join("\n")}`,
  );

  // 3. Server program must not reach routeTree.gen.ts, router.tsx, routes, or the UI feature registry.
  const leakedServerRoutes = [...serverRel]
    .filter((file) =>
      /^src\/(?:routes\/|routeTree\.gen\.ts$|router\.tsx$|domains\/registry\.tsx$)/u.test(
        file,
      ),
    )
    .sort();
  assert.deepEqual(
    leakedServerRoutes,
    [],
    `Browser route/UI registry files leaked into tsconfig.server.json:\n${leakedServerRoutes.join("\n")}`,
  );
});

test("tools/tsc.ts refuses -p on the solution tsconfig without -b", () => {
  const result = spawnSync(
    process.execPath,
    [typeChecker, "--noEmit", "-p", resolve(webRoot, "tsconfig.json")],
    { encoding: "utf8" },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /solution tsconfig/u);
});
