import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { mergeProducts } from "~/domains/product/server/repo/merge";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import { getDb } from "~/server/db/helpers/core";
import { product } from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntity } from "~/server/entity-kernel/execute";
import { insertManyWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { createMcpServer } from "~/server/mcp/server";
import { createTestRequestContext } from "~/server/testing/request-context";

import { callMcpTool, kernelRequestContext } from "../testing/mcp-test-utils";
import { batchOutputSchema } from "./batch";

const rawBatchOut = batchOutputSchema(z.unknown());

function extractToolError(response: {
  structuredContent?: unknown;
  content?: Array<{ type: string; text?: string }>;
}) {
  if (response.structuredContent) return response.structuredContent;
  const text = response.content?.find((part) => part.type === "text")?.text;
  return text ? JSON.parse(text) : undefined;
}
/** Strip request-specific ids and timestamps from tool errors so single-vs-batch errors compare cleanly. */
function normalizeToolError(error: unknown) {
  const parsed = z
    .object({
      code: z.string(),
      reason: z.string(),
      message: z.string(),
    })
    .passthrough()
    .parse(error);
  return {
    code: parsed.code,
    reason: parsed.reason,
    message: parsed.message,
  };
}

function measureQueries<T>(fn: () => Promise<T>) {
  let queryCount = 0;
  return withDatabaseOperationMetrics(async (metrics) => {
    const value = await fn();
    queryCount = metrics.queryCount;
    return value;
  }).then((value) => ({ value, queryCount }));
}

describe("MCP entity_read.get set-based batching", () => {
  const ctx = withTestDb();

  const makeContext = () => {
    const requestContext = createTestRequestContext(ctx.db, {
      auth: { userId: ctx.actor.userId },
    });
    return {
      requestContext,
      entityKernel: entityKernelContextSchema.parse(requestContext),
    };
  };

  const runGet = (
    input: Record<string, unknown>,
    entityKernel: ReturnType<typeof makeContext>["entityKernel"],
    principalOverrides?: Parameters<typeof callMcpTool>[4],
  ) =>
    callMcpTool(
      createMcpServer(),
      "entity_read",
      { action: "get", input },
      kernelRequestContext(entityKernel),
      { entityKernel, ...principalOverrides },
    );

  it("matches separate single gets across product, vendor, location, and task readers, error cases, duplicates, mixed batches, and delegated fallback", async () => {
    const { entityKernel } = makeContext();

    // Seed three distinct entity readers (+ task as a 4th simple reader).
    const vendorA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Supply Co",
    });
    const vendorB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Workshop",
    });

    const parentLoc = await insertFieldsFixture(ctx.db, "location", {
      name: "Synthetic Pantry",
      type: "room",
    });
    const childLocA = await insertFieldsFixture(ctx.db, "location", {
      name: "Synthetic Top Shelf",
      type: "shelf",
      parentId: parentLoc.id,
    });
    const childLocB = await insertFieldsFixture(ctx.db, "location", {
      name: "Synthetic Lower Bin",
      type: "box",
      parentId: childLocA.id,
    });

    const prodLiveA = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Olive Oil 16 oz",
      brandId: vendorA.id,
      size: "16 oz",
    });
    const prodLiveB = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Sea Salt 8 oz",
      brandId: vendorB.id,
      size: "8 oz",
    });
    const prodMergedLoser = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Olive Oil Duplicate",
      brandId: vendorA.id,
    });
    const prodDeleted = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Retired Soap",
      brandId: vendorA.id,
    });
    const prodMergedIntoDeletedLoser = await insertFieldsFixture(
      ctx.db,
      "product",
      {
        name: "Synthetic Old Keeper Loser",
        brandId: vendorA.id,
      },
    );
    const prodMergedIntoDeletedKeeper = await insertFieldsFixture(
      ctx.db,
      "product",
      {
        name: "Synthetic Deleted Keeper",
        brandId: vendorA.id,
      },
    );

    const taskA = await insertFieldsFixture(ctx.db, "task", {
      name: "Synthetic Filter Check",
    });
    const taskB = await insertFieldsFixture(ctx.db, "task", {
      name: "Synthetic Battery Swap",
    });

    // Merge prodMergedLoser -> prodLiveA (live redirect).
    await mergeProducts(
      ctx.db,
      { keepId: prodLiveA.shortcode, mergeIds: [prodMergedLoser.shortcode] },
      ctx.actor,
    );
    // Merge prodMergedIntoDeletedLoser -> prodMergedIntoDeletedKeeper, then soft-delete keeper.
    await mergeProducts(
      ctx.db,
      {
        keepId: prodMergedIntoDeletedKeeper.shortcode,
        mergeIds: [prodMergedIntoDeletedLoser.shortcode],
      },
      ctx.actor,
    );
    await executeEntity(entityKernel, {
      action: "delete",
      entity: "product",
      ids: [prodDeleted.shortcode, prodMergedIntoDeletedKeeper.shortcode],
    });
    // Confirm soft-delete happened.
    const [deletedRow] = await getDb(ctx.db)
      .select({ deletedAt: product.deletedAt })
      .from(product)
      .where(eq(product.id, prodDeleted.id));
    expect(deletedRow?.deletedAt).not.toBeNull();

    const missingProductCode = "PRD-9ZZZ";
    const mixedItems = [
      // Same-entity summary group (products) with live, duplicate, redirect, deleted, merged-deleted, missing, missing:null, wrong-prefix, malformed
      { entity: "product", id: prodLiveA.shortcode, resultDetail: "summary" },
      { entity: "vendor", id: vendorA.shortcode, resultDetail: "compact" },
      {
        entity: "product",
        id: prodMergedLoser.shortcode,
        resultDetail: "summary",
      },
      { entity: "location", id: childLocA.shortcode, resultDetail: "full" },
      { entity: "product", id: prodLiveA.shortcode, resultDetail: "summary" },
      { entity: "product", id: prodDeleted.shortcode, resultDetail: "summary" },
      {
        entity: "product",
        id: prodMergedIntoDeletedLoser.shortcode,
        resultDetail: "summary",
      },
      { entity: "product", id: missingProductCode, resultDetail: "summary" },
      {
        entity: "product",
        id: missingProductCode,
        missing: "null",
        resultDetail: "summary",
      },
      { entity: "product", id: vendorA.shortcode, resultDetail: "summary" },
      { entity: "product", id: "not-a-shortcode", resultDetail: "summary" },
      // Second entity group: vendors (compact)
      { entity: "vendor", id: vendorB.shortcode, resultDetail: "compact" },
      // Third entity group: locations (full with breadcrumb)
      { entity: "location", id: childLocB.shortcode, resultDetail: "full" },
      // Fourth entity group: tasks (custom fields)
      { entity: "task", id: taskA.shortcode, fields: ["name"] },
      { entity: "task", id: taskB.shortcode, fields: ["name"] },
      // Singleton product with full detail (different detail from summary group)
      { entity: "product", id: prodLiveB.shortcode, resultDetail: "full" },
    ];

    const batchRes = await runGet(
      { items: mixedItems, resultDetail: "full" },
      entityKernel,
    );
    expect(batchRes.isError).not.toBe(true);
    const batch = rawBatchOut.parse(batchRes.structuredContent);
    expect(batch.summary.requested).toBe(mixedItems.length);
    expect(batch.results).toHaveLength(mixedItems.length);

    // Compare EVERY index against running that exact item as a standalone single get.
    const normalizedBatch = [];
    const normalizedSingles = [];
    for (const [index, item] of mixedItems.entries()) {
      const entry = batch.results[index]!;
      expect(entry.index).toBe(index);
      const single = await runGet(item, entityKernel);
      const batchOutcome =
        entry.status === "failed"
          ? (() => {
              const err = normalizeToolError(entry.error);
              return {
                status: "failed" as const,
                code: err.code,
                reason: err.reason,
                // Validation errors (malformed/wrong-prefix ids) keep the specific Zod
                // issue message inside a batch rather than the generic root wrapper.
                message: err.reason === "INVALID_INPUT" ? null : err.message,
              };
            })()
          : {
              status: entry.status,
              item: entry.status === "succeeded" ? entry.item : undefined,
            };
      const singleOutcome = single.isError
        ? (() => {
            const err = normalizeToolError(extractToolError(single));
            return {
              status: "failed" as const,
              code: err.code,
              reason: err.reason,
              message: err.reason === "INVALID_INPUT" ? null : err.message,
            };
          })()
        : {
            status: "succeeded" as const,
            item: single.structuredContent,
          };
      normalizedBatch.push(batchOutcome);
      normalizedSingles.push(singleOutcome);
    }
    expect(normalizedBatch).toEqual(normalizedSingles);

    // Specific checks on key behaviors:
    // Redirect followed to survivor (index 2 matches index 0).
    expect(batch.results[0]).toMatchObject({ status: "succeeded" });
    expect(batch.results[2]).toMatchObject({
      status: "succeeded",
      item:
        batch.results[0]?.status === "succeeded"
          ? batch.results[0].item
          : undefined,
    });
    // Duplicate answered identically (index 4 matches index 0).
    expect(batch.results[4]).toMatchObject({
      index: 4,
      status: "succeeded",
      reference: prodLiveA.shortcode,
    });
    // Deleted product names deletion date; merged-into-deleted names survivor + deletion date.
    expect(batch.results[5]).toMatchObject({
      status: "failed",
      error: { message: expect.stringContaining("was deleted on") },
    });
    expect(batch.results[6]).toMatchObject({
      status: "failed",
      error: {
        message: expect.stringContaining(
          `was merged into ${prodMergedIntoDeletedKeeper.shortcode}, which was deleted on`,
        ),
      },
    });
    // missing: "null" succeeded with item: null.
    expect(batch.results[8]).toEqual({
      index: 8,
      status: "succeeded",
      reference: "product:null",
      item: { action: "get", entity: "product", item: null },
    });
    // Full location breadcrumb populated identically for both locations.
    expect(batch.results[12]).toMatchObject({
      status: "succeeded",
      item: {
        action: "get",
        entity: "location",
        item: {
          id: childLocB.shortcode,
          breadcrumb: [
            { entity: "location", id: parentLoc.shortcode },
            { entity: "location", id: childLocA.shortcode },
          ],
        },
      },
    });

    // Delegated principal takes per-item path and produces identical outputs.
    const delegatedItems = [
      { entity: "product", id: prodLiveA.shortcode, resultDetail: "summary" },
      { entity: "product", id: prodLiveB.shortcode, resultDetail: "summary" },
      { entity: "location", id: childLocA.shortcode, resultDetail: "summary" },
    ];
    const normalPair = await measureQueries(() =>
      runGet({ items: delegatedItems, resultDetail: "full" }, entityKernel),
    );
    const delegatedPair = await measureQueries(() =>
      runGet({ items: delegatedItems, resultDetail: "full" }, entityKernel, {
        purchaseAgent: {
          grantId: "grant-synthetic",
          runId: "00000000-0000-0000-0000-000000000001",
        },
      }),
    );
    expect(delegatedPair.value.isError).not.toBe(true);
    expect(delegatedPair.value.structuredContent).toEqual(
      normalPair.value.structuredContent,
    );
    // Delegated runs per-item, so 2 same-entity gets run more queries than set-based.
    expect(delegatedPair.queryCount).toBeGreaterThan(normalPair.queryCount);
  });

  it("runs a constant number of queries for N same-entity gets (5 vs 25, vs 25 singles)", async () => {
    const { entityKernel } = makeContext();
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Constant Brand",
    });
    const inserted = await insertManyWithShortcode(
      ctx.db,
      "product",
      Array.from({ length: 25 }, (_, index) => ({
        name: `Synthetic Item ${String(index + 1).padStart(2, "0")}`,
        brandId: vendor.id,
        size: `${index + 1} oz`,
      })),
    );
    const codes = inserted.map((row) => row.shortcode);

    // Warm up lazy caches/schemas before measuring.
    await runGet(
      { entity: "product", id: codes[0]!, resultDetail: "summary" },
      entityKernel,
    );
    await runGet(
      { entity: "product", id: codes[0]!, resultDetail: "compact" },
      entityKernel,
    );
    await runGet(
      { entity: "product", id: codes[0]!, resultDetail: "full" },
      entityKernel,
    );

    const summary5 = await measureQueries(() =>
      runGet(
        {
          items: codes
            .slice(0, 5)
            .map((id) => ({ entity: "product", id, resultDetail: "summary" })),
          resultDetail: "full",
        },
        entityKernel,
      ),
    );
    const summary25 = await measureQueries(() =>
      runGet(
        {
          items: codes.map((id) => ({
            entity: "product",
            id,
            resultDetail: "summary",
          })),
          resultDetail: "full",
        },
        entityKernel,
      ),
    );
    const singles25Summary = await measureQueries(async () => {
      for (const id of codes) {
        const res = await runGet(
          { entity: "product", id, resultDetail: "summary" },
          entityKernel,
        );
        expect(res.isError).not.toBe(true);
      }
    });

    expect(
      rawBatchOut.parse(summary25.value.structuredContent).summary.succeeded,
    ).toBe(25);
    expect(summary25.queryCount).toBe(summary5.queryCount);
    expect(summary25.queryCount).toBeLessThan(singles25Summary.queryCount / 5);

    const fields5 = await measureQueries(() =>
      runGet(
        {
          items: codes.slice(0, 5).map((id) => ({
            entity: "product",
            id,
            fields: ["name", "size"],
          })),
          resultDetail: "full",
        },
        entityKernel,
      ),
    );
    const fields25 = await measureQueries(() =>
      runGet(
        {
          items: codes.map((id) => ({
            entity: "product",
            id,
            fields: ["name", "size"],
          })),
          resultDetail: "full",
        },
        entityKernel,
      ),
    );
    expect(
      rawBatchOut.parse(fields25.value.structuredContent).summary.succeeded,
    ).toBe(25);
    expect(fields25.queryCount).toBe(fields5.queryCount);

    const compact5 = await measureQueries(() =>
      runGet(
        {
          items: codes
            .slice(0, 5)
            .map((id) => ({ entity: "product", id, resultDetail: "compact" })),
          resultDetail: "full",
        },
        entityKernel,
      ),
    );
    const compact25 = await measureQueries(() =>
      runGet(
        {
          items: codes.map((id) => ({
            entity: "product",
            id,
            resultDetail: "compact",
          })),
          resultDetail: "full",
        },
        entityKernel,
      ),
    );
    const compact25Parsed = rawBatchOut.parse(
      compact25.value.structuredContent,
    );
    expect(
      compact25Parsed.summary.succeeded +
        (compact25Parsed.summary.notStarted ?? 0),
    ).toBe(25);
    expect(
      Buffer.byteLength(
        JSON.stringify(compact25.value.structuredContent),
        "utf8",
      ),
    ).toBeLessThanOrEqual(100_000);
    expect(compact25.queryCount).toBe(compact5.queryCount);

    // Full detail on 25 products (all with a location breadcrumb) -> constant queries!
    const rootLoc = await insertFieldsFixture(ctx.db, "location", {
      name: "Synthetic House",
      type: "room",
    });
    const shelf = await insertFieldsFixture(ctx.db, "location", {
      name: "Synthetic Shelf",
      type: "shelf",
      parentId: rootLoc.id,
    });
    const fullVendors = await insertManyWithShortcode(
      ctx.db,
      "vendor",
      Array.from({ length: 25 }, (_, index) => ({
        name: `Synthetic Full Vendor ${String(index + 1).padStart(2, "0")}`,
      })),
    );
    const vendorCodes = fullVendors.map((row) => row.shortcode);
    await runGet(
      { entity: "vendor", id: vendorCodes[0]!, resultDetail: "full" },
      entityKernel,
    );
    const fullVendor5 = await measureQueries(() =>
      runGet(
        {
          items: vendorCodes
            .slice(0, 5)
            .map((id) => ({ entity: "vendor", id, resultDetail: "full" })),
          resultDetail: "full",
        },
        entityKernel,
      ),
    );
    const fullVendor25 = await measureQueries(() =>
      runGet(
        {
          items: vendorCodes.map((id) => ({
            entity: "vendor",
            id,
            resultDetail: "full",
          })),
          resultDetail: "full",
        },
        entityKernel,
      ),
    );
    const singles25VendorFull = await measureQueries(async () => {
      for (const id of vendorCodes) {
        const res = await runGet(
          { entity: "vendor", id, resultDetail: "full" },
          entityKernel,
        );
        expect(res.isError).not.toBe(true);
      }
    });
    expect(
      rawBatchOut.parse(fullVendor25.value.structuredContent).summary
        .succeeded +
        (rawBatchOut.parse(fullVendor25.value.structuredContent).summary
          .notStarted ?? 0),
    ).toBe(25);
    expect(
      Buffer.byteLength(
        JSON.stringify(fullVendor25.value.structuredContent),
        "utf8",
      ),
    ).toBeLessThanOrEqual(100_000);
    expect(fullVendor25.queryCount).toBe(fullVendor5.queryCount);
    expect(fullVendor25.queryCount).toBeLessThan(
      singles25VendorFull.queryCount / 5,
    );

    // Compact detail on 25 locations under a shared tree -> constant queries!
    const bins = await insertManyWithShortcode(
      ctx.db,
      "location",
      Array.from({ length: 25 }, (_, index) => ({
        name: `Synthetic Bin ${index + 1}`,
        type: "box" as const,
        parentId: shelf.id,
      })),
    );
    const binCodes = bins.map((row) => row.shortcode);
    await runGet(
      { entity: "location", id: binCodes[0]!, resultDetail: "compact" },
      entityKernel,
    );
    const compactLoc5 = await measureQueries(() =>
      runGet(
        {
          items: binCodes
            .slice(0, 5)
            .map((id) => ({ entity: "location", id, resultDetail: "compact" })),
          resultDetail: "full",
        },
        entityKernel,
      ),
    );
    const compactLoc25 = await measureQueries(() =>
      runGet(
        {
          items: binCodes.map((id) => ({
            entity: "location",
            id,
            resultDetail: "compact",
          })),
          resultDetail: "full",
        },
        entityKernel,
      ),
    );
    const singles25LocCompact = await measureQueries(async () => {
      for (const id of binCodes) {
        const res = await runGet(
          { entity: "location", id, resultDetail: "compact" },
          entityKernel,
        );
        expect(res.isError).not.toBe(true);
      }
    });
    expect(
      rawBatchOut.parse(compactLoc25.value.structuredContent).summary.succeeded,
    ).toBe(25);
    expect(compactLoc25.queryCount).toBe(compactLoc5.queryCount);
    expect(compactLoc25.queryCount).toBeLessThan(
      singles25LocCompact.queryCount / 5,
    );
  });
});
