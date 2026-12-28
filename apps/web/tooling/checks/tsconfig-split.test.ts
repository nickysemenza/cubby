import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { globSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vite-plus/test";
import { typeChecker } from "cubby/tooling/type-checker";

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function listProgramFiles(tsconfigPath: string): string[] {
  return execFileSync(
    process.execPath,
    [typeChecker, "--listFilesOnly", "-p", tsconfigPath],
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
  "src/domains/run/server/run-control-rules.ts",
  "src/domains/run/server/run-phrases.ts",
  "src/server/entity-kernel/contracts.ts",
  "src/server/entity-kernel/metadata/immutable-slice.ts",
  "src/server/entity-kernel/metadata/loaders.ts",
  "src/server/generated/entity-bindings.gen.ts",
  "src/server/generated/entity-kernel-entities.gen.ts",
  "src/server/generated/entity-relation-contracts.gen.ts",
  "src/server/generic/actions/entity-action-states.ts",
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

test("split browser, server, and tooling tsconfigs cover every apps/web source file and stay decoupled", () => {
  const browserFiles = listProgramFiles(
    resolve(webRoot, "tsconfig.browser.json"),
  );
  const serverFiles = listProgramFiles(
    resolve(webRoot, "tsconfig.server.json"),
  );
  const toolingFiles = listProgramFiles(
    resolve(webRoot, "tsconfig.tooling.json"),
  );
  const rootFiles = listProgramFiles(resolve(webRoot, "../../tsconfig.json"));

  const browserRel = toWebRelative(browserFiles);
  const serverRel = toWebRelative(serverFiles);
  const toolingRel = toWebRelative(toolingFiles);
  const rootRel = toWebRelative(rootFiles);

  // 1. Complete coverage of every .ts/.tsx file under apps/web with zero exemptions.
  const allWebSources = globSync(["**/*.ts", "**/*.tsx"], {
    cwd: webRoot,
    exclude: ["node_modules/**", "dist/**", "artifacts/**", ".cloudflare/**"],
  })
    .map((file) => file.replaceAll("\\", "/"))
    .sort();
  const uncovered = allWebSources.filter(
    (file) =>
      !browserRel.has(file) &&
      !serverRel.has(file) &&
      !toolingRel.has(file) &&
      !rootRel.has(file),
  );
  assert.deepEqual(
    uncovered,
    [],
    `Files in apps/web not covered by browser, server, tooling, or root tsconfigs:\n${uncovered.join("\n")}`,
  );

  // 2. Browser program must not reach Drizzle, MCP, wrangler/miniflare, generator, or server implementations.
  const leakedBrowserServer = [...browserRel]
    .filter(
      (file) =>
        /^(?:src\/(?:server\/|domains\/[^/]+\/server\/|start\.ts$|server\.ts$|env\.ts$)|generator\/)/u.test(
          file,
        ) && !ALLOWED_BROWSER_SERVER_FILES.has(file),
    )
    .sort();
  assert.deepEqual(
    leakedBrowserServer,
    [],
    `Server implementations or generator files leaked into tsconfig.browser.json (put behind a #web/* boundary or move the test):\n${leakedBrowserServer.join("\n")}`,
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

  // 3. Server program must not reach browser UI, React TSX files, routeTree.gen.ts, router.tsx, routes, UI registry, generator, or browser/build-only packages.
  const leakedServerFiles = [...serverRel]
    .filter((file) =>
      /^(?:src\/(?:routes\/|routeTree\.gen\.ts$|router\.tsx$|domains\/registry\.tsx$|ui\/|domains\/[^/]+\/ui\/|.*\.tsx$)|generator\/)/u.test(
        file,
      ),
    )
    .sort();
  assert.deepEqual(
    leakedServerFiles,
    [],
    `Browser UI, route/UI registry, or generator files leaked into tsconfig.server.json:\n${leakedServerFiles.join("\n")}`,
  );

  const leakedServerPackages = serverFiles.filter(
    (file) =>
      file.includes("/drizzle-kit/") ||
      file.includes("/@cloudflare/vite-plugin/") ||
      file.includes("/@playwright/test/") ||
      file.includes("/@tanstack/react-table/") ||
      file.includes("/@base-ui/react/") ||
      file.includes("/@dnd-kit/"),
  );
  assert.deepEqual(
    leakedServerPackages,
    [],
    `Browser- or tooling-only packages leaked into tsconfig.server.json:\n${leakedServerPackages.slice(0, 10).join("\n")}`,
  );
});

test("tools/tsc.ts refuses -p on the solution tsconfig without -b while allowing --version", () => {
  const refused = spawnSync(
    process.execPath,
    [typeChecker, "--noEmit", "-p", resolve(webRoot, "tsconfig.json")],
    { encoding: "utf8" },
  );
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /solution tsconfig/u);

  const version = spawnSync(process.execPath, [typeChecker, "--version"], {
    cwd: webRoot,
    encoding: "utf8",
  });
  assert.equal(version.status, 0);
});
