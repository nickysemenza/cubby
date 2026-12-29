import {
  plotExpenseRowsOutputSchema,
  plotSparklinesInputSchema,
} from "@cubby/schemas/plot";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  expenseMonthlySummary,
  expenseSpendSummary,
} from "~/domains/expense/server/repo/analytics";
import { expenseFlowSankey } from "~/domains/expense/server/repo/flow-sankey";
import { readFinanceAnomalies } from "~/domains/observability/server/repo/finance-anomalies";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import { executePlotQuery } from "./engine";
import { executePlotExpenseRows } from "./expense-rows";
import { OTHER_BUCKET, ROLLUP_BUCKET } from "./fold";
import { DIRECT_PARENT_BUCKET } from "./money-reconcile";
import { readExpenseSparklineBuckets } from "./sources/expense";
import { executePlotSparklines } from "./sparklines";
import { buildTimeSpine } from "./spine";

describe("executePlotExpenseRows", () => {
  const ctx = withTestDb("mcp");

  it("pages equal tax contributions in cost type and trade order", async () => {
    const context = {
      db: ctx.db,
      actorContext: ctx.actor,
    } as AuthenticatedOperationContext;
    const date = "2030-04-09";
    const vendor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic tax supplier",
    });
    const order = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.output.id,
      date,
      displayLabel: "Synthetic tax allocation",
    });
    for (const [costType, trade] of [
      ["tools", "other"],
      ["materials", "plumbing"],
      ["materials", "electrical"],
    ] as const) {
      await createRepoEntity(ctx, "expense", {
        name: "Synthetic principal",
        cost: 1,
        date,
        lineKind: "principal",
        costType,
        trade,
        purchaseId: order.output.id,
        future: false,
      });
    }
    const tax = await createRepoEntity(ctx, "expense", {
      name: "Synthetic tax",
      cost: 0.03,
      date,
      lineKind: "tax",
      purchaseId: order.output.id,
      future: false,
    });

    for (const sortBy of [
      "date",
      "allocatedCents",
      "receiptCents",
      "name",
    ] as const) {
      const pages = await Promise.all(
        [1, 2, 3].map((page) =>
          executePlotExpenseRows(context, {
            metric: "expense.spending_net",
            dateFrom: date,
            dateTo: date,
            filters: { lineKind: "tax" },
            mode: "contributions",
            page,
            pageSize: 1,
            sortBy,
            sortDirection: "desc",
          }),
        ),
      );
      expect(pages.flatMap(({ rows }) => rows)).toMatchObject([
        {
          expenseId: tax.entityId,
          expenseShortcode: tax.output.id,
          allocatedCents: 1,
          costType: "materials",
          trade: "electrical",
        },
        {
          expenseId: tax.entityId,
          expenseShortcode: tax.output.id,
          allocatedCents: 1,
          costType: "materials",
          trade: "plumbing",
        },
        {
          expenseId: tax.entityId,
          expenseShortcode: tax.output.id,
          allocatedCents: 1,
          costType: "tools",
          trade: "other",
        },
      ]);
    }
  });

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

  it("reconciles zero-netting Other groups (#7), prior-only count comparisons (#8), and bucket quality (#12)", async () => {
    const context = {
      db: ctx.db,
      actorContext: ctx.actor,
    } as AuthenticatedOperationContext;

    const [catA, catB, catC, catPriorOnly] = await Promise.all([
      insertFieldsFixture(ctx.db, "spendingCategory", {
        name: "Synthetic Q-A",
      }),
      insertFieldsFixture(ctx.db, "spendingCategory", {
        name: "Synthetic Q-B",
      }),
      insertFieldsFixture(ctx.db, "spendingCategory", {
        name: "Synthetic Q-C",
      }),
      insertFieldsFixture(ctx.db, "spendingCategory", {
        name: "Synthetic Q-Prior",
      }),
    ]);

    // Prior period (2024-01 .. 2024-02): 3 expenses in catPriorOnly.
    await Promise.all([
      createRepoEntity(ctx, "expense", {
        name: "Synthetic prior 1",
        cost: 25,
        date: "2024-01-10",
        lineKind: "principal",
        trade: "other",
        spendingCategoryId: catPriorOnly.shortcode,
        future: false,
      }),
      createRepoEntity(ctx, "expense", {
        name: "Synthetic prior 2",
        cost: 30,
        date: "2024-01-20",
        lineKind: "principal",
        trade: "other",
        spendingCategoryId: catPriorOnly.shortcode,
        future: false,
      }),
      createRepoEntity(ctx, "expense", {
        name: "Synthetic prior 3",
        cost: 15,
        date: "2024-02-12",
        lineKind: "principal",
        trade: "other",
        spendingCategoryId: catPriorOnly.shortcode,
        future: false,
      }),
    ]);

    // Current period (2024-03 .. 2024-04): A=$100, B=$50, C=+$10/-$10 (nets to $0).
    await Promise.all([
      createRepoEntity(ctx, "expense", {
        name: "Synthetic cur A",
        cost: 100,
        date: "2024-03-10",
        lineKind: "principal",
        trade: "other",
        spendingCategoryId: catA.shortcode,
        future: false,
      }),
      createRepoEntity(ctx, "expense", {
        name: "Synthetic cur B",
        cost: 50,
        date: "2024-03-12",
        lineKind: "principal",
        trade: "other",
        spendingCategoryId: catB.shortcode,
        future: false,
      }),
      createRepoEntity(ctx, "expense", {
        name: "Synthetic cur C plus",
        cost: 10,
        date: "2024-03-15",
        lineKind: "principal",
        trade: "other",
        spendingCategoryId: catC.shortcode,
        future: false,
      }),
      createRepoEntity(ctx, "expense", {
        name: "Synthetic cur C minus",
        cost: -10,
        date: "2024-03-16",
        lineKind: "principal",
        trade: "other",
        spendingCategoryId: catC.shortcode,
        future: false,
      }),
    ]);

    // #7: topN=1 folds both B ($50) and zero-netting C (+$10/-$10) into Other, matching drill.
    const netChart = await executePlotQuery(
      context,
      {
        includeUnmatchedSpending: true,
        dateFrom: "2024-03-01",
        dateTo: "2024-04-30",
        granularity: "month",
        compare: "none",
        series: [
          {
            seriesKey: "net",
            metric: "expense.spending_net",
            groupBy: "spendingCategory",
            topN: 1,
          },
        ],
      },
      { loadCoachingOverview: vi.fn() },
    );
    expect(netChart.unmatchedSpending).toEqual({ count: 0, netCents: 0 });
    const otherSeries = netChart.series.find((s) => s.role === "other")!;
    const otherDrill = plotExpenseRowsOutputSchema.parse(
      await executePlotExpenseRows(context, {
        metric: "expense.spending_net",
        dateFrom: "2024-03-01",
        dateTo: "2024-04-30",
        path: [
          {
            dimension: "spendingCategory",
            key: OTHER_BUCKET,
            excludedKeys: [catA.shortcode],
          },
        ],
        mode: "contributions",
        page: 1,
        pageSize: 50,
        sortBy: "date",
        sortDirection: "asc",
      }),
    );
    expect(otherSeries.breakdownLabel).toBe("Other (2)");
    expect(otherSeries.count).toBe(3);
    expect(otherSeries.total).toBe(5000);
    expect(otherSeries.meta?.grossCents).toBe(6000);
    expect(otherSeries.meta?.creditsCents).toBe(1000);
    expect(otherSeries.count).toBe(otherDrill.distinctExpenseCount);
    expect(otherSeries.meta?.grossCents).toBe(
      otherDrill.summary.allocatedGrossCents,
    );
    expect(otherSeries.meta?.creditsCents).toBe(
      otherDrill.summary.allocatedCreditsCents,
    );

    // #8: expense.spending_count comparison preserves prior-only category in Other (prior only).
    const countCompare = await executePlotQuery(
      context,
      {
        dateFrom: "2024-03-01",
        dateTo: "2024-04-30",
        granularity: "month",
        compare: "previous_period",
        series: [
          {
            seriesKey: "cnt",
            metric: "expense.spending_count",
            groupBy: "spendingCategory",
            topN: 7,
          },
        ],
      },
      { loadCoachingOverview: vi.fn() },
    );
    const priorOnlyOther = countCompare.series.find((s) => s.role === "other")!;
    const countRollup = countCompare.series.find((s) => s.role === "rollup")!;
    expect(priorOnlyOther.breakdownLabel).toBe("Other (prior only)");
    expect(priorOnlyOther.total).toBe(0);
    expect(priorOnlyOther.compareTotal).toBe(3);
    expect(priorOnlyOther.compareValues).toEqual([2, 1]);
    expect(countRollup.compareTotal).toBe(3);

    // #12: Quality reflects clamped range, unpriced expenses, and included commitments.
    const clampedChart = await executePlotQuery(
      context,
      {
        dateFrom: "2024-02-15",
        dateTo: "2024-04-15",
        granularity: "month",
        compare: "none",
        series: [{ seriesKey: "q", metric: "expense.spending_net" }],
      },
      { loadCoachingOverview: vi.fn() },
    );
    expect(clampedChart.series[0]?.meta?.quality).toEqual([
      "partial", // Feb clamped by dateFrom=2024-02-15
      "observed", // Mar full month, all priced, actual
      "partial", // Apr clamped by dateTo=2024-04-15
    ]);

    // Add an unpriced expense in March -> March becomes partial.
    await createRepoEntity(ctx, "expense", {
      name: "Synthetic unpriced Mar",
      cost: null,
      date: "2024-03-20",
      lineKind: "principal",
      trade: "other",
      spendingCategoryId: catA.shortcode,
      future: false,
    });
    const unpricedChart = await executePlotQuery(
      context,
      {
        dateFrom: "2024-03-01",
        dateTo: "2024-04-30",
        granularity: "month",
        compare: "none",
        series: [{ seriesKey: "u", metric: "expense.spending_net" }],
      },
      { loadCoachingOverview: vi.fn() },
    );
    expect(unpricedChart.series[0]?.meta?.quality).toEqual([
      "partial", // Mar has unpriced expense
      "observed", // Apr has none
    ]);

    // Add a future commitment in April and includeFuture: true -> April becomes projected.
    await createRepoEntity(ctx, "expense", {
      name: "Synthetic commitment Apr",
      cost: 75,
      date: "2024-04-20",
      lineKind: "principal",
      trade: "other",
      spendingCategoryId: catA.shortcode,
      future: true,
    });
    const commitmentChart = await executePlotQuery(
      context,
      {
        dateFrom: "2024-03-01",
        dateTo: "2024-04-30",
        granularity: "month",
        compare: "none",
        series: [
          {
            seriesKey: "f",
            metric: "expense.spending_net",
            filters: { includeFuture: true },
          },
        ],
      },
      { loadCoachingOverview: vi.fn() },
    );
    expect(commitmentChart.series[0]?.meta?.quality).toEqual([
      "partial", // Mar unpriced
      "projected", // Apr has included future commitment
    ]);
  });

  it("intersects spendingCategoryParent and spendingCategory consistently across chart, pivot, sparklines, rows, and drills", async () => {
    const context = {
      db: ctx.db,
      actorContext: ctx.actor,
    } as AuthenticatedOperationContext;

    const [parentCat, otherRootCat, vendorA] = await Promise.all([
      insertFieldsFixture(ctx.db, "spendingCategory", {
        name: "Synthetic Parent",
      }),
      insertFieldsFixture(ctx.db, "spendingCategory", {
        name: "Synthetic Disjoint Root",
      }),
      createRepoEntity(ctx, "vendor", {
        name: "Synthetic Hierarchy Vendor",
      }),
    ]);

    const [childA, childB] = await Promise.all([
      insertFieldsFixture(ctx.db, "spendingCategory", {
        name: "Synthetic Child A",
        parentId: parentCat.id,
      }),
      insertFieldsFixture(ctx.db, "spendingCategory", {
        name: "Synthetic Child B",
        parentId: parentCat.id,
      }),
    ]);

    const grandchildA1 = await insertFieldsFixture(ctx.db, "spendingCategory", {
      name: "Synthetic Grandchild A1",
      parentId: childA.id,
    });

    const purchaseA = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorA.output.id,
      date: "2031-03-10",
      displayLabel: "Synthetic hierarchy purchase",
    });

    await Promise.all([
      createRepoEntity(ctx, "expense", {
        name: "Synthetic direct parent expense",
        cost: 20,
        date: "2031-03-05",
        lineKind: "principal",
        trade: "other",
        spendingCategoryId: parentCat.shortcode,
        future: false,
      }),
      createRepoEntity(ctx, "expense", {
        name: "Synthetic child A expense",
        cost: 50,
        date: "2031-03-10",
        lineKind: "principal",
        trade: "other",
        spendingCategoryId: childA.shortcode,
        purchaseId: purchaseA.output.id,
        future: false,
      }),
      createRepoEntity(ctx, "expense", {
        name: "Synthetic grandchild A1 expense",
        cost: 30,
        date: "2031-03-12",
        lineKind: "principal",
        trade: "other",
        spendingCategoryId: grandchildA1.shortcode,
        purchaseId: purchaseA.output.id,
        future: false,
      }),
      createRepoEntity(ctx, "expense", {
        name: "Synthetic child B expense",
        cost: 40,
        date: "2031-03-15",
        lineKind: "principal",
        trade: "other",
        spendingCategoryId: childB.shortcode,
        future: false,
      }),
      createRepoEntity(ctx, "expense", {
        name: "Synthetic disjoint root expense",
        cost: 70,
        date: "2031-03-18",
        lineKind: "principal",
        trade: "other",
        spendingCategoryId: otherRootCat.shortcode,
        future: false,
      }),
    ]);

    const dateFrom = "2031-03-01";
    const dateTo = "2031-03-31";

    // 1. Parent + direct child intersection: $50 (Child A) + $30 (Grandchild A1) = $80 (8000c).
    // Excludes Direct Parent ($20), Child B ($40), and Disjoint Root ($70).
    const childFilters = {
      spendingCategoryParent: parentCat.shortcode,
      spendingCategory: childA.shortcode,
    };
    const [childGroupedChart, childPivotChart, childRows] = await Promise.all([
      executePlotQuery(
        context,
        {
          dateFrom,
          dateTo,
          granularity: "month",
          compare: "none",
          series: [
            {
              seriesKey: "s0",
              metric: "expense.spending_net",
              groupBy: "spendingCategory",
              filters: childFilters,
            },
          ],
        },
        { loadCoachingOverview: vi.fn() },
      ),
      executePlotQuery(
        context,
        {
          dateFrom,
          dateTo,
          granularity: "month",
          compare: "none",
          series: [
            {
              seriesKey: "s0",
              metric: "expense.spending_net",
              dimensions: ["spendingCategory", "vendor"],
              filters: childFilters,
            },
          ],
        },
        { loadCoachingOverview: vi.fn() },
      ),
      executePlotExpenseRows(context, {
        metric: "expense.spending_net",
        dateFrom,
        dateTo,
        filters: childFilters,
        mode: "contributions",
        page: 1,
        pageSize: 50,
        sortBy: "date",
        sortDirection: "asc",
      }).then((out) => plotExpenseRowsOutputSchema.parse(out)),
    ]);

    const childNamed = childGroupedChart.series.filter(
      (s) => s.role === "named",
    );
    const childRollup = childGroupedChart.series.find(
      (s) => s.role === "rollup",
    )!;
    expect(childNamed).toHaveLength(1);
    expect(childNamed[0]!.breakdownKey).toBe(childA.shortcode);
    expect(childNamed[0]!.total).toBe(8000);
    expect(childRollup.total).toBe(8000);
    expect(childNamed[0]!.drill?.filters).toContainEqual({
      id: "spendingCategoryId",
      value: [childA.shortcode],
    });
    expect(childRollup.drill?.filters).toContainEqual({
      id: "spendingCategoryId",
      value: [childA.shortcode],
    });

    const childPivotRollup = childPivotChart.series.find(
      (s) => s.role === "rollup" && !s.path?.length,
    )!;
    expect(childPivotRollup.total).toBe(8000);
    expect(childRows.summary.allocatedNetCents).toBe(8000);
    expect(childRows.distinctExpenseCount).toBe(2);

    // 2. Parent + grandchild intersection: $30 (Grandchild A1) rolls up into Child A bucket,
    // and drill stays narrowed to Grandchild A1 rather than widening to Child A or Parent.
    const grandchildFilters = {
      spendingCategoryParent: parentCat.shortcode,
      spendingCategory: grandchildA1.shortcode,
    };
    const [grandchildChart, grandchildRows] = await Promise.all([
      executePlotQuery(
        context,
        {
          dateFrom,
          dateTo,
          granularity: "month",
          compare: "none",
          series: [
            {
              seriesKey: "s0",
              metric: "expense.spending_net",
              groupBy: "spendingCategory",
              filters: grandchildFilters,
            },
          ],
        },
        { loadCoachingOverview: vi.fn() },
      ),
      executePlotExpenseRows(context, {
        metric: "expense.spending_net",
        dateFrom,
        dateTo,
        filters: grandchildFilters,
        path: [{ dimension: "spendingCategory", key: childA.shortcode }],
        mode: "contributions",
        page: 1,
        pageSize: 50,
        sortBy: "date",
        sortDirection: "asc",
      }).then((out) => plotExpenseRowsOutputSchema.parse(out)),
    ]);

    const grandchildNamed = grandchildChart.series.filter(
      (s) => s.role === "named",
    );
    expect(grandchildNamed).toHaveLength(1);
    expect(grandchildNamed[0]!.breakdownKey).toBe(childA.shortcode);
    expect(grandchildNamed[0]!.total).toBe(3000);
    expect(grandchildNamed[0]!.drill?.filters).toContainEqual({
      id: "spendingCategoryId",
      value: [grandchildA1.shortcode],
    });
    expect(grandchildRows.summary.allocatedNetCents).toBe(3000);
    expect(grandchildRows.distinctExpenseCount).toBe(1);

    // 3. Ancestor filter on a child parent breakdown keeps the narrower parent scope
    // and preserves Direct Parent drill semantics.
    const ancestorFilters = {
      spendingCategoryParent: childA.shortcode,
      spendingCategory: parentCat.shortcode,
    };
    const [ancestorChart, ancestorRows] = await Promise.all([
      executePlotQuery(
        context,
        {
          dateFrom,
          dateTo,
          granularity: "month",
          compare: "none",
          series: [
            {
              seriesKey: "s0",
              metric: "expense.spending_net",
              groupBy: "spendingCategory",
              filters: ancestorFilters,
            },
          ],
        },
        { loadCoachingOverview: vi.fn() },
      ),
      executePlotExpenseRows(context, {
        metric: "expense.spending_net",
        dateFrom,
        dateTo,
        filters: ancestorFilters,
        mode: "contributions",
        page: 1,
        pageSize: 50,
        sortBy: "date",
        sortDirection: "asc",
      }).then((out) => plotExpenseRowsOutputSchema.parse(out)),
    ]);
    const ancestorRollup = ancestorChart.series.find(
      (s) => s.role === "rollup",
    )!;
    const directChildA = ancestorChart.series.find(
      (s) => s.breakdownKey === DIRECT_PARENT_BUCKET,
    )!;
    expect(ancestorRollup.total).toBe(8000);
    expect(directChildA.total).toBe(5000);
    expect(directChildA.drill?.filters).toContainEqual({
      id: "spendingCategoryId",
      value: [childA.shortcode],
    });
    expect(directChildA.drill?.filters).toContainEqual({
      id: "includeSubSpendingCategories",
      value: false,
    });
    expect(ancestorRows.summary.allocatedNetCents).toBe(8000);

    // 4. Disjoint parent + category intersection yields empty results and null drill.
    const disjointFilters = {
      spendingCategoryParent: parentCat.shortcode,
      spendingCategory: otherRootCat.shortcode,
    };
    const [disjointChart, disjointRows, sparklineChild, sparklineDisjoint] =
      await Promise.all([
        executePlotQuery(
          context,
          {
            dateFrom,
            dateTo,
            granularity: "month",
            compare: "none",
            series: [
              {
                seriesKey: "s0",
                metric: "expense.spending_net",
                groupBy: "spendingCategory",
                filters: disjointFilters,
              },
            ],
          },
          { loadCoachingOverview: vi.fn() },
        ),
        executePlotExpenseRows(context, {
          metric: "expense.spending_net",
          dateFrom,
          dateTo,
          filters: disjointFilters,
          mode: "contributions",
          page: 1,
          pageSize: 50,
          sortBy: "date",
          sortDirection: "asc",
        }).then((out) => plotExpenseRowsOutputSchema.parse(out)),
        readExpenseSparklineBuckets(
          {
            operationContext: context,
            compare: "none",
            seriesIndex: 0,
            queryCache: new Map(),
            requestId: "s0",
            request: {
              metric: "expense.spending_net",
              groupBy: "spendingCategory",
              filters: childFilters,
            },
            descriptor: {} as never,
            dateFrom,
            dateTo,
            granularity: "month",
            spine: buildTimeSpine(dateFrom, dateTo, "month"),
            compareRange: null,
            compareSpine: null,
          },
          [childA.shortcode, childB.shortcode],
        ),
        readExpenseSparklineBuckets(
          {
            operationContext: context,
            compare: "none",
            seriesIndex: 0,
            queryCache: new Map(),
            requestId: "s0",
            request: {
              metric: "expense.spending_net",
              groupBy: "spendingCategory",
              filters: disjointFilters,
            },
            descriptor: {} as never,
            dateFrom,
            dateTo,
            granularity: "month",
            spine: buildTimeSpine(dateFrom, dateTo, "month"),
            compareRange: null,
            compareSpine: null,
          },
          [childA.shortcode, otherRootCat.shortcode],
        ),
      ]);

    expect(disjointChart.series.filter((s) => s.role === "named")).toEqual([]);
    expect(disjointChart.series.find((s) => s.role === "rollup")?.total).toBe(
      0,
    );
    expect(
      disjointChart.series.find((s) => s.role === "rollup")?.drill,
    ).toBeNull();
    expect(disjointRows.distinctExpenseCount).toBe(0);
    expect(disjointRows.summary.allocatedNetCents).toBe(0);
    expect(disjointRows.rows).toEqual([]);
    expect(sparklineChild).toEqual([
      { key: childA.shortcode, day: "2031-03-01", value: 8000 },
    ]);
    expect(sparklineDisjoint).toEqual([]);
  });

  it("reconciles multi-party attribution pivots, effective household split, Sankey, anomalies, and exact-category sparklines", async () => {
    const context = {
      db: ctx.db,
      actorContext: ctx.actor,
    } as AuthenticatedOperationContext;

    const [
      { output: household },
      { output: alex },
      { output: blair },
      catFood,
      catGear,
      { output: vendor },
    ] = await Promise.all([
      createRepoEntity(ctx, "ledgerParty", {
        name: "Synthetic Household",
        kind: "household",
      }),
      createRepoEntity(ctx, "ledgerParty", {
        name: "Synthetic Member A",
        kind: "member",
      }),
      createRepoEntity(ctx, "ledgerParty", {
        name: "Synthetic Member B",
        kind: "member",
      }),
      insertFieldsFixture(ctx.db, "spendingCategory", {
        name: "Synthetic Attribution Food",
      }),
      insertFieldsFixture(ctx.db, "spendingCategory", {
        name: "Synthetic Attribution Gear",
      }),
      createRepoEntity(ctx, "vendor", {
        name: "Synthetic Attribution Store",
      }),
    ]);

    // Bundled purchase with two categories + shared 2¢ tax split 50/50 between
    // Alex & Blair (tests multi-share allocation + category drill invariance).
    const { output: bundled } = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.id,
      date: "2032-01-10",
    });
    await Promise.all([
      createRepoEntity(ctx, "expense", {
        name: "Synthetic Food Line",
        purchaseId: bundled.id,
        cost: 10,
        date: "2032-01-10",
        lineKind: "principal",
        trade: "other",
        spendingCategoryId: catFood.shortcode,
        future: false,
        beneficiaries: [{ partyId: household.id, weight: 1 }],
        funders: [{ partyId: alex.id, weight: 1 }],
      }),
      createRepoEntity(ctx, "expense", {
        name: "Synthetic Gear Line",
        purchaseId: bundled.id,
        cost: 10,
        date: "2032-01-10",
        lineKind: "principal",
        trade: "other",
        spendingCategoryId: catGear.shortcode,
        future: false,
        beneficiaries: [{ partyId: blair.id, weight: 1 }],
        funders: [{ partyId: blair.id, weight: 1 }],
      }),
      createRepoEntity(ctx, "expense", {
        name: "Synthetic Shared Tax",
        purchaseId: bundled.id,
        cost: 0.02,
        date: "2032-01-10",
        lineKind: "tax",
        trade: "other",
        future: false,
        beneficiaries: [
          { partyId: alex.id, weight: 1 },
          { partyId: blair.id, weight: 1 },
        ],
        funders: [
          { partyId: alex.id, weight: 1 },
          { partyId: blair.id, weight: 1 },
        ],
      }),
      // February expense for Alex so cumulative series checks Jan -> Feb accumulation.
      createRepoEntity(ctx, "expense", {
        name: "Synthetic Feb Food",
        cost: 4,
        date: "2032-02-05",
        lineKind: "principal",
        trade: "other",
        spendingCategoryId: catFood.shortcode,
        future: false,
        beneficiaries: [{ partyId: alex.id, weight: 1 }],
        funders: [{ partyId: alex.id, weight: 1 }],
      }),
      // Unpriced expense explicitly attributed to Alex (must stay attributed, not Unattributed).
      createRepoEntity(ctx, "expense", {
        name: "Synthetic Unpriced Alex",
        date: "2032-01-15",
        lineKind: "principal",
        trade: "other",
        spendingCategoryId: catFood.shortcode,
        future: false,
        beneficiaries: [{ partyId: alex.id, weight: 1 }],
      }),
    ]);

    const dateFrom = "2032-01-01";
    const dateTo = "2032-02-29";
    const plotDeps = { loadCoachingOverview: vi.fn() };

    const [
      rawParties,
      effectiveParties,
      catPartyMatrix,
      benFunderMatrix,
      cumByParty,
      foodOnly,
      gearOnly,
      alexFoodRows,
      exactSparks,
      sankey,
      anomalies,
    ] = await Promise.all([
      executePlotQuery(
        context,
        {
          dateFrom,
          dateTo,
          granularity: "month",
          compare: "none",
          exactPivot: true,
          series: [
            {
              seriesKey: "raw",
              metric: "expense.spending_net",
              groupBy: "beneficiary",
            },
          ],
        },
        plotDeps,
      ),
      executePlotQuery(
        context,
        {
          dateFrom,
          dateTo,
          granularity: "month",
          compare: "none",
          exactPivot: true,
          series: [
            {
              seriesKey: "eff",
              metric: "expense.spending_net",
              groupBy: "beneficiary",
              filters: { effectiveHouseholdSplit: true },
            },
          ],
        },
        plotDeps,
      ),
      executePlotQuery(
        context,
        {
          dateFrom,
          dateTo,
          granularity: "month",
          compare: "none",
          series: [
            {
              seriesKey: "mat",
              metric: "expense.spending_net",
              dimensions: ["spendingCategory", "beneficiary"],
              filters: { effectiveHouseholdSplit: true },
            },
          ],
        },
        plotDeps,
      ),
      executePlotQuery(
        context,
        {
          dateFrom,
          dateTo,
          granularity: "month",
          compare: "none",
          series: [
            {
              seriesKey: "bf",
              metric: "expense.spending_net",
              dimensions: ["beneficiary", "funder"],
            },
          ],
        },
        plotDeps,
      ),
      executePlotQuery(
        context,
        {
          dateFrom,
          dateTo,
          granularity: "month",
          compare: "none",
          series: [
            {
              seriesKey: "cum",
              metric: "expense.spending_cumulative",
              groupBy: "beneficiary",
              filters: { effectiveHouseholdSplit: true },
            },
          ],
        },
        plotDeps,
      ),
      executePlotQuery(
        context,
        {
          dateFrom,
          dateTo,
          granularity: "month",
          compare: "none",
          exactPivot: true,
          series: [
            {
              seriesKey: "food",
              metric: "expense.spending_net",
              groupBy: "beneficiary",
              filters: { spendingCategory: catFood.shortcode },
            },
          ],
        },
        plotDeps,
      ),
      executePlotQuery(
        context,
        {
          dateFrom,
          dateTo,
          granularity: "month",
          compare: "none",
          exactPivot: true,
          series: [
            {
              seriesKey: "gear",
              metric: "expense.spending_net",
              groupBy: "beneficiary",
              filters: { spendingCategory: catGear.shortcode },
            },
          ],
        },
        plotDeps,
      ),
      executePlotExpenseRows(context, {
        metric: "expense.spending_net",
        dateFrom,
        dateTo,
        filters: { effectiveHouseholdSplit: true },
        path: [
          { dimension: "spendingCategory", key: catFood.shortcode },
          { dimension: "beneficiary", key: alex.id },
        ],
        mode: "contributions",
        page: 1,
        pageSize: 50,
        sortBy: "date",
        sortDirection: "asc",
      }).then((out) => plotExpenseRowsOutputSchema.parse(out)),
      executePlotSparklines(
        context,
        plotSparklinesInputSchema.parse({
          metric: "expense.spending_net",
          dimension: "spendingCategory",
          categoryMode: "exact",
          ids: [catFood.shortcode, catGear.shortcode],
          dateFrom,
          dateTo,
          granularity: "month",
          filters: {
            beneficiaries: [alex.id],
            effectiveHouseholdSplit: true,
          },
        }),
      ),
      expenseFlowSankey(ctx.db, {
        dateFrom,
        dateTo,
        future: false,
        attributionRole: "beneficiary",
        attributionParties: [alex.id],
        effectiveHouseholdSplit: true,
      }),
      readFinanceAnomalies(ctx.db, new Date("2032-03-01T12:00:00Z"), {
        attributionRole: "beneficiary",
        attributionParties: [alex.id],
        effectiveHouseholdSplit: true,
      }),
    ]);

    // Raw beneficiary totals: Household 1000¢, Alex 401¢ (plus 1 unpriced), Blair 1001¢.
    const rawAlex = rawParties.series.find((s) => s.breakdownKey === alex.id)!;
    const rawBlair = rawParties.series.find(
      (s) => s.breakdownKey === blair.id,
    )!;
    const rawHh = rawParties.series.find(
      (s) => s.breakdownKey === household.id,
    )!;
    expect(rawHh.total).toBe(1000);
    expect(rawAlex.total).toBe(401);
    expect(rawAlex.meta?.unpricedCount).toBe(1);
    expect(rawBlair.total).toBe(1001);
    expect(rawAlex.drill).toBeNull();

    // Effective household split splits Household 1000¢ -> +500¢ Alex, +500¢ Blair.
    const effAlex = effectiveParties.series.find(
      (s) => s.breakdownKey === alex.id,
    )!;
    const effBlair = effectiveParties.series.find(
      (s) => s.breakdownKey === blair.id,
    )!;
    expect(effAlex.total).toBe(901);
    expect(effBlair.total).toBe(1501);
    expect(
      effectiveParties.series.find((s) => s.breakdownKey === household.id),
    ).toBeUndefined();

    // Category drill invariance: Food + Gear per-party totals equal global raw totals.
    const foodAlex =
      foodOnly.series.find((s) => s.breakdownKey === alex.id)?.total ?? 0;
    const gearAlex =
      gearOnly.series.find((s) => s.breakdownKey === alex.id)?.total ?? 0;
    const foodBlair =
      foodOnly.series.find((s) => s.breakdownKey === blair.id)?.total ?? 0;
    const gearBlair =
      gearOnly.series.find((s) => s.breakdownKey === blair.id)?.total ?? 0;
    expect(foodAlex + gearAlex).toBe(rawAlex.total);
    expect(foodBlair + gearBlair).toBe(rawBlair.total);

    // 2D Beneficiary × Funder matrix preserves exact grand total (2402¢) across both stages.
    const bfGrand = benFunderMatrix.series.find(
      (s) => s.breakdownKey === ROLLUP_BUCKET,
    )!;
    const bfLeaves = benFunderMatrix.series.filter((s) => s.role !== "rollup");
    expect(bfGrand.total).toBe(2402);
    expect(bfLeaves.reduce((sum, s) => sum + (s.total ?? 0), 0)).toBe(2402);

    // Grouped cumulative series accumulates Jan -> Feb for Alex (501¢ -> 901¢).
    const cumAlex = cumByParty.series.find((s) => s.breakdownKey === alex.id)!;
    expect(cumAlex.values).toEqual([501, 901]);

    // 2D Category × Beneficiary cell matches executePlotExpenseRows penny-for-penny.
    const alexFoodCell = catPartyMatrix.series.find(
      (s) =>
        s.path?.length === 2 &&
        s.path[0]!.key === catFood.shortcode &&
        s.path[1]!.key === alex.id,
    )!;
    expect(alexFoodRows.summary.allocatedNetCents).toBe(alexFoodCell.total);

    // Exact-category sparkline with effectiveHouseholdSplit: Food = 500¢ Jan + 400¢ Feb.
    expect(exactSparks.seriesById[catFood.shortcode]?.values).toEqual([
      500, 400,
    ]);
    expect(exactSparks.seriesById[catGear.shortcode]?.values).toEqual([
      null,
      null,
    ]);

    // Sankey scoped to Alex (effective split) sums to exact 901¢ ($9.01).
    expect(Math.round(sankey.totals.linked * 100)).toBe(effAlex.total);

    // Finance anomalies completes cleanly with attribution scope.
    expect(anomalies).toBeDefined();
  });

  it("excludes guest shares from expense plots, drill rows, and Sankey without inflating member shares", async () => {
    const context = {
      db: ctx.db,
      actorContext: ctx.actor,
    } as AuthenticatedOperationContext;
    const { output: alex } = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic Alex",
      kind: "member",
    });
    const { output: household } = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic Household",
      kind: "household",
    });
    const { output: guest } = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic Guest",
      kind: "guest",
    });
    const cat = await insertFieldsFixture(ctx.db, "spendingCategory", {
      name: "Synthetic Tickets",
    });

    // $200 funded by Alex, split 50/50 beneficiary between Alex ($100) and Guest ($100).
    await createRepoEntity(ctx, "expense", {
      name: "Synthetic split ticket",
      cost: 200,
      date: "2026-07-10",
      costType: "services",
      trade: "other",
      spendingCategoryId: cat.shortcode,
      funders: [{ partyId: alex.id, weight: 1 }],
      beneficiaries: [
        { partyId: alex.id, weight: 1 },
        { partyId: guest.id, weight: 1 },
      ],
    });
    // $50 funded by Guest, consumed by Household.
    await createRepoEntity(ctx, "expense", {
      name: "Synthetic guest-funded treat",
      cost: 50,
      date: "2026-07-12",
      costType: "services",
      trade: "other",
      spendingCategoryId: cat.shortcode,
      funders: [{ partyId: guest.id, weight: 1 }],
      beneficiaries: [{ partyId: household.id, weight: 1 }],
    });

    const dateFrom = "2026-07-01";
    const dateTo = "2026-07-31";

    const [
      catDefault,
      byBeneficiary,
      catFunderRole,
      byFunder,
      drillBeneficiary,
      sankeyBeneficiary,
      sankeyFunder,
    ] = await Promise.all([
      executePlotQuery(
        context,
        {
          dateFrom,
          dateTo,
          granularity: "month",
          compare: "none",
          series: [
            {
              seriesKey: "cat",
              metric: "expense.spending_net",
              groupBy: "spendingCategory",
            },
          ],
        },
        { loadCoachingOverview: vi.fn() },
      ),
      executePlotQuery(
        context,
        {
          dateFrom,
          dateTo,
          granularity: "month",
          compare: "none",
          series: [
            {
              seriesKey: "ben",
              metric: "expense.spending_net",
              groupBy: "beneficiary",
            },
          ],
        },
        { loadCoachingOverview: vi.fn() },
      ),
      executePlotQuery(
        context,
        {
          dateFrom,
          dateTo,
          granularity: "month",
          compare: "none",
          series: [
            {
              seriesKey: "cat_f",
              metric: "expense.spending_net",
              groupBy: "spendingCategory",
              filters: { attributionRole: "funder" },
            },
          ],
        },
        { loadCoachingOverview: vi.fn() },
      ),
      executePlotQuery(
        context,
        {
          dateFrom,
          dateTo,
          granularity: "month",
          compare: "none",
          series: [
            {
              seriesKey: "fun",
              metric: "expense.spending_net",
              groupBy: "funder",
            },
          ],
        },
        { loadCoachingOverview: vi.fn() },
      ),
      executePlotExpenseRows(context, {
        metric: "expense.spending_net",
        dateFrom,
        dateTo,
        mode: "contributions",
        page: 1,
        pageSize: 50,
        sortBy: "date",
        sortDirection: "asc",
      }).then((out) => plotExpenseRowsOutputSchema.parse(out)),
      expenseFlowSankey(ctx.db, {
        dateFrom,
        dateTo,
        future: false,
        attributionRole: "beneficiary",
      }),
      expenseFlowSankey(ctx.db, {
        dateFrom,
        dateTo,
        future: false,
        attributionRole: "funder",
      }),
    ]);

    // Beneficiary lens: $100 Alex + $50 Household = $150 (Guest $100 excluded; Alex NOT inflated to $200).
    expect(catDefault.series.find((s) => s.role === "rollup")?.total).toBe(
      15000,
    );
    expect(
      byBeneficiary.series.find((s) => s.breakdownKey === guest.id),
    ).toBeUndefined();
    expect(
      byBeneficiary.series.find((s) => s.breakdownKey === alex.id)?.total,
    ).toBe(10000);
    expect(
      byBeneficiary.series.find((s) => s.breakdownKey === household.id)?.total,
    ).toBe(5000);
    expect(byBeneficiary.series.find((s) => s.role === "rollup")?.total).toBe(
      15000,
    );
    expect(drillBeneficiary.summary.allocatedNetCents).toBe(15000);
    expect(Math.round(sankeyBeneficiary.totals.linked * 100)).toBe(15000);
    expect(sankeyBeneficiary.nodes.some((n) => n.id.includes(guest.id))).toBe(
      false,
    );

    // Funder lens: $200 Alex only (Guest $50 excluded).
    expect(catFunderRole.series.find((s) => s.role === "rollup")?.total).toBe(
      20000,
    );
    expect(
      byFunder.series.find((s) => s.breakdownKey === guest.id),
    ).toBeUndefined();
    expect(byFunder.series.find((s) => s.breakdownKey === alex.id)?.total).toBe(
      20000,
    );
    expect(byFunder.series.find((s) => s.role === "rollup")?.total).toBe(20000);
    expect(Math.round(sankeyFunder.totals.linked * 100)).toBe(20000);
    expect(sankeyFunder.nodes.some((n) => n.id.includes(guest.id))).toBe(false);

    // Exact-category sparklines exclude guest shares in both default beneficiary
    // and unfiltered funder roles (reconciling with anomalies and Spending).
    const [sparkBeneficiary, sparkFunder] = await Promise.all([
      executePlotSparklines(
        context,
        plotSparklinesInputSchema.parse({
          metric: "expense.spending_net",
          dimension: "spendingCategory",
          categoryMode: "exact",
          ids: [cat.shortcode],
          dateFrom,
          dateTo,
          granularity: "month",
        }),
      ),
      executePlotSparklines(
        context,
        plotSparklinesInputSchema.parse({
          metric: "expense.spending_net",
          dimension: "spendingCategory",
          categoryMode: "exact",
          ids: [cat.shortcode],
          dateFrom,
          dateTo,
          granularity: "month",
          filters: { attributionRole: "funder" },
        }),
      ),
    ]);
    expect(sparkBeneficiary.seriesById[cat.shortcode]?.values).toEqual([15000]);
    expect(sparkFunder.seriesById[cat.shortcode]?.values).toEqual([20000]);

    // Home monthly spend & expense spend summary also exclude guest beneficiary shares ($150 net).
    const [monthlySummary, spendSummary, bothRoleMatrix, bothRoleDrill] =
      await Promise.all([
        expenseMonthlySummary(ctx.db, { dateFrom, dateTo }),
        expenseSpendSummary(ctx.db, { dateFrom, dateTo }),
        executePlotQuery(
          context,
          {
            dateFrom,
            dateTo,
            granularity: "month",
            compare: "none",
            series: [
              {
                seriesKey: "bf",
                metric: "expense.spending_net",
                dimensions: ["beneficiary", "funder"],
              },
            ],
          },
          { loadCoachingOverview: vi.fn() },
        ),
        executePlotExpenseRows(context, {
          metric: "expense.spending_net",
          dateFrom,
          dateTo,
          filters: { attributionRole: "both" },
          mode: "contributions",
          page: 1,
          pageSize: 50,
          sortBy: "date",
          sortDirection: "asc",
        }).then((out) => plotExpenseRowsOutputSchema.parse(out)),
      ]);
    expect(monthlySummary.map((m) => m.net)).toEqual([150]);
    expect(spendSummary.net).toBe(150);
    // Mixed beneficiary × funder grand-total drill excludes guests on BOTH axes
    // ($100 Alex-consumed/Alex-funded only; the $50 Guest-funded treat is excluded).
    expect(bothRoleMatrix.series.find((s) => s.role === "rollup")?.total).toBe(
      10000,
    );
    expect(bothRoleDrill.summary.allocatedNetCents).toBe(10000);

    // Finance anomalies keeps an unrelated unsettled purchase with no priced
    // expenses even when guest exclusion activates.
    const vendorRow = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Unsettled Vendor",
    });
    const unsettledPurchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendorRow.id,
      date: "2026-07-01",
    });
    const anomalies = await readFinanceAnomalies(
      ctx.db,
      new Date("2026-08-15T12:00:00Z"),
    );
    expect(
      anomalies.unsettledPurchases.some(
        (p) => p.purchaseShortcode === unsettledPurchase.shortcode,
      ),
    ).toBe(true);

    // 3¢ expense with Guest weight 8 and Household weight 7: effective Household
    // split across two members must keep visible household at 1¢ (never 2¢).
    await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic Member Blair",
      kind: "member",
    });
    const catPenny = await insertFieldsFixture(ctx.db, "spendingCategory", {
      name: "Synthetic Penny Split",
    });
    await createRepoEntity(ctx, "expense", {
      name: "Synthetic 3-cent split",
      cost: 0.03,
      date: "2026-07-20",
      costType: "services",
      trade: "other",
      spendingCategoryId: catPenny.shortcode,
      funders: [{ partyId: household.id, weight: 1 }],
      beneficiaries: [
        { partyId: guest.id, weight: 8 },
        { partyId: household.id, weight: 7 },
      ],
    });
    const [pennyRecorded, pennyEffective, pennySparkEffective, pennySankeyEff] =
      await Promise.all([
        executePlotQuery(
          context,
          {
            dateFrom,
            dateTo,
            granularity: "month",
            compare: "none",
            series: [
              {
                seriesKey: "rec",
                metric: "expense.spending_net",
                groupBy: "beneficiary",
                filters: { spendingCategory: catPenny.shortcode },
              },
            ],
          },
          { loadCoachingOverview: vi.fn() },
        ),
        executePlotQuery(
          context,
          {
            dateFrom,
            dateTo,
            granularity: "month",
            compare: "none",
            series: [
              {
                seriesKey: "eff",
                metric: "expense.spending_net",
                groupBy: "beneficiary",
                filters: {
                  spendingCategory: catPenny.shortcode,
                  effectiveHouseholdSplit: true,
                },
              },
            ],
          },
          { loadCoachingOverview: vi.fn() },
        ),
        executePlotSparklines(
          context,
          plotSparklinesInputSchema.parse({
            metric: "expense.spending_net",
            dimension: "spendingCategory",
            categoryMode: "exact",
            ids: [catPenny.shortcode],
            dateFrom,
            dateTo,
            granularity: "month",
            filters: { effectiveHouseholdSplit: true },
          }),
        ),
        expenseFlowSankey(ctx.db, {
          dateFrom,
          dateTo,
          future: false,
          attributionRole: "beneficiary",
          effectiveHouseholdSplit: true,
          spendingCategoryId: catPenny.shortcode,
        }),
      ]);
    expect(pennyRecorded.series.find((s) => s.role === "rollup")?.total).toBe(
      1,
    );
    expect(pennyEffective.series.find((s) => s.role === "rollup")?.total).toBe(
      1,
    );
    expect(pennySparkEffective.seriesById[catPenny.shortcode]?.values).toEqual([
      1,
    ]);
    expect(Math.round(pennySankeyEff.totals.linked * 100)).toBe(1);
  });
});
