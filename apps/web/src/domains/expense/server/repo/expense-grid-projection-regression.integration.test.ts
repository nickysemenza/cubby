import { inArray, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { derivedDirtyTarget } from "~/server/db/derived-write-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { expense } from "~/server/db/schema";

import { loadExpenseAnalysisPeriod } from "./analyze";
import {
  expenseSharesStoredOrLiveSql,
  refreshExpenseShares,
} from "./expense-share-store";

describe("Expense allocation projections", () => {
  const ctx = withTestDb();

  it("keeps undated records out of a month grid and in scope totals", async () => {
    const project = await insert(ctx.db, "project", {
      name: "Synthetic project",
    });
    const entries = await Promise.all([
      insert(ctx.db, "expense", {
        projectId: project.id,
        name: "Synthetic dated expense",
        costType: "materials",
        lineKind: "principal",
        lineBasis: "item_line",
        date: "2026-01-01",
        cost: 1_000n,
      }),
      insert(ctx.db, "expense", {
        projectId: project.id,
        name: "Synthetic undated expense",
        costType: "materials",
        lineKind: "principal",
        lineBasis: "item_line",
        date: null,
        cost: null,
      }),
    ]);
    const where = inArray(
      expense.id,
      entries.map((row) => row.id),
    );
    const single = await loadExpenseAnalysisPeriod(
      ctx.db,
      where,
      "month",
      null,
    );
    expect(single.rows.map(({ key }) => key)).toEqual(["2026-01"]);
    expect(single.scope).toMatchObject({ count: 2, unpricedCount: 1 });

    const grid = await loadExpenseAnalysisPeriod(
      ctx.db,
      where,
      "project",
      "month",
    );
    expect(grid.columns.map(({ key }) => key)).toEqual(["2026-01"]);
    expect(grid.cells).toEqual([
      expect.objectContaining({ columnKey: "2026-01" }),
    ]);
    expect(grid.gridCount).toBe(1);
    expect(grid.gridUnpricedCount).toBe(0);
    expect(grid.scope).toMatchObject({ count: 2, unpricedCount: 1 });
  });

  it("masks excluded allocation dimensions in both stored and live rows", async () => {
    const vendor = await insert(ctx.db, "vendor", { name: "Synthetic vendor" });
    const order = await insert(ctx.db, "purchase", { vendorId: vendor.id });
    const fee = await insert(ctx.db, "expense", {
      purchaseId: order.id,
      name: "Synthetic fee",
      date: "2026-01-01",
      cost: 100n,
      lineKind: "fee",
      costType: "services",
      trade: "other",
    });
    const db = repositoryQueries(ctx.db);
    const read = (restricted: boolean) =>
      db.execute<{
        expenseId: string;
        trade: string | null;
        productCategoryRemainder: string | null;
        attributedCents: string;
      }>(
        sql`SELECT "expenseId", trade, "productCategoryRemainder", "attributedCents"::text
        FROM (${expenseSharesStoredOrLiveSql(
          [fee.id],
          undefined,
          restricted ? { productCategories: false, trades: false } : {},
        )}) shares`,
        "objects",
      );
    const live = await read(true);
    expect(live).toEqual([
      {
        expenseId: fee.id,
        trade: null,
        productCategoryRemainder: null,
        attributedCents: "100",
      },
    ]);
    expect(await read(false)).toEqual([
      expect.objectContaining({
        trade: "other",
        productCategoryRemainder: "no_principal",
      }),
    ]);

    await refreshExpenseShares(ctx.db, [fee.id]);
    await db.delete(derivedDirtyTarget);
    expect(await read(true)).toEqual(live);
  });

  it("projects vendor columns and reports unattributed vendor causes", async () => {
    const project = await insert(ctx.db, "project", {
      name: "Synthetic patio",
    });
    const vendorA = await insert(ctx.db, "vendor", {
      name: "Synthetic Lumber",
    });
    const vendorB = await insert(ctx.db, "vendor", {
      name: "Synthetic Hardware",
    });
    const orderA = await insert(ctx.db, "purchase", { vendorId: vendorA.id });
    const orderB = await insert(ctx.db, "purchase", { vendorId: vendorB.id });
    const entries = await Promise.all([
      insert(ctx.db, "expense", {
        projectId: project.id,
        purchaseId: orderA.id,
        name: "Synthetic boards",
        costType: "materials",
        lineKind: "principal",
        lineBasis: "item_line",
        date: "2026-02-01",
        cost: 10_000n,
      }),
      insert(ctx.db, "expense", {
        projectId: project.id,
        purchaseId: orderB.id,
        name: "Synthetic fasteners",
        costType: "materials",
        lineKind: "principal",
        lineBasis: "item_line",
        date: "2026-02-02",
        cost: 5_000n,
      }),
      insert(ctx.db, "expense", {
        projectId: project.id,
        name: "Synthetic unattributed cash spend",
        costType: "materials",
        lineKind: "principal",
        lineBasis: "item_line",
        date: "2026-02-03",
        cost: 3_000n,
      }),
    ]);

    const where = inArray(
      expense.id,
      entries.map((row) => row.id),
    );
    const period = await loadExpenseAnalysisPeriod(
      ctx.db,
      where,
      "project",
      "vendor",
    );

    expect(period.columns.map(({ key }) => key).toSorted()).toEqual(
      [vendorA.shortcode, vendorB.shortcode].toSorted(),
    );
    expect(period.cells).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          rowKey: project.shortcode,
          columnKey: vendorA.shortcode,
          net: 100,
          count: 1,
        }),
        expect.objectContaining({
          rowKey: project.shortcode,
          columnKey: vendorB.shortcode,
          net: 50,
          count: 1,
        }),
      ]),
    );
    expect(period.cells).toHaveLength(2);
    expect(period.gridCount).toBe(2);
    expect(period.scope).toMatchObject({ net: 180, count: 3 });
    expect(period.causes.unattributedVendor).toMatchObject({
      net: 30,
      count: 1,
    });
  });
});
