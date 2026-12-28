import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import { targetPath, violation } from "./rules/domain-layers.ts";

const D = "apps/web/src/domains";
const S = "apps/web/src/server";

/**
 * `importer > target = violation`, where `>:` marks a type-only import, `-`
 * means allowed, and `D/`, `S/`, `src/` abbreviate the web source roots.
 */
const CASES = `
# Server roles import only the same or a lower layer, in any domain.
D/product/server/repo/crud.ts > D/product/server/service/product.service.ts = upward
D/product/server/service.ts > D/recipe/server/operations.server.ts = upward
D/product/server/operations.server.ts > D/recipe/server/repo.ts = -
D/wish/server/repo.ts > D/product/server/repo/crud.ts = -
D/product-category/server/repo.ts > D/product/server/repo/crud.ts = -
D/example/server/repo/read.ts > D/example/server/service/update = upward
# Repos stay off ai/ (except ai repos and policy) and value imports of http/.
D/image/server/repo/image.ts > S/ai/gateway = repoAi
D/image/server/repo/image.ts > S/http/request-context = repoHttp
D/image/server/repo/image.ts >: S/http/request-context = -
D/product/server/repo/merge.ts > S/ai/repo/ai-usage = -
D/run/server/repo/ai-work-state.ts > S/ai/evaluation/repo/ai-evaluation = -
D/product/server/repo/product-variant-evidence.ts > S/ai/policy/refresh-manifest = -
# Services reach the database only through repos and freshness.
D/image/server/service/image-storage.service.ts >: S/db/schema = serviceDb
D/image/server/service/image-storage.service.ts > S/db/helpers = serviceDb
D/image/server/service/image-storage.service.ts > S/db = serviceDb
D/image/server/service/image-storage.service.ts >: S/db = -
D/image/server/service/image-storage.service.ts >: S/db/database = -
D/image/server/service/image-storage.service.ts >: S/generated/identity-storage-tables.gen = serviceDb
D/image/server/service/image-storage.service.ts >: S/db/external-identifier-tables = serviceDb
D/image/server/service/image-storage.service.ts >: S/db/repository-access.boundary = serviceDb
D/image/server/service/image-storage.service.ts >: S/db/retained-tables = serviceDb
D/image/server/service/image-storage.service.ts >: S/db/database-runtime = serviceDb
D/run/server/service/execution-context.ts >: S/db/auth.schema = serviceDb
D/recipe/server/service/recipe.service.ts > S/db/freshness/client = -
D/example/server/service/update > S/db/tables/items = serviceDb
# ai/repo ranks as repo; ai/policy imports only itself, types included.
S/ai/repo/ai-refresh.ts > S/ai/decision-model = repoAi
S/db/computed/relations.ts > S/ai/repo/ai-usage = upward
S/ai/policy/features.ts > S/ai/run-feature = policyImpure
S/ai/policy/features.ts >: S/ai/run-feature = policyImpure
S/ai/policy/refresh-manifest.ts > S/ai/policy/field-decisions = -
# Platform and generic code never reach a domain's service or operations.
S/entity-kernel/actions.ts > D/product/server/service/product.service = platformUpward
S/generic/entity-timeline/index.ts > D/product/server/operations/product.server = platformUpward
S/generic/merge/operations/merge.server.ts > D/product/server/service/product.service = platformUpward
S/generic/list/service/read.ts > D/example/server/service/update = platformUpward
D/purchase-import/server/gmail/server.ts > D/product/server/service/product.service = platformUpward
# Server core imports no domain server code, types included, outside its exemptions.
S/mcp/tools.ts > D/product/server/repo/crud = serverCoreDomain
S/generic/list/repo/read.ts >: D/product/server/repo/crud = serverCoreDomain
S/entity-kernel/plugins.ts > D/product/server/repo/crud = -
S/mcp/purchase-agent-protocol.ts > D/purchase-import/server/operations/mail-tool = -
S/clients/scraper.ts > D/product/server/repo/crud = -
# Entry points import like operations and stay importable.
S/worker/http.ts > D/calendar/server/service/feed = -
S/http/request-services.ts > D/recipe/server/service/recipe-costing.service = -
S/workflows/ai-refresh.ts > D/run/server/service/ai-refresh = -
D/run/server/repo/run.ts > S/workflows/runs/execution = -
# Server code stays off browser modules; client code stays off server code.
D/example/server/service/update > D/example/ui/plugin = serverRoute
D/example/ui/plugin > D/example/server/repo/read.ts = domainServer
D/example/ui/plugin > D/example/labels = -
# ui/ -> entity/ -> features, never upward; type-only imports pass.
src/ui/surfaces/stack.tsx > src/entity/entities = uiUpward
src/ui/list.ts > D/example/ui/plugin = uiUpward
src/ui/machinery/value-mark.tsx > src/entity/fields/field-resolution.tsx = uiUpward
src/ui/machinery/value-mark.tsx > D/product/ui/detail.tsx = uiUpward
src/ui/machinery/value-mark.tsx > src/integrations/tanstack-query/cache-tags.ts = uiUpward
src/entity/entities.tsx > D/product/ui/slots = entityUpward
src/entity/list.ts > D/example/ui/plugin = entityUpward
src/entity/entities.tsx >: D/product/ui/slots = -
D/product/ui/slots.tsx > src/entity/entities = -
`;

const expand = (path: string) =>
  path
    .replace(/^D\//u, `${D}/`)
    .replace(/^S\//u, `${S}/`)
    .replace(/^src\//u, "apps/web/src/");

test("imports flow down the server roles and the client layers", () => {
  for (const line of CASES.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const match = /^(\S+) (>:?) (\S+) = (\S+)$/u.exec(line);
    assert.ok(match, `malformed case: ${line}`);
    const [, from = "", arrow, to = "", expected] = match;
    assert.equal(
      violation(expand(from), expand(to), arrow === ">:"),
      expected === "-" ? undefined : expected,
      line,
    );
  }
});

test("Worker WASM capabilities stay behind the server interface", () => {
  const client = `${D}/recipe/ui/view.tsx`;
  for (const source of [
    "@cubby/recipebridge/media",
    "@cubby/recipebridge/html",
    "~/server/wasm",
    "~/server/wasm-media",
    "~/server/wasm-html",
    "#web/src/server/wasm.ts",
    "../../../server/wasm",
  ]) {
    const target = targetPath(client, source);
    assert.ok(target);
    assert.equal(violation(client, target, false), "workerWasm");
    assert.equal(violation(client, target, true), "workerWasm");
    assert.equal(
      violation(`${S}/clients/scraper.ts`, target, false),
      undefined,
    );
  }
});

test("specifiers resolve against the alias and the importer", () => {
  const from = `${D}/wish/server/repo.ts`;
  assert.equal(targetPath(from, "~/server/db/helpers"), `${S}/db/helpers`);
  assert.equal(
    targetPath(from, "../../product/server/repo/crud"),
    `${D}/product/server/repo/crud`,
  );
  const guardBoundary = targetPath(from, "#web/guard-session-boundary");
  assert.equal(guardBoundary, `${S}/http/guard-session.boundary.ts`);
  assert.equal(violation(from, guardBoundary, false), "repoHttp");
  assert.equal(
    violation("apps/web/src/lib/auth-guard.ts", guardBoundary, false),
    undefined,
  );
  assert.equal(targetPath(from, "zod"), undefined);
});
