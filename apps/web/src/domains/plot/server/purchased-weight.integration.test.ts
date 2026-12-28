import {
  plotQueryInputSchema,
  plotQueryOutputSchema,
} from "@cubby/schemas/plot";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { inputsHashSql } from "~/domains/product/server/repo/product-groups";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { catalogTable } from "~/server/db/schema";
import {
  type ShortcodeInsertValues,
  insertWithShortcode,
} from "~/server/generic/shortcode/repo/shortcode-utils";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import { executePlotQuery } from "./engine";
import { readPlotCatalogSpecs } from "./sources/purchased-weight";

describe("purchased weight plots", () => {
  const ctx = withTestDb();

  it("groups verified catalog cells, preserves unknown weights, and compares both years", async () => {
    const category = await insertWithShortcode(ctx.db, "productCategory", {
      name: "Synthetic food",
    });
    const tableId = crypto.randomUUID();
    const secondTableId = crypto.randomUUID();
    const tableTitle = "Synthetic primary table";
    const db = repositoryQueries(ctx.db);
    const columnKey = "lean_fat_ratio";
    await db.insert(catalogTable).values(
      [tableId, secondTableId].map((id) => ({
        id,
        categoryId: category.id,
        title: id === tableId ? tableTitle : "Synthetic secondary table",
        columns: [
          { key: columnKey, label: "Lean/fat", kind: "text" as const },
          { key: "size", label: "Size", kind: "mass" as const },
        ],
      })),
    );

    async function item(
      name: string,
      cell: string,
      id = tableId,
      stale = false,
      size?: string,
    ) {
      const product = await insertWithShortcode(ctx.db, "product", {
        name,
        size,
        categoryId: category.id,
      });
      await db.execute(sql`
        INSERT INTO "ProductCatalogEntry" ("productId", "tableId", "factsHash", "cellsHash", cells)
        SELECT p.id, ${id}::uuid, 'test',
          ${stale ? sql`'outdated'` : inputsHashSql},
          ${JSON.stringify({ [columnKey]: { value: cell, from: "name" } })}::jsonb
        FROM "Product" p WHERE p.id = ${product.id}::uuid
      `);
      return product;
    }

    const alpha = await item("Synthetic A", "83% lean");
    const beta = await item("Synthetic B", "83 / 17", tableId, false, "3 lb");
    const other = await item("Synthetic other", "83/17", secondTableId);
    const stale = await item("Synthetic stale", "83/17", tableId, true);
    async function bought(
      productId: typeof alpha.id,
      date: string,
      productQuantity: number,
      productQuantityUnit: "lb" | null,
      cost = 10,
      overrides?: Partial<ShortcodeInsertValues<"expense">>,
    ) {
      return insertWithShortcode(ctx.db, "expense", {
        date,
        name: "Synthetic expense",
        cost: moneyToMinor(cost),
        productId,
        productQuantity,
        productQuantityUnit,
        lineKind: "principal",
        costType: "materials",
        trade: "other",
        ...overrides,
      });
    }

    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic shop",
    });
    const order = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      lifecycleDisposition: "active",
    });
    await bought(alpha.id, "2025-02-02", 1, "lb");
    const january = await bought(alpha.id, "2026-01-02", 1, null, 10, {
      purchaseId: order.id,
    });
    const february = await bought(alpha.id, "2026-02-02", 2, "lb", 10, {
      purchaseId: order.id,
    });
    await bought(alpha.id, "2026-03-01", -1, null, -10, {
      purchaseId: order.id,
      offsetsExpenseId: january.id,
      future: true,
    });
    await bought(alpha.id, "2026-03-01", -2, "lb", -10, {
      purchaseId: order.id,
      offsetsExpenseId: february.id,
      deletedAt: new Date(),
    });
    await bought(beta.id, "2026-02-03", 1, null);
    await bought(other.id, "2026-02-04", 0.5, "lb");
    await bought(stale.id, "2026-02-05", 1, null);
    await bought(alpha.id, "2026-03-02", 99, "lb", 0);
    await bought(alpha.id, "2026-03-03", 99, "lb", -1);
    await bought(alpha.id, "2026-03-04", 99, "lb", 10, { future: true });
    await bought(alpha.id, "2026-03-05", 99, "lb", 10, {
      deletedAt: new Date(),
    });
    const cancelled = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      lifecycleDisposition: "cancelled",
    });
    await bought(alpha.id, "2026-03-06", 99, "lb", 10, {
      purchaseId: cancelled.id,
    });
    const reversed = await bought(alpha.id, "2026-02-07", 99, "lb", 10, {
      purchaseId: order.id,
    });
    await bought(alpha.id, "2026-04-07", -99, "lb", -10, {
      purchaseId: order.id,
      offsetsExpenseId: reversed.id,
    });
    await bought(alpha.id, "2026-03-08", 99, "lb", 10, {
      purchaseId: order.id,
      productId: null,
      productQuantity: null,
      productQuantityUnit: null,
      lineKind: "shipping",
    });
    await bought(alpha.id, "2026-03-09", 1, null, 10, {
      purchaseId: order.id,
      productId: null,
      productQuantity: null,
      economicRole: "reimbursement",
    });

    const context = {
      db: ctx.db,
      actorContext: ctx.actor,
    } as AuthenticatedOperationContext;
    const spec = { categoryId: category.shortcode, tableTitle, columnKey };
    const query = async (series: unknown[]) => {
      const result = await executePlotQuery(
        context,
        plotQueryInputSchema.parse({
          dateFrom: "2026-01-01",
          dateTo: "2026-03-31",
          granularity: "month",
          compare: "prior_year",
          trimLeadingEmpty: true,
          series,
        }),
        { loadCoachingOverview: vi.fn() },
      );
      return plotQueryOutputSchema.parse(result);
    };

    const grouped = await query([
      {
        metric: "expense.purchased_weight",
        groupBy: "catalogSpec",
        catalogSpec: spec,
        filters: { productCategory: category.shortcode },
      },
      {
        metric: "expense.purchased_weight_unknown_count",
        filters: { catalogSpec: { ...spec, value: "83 % lean" } },
      },
    ]);
    expect(grouped.buckets.map(({ key }) => key)).toEqual([
      "2026-01",
      "2026-02",
      "2026-03",
    ]);
    const known = grouped.series.find(
      ({ breakdownLabel }) => breakdownLabel === "83/17",
    );
    expect(known).toMatchObject({
      values: [null, expect.closeTo(5, 4), null],
      compareValues: [null, 1, null],
      total: expect.closeTo(5, 4),
      compareTotal: 1,
      meta: {
        unknownCount: 1,
        unknownCounts: [1, 0, 0],
        compareUnknownCounts: [0, 0, 0],
      },
    });
    expect(
      grouped.series.find(({ role }) => role === "unresolved"),
    ).toMatchObject({
      values: [null, null, null],
      count: 1,
      meta: { unknownCount: 1 },
    });
    expect(grouped.series.find(({ role }) => role === "rollup")).toMatchObject({
      total: expect.closeTo(5, 4),
      meta: { unknownCount: 2, compareUnknownCount: 0 },
    });
    expect(
      grouped.series.find(({ requestId }) => requestId === "s1"),
    ).toMatchObject({
      values: [1, 0, 0],
      total: 1,
    });

    const missing = await query([
      {
        metric: "expense.purchased_weight",
        filters: {
          catalogSpec: { ...spec, value: null },
        },
      },
    ]);
    expect(missing.series[0]).toMatchObject({
      total: null,
      meta: { unknownCount: 1 },
    });

    const size = await query([
      {
        metric: "expense.purchased_weight",
        groupBy: "catalogSpec",
        catalogSpec: { ...spec, columnKey: "size" },
        filters: { product: beta.shortcode },
      },
    ]);
    expect(
      size.series.find(({ breakdownLabel }) => breakdownLabel === "3 lb")
        ?.total,
    ).toBeCloseTo(3, 4);
    const ungrouped = await query([{ metric: "expense.purchased_weight" }]);
    expect(ungrouped.series[0]).toMatchObject({
      count: 5,
      total: expect.closeTo(5.5, 4),
      meta: { unknownCount: 2 },
    });
    expect(await readPlotCatalogSpecs(context)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          categoryId: category.shortcode,
          title: tableTitle,
          categoryName: "Synthetic food",
        }),
      ]),
    );
    await db.insert(catalogTable).values({
      categoryId: category.id,
      title: tableTitle,
      columns: [],
    });
    await expect(
      query([
        {
          metric: "expense.purchased_weight",
          groupBy: "catalogSpec",
          catalogSpec: spec,
        },
      ]),
    ).rejects.toThrow("unique title");
    expect(await readPlotCatalogSpecs(context)).not.toContainEqual(
      expect.objectContaining({
        categoryId: category.shortcode,
        title: tableTitle,
      }),
    );
  });
});
