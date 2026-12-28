import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "vite-plus/test";

import {
  collectTrackedCatalogFiles,
  resolveMcpCatalogs,
} from "./mcp-catalogs.ts";

function writeFile(root: string, rel: string, content: string): string {
  const abs = path.join(root, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content);
  return abs;
}

function createSyntheticRepo(root: string): void {
  writeFile(root, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  writeFile(root, "tsconfig.json", "{}\n");
  writeFile(root, "apps/web/tsconfig.base.json", "{}\n");
  writeFile(root, "apps/web/tsconfig.json", "{}\n");
  writeFile(root, "apps/web/tooling/workerd/mcp-catalogs.ts", "// plugin\n");
  writeFile(root, "apps/web/tooling/workerd/catalog-input.ts", "// entry\n");
  writeFile(
    root,
    "apps/web/src/contracts/purchase.contract.ts",
    "export const purchaseContract = { v: 1 };\n",
  );
  writeFile(
    root,
    "apps/web/src/server/mcp/tools/tool-catalog.ts",
    "export const catalogVersion = 1;\n",
  );
  writeFile(
    root,
    "packages/schemas/src/mcp-tools.ts",
    "export const toolNames = ['entity'];\n",
  );
  writeFile(
    root,
    "apps/web/src/domains/purchase/ui/slots.tsx",
    "export const Runs = () => null;\n",
  );
}

test("mcp-catalogs cache hits on unrelated UI edits and misses on tracked input, meta, deletion, fresh, or corruption", async (t) => {
  const sandbox = mkdtempSync(path.join(tmpdir(), "cubby-mcp-catalogs-"));
  t.onTestFinished(() =>
    rmSync(sandbox, { recursive: true, force: true, maxRetries: 5 }),
  );
  const root = path.join(sandbox, "repo");
  createSyntheticRepo(root);
  const cachePath = path.join(sandbox, "cache/mcp-catalogs.json");

  const trackedInputs = [
    path.join(root, "apps/web/src/contracts/purchase.contract.ts"),
    path.join(root, "apps/web/src/server/mcp/tools/tool-catalog.ts"),
    path.join(root, "packages/schemas/src/mcp-tools.ts"),
  ];

  let computeCalls = 0;
  const compute = async () => {
    computeCalls += 1;
    return {
      listing: `listing-v${computeCalls}`,
      agent: `{"v":${computeCalls}}`,
      files: trackedInputs,
    };
  };

  // 1. Cold miss computes and writes cache.
  const first = await resolveMcpCatalogs({
    repoRoot: root,
    cachePath,
    fresh: false,
    compute,
  });
  assert.equal(first.cached, false);
  assert.equal(first.listing, "listing-v1");
  assert.equal(first.agent, '{"v":1}');
  assert.equal(computeCalls, 1);

  // 2. Identical inputs produce a cache hit without calling compute.
  const second = await resolveMcpCatalogs({
    repoRoot: root,
    cachePath,
    fresh: false,
    compute,
  });
  assert.equal(second.cached, true);
  assert.equal(second.listing, "listing-v1");
  assert.equal(second.agent, '{"v":1}');
  assert.equal(computeCalls, 1);

  // 3. Unrelated leaf UI edit stays a cache hit.
  writeFile(
    root,
    "apps/web/src/domains/purchase/ui/slots.tsx",
    "export const Runs = () => 'updated-ui';\n",
  );
  const afterUiEdit = await resolveMcpCatalogs({
    repoRoot: root,
    cachePath,
    fresh: false,
    compute,
  });
  assert.equal(afterUiEdit.cached, true);
  assert.equal(afterUiEdit.listing, "listing-v1");
  assert.equal(computeCalls, 1);

  // 4. Editing a tracked contract file (even same length + backdated mtime) misses.
  const contractFile = path.join(
    root,
    "apps/web/src/contracts/purchase.contract.ts",
  );
  utimesSync(contractFile, 1_700_000_000, 1_700_000_000);
  // Refresh cache after backdating mtime to prove content hash (not mtime) triggers miss.
  writeFile(
    root,
    "apps/web/src/contracts/purchase.contract.ts",
    "export const purchaseContract = { v: 2 };\n",
  );
  utimesSync(contractFile, 1_700_000_000, 1_700_000_000);
  const afterContractEdit = await resolveMcpCatalogs({
    repoRoot: root,
    cachePath,
    fresh: false,
    compute,
  });
  assert.equal(afterContractEdit.cached, false);
  assert.equal(afterContractEdit.listing, "listing-v2");
  assert.equal(computeCalls, 2);

  // 5. Editing a schema file misses.
  writeFile(
    root,
    "packages/schemas/src/mcp-tools.ts",
    "export const toolNames = ['entity', 'finance'];\n",
  );
  const afterSchemaEdit = await resolveMcpCatalogs({
    repoRoot: root,
    cachePath,
    fresh: false,
    compute,
  });
  assert.equal(afterSchemaEdit.cached, false);
  assert.equal(afterSchemaEdit.listing, "listing-v3");
  assert.equal(computeCalls, 3);

  // 6. Editing lockfile meta-input misses.
  writeFile(root, "pnpm-lock.yaml", "lockfileVersion: '9.1'\n");
  const afterLockfileEdit = await resolveMcpCatalogs({
    repoRoot: root,
    cachePath,
    fresh: false,
    compute,
  });
  assert.equal(afterLockfileEdit.cached, false);
  assert.equal(afterLockfileEdit.listing, "listing-v4");
  assert.equal(computeCalls, 4);

  // 7. Deleting a tracked input file misses.
  const toolCatalogFile = path.join(
    root,
    "apps/web/src/server/mcp/tools/tool-catalog.ts",
  );
  rmSync(toolCatalogFile);
  const afterDelete = await resolveMcpCatalogs({
    repoRoot: root,
    cachePath,
    fresh: false,
    compute: async () => {
      computeCalls += 1;
      return {
        listing: `listing-v${computeCalls}`,
        agent: `{"v":${computeCalls}}`,
        files: trackedInputs.filter((file) => file !== toolCatalogFile),
      };
    },
  });
  assert.equal(afterDelete.cached, false);
  assert.equal(afterDelete.listing, "listing-v5");
  assert.equal(computeCalls, 5);

  // 8. `fresh: true` forces recomputation even when inputs match.
  const forcedFresh = await resolveMcpCatalogs({
    repoRoot: root,
    cachePath,
    fresh: true,
    compute: async () => {
      computeCalls += 1;
      return {
        listing: `listing-v${computeCalls}`,
        agent: `{"v":${computeCalls}}`,
        files: trackedInputs.filter((file) => file !== toolCatalogFile),
      };
    },
  });
  assert.equal(forcedFresh.cached, false);
  assert.equal(forcedFresh.listing, "listing-v6");
  assert.equal(computeCalls, 6);

  // 9. Corrupt cache JSON fails closed and heals.
  writeFileSync(cachePath, "{not-valid-json");
  const afterCorrupt = await resolveMcpCatalogs({
    repoRoot: root,
    cachePath,
    fresh: false,
    compute: async () => {
      computeCalls += 1;
      return {
        listing: `listing-v${computeCalls}`,
        agent: `{"v":${computeCalls}}`,
        files: trackedInputs.filter((file) => file !== toolCatalogFile),
      };
    },
  });
  assert.equal(afterCorrupt.cached, false);
  assert.equal(afterCorrupt.listing, "listing-v7");
  assert.equal(computeCalls, 7);

  // Subsequent read after heal is a hit again.
  const afterHeal = await resolveMcpCatalogs({
    repoRoot: root,
    cachePath,
    fresh: false,
    compute,
  });
  assert.equal(afterHeal.cached, true);
  assert.equal(afterHeal.listing, "listing-v7");
  assert.equal(computeCalls, 7);
});

test("collectTrackedCatalogFiles strips query params, ignores virtual and node_modules files, and resolves workspace symlinks", (t) => {
  const sandbox = mkdtempSync(path.join(tmpdir(), "cubby-mcp-files-"));
  t.onTestFinished(() =>
    rmSync(sandbox, { recursive: true, force: true, maxRetries: 5 }),
  );
  const root = path.join(sandbox, "repo");
  createSyntheticRepo(root);
  const rawHtml = writeFile(
    root,
    "apps/web/src/server/mcp/entity-preview.html",
    "<div>preview</div>",
  );
  const thirdParty = writeFile(
    root,
    "node_modules/some-pkg/index.js",
    "export default 1;",
  );
  const workspaceLinkDir = path.join(root, "node_modules/@cubby");
  mkdirSync(workspaceLinkDir, { recursive: true });
  symlinkSync(
    path.join(root, "packages/schemas"),
    path.join(workspaceLinkDir, "schemas"),
  );
  const symlinkedSchema = path.join(
    root,
    "node_modules/@cubby/schemas/src/mcp-tools.ts",
  );

  const tracked = collectTrackedCatalogFiles(root, [
    `${rawHtml}?raw`,
    `${rawHtml}#fragment`,
    "\0vite/wasm-helper.js",
    `${root}/apps/web/\0virtual-mod.js`,
    thirdParty,
    symlinkedSchema,
    path.join(root, "apps/web/src/does-not-exist.ts"),
  ]);

  assert.ok(tracked.includes("apps/web/src/server/mcp/entity-preview.html"));
  assert.ok(tracked.includes("packages/schemas/src/mcp-tools.ts"));
  assert.ok(tracked.includes("pnpm-lock.yaml"));
  assert.ok(
    !tracked.some((file) => file.includes("node_modules")),
    `Expected node_modules excluded, got: ${tracked.join(", ")}`,
  );
  assert.ok(
    !tracked.some((file) => file.includes("\0") || file.includes("?")),
    `Expected virtual/query IDs normalized, got: ${tracked.join(", ")}`,
  );
});
