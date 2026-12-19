import { PLOT_METRICS, type PlotSeriesOut } from "@cubby/schemas/plot";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import {
  buildHighlightFromTarget,
  evaluatePanelFilters,
  previewHighlightAsFilter,
  type ExplorePanelState,
  type ExploreReportFilter,
} from "./explore-state";
import { evaluateReportFilters } from "./plot-report-linking";
import type { PlotReportState } from "./plot-report-state";

const METRIC_BY_ID = new Map(PLOT_METRICS.map((m) => [m.id, m]));

function syntheticSeriesOut(
  overrides: Partial<PlotSeriesOut> = {},
): PlotSeriesOut {
  return {
    id: "s0",
    requestId: "s0",
    metric: "expense.spending_net",
    label: "Net spend",
    unit: "currency_cents",
    aggregation: "sum",
    additive: true,
    missingPolicy: "zero",
    values: [1000, 2000],
    compareValues: null,
    total: 3000,
    compareTotal: null,
    count: 2,
    countNoun: ["expense", "expenses"],
    role: "named",
    rank: 0,
    breakdownKey: null,
    breakdownLabel: null,
    emoji: null,
    drill: null,
    semanticTone: null,
    ...overrides,
  };
}

describe("previewHighlightAsFilter with active dates and report filters", () => {
  const catParent = testShortcode("spendingCategory", "parent");
  const catChildA = testShortcode("spendingCategory", "child-a");
  const catChildB = testShortcode("spendingCategory", "child-b");

  it("evaluates candidate value filter against active report filters and reports conflicts", () => {
    const panels: ExplorePanelState[] = [
      {
        id: "p1",
        series: [
          {
            seriesKey: "s0",
            metric: "expense.spending_net",
            groupBy: "spendingCategory",
          },
        ],
        layout: "breakdown",
        trendline: "none",
      },
    ];

    const highlight = buildHighlightFromTarget(
      "p1",
      panels[0]!,
      {
        series: syntheticSeriesOut({
          breakdownKey: catChildB,
          breakdownLabel: "Child B",
          path: [
            {
              dimension: "spendingCategory",
              key: catChildB,
              label: "Child B",
            },
          ],
        }),
        bucket: null,
        bucketIndex: null,
        value: 3000,
      },
      METRIC_BY_ID,
    );

    const existingFilters: ExploreReportFilter[] = [
      {
        id: `spendingCategory:${catChildA}`,
        filterKey: "spendingCategory",
        value: catChildA,
        label: "Category: Child A",
      },
    ];

    const preview = previewHighlightAsFilter(highlight, panels, METRIC_BY_ID, {
      filters: existingFilters,
      dateFrom: "2026-01-01",
      dateTo: "2026-03-31",
    });

    expect(preview.filter?.value).toBe(catChildB);
    expect(preview.matchingPanelIds).toEqual([]);
    expect(preview.conflictingPanelIds).toEqual(["p1"]);
    expect(preview.unaffectedPanelIds).toEqual([]);
    expect(preview.panelPreviews).toEqual([
      {
        panelId: "p1",
        status: "conflict",
        appliedSeriesKeys: [],
        unaffectedSeriesKeys: [],
        conflictingSeriesKeys: ["s0"],
        conflictReasons: [
          'Cannot apply "Category: Child B" to Net spend because it conflicts with existing spendingCategory scope.',
        ],
      },
    ]);
  });

  it("reports partial and conflicting series inside a multi-series panel", () => {
    const panels: ExplorePanelState[] = [
      {
        id: "p1",
        series: [
          { seriesKey: "net", metric: "expense.spending_net" },
          { seriesKey: "sleep", metric: "health.sleep_duration" },
          {
            seriesKey: "gross",
            metric: "expense.spending_gross",
            filters: { spendingCategory: catChildA },
          },
        ],
        layout: "overlay",
        trendline: "none",
      },
    ];

    const highlight = buildHighlightFromTarget(
      "p1",
      panels[0]!,
      {
        series: syntheticSeriesOut({
          breakdownKey: catChildB,
          breakdownLabel: "Child B",
          path: [
            {
              dimension: "spendingCategory",
              key: catChildB,
              label: "Child B",
            },
          ],
        }),
        bucket: null,
        bucketIndex: null,
        value: 3000,
      },
      METRIC_BY_ID,
    );

    const preview = previewHighlightAsFilter(highlight, panels, METRIC_BY_ID, {
      filters: [],
      dateFrom: "2026-01-01",
      dateTo: "2026-03-31",
    });

    expect(preview.matchingPanelIds).toEqual(["p1"]);
    expect(preview.partialPanelIds).toEqual(["p1"]);
    expect(preview.conflictingPanelIds).toEqual(["p1"]);
    expect(preview.unaffectedPanelIds).toEqual([]);
    expect(preview.panelPreviews?.[0]).toMatchObject({
      panelId: "p1",
      status: "partial",
      appliedSeriesKeys: ["net"],
      unaffectedSeriesKeys: ["sleep"],
      conflictingSeriesKeys: ["gross"],
    });
    expect(preview.panelPreviews?.[0]?.conflictReasons).toHaveLength(1);
  });

  it("detects date-bucket conflicts against current date range and existing date filters", () => {
    const panels: ExplorePanelState[] = [
      {
        id: "p1",
        series: [{ seriesKey: "s0", metric: "expense.spending_net" }],
        layout: "overlay",
        trendline: "none",
      },
    ];

    const highlight = buildHighlightFromTarget(
      "p1",
      panels[0]!,
      {
        series: syntheticSeriesOut(),
        bucket: {
          key: "2026-05",
          label: "May 2026",
          start: "2026-05-01",
          end: "2026-05-31",
          isPartial: false,
        },
        bucketIndex: 0,
        value: 1000,
      },
      METRIC_BY_ID,
    );

    const outOfRange = previewHighlightAsFilter(
      highlight,
      panels,
      METRIC_BY_ID,
      {
        filters: [],
        dateFrom: "2026-01-01",
        dateTo: "2026-03-31",
      },
    );
    expect(outOfRange.matchingPanelIds).toEqual([]);
    expect(outOfRange.conflictingPanelIds).toEqual(["p1"]);
    expect(outOfRange.unaffectedPanelIds).toEqual([]);
    expect(outOfRange.panelPreviews?.[0]?.status).toBe("conflict");
    expect(outOfRange.panelPreviews?.[0]?.conflictReasons[0]).toContain(
      "2026-01-01 to 2026-03-31",
    );

    const existingDateFilter: ExploreReportFilter = {
      id: "date:expense:2026-02-01..2026-02-28",
      label: "Feb 2026 (Expense date)",
      dateSpan: {
        from: "2026-02-01",
        to: "2026-02-28",
        basis: "expense",
        label: "Feb 2026",
      },
    };
    const disjointExisting = previewHighlightAsFilter(
      highlight,
      panels,
      METRIC_BY_ID,
      {
        filters: [existingDateFilter],
        dateFrom: "2026-01-01",
        dateTo: "2026-06-30",
      },
    );
    expect(disjointExisting.matchingPanelIds).toEqual([]);
    expect(disjointExisting.conflictingPanelIds).toEqual(["p1"]);
    expect(disjointExisting.panelPreviews?.[0]?.conflictReasons[0]).toContain(
      "2026-02-01 to 2026-02-28",
    );
  });

  it("marks already-applied filters and keeps parent+child filters compatible", () => {
    const panels: ExplorePanelState[] = [
      {
        id: "p1",
        series: [
          {
            seriesKey: "s0",
            metric: "expense.spending_net",
            groupBy: "spendingCategory",
            filters: { spendingCategoryParent: catParent },
          },
        ],
        layout: "breakdown",
        trendline: "none",
      },
    ];

    const highlight = buildHighlightFromTarget(
      "p1",
      panels[0]!,
      {
        series: syntheticSeriesOut({
          breakdownKey: catChildA,
          breakdownLabel: "Child A",
          path: [
            {
              dimension: "spendingCategory",
              key: catChildA,
              label: "Child A",
            },
          ],
        }),
        bucket: null,
        bucketIndex: null,
        value: 3000,
      },
      METRIC_BY_ID,
    );

    const preview = previewHighlightAsFilter(highlight, panels, METRIC_BY_ID, {
      filters: [],
      dateFrom: "2026-01-01",
      dateTo: "2026-03-31",
    });
    expect(preview.matchingPanelIds).toEqual(["p1"]);
    expect(preview.conflictingPanelIds).toEqual([]);
    expect(preview.alreadyApplied).toBe(false);

    const applied = evaluatePanelFilters(
      panels[0]!,
      [preview.filter!],
      "2026-01-01",
      "2026-03-31",
      METRIC_BY_ID,
    );
    expect(applied.effectiveSeries[0]?.filters).toEqual({
      spendingCategoryParent: catParent,
      spendingCategory: catChildA,
    });

    const repeatPreview = previewHighlightAsFilter(
      highlight,
      panels,
      METRIC_BY_ID,
      {
        filters: [preview.filter!],
        dateFrom: "2026-01-01",
        dateTo: "2026-03-31",
      },
    );
    expect(repeatPreview.alreadyApplied).toBe(true);
    expect(repeatPreview.matchingPanelIds).toEqual(["p1"]);
    expect(repeatPreview.conflictingPanelIds).toEqual([]);
  });

  it("refuses direct-parent synthetic bucket as a value filter", () => {
    const panels: ExplorePanelState[] = [
      {
        id: "p1",
        series: [
          {
            seriesKey: "s0",
            metric: "expense.spending_net",
            groupBy: "spendingCategory",
            filters: { spendingCategoryParent: catParent },
          },
        ],
        layout: "breakdown",
        trendline: "none",
      },
    ];

    const highlight = buildHighlightFromTarget(
      "p1",
      panels[0]!,
      {
        series: syntheticSeriesOut({
          breakdownKey: "__direct_parent__",
          breakdownLabel: "Direct Parent",
          path: [
            {
              dimension: "spendingCategory",
              key: "__direct_parent__",
              label: "Direct Parent",
            },
          ],
        }),
        bucket: null,
        bucketIndex: null,
        value: 2000,
      },
      METRIC_BY_ID,
    );

    const preview = previewHighlightAsFilter(highlight, panels, METRIC_BY_ID, {
      filters: [],
      dateFrom: "2026-01-01",
      dateTo: "2026-03-31",
    });
    expect(preview.filter).toBeNull();
    expect(preview.reason).toContain("Direct-parent");
  });

  it("includes a mounted specialized report in preview matching evaluateReportFilters for compatible, incompatible, conflicting, and removed states", () => {
    const memberA = testShortcode("ledgerParty", "member-a");
    const memberB = testShortcode("ledgerParty", "member-b");
    const panels: ExplorePanelState[] = [
      {
        id: "p1",
        series: [
          {
            seriesKey: "s0",
            metric: "expense.spending_net",
            groupBy: "spendingCategory",
          },
        ],
        layout: "breakdown",
        trendline: "none",
      },
    ];

    const categoryHighlight = buildHighlightFromTarget(
      "p1",
      panels[0]!,
      {
        series: syntheticSeriesOut({
          breakdownKey: catChildA,
          breakdownLabel: "Child A",
          path: [
            {
              dimension: "spendingCategory",
              key: catChildA,
              label: "Child A",
            },
          ],
        }),
        bucket: null,
        bucketIndex: null,
        value: 3000,
      },
      METRIC_BY_ID,
    );

    // Compatible report: Entertainment spending supports spendingCategory.
    const compatibleReport: PlotReportState = { id: "entertainment_spending" };
    const compatiblePreview = previewHighlightAsFilter(
      categoryHighlight,
      panels,
      METRIC_BY_ID,
      {
        filters: [],
        dateFrom: "2026-01-01",
        dateTo: "2026-03-31",
        report: compatibleReport,
        evaluateReport: evaluateReportFilters,
      },
    );
    const compatibleApplied = evaluateReportFilters(
      compatibleReport,
      [compatiblePreview.filter!],
      "2026-01-01",
      "2026-03-31",
    );
    expect(compatibleApplied.appliedFilters).toHaveLength(1);
    expect(compatiblePreview.matchingPanelIds).toEqual(["p1"]);
    expect(compatiblePreview.reportPreview).toEqual({
      reportId: "entertainment_spending",
      title: "Entertainment spending",
      status: "applied",
      reasons: [],
    });

    // Incompatible report: My year in music does not filter by spending category.
    const incompatibleReport: PlotReportState = { id: "year_in_music" };
    const incompatiblePreview = previewHighlightAsFilter(
      categoryHighlight,
      panels,
      METRIC_BY_ID,
      {
        filters: [],
        dateFrom: "2026-01-01",
        dateTo: "2026-03-31",
        report: incompatibleReport,
        evaluateReport: evaluateReportFilters,
      },
    );
    const incompatibleApplied = evaluateReportFilters(
      incompatibleReport,
      [incompatiblePreview.filter!],
      "2026-01-01",
      "2026-03-31",
    );
    expect(incompatiblePreview.reportPreview).toEqual({
      reportId: "year_in_music",
      title: "My year in music",
      status: "unaffected",
      reasons: incompatibleApplied.unaffectedFilters.map((u) => u.reason),
    });
    expect(incompatiblePreview.reportPreview?.reasons[0]).toContain(
      "My year in music does not filter by spending category.",
    );

    // Conflicting report: Entertainment spending already filtered to another category.
    const existingCatFilter: ExploreReportFilter = {
      id: `spendingCategory:${catChildB}`,
      filterKey: "spendingCategory",
      value: catChildB,
      label: "Category: Child B",
    };
    const conflictPreview = previewHighlightAsFilter(
      categoryHighlight,
      panels,
      METRIC_BY_ID,
      {
        filters: [existingCatFilter],
        dateFrom: "2026-01-01",
        dateTo: "2026-03-31",
        report: compatibleReport,
        evaluateReport: evaluateReportFilters,
      },
    );
    const conflictApplied = evaluateReportFilters(
      compatibleReport,
      [existingCatFilter, conflictPreview.filter!],
      "2026-01-01",
      "2026-03-31",
    );
    expect(conflictPreview.reportPreview).toEqual({
      reportId: "entertainment_spending",
      title: "Entertainment spending",
      status: "conflict",
      reasons: conflictApplied.conflicts.map((c) => c.reason),
    });

    // Conflicting report member scope: My year in music already scoped to memberA.
    const memberPanel: ExplorePanelState = {
      id: "p1",
      series: [
        {
          seriesKey: "s0",
          metric: "health.sleep_duration",
          groupBy: "ledgerPartyId",
        },
      ],
      layout: "breakdown",
      trendline: "none",
    };
    const memberHighlight = buildHighlightFromTarget(
      "p1",
      memberPanel,
      {
        series: syntheticSeriesOut({
          metric: "health.sleep_duration",
          unit: "minutes",
          breakdownKey: memberB,
          breakdownLabel: "Member B",
          path: [
            {
              dimension: "ledgerPartyId",
              key: memberB,
              label: "Member B",
            },
          ],
        }),
        bucket: null,
        bucketIndex: null,
        value: 450,
      },
      METRIC_BY_ID,
    );
    const scopedReport: PlotReportState = {
      id: "year_in_music",
      member: memberA,
    };
    const memberConflictPreview = previewHighlightAsFilter(
      memberHighlight,
      [memberPanel],
      METRIC_BY_ID,
      {
        filters: [],
        dateFrom: "2026-01-01",
        dateTo: "2026-03-31",
        report: scopedReport,
        evaluateReport: evaluateReportFilters,
      },
    );
    expect(memberConflictPreview.reportPreview?.status).toBe("conflict");
    expect(memberConflictPreview.reportPreview?.title).toBe("My year in music");
    expect(memberConflictPreview.reportPreview?.reasons[0]).toContain(
      "already scoped to another member",
    );

    // Removed report: reportPreview is omitted.
    const withoutReportPreview = previewHighlightAsFilter(
      categoryHighlight,
      panels,
      METRIC_BY_ID,
      {
        filters: [],
        dateFrom: "2026-01-01",
        dateTo: "2026-03-31",
        report: undefined,
        evaluateReport: evaluateReportFilters,
      },
    );
    expect(withoutReportPreview.reportPreview).toBeUndefined();
  });

  it("matches evaluateReportFilters date-basis compatibility for mounted reports", () => {
    const panels: ExplorePanelState[] = [
      {
        id: "p1",
        series: [{ seriesKey: "s0", metric: "expense.spending_net" }],
        layout: "overlay",
        trendline: "none",
      },
    ];
    const bucketHighlight = buildHighlightFromTarget(
      "p1",
      panels[0]!,
      {
        series: syntheticSeriesOut(),
        bucket: {
          key: "2026-02",
          label: "Feb 2026",
          start: "2026-02-01",
          end: "2026-02-28",
          isPartial: false,
        },
        bucketIndex: 0,
        value: 1000,
      },
      METRIC_BY_ID,
    );

    const purchaseBasisReport: PlotReportState = {
      id: "entertainment_spending",
      spendingDateBasis: "purchase",
    };
    const purchasePreview = previewHighlightAsFilter(
      bucketHighlight,
      panels,
      METRIC_BY_ID,
      {
        filters: [],
        dateFrom: "2026-01-01",
        dateTo: "2026-03-31",
        report: purchaseBasisReport,
        evaluateReport: evaluateReportFilters,
      },
    );
    expect(purchasePreview.reportPreview).toEqual({
      reportId: "entertainment_spending",
      title: "Entertainment spending",
      status: "applied",
      reasons: [],
    });

    const outingBasisReport: PlotReportState = {
      id: "entertainment_spending",
      spendingDateBasis: "outing",
    };
    const outingPreview = previewHighlightAsFilter(
      bucketHighlight,
      panels,
      METRIC_BY_ID,
      {
        filters: [],
        dateFrom: "2026-01-01",
        dateTo: "2026-03-31",
        report: outingBasisReport,
        evaluateReport: evaluateReportFilters,
      },
    );
    expect(outingPreview.reportPreview?.status).toBe("unaffected");
    expect(outingPreview.reportPreview?.reasons[0]).toContain("Expense date");
    expect(outingPreview.reportPreview?.reasons[0]).toContain("Record date");
  });
});
