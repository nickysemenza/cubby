import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import { targetPath, violation } from "./rules/domain-layers.ts";

const D = "apps/web/src/domains";
const S = "apps/web/src/server";

test("Worker WASM capabilities stay behind the server interface", () => {
  const client = "apps/web/src/domains/recipe/ui/view.tsx";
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

test("server roles import only the same or a lower layer", () => {
  assert.equal(
    violation(
      `${D}/product/server/repo/crud.ts`,
      `${D}/product/server/service/product.service.ts`,
      false,
    ),
    "upward",
  );
  assert.equal(
    violation(
      `${D}/product/server/service.ts`,
      `${D}/recipe/server/operations.server.ts`,
      false,
    ),
    "upward",
  );
  assert.equal(
    violation(
      `${D}/product/server/operations.server.ts`,
      `${D}/recipe/server/repo.ts`,
      false,
    ),
    undefined,
  );
  assert.equal(
    violation(
      `${D}/wish/server/repo.ts`,
      `${D}/product/server/repo/crud.ts`,
      false,
    ),
    undefined,
  );
  // `product-category` must never be read as `product`'s role folder.
  assert.equal(
    violation(
      `${D}/product-category/server/repo.ts`,
      `${D}/product/server/repo/crud.ts`,
      false,
    ),
    undefined,
  );
});

test("repo stays off ai/ and services stay off the schema and helpers", () => {
  assert.equal(
    violation(`${D}/image/server/repo/image.ts`, `${S}/ai/gateway`, false),
    "repoAi",
  );
  assert.equal(
    violation(
      `${D}/image/server/repo/image.ts`,
      `${S}/http/request-context`,
      false,
    ),
    "repoHttp",
  );
  assert.equal(
    violation(
      `${D}/image/server/repo/image.ts`,
      `${S}/http/request-context`,
      true,
    ),
    undefined,
  );
  assert.equal(
    violation(
      `${D}/image/server/service/image-storage.service.ts`,
      `${S}/db/schema`,
      true,
    ),
    "serviceDb",
  );
  assert.equal(
    violation(
      `${D}/image/server/service/image-storage.service.ts`,
      `${S}/db/helpers`,
      false,
    ),
    "serviceDb",
  );
  assert.equal(
    violation(
      `${D}/image/server/service/image-storage.service.ts`,
      `${S}/db`,
      false,
    ),
    "serviceDb",
  );
  assert.equal(
    violation(
      `${D}/run/server/service/execution-context.ts`,
      `${S}/db/auth.schema`,
      true,
    ),
    "serviceDb",
  );
  assert.equal(
    violation(
      `${D}/image/server/service/image-storage.service.ts`,
      `${S}/db`,
      true,
    ),
    undefined,
  );
  assert.equal(
    violation(
      `${D}/recipe/server/service/recipe.service.ts`,
      `${S}/db/freshness/client`,
      false,
    ),
    undefined,
  );
  assert.equal(
    violation(
      `${D}/product/server/repo/merge.ts`,
      `${S}/ai/repo/ai-usage`,
      false,
    ),
    undefined,
  );
  assert.equal(
    violation(
      `${D}/run/server/repo/ai-work-state.ts`,
      `${S}/ai/evaluation/repo/ai-evaluation`,
      false,
    ),
    undefined,
  );
});

test("ai/repo ranks as repo and ai/policy stays free of model code", () => {
  assert.equal(
    violation(`${S}/ai/repo/ai-refresh.ts`, `${S}/ai/decision-model`, false),
    "repoAi",
  );
  assert.equal(
    violation(`${S}/db/computed/relations.ts`, `${S}/ai/repo/ai-usage`, false),
    "upward",
  );
  assert.equal(
    violation(
      `${D}/product/server/repo/product-variant-evidence.ts`,
      `${S}/ai/policy/refresh-manifest`,
      false,
    ),
    undefined,
  );
  assert.equal(
    violation(`${S}/ai/policy/features.ts`, `${S}/ai/run-feature`, false),
    "policyImpure",
  );
  assert.equal(
    violation(`${S}/ai/policy/features.ts`, `${S}/ai/run-feature`, true),
    "policyImpure",
  );
  assert.equal(
    violation(
      `${S}/ai/policy/refresh-manifest.ts`,
      `${S}/ai/policy/field-decisions`,
      false,
    ),
    undefined,
  );
});

test("platform and generic code never reach a domain's service or operations", () => {
  assert.equal(
    violation(
      `${S}/entity-kernel/actions.ts`,
      `${D}/product/server/service/product.service`,
      false,
    ),
    "platformUpward",
  );
  assert.equal(
    violation(
      `${S}/generic/entity-timeline/index.ts`,
      `${D}/product/server/operations/product.server`,
      false,
    ),
    "platformUpward",
  );
  assert.equal(
    violation(
      `${S}/generic/merge/operations/merge.server.ts`,
      `${D}/product/server/service/product.service`,
      false,
    ),
    "platformUpward",
  );
  assert.equal(
    violation(`${S}/mcp/tools.ts`, `${D}/product/server/repo/crud`, false),
    undefined,
  );
  // Role-less files anywhere (including feature domains) rank as platform.
  assert.equal(
    violation(
      `${D}/purchase-import/server/gmail/server.ts`,
      `${D}/product/server/service/product.service`,
      false,
    ),
    "platformUpward",
  );
});

test("http, mcp, worker, and workflows import like operations and stay importable", () => {
  assert.equal(
    violation(
      `${S}/worker/http.ts`,
      `${D}/calendar/server/service/feed`,
      false,
    ),
    undefined,
  );
  assert.equal(
    violation(
      `${S}/http/request-services.ts`,
      `${D}/recipe/server/service/recipe-costing.service`,
      false,
    ),
    undefined,
  );
  assert.equal(
    violation(
      `${S}/workflows/ai-refresh.ts`,
      `${D}/run/server/service/ai-refresh`,
      false,
    ),
    undefined,
  );
  assert.equal(
    violation(
      `${D}/run/server/repo/run.ts`,
      `${S}/workflows/runs/execution`,
      false,
    ),
    undefined,
  );
});

test("client boundaries and type-only imports", () => {
  assert.equal(
    violation(
      "apps/web/src/ui/surfaces/stack.tsx",
      "apps/web/src/entity/entities",
      false,
    ),
    "uiUpward",
  );
  assert.equal(
    violation(
      "apps/web/src/entity/entities.tsx",
      "apps/web/src/domains/product/ui/slots",
      false,
    ),
    "entityUpward",
  );
  assert.equal(
    violation(
      "apps/web/src/entity/entities.tsx",
      "apps/web/src/domains/product/ui/slots",
      true,
    ),
    undefined,
  );
  assert.equal(
    violation(
      "apps/web/src/domains/product/ui/slots.tsx",
      "apps/web/src/entity/entities",
      false,
    ),
    undefined,
  );
});

test("specifiers resolve against the alias and the importer", () => {
  assert.equal(
    targetPath(`${D}/wish/server/repo.ts`, "~/server/db/helpers"),
    `${S}/db/helpers`,
  );
  assert.equal(
    targetPath(`${D}/wish/server/repo.ts`, "../../product/server/repo/crud"),
    `${D}/product/server/repo/crud`,
  );
  assert.equal(targetPath(`${D}/wish/server/repo.ts`, "zod"), undefined);
});

test("services consume the nominal handle, not storage table or query capabilities", () => {
  const service = `${D}/image/server/service/image-storage.service.ts`;
  for (const target of [
    "generated/identity-storage-tables.gen",
    "db/external-identifier-tables",
    "db/repository-access.boundary",
    "db/retained-tables",
    "db/database-runtime",
  ])
    assert.equal(violation(service, `${S}/${target}`, true), "serviceDb");
  assert.equal(violation(service, `${S}/db/database`, true), undefined);
});

test("shared UI imports no entity, feature or query code", () => {
  for (const to of [
    "apps/web/src/entity/fields/field-resolution.tsx",
    "apps/web/src/domains/product/ui/detail.tsx",
    "apps/web/src/integrations/tanstack-query/cache-tags.ts",
  ])
    assert.equal(
      violation("apps/web/src/ui/machinery/value-mark.tsx", to, false),
      "uiUpward",
    );
});

test("colocated domains keep server roles and lazy UI boundaries", () => {
  const domain = "apps/web/src/domains/example";
  const repo = `${domain}/server/repo/read.ts`;
  const service = `${domain}/server/service/update`;
  const ui = `${domain}/ui/plugin`;
  assert.equal(violation(repo, service, false), "upward");
  assert.equal(violation(service, `${S}/db/tables/items`, false), "serviceDb");
  assert.equal(
    violation(`${S}/generic/list/service/read.ts`, service, false),
    "platformUpward",
  );
  assert.equal(violation(service, ui, false), "serverRoute");
  assert.equal(violation(ui, repo, false), "domainServer");
  assert.equal(
    violation("apps/web/src/entity/list.ts", ui, false),
    "entityUpward",
  );
  assert.equal(violation("apps/web/src/ui/list.ts", ui, false), "uiUpward");
  assert.equal(violation(ui, `${domain}/labels`, false), undefined);
});
