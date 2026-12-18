import { plotExpenseRowsOutputSchema } from "@cubby/schemas/plot";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import { executePlotQuery } from "./engine";
import { executePlotExpenseRows } from "./expense-rows";
import { OTHER_BUCKET } from "./fold";

describe("executePlotExpenseRows", () => {
  const ctx = withTestDb("mcp");

  it("reconciles signed split allocations, Other complement drills, distinct expenses, and gross/credit metrics", async () => {
    const context = {
      db: ctx.db,
      actorContext: ctx.actor,
    } as AuthenticatedOperationContext;

    const [catAlpha, catBeta, catGamma, catDelta, vendor] = await Promise.all([
      insertFieldsFixture(ctx.db, "spendingCategory", {
        name: "Synthetic Alpha",
      }),
      insertFieldsFixture(ctx.db, "spendingCategory", {
        name: "Synthetic Beta",
      }),
      insertFieldsFixture(ctx.db, "spendingCategory", {
        name: "Synthetic Gamma",
      }),
      insertFieldsFixture(ctx.db, "spendingCategory", {
        name: "Synthetic Delta",
      }),
      createRepoEntity(ctx, "vendor", {
        name: "Synthetic Supply Co",
      }),
    ]);

    const bundledPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.output.id,
      date: "2030-04-10",
      displayLabel: "Synthetic bundled order",
    });

    // Bundled purchase: $60 Alpha + $40 Beta + -$20 discount split proportionally (-$12 Alpha, -$8 Beta).
    const [alphaItem, betaItem, splitDiscount] = await Promise.all([
      createRepoEntity(ctx, "expense", {
        name: "Synthetic alpha item",
        cost: 60,
        date: "2030-04-10",
        lineKind: "principal",
        trade: "other",
        spendingCategoryId: catAlpha.shortcode,
        purchaseId: bundledPurchase.output.id,
        future: false,
      }),
      createRepoEntity(ctx, "expense", {
        name: "Synthetic beta item",
        cost: 40,
        date: "2030-04-10",
        lineKind: "principal",
        trade: "other",
        spendingCategoryId: catBeta.shortcode,
        purchaseId: bundledPurchase.output.id,
        future: false,
      }),
      createRepoEntity(ctx, "expense", {
        name: "Synthetic bundled discount",
        cost: -20,
        date: "2030-04-10",
        lineKind: "discount",
        purchaseId: bundledPurchase.output.id,
        future: false,
      }),
    ]);

    // Additional categories to fold into Other when topN = 2.
    const [gammaItem, gammaRefund, deltaItem] = await Promise.all([
      createRepoEntity(ctx, "expense", {
        name: "Synthetic gamma item",
        cost: 30,
        date: "2030-04-12",
        lineKind: "principal",
        trade: "other",
        spendingCategoryId: catGamma.shortcode,
        future: false,
      }),
      createRepoEntity(ctx, "expense", {
        name: "Synthetic gamma refund",
        cost: -5,
        date: "2030-05-03",
        lineKind: "principal",
        trade: "other",
        spendingCategoryId: catGamma.shortcode,
        future: false,
      }),
      createRepoEntity(ctx, "expense", {
        name: "Synthetic delta item",
        cost: 10,
        date: "2030-05-05",
        lineKind: "principal",
        trade: "other",
        spendingCategoryId: catDelta.shortcode,
        future: false,
      }),
    ]);

    const dateFrom = "2030-04-01";
    const dateTo = "2030-05-31";

    // 1. Whole-window contributions vs distinct expenses mode.
    const [allContributions, allExpenses] = await Promise.all([
      executePlotExpenseRows(context, {
        metric: "expense.spending_net",
        dateFrom,
        dateTo,
        mode: "contributions",
        page: 1,
        pageSize: 50,
        sortBy: "date",
        sortDirection: "desc",
      }).then((out) => plotExpenseRowsOutputSchema.parse(out)),
      executePlotExpenseRows(context, {
        metric: "expense.spending_net",
        dateFrom,
        dateTo,
        mode: "expenses",
        page: 1,
        pageSize: 50,
        sortBy: "allocatedCents",
        sortDirection: "asc",
      }).then((out) => plotExpenseRowsOutputSchema.parse(out)),
    ]);

    // 6 distinct expenses, 7 contributing allocation rows (split discount contributes 2 rows).
    expect(allContributions.distinctExpenseCount).toBe(6);
    expect(allContributions.contributingRowCount).toBe(7);
    expect(allContributions.totalRows).toBe(7);
    expect(allContributions.summary).toEqual({
      allocatedNetCents: 11500,
      allocatedGrossCents: 14000,
      allocatedCreditsCents: 2500,
      metricTotalCents: 11500,
      receiptTotalCents: 11500,
      unpricedExpenseCount: 0,
    });

    expect(allExpenses.distinctExpenseCount).toBe(6);
    expect(allExpenses.contributingRowCount).toBe(7);
    expect(allExpenses.totalRows).toBe(6);
    expect(allExpenses.rows[0]).toMatchObject({
      expenseShortcode: splitDiscount.output.id,
      allocatedCents: -2000,
      receiptCents: -2000,
      contributionCount: 2,
      purchaseShortcode: bundledPurchase.output.id,
      purchaseName: "Synthetic bundled order",
      vendorShortcode: vendor.output.id,
      vendorName: "Synthetic Supply Co",
    });

    // 2. Exact slice drill on Alpha proves allocated vs receipt difference on split discount.
    const alphaDrill = plotExpenseRowsOutputSchema.parse(
      await executePlotExpenseRows(context, {
        metric: "expense.spending_net",
        dateFrom,
        dateTo,
        path: [{ dimension: "spendingCategory", key: catAlpha.shortcode }],
        mode: "contributions",
        page: 1,
        pageSize: 50,
        sortBy: "allocatedCents",
        sortDirection: "asc",
      }),
    );

    for (const dimensions of [
      ["spendingCategory"],
      ["spendingCategory", "vendor"],
      ["spendingCategory", "vendor", "project"],
    ] as const) {
      const chart = await executePlotQuery(
        context,
        {
          dateFrom,
          dateTo,
          granularity: "month",
          compare: "none",
          series: [
            {
              seriesKey: "spend",
              metric: "expense.spending_net",
              dimensions: [...dimensions],
            },
          ],
          formulas: [
            {
              id: "all",
              label: "Net",
              expression: { nodes: [{ op: "ref", requestId: "spend" }] },
            },
          ],
        },
        { loadCoachingOverview: vi.fn() },
      );
      expect(chart.formulas?.[0]?.total).toBe(
        allContributions.summary.allocatedNetCents,
      );
      expect(
        chart.series.find((s) => s.role === "rollup" && !s.path?.length)?.total,
      ).toBe(allContributions.summary.allocatedNetCents);
      expect(
        chart.series
          .filter(
            (s) =>
              s.path?.length === dimensions.length &&
              s.path[0]?.key === catAlpha.shortcode,
          )
          .reduce((sum, s) => sum + (s.total ?? 0), 0),
      ).toBe(alphaDrill.summary.allocatedNetCents);
    }
    expect(alphaDrill.distinctExpenseCount).toBe(2);
    expect(alphaDrill.contributingRowCount).toBe(2);
    expect(alphaDrill.summary).toEqual({
      allocatedNetCents: 4800,
      allocatedGrossCents: 6000,
      allocatedCreditsCents: 1200,
      metricTotalCents: 4800,
      receiptTotalCents: 4000,
      unpricedExpenseCount: 0,
    });
    expect(alphaDrill.explanation).toContain("Allocated cents");
    expect(
      alphaDrill.rows.map((r) => [
        r.expenseShortcode,
        r.allocatedCents,
        r.receiptCents,
      ]),
    ).toEqual([
      [splitDiscount.output.id, -1200, -2000],
      [alphaItem.output.id, 6000, 6000],
    ]);

    // 3. Exact Other complement drill (excluding top-2 Alpha & Beta -> Gamma + Delta).
    const otherDrill = plotExpenseRowsOutputSchema.parse(
      await executePlotExpenseRows(context, {
        metric: "expense.spending_net",
        dateFrom,
        dateTo,
        path: [
          {
            dimension: "spendingCategory",
            key: OTHER_BUCKET,
            excludedKeys: [catAlpha.shortcode, catBeta.shortcode],
          },
        ],
        mode: "contributions",
        page: 1,
        pageSize: 50,
        sortBy: "date",
        sortDirection: "asc",
      }),
    );

    expect(otherDrill.distinctExpenseCount).toBe(3);
    expect(otherDrill.contributingRowCount).toBe(3);
    expect(otherDrill.summary).toEqual({
      allocatedNetCents: 3500,
      allocatedGrossCents: 4000,
      allocatedCreditsCents: 500,
      metricTotalCents: 3500,
      receiptTotalCents: 3500,
      unpricedExpenseCount: 0,
    });
    expect(otherDrill.explanation).toContain("Other is the complement");
    expect(otherDrill.rows.map((r) => r.expenseShortcode)).toEqual([
      gammaItem.output.id,
      gammaRefund.output.id,
      deltaItem.output.id,
    ]);
    // Must not include kept Alpha/Beta expenses.
    expect(otherDrill.rows.map((r) => r.expenseShortcode)).not.toContain(
      alphaItem.output.id,
    );
    expect(otherDrill.rows.map((r) => r.expenseShortcode)).not.toContain(
      betaItem.output.id,
    );

    // 4. Gross and credit allocation-grain reconciliation.
    const [grossDrill, creditsDrill, alphaCreditsDrill] = await Promise.all([
      executePlotExpenseRows(context, {
        metric: "expense.spending_gross",
        dateFrom,
        dateTo,
        mode: "contributions",
        page: 1,
        pageSize: 50,
        sortBy: "date",
        sortDirection: "desc",
      }).then((out) => plotExpenseRowsOutputSchema.parse(out)),
      executePlotExpenseRows(context, {
        metric: "expense.spending_credits",
        dateFrom,
        dateTo,
        mode: "contributions",
        page: 1,
        pageSize: 50,
        sortBy: "allocatedCents",
        sortDirection: "asc",
      }).then((out) => plotExpenseRowsOutputSchema.parse(out)),
      executePlotExpenseRows(context, {
        metric: "expense.spending_credits",
        dateFrom,
        dateTo,
        path: [{ dimension: "spendingCategory", key: catAlpha.shortcode }],
        mode: "contributions",
        page: 1,
        pageSize: 50,
        sortBy: "date",
        sortDirection: "desc",
      }).then((out) => plotExpenseRowsOutputSchema.parse(out)),
    ]);

    expect(grossDrill.distinctExpenseCount).toBe(4);
    expect(grossDrill.contributingRowCount).toBe(4);
    expect(grossDrill.summary.allocatedGrossCents).toBe(14000);
    expect(grossDrill.summary.allocatedCreditsCents).toBe(0);
    expect(grossDrill.summary.metricTotalCents).toBe(14000);

    expect(creditsDrill.distinctExpenseCount).toBe(2);
    expect(creditsDrill.contributingRowCount).toBe(3);
    expect(creditsDrill.summary.allocatedGrossCents).toBe(0);
    expect(creditsDrill.summary.allocatedCreditsCents).toBe(2500);
    expect(creditsDrill.summary.allocatedNetCents).toBe(-2500);
    expect(creditsDrill.summary.metricTotalCents).toBe(2500);
    expect(creditsDrill.rows.map((r) => r.allocatedCents)).toEqual([
      -1200, -800, -500,
    ]);
    // Gross - credits === net across the full window.
    expect(
      grossDrill.summary.allocatedGrossCents -
        creditsDrill.summary.allocatedCreditsCents,
    ).toBe(allContributions.summary.allocatedNetCents);

    expect(alphaCreditsDrill.distinctExpenseCount).toBe(1);
    expect(alphaCreditsDrill.summary.metricTotalCents).toBe(1200);
    expect(alphaCreditsDrill.rows).toHaveLength(1);
    expect(alphaCreditsDrill.rows[0]).toMatchObject({
      expenseShortcode: splitDiscount.output.id,
      allocatedCents: -1200,
      receiptCents: -2000,
    });

    // 5. Bucket narrowing to May 2030 isolates only May expenses (gammaRefund + deltaItem).
    const mayDrill = plotExpenseRowsOutputSchema.parse(
      await executePlotExpenseRows(context, {
        metric: "expense.spending_net",
        dateFrom,
        dateTo,
        bucketKey: "2030-05",
        granularity: "month",
        mode: "contributions",
        page: 1,
        pageSize: 50,
        sortBy: "date",
        sortDirection: "asc",
      }),
    );
    expect(mayDrill.dateFrom).toBe("2030-05-01");
    expect(mayDrill.dateTo).toBe("2030-05-31");
    expect(mayDrill.distinctExpenseCount).toBe(2);
    expect(mayDrill.summary.allocatedNetCents).toBe(500);
    expect(mayDrill.rows.map((r) => r.expenseShortcode)).toEqual([
      gammaRefund.output.id,
      deltaItem.output.id,
    ]);
  });
});
