import { productCreateInput } from "@cubby/schemas/entities/product";
import { vendorCreateInput } from "@cubby/schemas/entities/vendor";
import {
  recordSourceTransactionRecordsInput,
  sourceTransactionRecordFilters,
} from "@cubby/schemas/source-transaction-record";
import { testUserId } from "@cubby/schemas/testing";
import { fromPartial } from "@total-typescript/shoehorn";
import { asc } from "drizzle-orm";
import { drizzle, type NodePgClient } from "drizzle-orm/node-postgres";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { projectEntityResult } from "~/contracts/mcp-projections";
import { findOrCreateIngredient } from "~/domains/ingredient/server/repo/crud";
import { recipeLineCoverage } from "~/domains/recipe/server/operations/recipe.server";
import {
  sourceObservationColumns,
  sourceObservationFrom,
} from "~/domains/transaction-import/server/repo/source-observation-state";
import { updateSourceTransactionRecords } from "~/domains/transaction-import/server/repo/source-transaction-record";
import { recordSourceTransactionRecords } from "~/domains/transaction-import/server/repo/source-transaction-record";
import { mock } from "~/lib/test/mock-schema";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import type { USDAClient } from "~/server/clients/usda";
import {
  createDatabase,
  resolveDatabaseRuntime,
} from "~/server/db/database-runtime";
import { getDb } from "~/server/db/helpers/core";
import { sourceTransactionRecord } from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntity } from "~/server/entity-kernel/execute";
import { refreshSearchDocument } from "~/server/generic/search/repo/search-document";
import { insertManyWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { createMcpServer } from "~/server/mcp/server";
import { createOperationDispatch } from "~/server/operation-runtime/operation-dispatch.server";
import {
  createProductFixture,
  ingredientRef,
  makeProductInput,
  makeRecipeInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { callMcpTool, kernelRequestContext } from "../testing/mcp-test-utils";
import type { ToolArguments } from "./tools/tool-registration";

/** One kernel command through the published tools: reads go to entity_read (`{ action, input }`). */
const callKernel = (
  command: ToolArguments,
  entityKernel: Parameters<typeof kernelRequestContext>[0],
) => {
  const isRead = ["get", "list", "search"].includes(String(command.action));
  const { action, ...rest } = command;
  return callMcpTool(
    createMcpServer(),
    isRead ? "entity_read" : "entity",
    { action, input: rest },
    kernelRequestContext(entityKernel),
    { entityKernel },
  );
};

// A scored entity's write summary carries its data-quality coverage beside
// the identity; a get summary does not (`contracts/mcp-projections.ts`).
const vendorSummaryResultSchema = z.object({
  item: z
    .object({
      id: z.string(),
      name: z.string(),
      coverage: z
        .object({
          status: z.string().nullable(),
          missingChecks: z.array(z.string()),
          defectChecks: z.array(z.string()),
        })
        .strict()
        .optional(),
    })
    .strict(),
});
const listSummarySchema = z.object({
  items: z.array(z.object({ id: z.string(), name: z.string() }).strict()),
  totalCount: z.number().int(),
});
const idResultSchema = z.object({
  item: z.object({ id: z.string() }).passthrough(),
});
const productUnitMappingSummarySchema = z
  .object({
    id: z.string(),
    a: z.object({ value: z.number(), unit: z.string() }).passthrough(),
    b: z.object({ value: z.number(), unit: z.string() }).passthrough(),
    source: z.string().nullable(),
  })
  .passthrough();
const productGetResultSchema = z.object({
  item: z
    .object({
      id: z.string(),
      unitMappings: z.array(productUnitMappingSummarySchema),
    })
    .passthrough(),
});

describe("MCP entity kernel boundary", () => {
  const ctx = withTestDb("mcp");

  it("records maintenance completion dates through MCP without replacing deadlines", async () => {
    const entityKernel = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const created = await callKernel(
      {
        action: "create",
        entity: "task",
        data: {
          name: "Clean synthetic gutters",
          trade: "other",
          status: "done",
          completedOn: "2030-03-02",
          due: { start: "2030-03-01", end: null },
        },
      },
      entityKernel,
    );
    expect(created.isError).not.toBe(true);
    const id = idResultSchema.parse(created.structuredContent).item.id;
    const read = await callKernel(
      {
        action: "get",
        entity: "task",
        id,
        resultDetail: "full",
        fields: ["completedOn", "due", "status"],
      },
      entityKernel,
    );
    expect(read.isError).not.toBe(true);
    expect(read.structuredContent).toMatchObject({
      item: {
        completedOn: "2030-03-02",
        due: { start: "2030-03-01", end: null },
        status: "done",
      },
    });
    const reopened = await callKernel(
      { action: "update", entity: "task", id, data: { status: "not_started" } },
      entityKernel,
    );
    expect(reopened.isError).not.toBe(true);
    const after = await callKernel(
      {
        action: "get",
        entity: "task",
        id,
        resultDetail: "full",
        fields: ["completedOn", "due", "status"],
      },
      entityKernel,
    );
    expect(after.structuredContent).toMatchObject({
      item: {
        completedOn: "2030-03-02",
        due: { start: "2030-03-01", end: null },
        status: "not_started",
      },
    });
  });

  it("filters source observation identities exactly across revisions and account scopes", async () => {
    const context = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
    );
    const observation = (
      providerTransactionId = "synthetic-provider-1",
      providerAccountId = "synthetic-account-1",
      providerAmount = -10,
    ) => ({
      providerTransactionId,
      providerAccountId,
      providerData: {
        id: providerTransactionId,
        account_id: providerAccountId,
      },
      providerAmount,
      accountDescriptor: `Synthetic card ${providerAccountId}`,
      statementDate: "2026-05-04",
      rawDescription: "SYNTHETIC IDENTITY FILTER",
    });
    const intake = ({
      fingerprint,
      rows,
      source = "monarch",
      observedAt = "2026-06-01T00:00:00Z",
    }: {
      fingerprint: string;
      rows: ReturnType<typeof observation>[];
      source?: string;
      observedAt?: string;
    }) =>
      recordSourceTransactionRecords(
        ctx.db,
        recordSourceTransactionRecordsInput.parse({
          import: {
            source,
            fingerprint,
            observedAt,
            label: "Synthetic identity filters",
          },
          rows: rows.map((row, index) => ({ ...row, rowPosition: index + 1 })),
        }),
        ctx.actor,
      );
    await intake({
      fingerprint: "synthetic-filter-initial",
      rows: [
        // A Monarch transaction id is one event; other accounts carry their own ids.
        observation(),
        observation("synthetic-provider-2", "synthetic-account-2"),
        observation("synthetic-provider-10"),
        observation("synthetic-provider-11", "synthetic-account-10"),
      ],
    });
    await intake({
      fingerprint: "synthetic-filter-revision",
      observedAt: "2026-06-02T00:00:00Z",
      rows: [observation("synthetic-provider-1", "synthetic-account-1", -12)],
    });
    await intake({
      fingerprint: "synthetic-filter-other-source",
      source: "copilot",
      rows: [observation()],
    });
    const scoped = (
      await getDb(ctx.db)
        .select(sourceObservationColumns)
        .from(sourceObservationFrom)
    ).filter(
      (row) =>
        row.source === "monarch" &&
        row.providerTransactionId === "synthetic-provider-1" &&
        row.providerAccountId === "synthetic-account-1",
    );
    expect(scoped).toHaveLength(2);
    const head = scoped.find((row) => row.amount === 12);
    const previous = scoped.find((row) => row.amount === 10);
    if (!head || !previous)
      throw new Error("Synthetic revision history missing");
    await updateSourceTransactionRecords(
      ctx.db,
      {
        selector: { source: head.source, externalIds: [previous.externalId] },
        data: { supersededByExternalId: head.externalId },
      },
      ctx.actor,
    );
    const readRows = () =>
      getDb(ctx.db)
        .select()
        .from(sourceTransactionRecord)
        .orderBy(asc(sourceTransactionRecord.id));
    const before = await readRows();
    const response = z.object({
      items: z.array(z.object({ id: z.string() })),
      totalCount: z.number(),
    });
    const list = async (
      filters: z.input<typeof sourceTransactionRecordFilters>,
    ) => {
      const result = await callKernel(
        {
          action: "list",
          entity: "sourceTransactionRecord",
          filters,
          fields: ["id"],
        },
        context,
      );
      expect(result.isError).not.toBe(true);
      return response.parse(result.structuredContent);
    };
    const identity = {
      source: "monarch",
      providerTransactionId: "synthetic-provider-1",
      providerAccountId: "synthetic-account-1",
    };
    const history = await list(identity);
    expect(history.totalCount).toBe(2);
    expect(history.items.map((row) => row.id).sort()).toEqual(
      [head.shortcode, previous.shortcode].sort(),
    );
    expect(await list({ ...identity, current: true })).toMatchObject({
      items: [{ id: head.shortcode }],
      totalCount: 1,
    });
    expect(await list({ ...identity, current: false })).toMatchObject({
      items: [{ id: previous.shortcode }],
      totalCount: 1,
    });
    const otherAccount = before.find(
      (row) => row.providerAccountId === "synthetic-account-2",
    );
    if (!otherAccount) throw new Error("Synthetic distinct account missing");
    expect(
      await list({
        source: "monarch",
        providerAccountId: ["synthetic-account-2"],
      }),
    ).toMatchObject({
      items: [{ id: otherAccount.shortcode }],
      totalCount: 1,
    });
    expect(
      await list({ source: "monarch", chargeKey: head.chargeKey }),
    ).toMatchObject({
      totalCount: 2,
    });
    expect(
      await list({
        source: "monarch",
        chargeKey: [head.chargeKey.slice(0, -1)],
      }),
    ).toMatchObject({ items: [], totalCount: 0 });
    expect(await readRows()).toEqual(before);

    await expect(
      executeEntity(context, {
        action: "delete",
        entity: "sourceTransactionRecord",
        ids: [head.shortcode],
      }),
    ).rejects.toThrow("Retained replacement or accepted financial evidence");
    expect(await list({ ...identity, current: true })).toMatchObject({
      items: [{ id: head.shortcode }],
      totalCount: 1,
    });
    expect(await readRows()).toEqual(before);
  });

  it("executes generated create, partial update, bulk marking, and delete definitions", async () => {
    const context = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, {
        auth: { userId: testUserId("test-user-id") },
      }),
    );
    const created = await executeEntity(context, {
      action: "create",
      entity: "ingredient",
      data: {
        name: "Kernel staple",
        aliases: [],
        naKinds: [],
        usuallyOnHand: true,
      },
    });
    const id = created.item.id;
    expect(created.item.usuallyOnHand).toBe(true);
    const updated = await executeEntity(context, {
      action: "update",
      entity: "ingredient",
      id,
      data: { name: "Renamed kernel staple" },
    });
    expect(updated.item).toMatchObject({
      name: "Renamed kernel staple",
    });
    expect(
      (
        await executeEntity(context, {
          action: "get",
          entity: "ingredient",
          id,
          missing: "error",
        })
      ).item,
    ).toMatchObject({ usuallyOnHand: true });
    await executeEntity(context, {
      action: "bulkUpdate",
      entity: "ingredient",
      ids: [id],
      data: { usuallyOnHand: false },
    });
    const read = await executeEntity(context, {
      action: "get",
      entity: "ingredient",
      id,
      missing: "error",
    });
    expect(read.item?.usuallyOnHand).toBe(false);
    const removed = await executeEntity(context, {
      action: "delete",
      entity: "ingredient",
      ids: [id],
    });
    expect(removed.deletedReferences).toHaveLength(1);
    const missing = await executeEntity(context, {
      action: "get",
      entity: "ingredient",
      id,
      missing: "null",
    });
    expect(missing.item).toBeNull();
  });

  it("refuses an unknown sort or groupBy field as a client error, not a kernel crash", async () => {
    const context = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, {
        auth: { userId: testUserId("test-user-id") },
      }),
    );
    // Before this guard the roster check ran `field.parse` inside the run
    // stage, so an HTTP entity.list request with an unsupported sort answered 500 with a Sentry event.
    await expect(
      executeEntity(context, {
        action: "list",
        entity: "recipe",
        filters: {},
        sort: [{ orderBy: "bogus", direction: "asc" }],
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      reason: "LIST_SORT_FIELD_UNSUPPORTED",
    });
    // Recipe once accepted `groupBy: "name"`; its declared roster replaced
    // that, and the refusal names the choices that remain.
    await expect(
      executeEntity(context, {
        action: "list",
        entity: "recipe",
        filters: {},
        groupBy: [{ key: "name" }],
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      reason: "LIST_GROUP_BY_FIELD_UNSUPPORTED",
      message: 'Cannot group recipe by "name": unknown grouping field',
    });
  });

  it("refuses a declared field the compiler cannot order or group with its declared reason, unmasked", async () => {
    const entityKernel = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, {
        auth: { userId: testUserId("test-user-id") },
      }),
    );
    // `effectiveOwner` is a filter-only predicate; a to-many `via` path
    // derives its reason into the same generated field, which HTTP and MCP
    // read through one kernel parse.
    const reason =
      'Cannot sort inventory by "effectiveOwner": Filter only: The effective owner is resolved from acquisition evidence outside SQL.';
    const command = {
      action: "list" as const,
      entity: "inventory" as const,
      filters: {},
      sort: [{ orderBy: "effectiveOwner", direction: "asc" as const }],
    };
    await expect(executeEntity(entityKernel, command)).rejects.toMatchObject({
      code: "BAD_REQUEST",
      reason: "LIST_SORT_FIELD_UNSUPPORTED",
      message: reason,
    });
    const viaMcp = await callKernel(command, entityKernel);
    expect(viaMcp.isError).toBe(true);
    expect(JSON.stringify(viaMcp.content)).toContain(
      "Filter only: The effective owner is resolved",
    );
    const apiContext = requireActor(
      createTestRequestContext(ctx.db, {
        auth: { userId: testUserId("test-user-id") },
      }),
    );
    const http = createOperationDispatch({
      authenticate: async () =>
        systemPrincipal(apiContext, { channel: "cli", credential: "api-key" }),
    }).handleOperationRequest;
    const viaHttp = await http(
      new Request("https://cubby.example/api/operations/entity.list", {
        method: "POST",
        body: JSON.stringify({
          operation: "entity.list",
          input: {
            entity: command.entity,
            filters: {},
            sort: command.sort,
          },
        }),
        headers: {
          "content-type": "application/json",
          origin: "https://cubby.example",
        },
      }),
    );
    expect(viaHttp.status).toBe(400);
    expect(await viaHttp.json()).toMatchObject({
      code: "BAD_REQUEST",
      reason: "LIST_SORT_FIELD_UNSUPPORTED",
      message: reason,
    });

    // A declared text-array choice refuses an inapplicable calendar bucket.
    const groupReason =
      'Cannot group product by "tags": Tags does not support month buckets';
    const grouped = {
      action: "list" as const,
      entity: "product" as const,
      filters: {},
      groupBy: [{ key: "tags", bucket: "month" as const }],
    };
    await expect(executeEntity(entityKernel, grouped)).rejects.toMatchObject({
      code: "BAD_REQUEST",
      reason: "LIST_GROUP_BY_FIELD_UNSUPPORTED",
      message: groupReason,
    });
    expect(
      JSON.stringify((await callKernel(grouped, entityKernel)).content),
    ).toContain("Tags does not support month buckets");
    const groupedViaHttp = await http(
      new Request("https://cubby.example/api/operations/entity.list", {
        method: "POST",
        body: JSON.stringify({
          operation: "entity.list",
          input: {
            entity: "product",
            filters: {},
            groupBy: [{ key: "tags", bucket: "month" as const }],
          },
        }),
        headers: {
          "content-type": "application/json",
          origin: "https://cubby.example",
        },
      }),
    );
    expect(groupedViaHttp.status).toBe(400);
    expect(await groupedViaHttp.json()).toMatchObject({
      reason: "LIST_GROUP_BY_FIELD_UNSUPPORTED",
      message: groupReason,
    });
  });

  it("runs a real protocol-to-kernel shortcode round trip", async () => {
    const entityKernel = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, {
        auth: { userId: testUserId("test-user-id") },
      }),
    );
    const callEntity = (command: ToolArguments) =>
      callKernel(command, entityKernel);

    const created = await callEntity({
      action: "create",
      entity: "vendor",
      data: mock(vendorCreateInput, {
        overrides: { name: "MCP kernel boundary vendor" },
      }),
    });
    expect(created.isError).not.toBe(true);
    const createdVendor = idResultSchema.parse(created.structuredContent).item;
    const other = await callEntity({
      action: "create",
      entity: "vendor",
      data: mock(vendorCreateInput, {
        overrides: { name: "MCP list filter vendor" },
      }),
    });
    const otherVendor = idResultSchema.parse(other.structuredContent).item;

    const fetched = await callEntity({
      action: "get",
      entity: "vendor",
      id: createdVendor.id,
    });
    expect(fetched.isError).not.toBe(true);
    expect(
      vendorSummaryResultSchema.parse(fetched.structuredContent).item.name,
    ).toBe("MCP kernel boundary vendor");

    const filtered = await callEntity({
      action: "list",
      entity: "vendor",
      filters: { ids: [otherVendor.id] },
    });
    expect(filtered.isError).not.toBe(true);
    expect(listSummarySchema.parse(filtered.structuredContent)).toMatchObject({
      items: [{ id: otherVendor.id, name: "MCP list filter vendor" }],
      totalCount: 1,
    });

    const wrongPrefix = await callEntity({
      action: "get",
      entity: "product",
      id: "VND-ABC123",
    });
    expect(wrongPrefix.isError).toBe(true);

    const merge = (name: string) =>
      callEntity({
        action: "merge",
        entity: "vendor",
        data: { keepId: createdVendor.id, mergeIds: [otherVendor.id] },
        survivorValues: { name },
      });
    const refused = await merge("Neither merge candidate");
    expect(refused.isError).toBe(true);
    const unchanged = await callEntity({
      action: "get",
      entity: "vendor",
      id: createdVendor.id,
    });
    expect(
      vendorSummaryResultSchema.parse(unchanged.structuredContent).item.name,
    ).toBe("MCP kernel boundary vendor");
    const merged = await merge("MCP list filter vendor");
    expect(merged.isError).not.toBe(true);
    const survivor = await callEntity({
      action: "get",
      entity: "vendor",
      id: createdVendor.id,
    });
    expect(
      vendorSummaryResultSchema.parse(survivor.structuredContent).item.name,
    ).toBe("MCP list filter vendor");
  });

  it("lists known IDs within the page budget and follows cursors without gaps or duplicates", async () => {
    const entityKernel = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const rows = await insertManyWithShortcode(
      ctx.db,
      "ingredient",
      Array.from({ length: 50 }, (_, index) => ({
        name: `Known ID probe ${String(index).padStart(2, "0")}`,
      })),
    );
    const ids = rows.map(({ shortcode }) => shortcode);
    const command = {
      action: "list",
      entity: "ingredient",
      filters: { ids: [...ids].reverse() },
      sort: [{ orderBy: "name", direction: "asc" }],
      resultDetail: "compact",
    };
    const pageSchema = z.object({
      items: z.array(z.object({ id: z.string() })),
      nextCursor: z.string().nullable(),
      pageSize: z.number(),
      truncated: z.boolean().optional(),
    });
    const page = async (paging: ToolArguments = {}) => {
      const reply = await callKernel({ ...command, ...paging }, entityKernel);
      expect(reply.isError).not.toBe(true);
      return pageSchema.parse(reply.structuredContent);
    };

    const complete = await page();
    expect(complete.items.map(({ id }) => id)).toEqual(ids);
    expect(complete).toMatchObject({ pageSize: 50, nextCursor: null });
    expect(complete.truncated).toBeUndefined();

    const first = await page({ pageSize: 13 });
    const pagedIds: string[] = [];
    let current = first;
    for (const count of [13, 13, 13, 11]) {
      expect(current.pageSize).toBe(13);
      expect(current.items).toHaveLength(count);
      pagedIds.push(...current.items.map(({ id }) => id));
      expect(Boolean(current.nextCursor)).toBe(count === 13);
      if (current.nextCursor)
        current = await page({ pageSize: 13, cursor: current.nextCursor });
    }
    expect(pagedIds).toEqual(ids);

    if (!first.nextCursor) throw new Error("Expected continuation cursor");
    const rest = await page({ cursor: first.nextCursor });
    expect(rest.items.map(({ id }) => id)).toEqual(ids.slice(13));
    expect(rest.nextCursor).toBeNull();
  });

  it("answers a summary list with the full list's projection without loading enrichment", async () => {
    const entityKernel = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, {
        auth: { userId: testUserId("test-user-id") },
      }),
    );
    const callEntity = (command: ToolArguments) =>
      callKernel(command, entityKernel);
    const ids: string[] = [];
    for (const overrides of [
      { name: "Summary probe A", barcode: "012345678905", fdc_id: 2_000_001 },
      { name: "Summary probe B", barcode: "036000291452" },
      { name: "Summary probe C" },
    ]) {
      const created = await callEntity({
        action: "create",
        entity: "product",
        data: mock(productCreateInput, { overrides }),
      });
      ids.push(idResultSchema.parse(created.structuredContent).item.id);
    }
    const command = {
      action: "list",
      entity: "product",
      filters: { ids },
      sort: [{ orderBy: "name", direction: "desc" }],
      pageSize: 2,
    };
    const findFoodsBatch = vi.fn(async (lookups: unknown[]) =>
      lookups.map(() => null),
    );
    const listKernel = {
      ...entityKernel,
      usdaClient: fromPartial<USDAClient>({ findFoodsBatch }),
    };
    const list = (input: ToolArguments) => callKernel(input, listKernel);

    const summary = await list(command);
    expect(summary.isError).not.toBe(true);
    // Summary detail publishes identity only; full reads use stored food facts.
    // Neither interactive read may call the USDA provider.
    expect(findFoodsBatch).not.toHaveBeenCalled();

    const full = await list({ ...command, resultDetail: "full" });
    expect(full.isError).not.toBe(true);
    expect(findFoodsBatch).not.toHaveBeenCalled();
    const fullResult = z
      .object({ action: z.literal("list"), entity: z.literal("product") })
      .passthrough()
      .parse(full.structuredContent);
    // A narrow read has provenance only for the inherited fields it loaded.
    const withoutDerived = z
      .object({
        meta: z
          .object({})
          .catchall(z.unknown())
          .transform(({ derived: _derived, ...meta }) => meta)
          .optional(),
      })
      .passthrough();
    expect(withoutDerived.parse(summary.structuredContent)).toEqual(
      withoutDerived.parse(projectEntityResult({ action: "list" }, fullResult)),
    );
    expect(summary.structuredContent).toMatchObject({
      items: [
        { name: "Summary probe C" },
        {
          name: "Summary probe B",
          externalIds: [expect.objectContaining({ source: "gtin" })],
        },
      ],
      totalCount: 3,
    });
  });

  it("keeps a product unit mapping's row id across `entity_read.get` product, so resending it updates in place", async () => {
    const entityKernel = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, {
        auth: { userId: testUserId("test-user-id") },
      }),
    );
    const callEntity = (command: ToolArguments) =>
      callKernel(command, entityKernel);

    const created = await callEntity({
      action: "create",
      entity: "product",
      data: mock(productCreateInput, {
        overrides: {
          name: "MCP unit-mapping probe",
          unitMappings: [
            {
              a: { value: 1, unit: "cup" },
              b: { value: 120, unit: "g" },
              source: null,
            },
          ],
        },
      }),
    });
    expect(created.isError).not.toBe(true);
    const productId = idResultSchema.parse(created.structuredContent).item.id;

    const fetched = await callEntity({
      action: "get",
      entity: "product",
      id: productId,
      resultDetail: "full",
    });
    expect(fetched.isError).not.toBe(true);
    const fetchedItem = productGetResultSchema.parse(
      fetched.structuredContent,
    ).item;
    expect(fetchedItem.unitMappings).toHaveLength(1);
    const mappingId = fetchedItem.unitMappings[0]!.id;
    // A raw uuid, never a public shortcode — the declared exception in
    // MCP_SERVER_INSTRUCTIONS (server.ts), same class as mealRecipe `id` and
    // recipe section `lineId`.
    expect(mappingId).not.toMatch(/^[A-Z]{3}-/);

    // Resend the SAME mapping WITH the id `get` just returned, changing only
    // its value. Without the id round-tripping, `syncProductUnitMappings`
    // (repo/product/update-helpers.ts) treats every resent mapping as new and
    // deletes+recreates the row instead of updating it in place.
    const updated = await callEntity({
      action: "update",
      entity: "product",
      id: productId,
      data: {
        unitMappings: [
          {
            id: mappingId,
            a: { value: 1, unit: "cup" },
            b: { value: 125, unit: "g" },
            source: null,
          },
        ],
      },
    });
    expect(updated.isError).not.toBe(true);

    const refetched = await callEntity({
      action: "get",
      entity: "product",
      id: productId,
      resultDetail: "full",
    });
    const refetchedItem = productGetResultSchema.parse(
      refetched.structuredContent,
    ).item;
    expect(refetchedItem.unitMappings).toHaveLength(1);
    expect(refetchedItem.unitMappings[0]!.id).toBe(mappingId);
    expect(refetchedItem.unitMappings[0]!.b).toMatchObject({
      value: 125,
      unit: "g",
    });
  });

  describe("entity.resolve for ingredients", () => {
    const resolveResultSchema = z.object({
      results: z.array(
        z.object({
          name: z.string(),
          id: z.string(),
          created: z.boolean(),
          candidateProducts: z.array(
            z.object({
              id: z.string(),
              name: z.string(),
              brandName: z.string().nullable(),
            }),
          ),
          linkedProduct: z.object({ id: z.string() }).optional(),
        }),
      ),
    });
    const kernel = () =>
      entityKernelContextSchema.parse(
        createTestRequestContext(ctx.db, {
          auth: { userId: testUserId("test-user-id") },
        }),
      );
    const indexedProduct = async (name: string) => {
      const created = await createProductFixture(
        ctx.db,
        makeProductInput({ name }),
        ctx.actor,
      );
      await refreshSearchDocument(ctx.db, "product", created.entityId);
      return created;
    };

    it("offers unlinked products as candidates and links one through the product update path", async () => {
      const entityKernel = kernel();
      const call = (args: ToolArguments) => callKernel(args, entityKernel);
      const fresh = await indexedProduct("Example Basil, Fresh 1 oz");
      const seeds = await indexedProduct("Example Basil Seeds");
      await indexedProduct("Unrelated Gadget");

      const first = await call({
        action: "resolve",
        entity: "ingredient",
        names: ["Example Basil"],
      });
      expect(first.isError).not.toBe(true);
      const [offered] = resolveResultSchema.parse(
        first.structuredContent,
      ).results;
      expect(offered?.created).toBe(true);
      expect(offered?.candidateProducts.map((c) => c.id).sort()).toEqual(
        [fresh.id, seeds.id].sort(),
      );

      const linked = await call({
        action: "resolve",
        entity: "ingredient",
        names: ["Example Basil"],
        linkProductId: fresh.id,
      });
      expect(linked.isError).not.toBe(true);
      const [afterLink] = resolveResultSchema.parse(
        linked.structuredContent,
      ).results;
      expect(afterLink?.linkedProduct?.id).toBe(fresh.id);
      // Linked through the normal update: the row now reads back linked, and
      // it is no longer an unlinked candidate.
      expect(afterLink?.candidateProducts.map((c) => c.id)).toEqual([seeds.id]);
      const read = await executeEntity(entityKernel, {
        action: "get",
        entity: "product",
        id: fresh.id,
        missing: "error",
      });
      expect(read.item?.ingredient?.id).toBe(afterLink?.id);
    });

    it("refuses linkProductId unless exactly one name is resolved", async () => {
      const entityKernel = kernel();
      const product = await indexedProduct("Example Thyme Bundle");
      const result = await callMcpTool(
        createMcpServer(),
        "entity",
        {
          action: "resolve",
          input: {
            entity: "ingredient",
            names: ["Example Thyme", "Example Sage"],
            linkProductId: product.id,
          },
        },
        kernelRequestContext(entityKernel),
        { entityKernel },
      );
      expect(result.isError).toBe(true);
    });
  });

  // Vendor resolve is a read: it answers through entity_read and never mints a Vendor.
  it("reads a Vendor by name or alias through entity_read without creating one", async () => {
    const entityKernel = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, {
        auth: { userId: testUserId("test-user-id") },
      }),
    );
    const createVendor = async (name: string, aliases: string[]) => {
      const created = await callKernel(
        {
          action: "create",
          entity: "vendor",
          data: mock(vendorCreateInput, { overrides: { name, aliases } }),
        },
        entityKernel,
      );
      expect(created.isError).not.toBe(true);
      return idResultSchema.parse(created.structuredContent).item.id;
    };
    const named = await createVendor("Synthetic Resolve Market", [
      "SRM Trading",
    ]);
    const first = await createVendor("Synthetic First Sharer", [
      "Shared Resolve Label",
    ]);
    const { shortcode: second } = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Second Sharer",
      aliases: ["Shared Resolve Label"],
    });
    const vendorCount = async () =>
      listSummarySchema.parse(
        (await callKernel({ action: "list", entity: "vendor" }, entityKernel))
          .structuredContent,
      ).totalCount;
    const before = await vendorCount();

    const resolved = await callMcpTool(
      createMcpServer(),
      "entity_read",
      {
        action: "resolve",
        input: {
          entity: "vendor",
          names: [
            "synthetic resolve market",
            "srm trading",
            "Shared Resolve Label",
            "Unknown Synthetic Merchant",
          ],
        },
      },
      kernelRequestContext(entityKernel),
      { entityKernel },
    );
    expect(resolved.isError).not.toBe(true);
    const { results } = z
      .object({
        results: z.array(
          z.object({
            name: z.string(),
            status: z.string(),
            id: z.string().nullable(),
            vendorName: z.string().nullable(),
            candidates: z.array(z.object({ id: z.string() })),
          }),
        ),
      })
      .parse(resolved.structuredContent);
    expect(
      results.map(({ status, id }) => ({ status, id })).slice(0, 2),
    ).toEqual([
      { status: "matched", id: named },
      { status: "matched", id: named },
    ]);
    // A shared name names no Vendor: the caller picks one by id or merges them.
    expect(results[2]).toMatchObject({ status: "ambiguous", id: null });
    expect(results[2]?.candidates.map(({ id }) => id).sort()).toEqual(
      [first, second].sort(),
    );
    expect(results[3]).toEqual({
      name: "Unknown Synthetic Merchant",
      status: "missing",
      id: null,
      vendorName: null,
      candidates: [],
    });
    expect(await vendorCount()).toBe(before);

    // The writing tool still resolves-or-creates only what is just a name.
    const refused = await callMcpTool(
      createMcpServer(),
      "entity",
      {
        action: "resolve",
        input: { entity: "vendor", names: ["Unknown Synthetic"] },
      },
      kernelRequestContext(entityKernel),
      { entityKernel },
    );
    expect(refused.isError).toBe(true);
    expect(await vendorCount()).toBe(before);
  });

  describe("recipe write coverage", () => {
    const lineCoverageSchema = z.object({
      item: z.object({ id: z.string() }).passthrough(),
      lineCoverage: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          missing: z.array(z.enum(["price", "weight", "nutrients"])),
        }),
      ),
    });

    it("returns bounded write receipts and loads line coverage through full detail", async () => {
      const entityKernel = entityKernelContextSchema.parse(
        createTestRequestContext(ctx.db, {
          auth: { userId: testUserId("test-user-id") },
        }),
      );
      const call = (args: ToolArguments) => callKernel(args, entityKernel);
      const [leek, thyme] = await Promise.all(
        ["coverage leek", "coverage thyme"].map((name) =>
          findOrCreateIngredient(ctx.db, name),
        ),
      );

      const created = await call({
        action: "create",
        entity: "recipe",
        data: makeRecipeInput({
          name: "Coverage soup",
          sections: [
            {
              name: "Soup",
              ingredients: [
                ingredientRef(leek!.shortcode, {
                  amounts: [{ value: 2, unit: "whole" }],
                }),
                ingredientRef(thyme!.shortcode, {
                  amounts: [{ value: 1, unit: "sprig" }],
                }),
              ],
              instructions: [{ instruction: "Simmer." }],
            },
          ],
        }),
      });
      expect(created.isError).not.toBe(true);
      const receipt = idResultSchema.parse(created.structuredContent);
      const summary = lineCoverageSchema.parse({
        item: receipt.item,
        lineCoverage: await recipeLineCoverage(entityKernel, receipt.item.id),
      });
      expect(summary.lineCoverage.map((line) => line.name)).toEqual([
        "coverage leek",
        "coverage thyme",
      ]);
      // No product backs either ingredient: nothing to price, weigh or
      // count nutrients from.
      expect(summary.lineCoverage.map((line) => line.missing)).toEqual([
        ["price", "weight", "nutrients"],
        ["price", "weight", "nutrients"],
      ]);

      const renamed = await call({
        action: "update",
        entity: "recipe",
        id: summary.item.id,
        data: { name: "Coverage soup, renamed" },
        resultDetail: "full",
      });
      expect(renamed.isError).not.toBe(true);
      expect(
        await recipeLineCoverage(entityKernel, summary.item.id),
      ).toHaveLength(2);
    });

    it("omits whole-set totals on default MCP lists, computes them only when requested, and keeps groupBy metrics", async () => {
      const executedSql: string[] = [];
      const logger = {
        logQuery(query: string) {
          executedSql.push(query);
        },
      };
      const baseRuntime = resolveDatabaseRuntime(ctx.db);
      const pgClientOf = (client: typeof baseRuntime.client) =>
        // SAFETY: `withTestDb` backs `DatabaseRuntime` with `drizzle-orm/node-postgres`.
        (client as unknown as { $client: NodePgClient }).$client;
      const loggedClient = drizzle({
        client: pgClientOf(baseRuntime.client),
        logger,
      });
      const loggedDb = createDatabase(() => ({
        client: loggedClient,
        withConnection: (fn) =>
          baseRuntime.withConnection((conn) =>
            fn(drizzle({ client: pgClientOf(conn), logger })),
          ),
      }));
      const entityKernel = entityKernelContextSchema.parse(
        createTestRequestContext(loggedDb, {
          auth: { userId: ctx.actor.userId },
        }),
      );
      const seller = await insertFieldsFixture(ctx.db, "vendor", {
        name: "Synthetic MCP Totals Vendor",
      });
      const order = await insertFieldsFixture(ctx.db, "purchase", {
        vendorId: seller.id,
        orderId: "SYNTH-MCP-TOTALS-1",
      });
      await createRepoEntity(ctx, "expense", {
        name: "Synthetic MCP Totals Line",
        lineKind: "principal",
        trade: "other",
        cost: 12.5,
        future: false,
        purchaseId: order.shortcode,
        projectId: null,
      });

      const totalsQueries = () =>
        executedSql.filter((text) => text.includes("total_rollup_"));

      executedSql.length = 0;
      const defaultRes = await callKernel(
        {
          action: "list",
          entity: "vendor",
          filters: { ids: [seller.shortcode] },
        },
        entityKernel,
      );
      expect(totalsQueries()).toHaveLength(0);
      expect(defaultRes.isError).not.toBe(true);
      const defaultPayload = z
        .object({
          items: z.array(z.object({ id: z.string() }).passthrough()),
          meta: z
            .object({
              sums: z.record(z.string(), z.number()).optional(),
              totalLabels: z.record(z.string(), z.string()).optional(),
              incompleteSums: z.array(z.string()).optional(),
            })
            .optional(),
        })
        .parse(defaultRes.structuredContent);
      expect(defaultPayload.items).toHaveLength(1);
      expect(defaultPayload.meta?.sums).toBeUndefined();
      expect(defaultPayload.meta?.totalLabels).toBeUndefined();
      expect(defaultPayload.meta?.incompleteSums).toBeUndefined();

      executedSql.length = 0;
      const withTotalsRes = await callKernel(
        {
          action: "list",
          entity: "vendor",
          filters: { ids: [seller.shortcode] },
          includeTotals: true,
        },
        entityKernel,
      );
      expect(totalsQueries()).toHaveLength(1);
      expect(totalsQueries()[0]).toContain("total_rollup_0");
      expect(withTotalsRes.isError).not.toBe(true);
      const withTotalsPayload = z
        .object({
          meta: z.object({
            sums: z.record(z.string(), z.number()),
            totalLabels: z.record(z.string(), z.string()),
          }),
        })
        .parse(withTotalsRes.structuredContent);
      expect(withTotalsPayload.meta.sums).toEqual({
        spend: 12.5,
        purchaseCount: 1,
      });
      expect(withTotalsPayload.meta.totalLabels).toEqual({
        spend: "$12.50",
        purchaseCount: "1",
      });

      // groupBy metrics survive without includeTotals.
      const groupedRes = await callKernel(
        {
          action: "list",
          entity: "expense",
          filters: { purchaseId: [order.shortcode] },
          groupBy: [{ key: "trade" }],
        },
        entityKernel,
      );
      expect(groupedRes.isError).not.toBe(true);
      const groupedPayload = z
        .object({
          meta: z.object({
            sums: z.record(z.string(), z.number()).optional(),
            metrics: z.record(
              z.string(),
              z.object({ sum: z.number() }).passthrough(),
            ),
            groups: z.array(
              z
                .object({
                  metrics: z
                    .record(
                      z.string(),
                      z.object({ sum: z.number() }).passthrough(),
                    )
                    .optional(),
                })
                .passthrough(),
            ),
          }),
        })
        .parse(groupedRes.structuredContent);
      expect(groupedPayload.meta.sums).toBeUndefined();
      expect(groupedPayload.meta.metrics.cost?.sum).toBe(12.5);
      expect(groupedPayload.meta.groups[0]?.metrics?.cost?.sum).toBe(12.5);
    });
  });
});
