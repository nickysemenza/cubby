import type { ProductCategoryShortcode } from "@cubby/schemas/identifiers";
import { testUserId } from "@cubby/schemas/testing";
import { eq, inArray, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import { getDb } from "~/server/db/helpers/core";
import { product as productTable } from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntity } from "~/server/entity-kernel/execute";
import {
  createProductFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { groupSql, ListContext } from "./field-compiler";
import { readGroupedQuery } from "./grouped-query";

const ctx = withTestDb();
const kernel = () =>
  entityKernelContextSchema.parse(
    createTestRequestContext(ctx.db, {
      auth: { userId: testUserId("test-user-id") },
    }),
  );

async function product(
  name: string,
  categoryId: ProductCategoryShortcode | null,
) {
  return createProductFixture(
    ctx.db,
    makeProductInput({ name, categoryId }),
    ctx.actor,
  );
}

// Missing scalar values are unknown contributors; an observed zero remains
// present. Metrics deduplicate a canonical record before every prefix sum.
describe("grouped SQL metric coverage and calendar boundaries", () => {
  it("keeps unknown sums null and counts an observed zero in coverage", async () => {
    const known = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Known observation", stockTracked: true }),
      ctx.actor,
    );
    const unknown = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Unknown observation", stockTracked: false }),
      ctx.actor,
    );
    const group = groupSql(
      "product",
      { key: "stockTracked" },
      {},
      productTable,
      ListContext.empty,
    );
    const result = await readGroupedQuery({
      db: ctx.db,
      source: productTable,
      id: sql`${productTable.id}`,
      code: sql`${productTable.shortcode}`,
      where: inArray(productTable.shortcode, [known.id, unknown.id]),
      groups: [group],
      metrics: [
        {
          key: "observed",
          value: sql`CASE WHEN ${productTable.stockTracked} THEN 0 ELSE null END`,
        },
      ],
      order: [sql`${productTable.id} asc`],
      limit: 1,
      offset: 0,
    });
    expect(result.groups).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: ["true"],
          metrics: {
            observed: { sum: 0, presentCount: 1, totalCount: 1, coverage: 1 },
          },
        }),
        expect.objectContaining({
          path: ["false"],
          metrics: {
            observed: {
              sum: null,
              presentCount: 0,
              totalCount: 1,
              coverage: 0,
            },
          },
        }),
      ]),
    );
  });

  it("uses household-local timestamp days before month/week/quarter/year bucketing", async () => {
    const item = await product("Calendar edge", null);
    await getDb(ctx.db)
      .update(productTable)
      .set({ createdAt: new Date("2026-04-01T00:30:00.000Z") })
      .where(eq(productTable.shortcode, item.id));
    for (const [bucket, day, end] of [
      ["day", "2026-03-31", "2026-03-31"],
      ["week", "2026-03-30", "2026-04-05"],
      ["month", "2026-03-01", "2026-03-31"],
      ["quarter", "2026-01-01", "2026-03-31"],
      ["year", "2026-01-01", "2026-12-31"],
    ] as const) {
      const result = await executeEntity(kernel(), {
        action: "list",
        entity: "product",
        filters: { ids: [item.id] },
        groupBy: [{ key: "createdAt", bucket }],
      });
      if (result.action !== "list") throw new Error("expected list");
      expect(result.meta.memberships).toEqual([{ id: item.id, path: [day] }]);
      const drilled = await executeEntity(kernel(), {
        action: "list",
        entity: "product",
        filters: { ids: [item.id], createdFrom: day, createdTo: end },
      });
      if (drilled.action !== "list") throw new Error("expected list");
      expect(drilled.items.map((row) => row.id)).toEqual([item.id]);
    }
    const nextMonth = await executeEntity(kernel(), {
      action: "list",
      entity: "product",
      filters: {
        ids: [item.id],
        createdFrom: "2026-04-01",
        createdTo: "2026-04-30",
      },
    });
    if (nextMonth.action !== "list") throw new Error("expected list");
    expect(nextMonth.items).toEqual([]);
  });
});
