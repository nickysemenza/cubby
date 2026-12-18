import type {
  EntertainmentSpendingReport,
  PlotOutingsOutput,
  PlotSeriesOut,
} from "@cubby/schemas/plot";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import type { ExploreHighlight, ExploreReportFilter } from "./explore-state";
import {
  evaluateReportFilters,
  filterEntertainmentSpendingReport,
  reportCompatibleDateBasis,
  resolveReportHighlight,
} from "./plot-report-linking";
import { plotReportStateSchema } from "./plot-report-state";

const MEMBER_ALEX = testShortcode("ledgerParty", "alex");
const MEMBER_SAM = testShortcode("ledgerParty", "sam");
const PROJECT_SUMMER = testShortcode("project", "summer-trip");
const PROJECT_AUTUMN = testShortcode("project", "autumn-trip");
const CAT_CONCERTS = testShortcode("spendingCategory", "concerts");
const CAT_TRAVEL = testShortcode("spendingCategory", "travel");
const VENDOR_SHIP = testShortcode("vendor", "ship");
const OUTING_FEST = testShortcode("outing", "fest");
const EXPENSE_PASS = testShortcode("expense", "pass");
const EXPENSE_FLIGHT = testShortcode("expense", "flight");

const SYNTHETIC_HOW_CALCULATED = {
  formula: "Synthetic test formula",
  source: "Synthetic test source",
  dateBasis: "2025-01-01 to 2025-12-31",
  exclusions: [],
};

function makeSyntheticSeries(
  overrides: Partial<PlotSeriesOut> = {},
): PlotSeriesOut {
  return {
    id: "s0",
    seriesKey: "s0",
    metric: "expense.total",
    label: "Synthetic series",
    unit: "currency",
    aggregation: "sum",
    breakdownKey: null,
    role: "primary",
    values: [100],
    rollup: 100,
    ...overrides,
  } as PlotSeriesOut;
}

function makeHighlight(
  overrides: Partial<ExploreHighlight> = {},
): ExploreHighlight {
  return {
    sourcePanelId: "p0",
    label: "June 2025",
    series: makeSyntheticSeries(),
    value: 120,
    dateBasis: "entity_record",
    bucket: {
      key: "2025-06",
      label: "Jun 2025",
      start: "2025-06-01",
      end: "2025-06-30",
      isPartial: false,
    },
    bucketIndex: 0,
    ...overrides,
  };
}

function makeEntertainmentSpendingReport(): EntertainmentSpendingReport {
  return {
    dateBasis: "purchase",
    dateBasisLabel: "Grouped by purchase date",
    summary: {
      totalCents: 35000,
      ticketsCents: 20000,
      travelCents: 15000,
      lodgingCents: 0,
      otherTripCents: 0,
      expenseCount: 2,
      deduplicatedOverlapCount: 1,
      undatedExcludedCount: 0,
    },
    monthly: [
      {
        month: "2025-06",
        ticketsCents: 20000,
        travelCents: 0,
        lodgingCents: 0,
        otherTripCents: 0,
        totalCents: 20000,
      },
      {
        month: "2025-07",
        ticketsCents: 0,
        travelCents: 15000,
        lodgingCents: 0,
        otherTripCents: 0,
        totalCents: 15000,
      },
    ],
    rows: [
      {
        expenseId: EXPENSE_PASS,
        name: "Synthetic Pass",
        bucket: "tickets",
        costCents: 20000,
        purchaseDate: "2025-06-10",
        outingDate: "2025-06-15",
        effectiveDate: "2025-06-10",
        linkSource: "both_outing_and_project",
        outing: {
          id: OUTING_FEST,
          name: "Synthetic Fest",
          kind: "festival",
          startDate: "2025-06-15",
          endDate: "2025-06-17",
          place: null,
        },
        project: { id: PROJECT_SUMMER, name: "Summer Trip" },
        purchaseId: null,
        spendingCategory: { id: CAT_CONCERTS, name: "Concerts" },
      },
      {
        expenseId: EXPENSE_FLIGHT,
        name: "Synthetic Flight",
        bucket: "travel",
        costCents: 15000,
        purchaseDate: "2025-07-02",
        outingDate: "2025-07-20",
        effectiveDate: "2025-07-02",
        linkSource: "project_only",
        outing: null,
        project: { id: PROJECT_AUTUMN, name: "Autumn Trip" },
        purchaseId: null,
        spendingCategory: { id: CAT_TRAVEL, name: "Travel" },
      },
    ],
    howCalculated: SYNTHETIC_HOW_CALCULATED,
  };
}

describe("plotReportStateSchema", () => {
  it("preserves URL-backed tasteScoreMode, tasteSort, and collectionStatus through round trip", () => {
    const parsed = plotReportStateSchema.parse({
      id: "our_taste",
      tasteScoreMode: "fitted",
      tasteSort: "agreement",
      collectionStatus: "both",
    });
    expect(parsed.tasteScoreMode).toBe("fitted");
    expect(parsed.tasteSort).toBe("agreement");
    expect(parsed.collectionStatus).toBe("both");
  });
});

describe("reportCompatibleDateBasis", () => {
  it("maps each specialized report family to its true date basis", () => {
    expect(reportCompatibleDateBasis({ id: "year_in_music" }).basis).toBe(
      "entity_record",
    );
    expect(
      reportCompatibleDateBasis({
        id: "entertainment_spending",
        spendingDateBasis: "outing",
      }).basis,
    ).toBe("entity_record");
    expect(
      reportCompatibleDateBasis({
        id: "entertainment_spending",
        spendingDateBasis: "purchase",
      }).basis,
    ).toBe("expense");
    expect(
      reportCompatibleDateBasis({ id: "sleep-after-concerts" }).basis,
    ).toBe("health_day");
    expect(reportCompatibleDateBasis({ id: "festival-activity" }).basis).toBe(
      "health_day",
    );
  });
});

describe("evaluateReportFilters", () => {
  it("applies compatible member and matching-basis date filters and clamps date window", () => {
    const filters: ExploreReportFilter[] = [
      {
        id: `member:${MEMBER_ALEX}`,
        filterKey: "ledgerPartyId",
        value: MEMBER_ALEX,
        label: "Member: Alex",
      },
      {
        id: "date:2025-06",
        label: "Jun 2025",
        dateSpan: {
          from: "2025-06-01",
          to: "2025-06-30",
          basis: "entity_record",
          label: "Jun 2025",
        },
      },
    ];

    const res = evaluateReportFilters(
      { id: "worth_it" },
      filters,
      "2025-01-01",
      "2025-12-31",
    );

    expect(res.appliedFilters).toHaveLength(2);
    expect(res.unaffectedFilters).toHaveLength(0);
    expect(res.conflicts).toHaveLength(0);
    expect(res.effectiveMember).toBe(MEMBER_ALEX);
    expect(res.effectiveDateFrom).toBe("2025-06-01");
    expect(res.effectiveDateTo).toBe("2025-06-30");
  });

  it("explicitly discloses incompatible date basis and incompatible dimension filters", () => {
    const filters: ExploreReportFilter[] = [
      {
        id: `carrier:${VENDOR_SHIP}`,
        filterKey: "carrier",
        value: VENDOR_SHIP,
        label: "Carrier: Synthetic Express",
      },
      {
        id: "date:ship-jun",
        label: "Jun 2025 (shipment)",
        dateSpan: {
          from: "2025-06-01",
          to: "2025-06-30",
          basis: "shipment_activity",
          label: "Jun 2025",
        },
      },
    ];

    const res = evaluateReportFilters(
      { id: "year_in_music" },
      filters,
      "2025-01-01",
      "2025-12-31",
    );

    expect(res.appliedFilters).toHaveLength(0);
    expect(res.unaffectedFilters).toHaveLength(2);
    expect(res.effectiveDateFrom).toBe("2025-01-01");
    expect(res.effectiveDateTo).toBe("2025-12-31");
    expect(res.unaffectedFilters[0]!.reason).toContain("carrier");
    expect(res.unaffectedFilters[1]!.reason).toContain(
      "Shipment activity date",
    );
  });

  it("discloses single-member filter as incompatible on Our taste", () => {
    const res = evaluateReportFilters(
      { id: "our_taste" },
      [
        {
          id: `member:${MEMBER_ALEX}`,
          filterKey: "member",
          value: MEMBER_ALEX,
          label: "Member: Alex",
        },
      ],
      "2025-01-01",
      "2025-12-31",
    );

    expect(res.appliedFilters).toHaveLength(0);
    expect(res.unaffectedFilters).toHaveLength(1);
    expect(res.unaffectedFilters[0]!.reason).toContain("compares two members");
  });

  it("reports a scope conflict when report member differs from applied member filter or date spans are disjoint", () => {
    const res = evaluateReportFilters(
      { id: "worth_it", member: MEMBER_SAM },
      [
        {
          id: `member:${MEMBER_ALEX}`,
          filterKey: "member",
          value: MEMBER_ALEX,
          label: "Member: Alex",
        },
        {
          id: "date:2024-01",
          label: "Jan 2024",
          dateSpan: {
            from: "2024-01-01",
            to: "2024-01-31",
            basis: "entity_record",
            label: "Jan 2024",
          },
        },
      ],
      "2025-01-01",
      "2025-12-31",
    );

    expect(res.appliedFilters).toHaveLength(0);
    expect(res.conflicts).toHaveLength(2);
    expect(res.effectiveMember).toBe(MEMBER_SAM);
    expect(res.effectiveDateFrom).toBe("2025-01-01");
  });

  it("applies project and spendingCategory filters to entertainment_spending in purchase basis", () => {
    const res = evaluateReportFilters(
      { id: "entertainment_spending", spendingDateBasis: "purchase" },
      [
        {
          id: `project:${PROJECT_SUMMER}`,
          filterKey: "project",
          value: PROJECT_SUMMER,
          label: "Project: Summer Trip",
        },
        {
          id: `cat:${CAT_CONCERTS}`,
          filterKey: "spendingCategory",
          value: CAT_CONCERTS,
          label: "Category: Concerts",
        },
        {
          id: "date:exp-jun",
          label: "Jun 2025",
          dateSpan: {
            from: "2025-06-01",
            to: "2025-06-30",
            basis: "expense",
            label: "Jun 2025",
          },
        },
      ],
      "2025-01-01",
      "2025-12-31",
    );

    expect(res.appliedFilters).toHaveLength(3);
    expect(res.effectiveProjectId).toBe(PROJECT_SUMMER);
    expect(res.effectiveSpendingCategoryId).toBe(CAT_CONCERTS);
    expect(res.effectiveDateFrom).toBe("2025-06-01");
    expect(res.effectiveDateTo).toBe("2025-06-30");
  });
});

describe("filterEntertainmentSpendingReport", () => {
  it("recalculates totals, monthly buckets, and dedup counts for applied project filter", () => {
    const base = makeEntertainmentSpendingReport();
    const filtered = filterEntertainmentSpendingReport(base, {
      projectId: PROJECT_SUMMER,
    });

    expect(filtered.rows).toHaveLength(1);
    expect(filtered.rows[0]!.expenseId).toBe(EXPENSE_PASS);
    expect(filtered.summary.totalCents).toBe(20000);
    expect(filtered.summary.ticketsCents).toBe(20000);
    expect(filtered.summary.travelCents).toBe(0);
    expect(filtered.summary.expenseCount).toBe(1);
    expect(filtered.summary.deduplicatedOverlapCount).toBe(1);
    expect(filtered.monthly).toHaveLength(1);
    expect(filtered.monthly[0]!.month).toBe("2025-06");
  });
});

describe("resolveReportHighlight", () => {
  it("matches compatible rows and produces evidence drills without altering report data", () => {
    const outings: PlotOutingsOutput = {
      report: "entertainment_spending",
      dateFrom: "2025-01-01",
      dateTo: "2025-12-31",
      member: null,
      members: [],
      warnings: [],
      entertainmentSpending: makeEntertainmentSpendingReport(),
    };

    const res = resolveReportHighlight(
      { id: "entertainment_spending", spendingDateBasis: "purchase" },
      makeHighlight({
        dimension: "project",
        key: PROJECT_SUMMER,
        label: "Summer Trip · Jun 2025",
        dateBasis: "expense",
      }),
      { outings },
    );

    expect(res.status).toBe("compatible");
    expect(res.matchedRowKeys.has(EXPENSE_PASS)).toBe(true);
    expect(res.matchedRowKeys.has(EXPENSE_FLIGHT)).toBe(false);
    expect(res.evidenceItems).toHaveLength(1);
    expect(res.evidenceItems[0]).toMatchObject({
      entity: "expense",
      id: EXPENSE_PASS,
      label: "Synthetic Pass",
    });
  });

  it("explicitly marks incompatible dimension or date-basis highlights as incompatible", () => {
    const res = resolveReportHighlight(
      { id: "year_in_music" },
      makeHighlight({
        dimension: "carrier",
        key: VENDOR_SHIP,
        label: "Synthetic Carrier",
        dateBasis: "shipment_activity",
      }),
      {},
    );

    expect(res.status).toBe("incompatible");
    expect(res.incompatibleReason).toContain("carrier");
    expect(res.incompatibleReason).toContain("Shipment activity date");
    expect(res.matchedRowKeys.size).toBe(0);
  });

  it("rejects rolled-up __other__ highlights as incompatible", () => {
    const res = resolveReportHighlight(
      { id: "entertainment_spending", spendingDateBasis: "purchase" },
      makeHighlight({
        dimension: "project",
        key: "__other__",
        label: "Other projects",
        dateBasis: "expense",
      }),
      {},
    );

    expect(res.status).toBe("incompatible");
    expect(res.incompatibleReason).toContain("rolled-up");
  });
});
