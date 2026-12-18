import type {
  LedgerPartyShortcode,
  SpendingCategoryShortcode,
  VendorShortcode,
} from "@cubby/schemas/identifiers";
import type {
  PlotBucket,
  PlotExpenseRowsInput,
  PlotExpenseRowsOutput,
  PlotSeriesOut,
  PlotShipmentRowsInput,
  PlotShipmentRowsOutput,
} from "@cubby/schemas/plot";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { coaching } from "~/integrations/tanstack-query/generated/domains/coaching.gen";
import { health } from "~/integrations/tanstack-query/generated/domains/health.gen";
import { plot } from "~/integrations/tanstack-query/generated/domains/plot.gen";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import {
  PlotEvidenceInspector,
  type PlotEvidenceSelection,
} from "./plot-evidence-inspector";
import {
  EVIDENCE_PAGE_SIZE,
  resolvePlotEvidencePlan,
} from "./plot-evidence-inspector-model";

const CAT_GROCERY = "CAT-2222" as SpendingCategoryShortcode;
const VND_MARKET = "VND-2222" as VendorShortcode;
const VND_CARRIER = "VND-2223" as VendorShortcode;

const MARCH_BUCKET: PlotBucket = {
  key: "2030-03",
  label: "Mar 2030",
  start: "2030-03-01",
  end: "2030-03-31",
  isPartial: false,
};

function makeSeries(overrides: Partial<PlotSeriesOut>): PlotSeriesOut {
  return {
    id: "s0",
    requestId: "s0",
    metric: "expense.spending_net",
    label: "Groceries",
    unit: "currency_cents",
    missingPolicy: "zero",
    aggregation: "sum",
    role: "named",
    rank: 0,
    additive: true,
    countNoun: ["expense", "expenses"],
    semanticTone: null,
    breakdownKey: CAT_GROCERY,
    breakdownLabel: "Groceries",
    emoji: null,
    values: [7500],
    compareValues: null,
    total: 7500,
    compareTotal: null,
    count: 2,
    drill: null,
    ...overrides,
  };
}

let harness: ReturnType<typeof createBrowserTestHarness>;

function seedExpenseRows(
  input: PlotExpenseRowsInput,
  output: PlotExpenseRowsOutput,
) {
  const opts = plot.expenseRows.queryOptions(input);
  harness.queryClient.setQueryDefaults(opts.queryKey, {
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnMount: false,
  });
  harness.queryClient.setQueryData(opts.queryKey, output);
}

function seedShipmentRows(
  input: PlotShipmentRowsInput,
  output: PlotShipmentRowsOutput,
) {
  const opts = plot.shipmentRows.queryOptions(input);
  harness.queryClient.setQueryDefaults(opts.queryKey, {
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnMount: false,
  });
  harness.queryClient.setQueryData(opts.queryKey, output);
}

beforeEach(() => {
  harness = createBrowserTestHarness();
});

afterEach(() => {
  harness.dispose();
});

describe("PlotEvidenceInspector", () => {
  it("renders exact expense contributions vs distinct parents, allocated vs receipt totals, server sort, and keyboard row focus", () => {
    const baseInput: PlotExpenseRowsInput = {
      metric: "expense.spending_net",
      dateFrom: "2030-01-01",
      dateTo: "2030-06-30",
      bucketKey: "2030-03",
      granularity: "month",
      path: [{ dimension: "spendingCategory", key: CAT_GROCERY }],
      mode: "contributions",
      page: 1,
      pageSize: EVIDENCE_PAGE_SIZE,
      sortBy: "date",
      sortDirection: "desc",
    };

    const contributionRow = {
      expenseId: "exp-1",
      expenseShortcode: "EXP-2222",
      expenseName: "Harbor Market Split Receipt",
      date: "2030-03-14",
      future: false,
      lineKind: "purchase",
      basis: "category_split",
      incomplete: false,
      allocatedCents: 4500,
      receiptCents: 9000,
      contributionCount: 1,
      purchaseId: "pur-1",
      purchaseShortcode: "PUR-2222",
      purchaseName: "Harbor Market Order",
      vendorShortcode: VND_MARKET,
      vendorName: "Harbor Market",
      spendingCategoryShortcode: CAT_GROCERY,
      spendingCategoryName: "Groceries",
      projectShortcode: null,
      projectName: null,
      costType: null,
      trade: null,
    };

    const contributionsOutput: PlotExpenseRowsOutput = {
      mode: "contributions",
      metric: "expense.spending_net",
      dateFrom: "2030-03-01",
      dateTo: "2030-03-31",
      page: 1,
      pageSize: EVIDENCE_PAGE_SIZE,
      totalRows: 3,
      distinctExpenseCount: 2,
      contributingRowCount: 3,
      summary: {
        allocatedNetCents: 7500,
        allocatedGrossCents: 8500,
        allocatedCreditsCents: 1000,
        metricTotalCents: 7500,
        receiptTotalCents: 12000,
        unpricedExpenseCount: 0,
      },
      explanation:
        "Allocated cents reflect each share attributed to this slice and may differ from full receipt totals on split expenses.",
      rows: [contributionRow],
    };

    const expensesOutput: PlotExpenseRowsOutput = {
      ...contributionsOutput,
      mode: "expenses",
      totalRows: 2,
      rows: [{ ...contributionRow, contributionCount: 2 }],
    };

    const sortedOutput: PlotExpenseRowsOutput = {
      ...contributionsOutput,
      rows: [{ ...contributionRow, expenseName: "Top Allocated Expense" }],
    };

    seedExpenseRows(baseInput, contributionsOutput);
    seedExpenseRows(
      {
        ...baseInput,
        mode: "expenses",
        sortBy: "allocatedCents",
        sortDirection: "desc",
      },
      expensesOutput,
    );
    seedExpenseRows(
      { ...baseInput, sortBy: "allocatedCents", sortDirection: "desc" },
      sortedOutput,
    );

    const selection: PlotEvidenceSelection = {
      series: makeSeries({
        path: [
          {
            dimension: "spendingCategory",
            key: CAT_GROCERY,
            label: "Groceries",
          },
        ],
      }),
      bucket: MARCH_BUCKET,
      bucketIndex: 2,
      value: 7500,
      range: { start: "2030-03-01", end: "2030-03-31" },
      windowRange: { start: "2030-01-01", end: "2030-06-30" },
      granularity: "month",
    };

    render(
      <PlotEvidenceInspector selection={selection} onClose={() => {}}>
        <div>Plot content</div>
      </PlotEvidenceInspector>,
      { wrapper: harness.wrapper },
    );

    expect(screen.getByText("Expense date")).toBeInTheDocument();
    expect(screen.getAllByText("$75")).toHaveLength(2);
    expect(screen.getByText("$120")).toBeInTheDocument();
    expect(screen.getByText(/Full receipts \(2 parents\)/)).toBeInTheDocument();
    expect(
      screen.getByText(/differ from full receipt totals on split expenses/),
    ).toBeInTheDocument();
    expect(screen.getByText("$45")).toBeInTheDocument();
    expect(screen.getByText("$90")).toBeInTheDocument();

    // Server sort click switches to allocatedCents.
    fireEvent.click(screen.getByRole("button", { name: "Allocated" }));
    expect(screen.getByText("Top Allocated Expense")).toBeInTheDocument();

    // Mode toggle switches to Distinct expenses (2).
    fireEvent.click(
      screen.getByRole("button", { name: "Distinct expenses (2)" }),
    );
    expect(screen.getByText("2 shares")).toBeInTheDocument();

    // Keyboard navigation focuses the first table row.
    const table = screen.getByRole("table", {
      name: "Contributing expense rows",
    });
    fireEvent.keyDown(table, { key: "ArrowDown" });
    const rows = table.querySelectorAll("tbody tr");
    expect(document.activeElement).toBe(rows[0]);
  });

  it("wires cumulative-through-date and reproducible Other without issuing a broader generic list", () => {
    const namedSibling = makeSeries({
      id: "s0:catA",
      path: [
        { dimension: "spendingCategory", key: CAT_GROCERY, label: "Groceries" },
      ],
    });
    const otherSeries = makeSeries({
      id: "s0:__other__",
      metric: "expense.spending_cumulative",
      role: "other",
      label: "Other (3)",
      breakdownKey: "__other__",
      breakdownLabel: "Other (3)",
      drill: null,
      path: [
        { dimension: "spendingCategory", key: "__other__", label: "Other (3)" },
      ],
    });

    seedExpenseRows(
      {
        metric: "expense.spending_cumulative",
        dateFrom: "2030-01-01",
        dateTo: "2030-03-31",
        path: [
          {
            dimension: "spendingCategory",
            key: "__other__",
            excludedKeys: [CAT_GROCERY],
          },
        ],
        mode: "contributions",
        page: 1,
        pageSize: EVIDENCE_PAGE_SIZE,
        sortBy: "date",
        sortDirection: "desc",
      },
      {
        mode: "contributions",
        metric: "expense.spending_cumulative",
        dateFrom: "2030-01-01",
        dateTo: "2030-03-31",
        page: 1,
        pageSize: EVIDENCE_PAGE_SIZE,
        totalRows: 0,
        distinctExpenseCount: 0,
        contributingRowCount: 0,
        summary: {
          allocatedNetCents: 0,
          allocatedGrossCents: 0,
          allocatedCreditsCents: 0,
          metricTotalCents: 0,
          receiptTotalCents: 0,
          unpricedExpenseCount: 0,
        },
        explanation:
          "Other is the complement excluding 1 kept/reserved group, which a plain Expense list filter cannot express.",
        rows: [],
      },
    );

    const selection: PlotEvidenceSelection = {
      series: otherSeries,
      bucket: MARCH_BUCKET,
      bucketIndex: 2,
      value: 0,
      range: { start: "2030-03-01", end: "2030-03-31" },
      windowRange: { start: "2030-01-01", end: "2030-06-30" },
      granularity: "month",
      siblingSeries: [namedSibling, otherSeries],
    };

    render(
      <PlotEvidenceInspector selection={selection} onClose={() => {}}>
        <div>Plot content</div>
      </PlotEvidenceInspector>,
      { wrapper: harness.wrapper },
    );

    expect(
      screen.getByText(/cumulative through Mar 31, 2030/),
    ).toBeInTheDocument();
    expect(screen.getByText("Other (excludes 1 group)")).toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: /Open matching list/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(/plain Expense list filter cannot express/i),
    ).toBeInTheDocument();
  });

  it("renders shipment timing rows, delivery-date time basis, and interactive server exclusion filters", () => {
    const baseInput: PlotShipmentRowsInput = {
      dateFrom: "2030-03-01",
      dateTo: "2030-03-31",
      basis: "order",
      carrier: VND_CARRIER,
      inclusion: "all",
      sortBy: "date",
      sortDir: "desc",
      page: 1,
      pageSize: EVIDENCE_PAGE_SIZE,
    };

    const excludedRow = {
      shipmentId: "SHP-2223",
      shipmentName: "Parcel Beta",
      cohortDate: "2030-03-12",
      orderDate: null,
      purchaseId: null,
      dispatchDate: null,
      dispatchSourceKind: null,
      dispatchTimeBasis: null,
      carrierScanAt: null,
      carrierScanDate: null,
      deliveredAt: null,
      deliveredDate: "2030-03-12",
      status: "delivered",
      carrierId: VND_CARRIER,
      carrierName: "Northbound Express",
      carrierLogoUrl: null,
      merchantId: VND_MARKET,
      merchantName: "Harbor Market",
      merchantLogoUrl: null,
      merchantCount: 1,
      eligible: false,
      elapsed: null,
      exclusionReason: "missing_purchase_link" as const,
      legacyTimeBasis: false,
    };

    const allOutput: PlotShipmentRowsOutput = {
      basis: "order",
      unit: "days",
      dateFrom: "2030-03-01",
      dateTo: "2030-03-31",
      totalCohort: 2,
      eligibleCount: 1,
      excludedCount: 1,
      legacyTimeBasisCount: 0,
      p50: 4,
      p90: 4,
      exclusions: [{ reason: "missing_purchase_link", count: 1 }],
      filteredTotal: 2,
      page: 1,
      pageSize: EVIDENCE_PAGE_SIZE,
      rows: [
        {
          shipmentId: "SHP-2222",
          shipmentName: "Parcel Alpha",
          cohortDate: "2030-03-10",
          orderDate: "2030-03-06",
          purchaseId: "PUR-2222",
          dispatchDate: null,
          dispatchSourceKind: null,
          dispatchTimeBasis: null,
          carrierScanAt: null,
          carrierScanDate: null,
          deliveredAt: null,
          deliveredDate: "2030-03-10",
          status: "delivered",
          carrierId: VND_CARRIER,
          carrierName: "Northbound Express",
          carrierLogoUrl: null,
          merchantId: null,
          merchantName: "Multiple merchants",
          merchantLogoUrl: null,
          merchantCount: 2,
          eligible: true,
          elapsed: 4,
          exclusionReason: null,
          legacyTimeBasis: false,
        },
        excludedRow,
      ],
    };

    seedShipmentRows(baseInput, allOutput);
    seedShipmentRows(
      {
        ...baseInput,
        inclusion: "excluded",
        exclusionReason: "missing_purchase_link",
      },
      {
        ...allOutput,
        filteredTotal: 1,
        rows: [excludedRow],
      },
    );

    const selection: PlotEvidenceSelection = {
      series: makeSeries({
        id: `t0:${VND_CARRIER}`,
        requestId: "t0",
        metric: "shipment.order_to_delivery_p50_days",
        label: "Northbound Express",
        unit: "days",
        aggregation: "p50",
        countNoun: ["shipment", "shipments"],
        breakdownKey: VND_CARRIER,
        breakdownLabel: "Northbound Express",
        path: [
          {
            dimension: "carrier",
            key: VND_CARRIER,
            label: "Northbound Express",
          },
        ],
        drill: null,
      }),
      bucket: MARCH_BUCKET,
      bucketIndex: 0,
      value: 4,
      range: { start: "2030-03-01", end: "2030-03-31" },
    };

    render(
      <PlotEvidenceInspector selection={selection} onClose={() => {}}>
        <div>Plot content</div>
      </PlotEvidenceInspector>,
      { wrapper: harness.wrapper },
    );

    expect(
      screen.getByText("Delivery date (household calendar)"),
    ).toBeInTheDocument();
    expect(screen.getByText("1 / 2 measured")).toBeInTheDocument();
    expect(screen.getByText("Multiple merchants")).toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: /Open matching list/ }),
    ).not.toBeInTheDocument();

    // Clicking the exclusion chip filters server-side to excluded rows with that reason.
    fireEvent.click(
      screen.getByRole("button", { name: /Missing purchase link/ }),
    );
    expect(screen.getByText("Showing 1–1 of 1 shipment")).toBeInTheDocument();
  });

  it("explains why a generic list is unavailable for Other on entity-drill metrics", () => {
    const selection: PlotEvidenceSelection = {
      series: makeSeries({
        metric: "shipment.count",
        unit: "count",
        role: "other",
        label: "Other (4)",
        countNoun: ["shipment", "shipments"],
        drill: null,
      }),
      bucket: null,
      value: 12,
      range: { start: "2030-03-01", end: "2030-03-31" },
    };

    render(
      <PlotEvidenceInspector selection={selection} onClose={() => {}}>
        <div>Plot content</div>
      </PlotEvidenceInspector>,
      { wrapper: harness.wrapper },
    );

    expect(
      screen.getByText(/Other combines the remaining groups outside the top N/),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: /Open matching list/ }),
    ).not.toBeInTheDocument();
  });

  it("renders synced health sleep intervals and coaching daily observations via authorized reads", () => {
    const memberA = "LPY-2222" as LedgerPartyShortcode;
    const sleepRange = { start: "2030-03-10", end: "2030-03-10" };
    const sleepSeries = makeSeries({
      id: "s0",
      requestId: "s0",
      metric: "health.sleep_duration",
      label: "Sleep duration",
      unit: "hours",
      missingPolicy: "gap",
      aggregation: "avg",
      additive: false,
      countNoun: ["night", "nights"],
      breakdownKey: null,
      breakdownLabel: null,
      values: [7.5],
      total: 7.5,
      drill: null,
    });

    const sleepPlan = resolvePlotEvidencePlan({
      series: sleepSeries,
      bucket: null,
      range: sleepRange,
      requestFilters: { member: memberA },
    });
    expect(sleepPlan.kind).toBe("health_readings");
    if (sleepPlan.kind !== "health_readings") return;

    const healthOpts = health.browse.queryOptions(sleepPlan.input);
    harness.queryClient.setQueryDefaults(healthOpts.queryKey, {
      staleTime: Number.POSITIVE_INFINITY,
      refetchOnMount: false,
    });
    harness.queryClient.setQueryData(healthOpts.queryKey, {
      samples: [
        {
          uuid: "11111111-1111-4111-8111-111111111111",
          start: "2030-03-10T06:30:00.000Z",
          end: "2030-03-10T08:00:00.000Z",
          source: "Test Watch",
          unit: null,
          value: null,
          parts: 0,
          label: "asleepCore",
        },
      ],
      nextCursor: null,
    });

    const { rerender } = render(
      <PlotEvidenceInspector
        selection={{
          series: sleepSeries,
          bucket: null,
          value: 7.5,
          range: sleepRange,
          requestFilters: { member: memberA },
        }}
        onClose={() => {}}
      >
        <div>Plot content</div>
      </PlotEvidenceInspector>,
      { wrapper: harness.wrapper },
    );

    expect(
      screen.getByText("Wake date (18:00–18:00 household window)"),
    ).toBeInTheDocument();
    expect(screen.getByText("1h 30m")).toBeInTheDocument();
    expect(screen.getByText("Test Watch")).toBeInTheDocument();

    // Switch to coaching scale weight for the same day and member
    const weightSeries = makeSeries({
      id: "s1",
      requestId: "s1",
      metric: "coaching.scale_weight",
      label: "Scale weight",
      unit: "pounds",
      missingPolicy: "gap",
      aggregation: "avg",
      additive: false,
      countNoun: ["weigh-in", "weigh-ins"],
      breakdownKey: null,
      breakdownLabel: null,
      values: [165],
      total: 165,
      drill: null,
    });
    const weightOpts = coaching.getOverview.queryOptions({
      memberId: memberA,
      asOfDate: "2030-03-10",
      rangeDays: 7,
    });
    harness.queryClient.setQueryDefaults(weightOpts.queryKey, {
      staleTime: Number.POSITIVE_INFINITY,
      refetchOnMount: false,
    });
    harness.queryClient.setQueryData(weightOpts.queryKey, {
      series: [
        {
          date: "2030-03-10",
          algorithmVersion: "v1",
          scaleWeightKg: 74.8427,
          weightSource: "health_kit",
          trendWeightKg: 75.0,
          weightVelocityKgPerWeek: -0.2,
          intakeKcal: 2100,
          intakeProteinG: 150,
          intakeCarbsG: 200,
          intakeFatG: 70,
          intakeFiberG: 30,
          intakeSource: "diary",
          dayCompleteness: "complete",
          completenessSource: "inferred",
          hasEstimates: false,
          expenditureKcal: 2450,
          expenditureUncertaintyKcal: 80,
          isHeld: false,
          holdReason: null,
          confidence: "high",
          expenditureStatus: "calibrated",
          benchmarks: null,
        },
      ],
    });

    rerender(
      <PlotEvidenceInspector
        selection={{
          series: weightSeries,
          bucket: null,
          value: 165,
          range: sleepRange,
          requestFilters: { member: memberA },
        }}
        onClose={() => {}}
      >
        <div>Plot content</div>
      </PlotEvidenceInspector>,
    );

    expect(
      screen.getByText("Coaching day (household calendar)"),
    ).toBeInTheDocument();
    expect(screen.getByText("Health kit")).toBeInTheDocument();
  });

  it("clips boundary-crossing sleep intervals and enforces sleep stage scoping in the inspector", () => {
    const memberA = "LPY-2222" as LedgerPartyShortcode;
    // Ordinary night 2030-03-15 (PDT, UTC-7): [2030-03-15T01:00Z, 2030-03-16T01:00Z)
    const sleepRange = { start: "2030-03-15", end: "2030-03-15" };
    const sleepDurationSeries = makeSeries({
      id: "s0",
      requestId: "s0",
      metric: "health.sleep_duration",
      label: "Sleep duration",
      unit: "hours",
      missingPolicy: "gap",
      aggregation: "avg",
      additive: false,
      countNoun: ["night", "nights"],
      breakdownKey: null,
      breakdownLabel: null,
      values: [0.25],
      total: 0.25,
      drill: null,
    });

    const durationPlan = resolvePlotEvidencePlan({
      series: sleepDurationSeries,
      bucket: null,
      range: sleepRange,
      requestFilters: { member: memberA },
    });
    expect(durationPlan.kind).toBe("health_readings");
    if (durationPlan.kind !== "health_readings") return;

    const healthOpts = health.browse.queryOptions(durationPlan.input);
    harness.queryClient.setQueryDefaults(healthOpts.queryKey, {
      staleTime: Number.POSITIVE_INFINITY,
      refetchOnMount: false,
    });
    harness.queryClient.setQueryData(healthOpts.queryKey, {
      samples: [
        // 17:45 -> 18:15 PDT straddling wake-window start: contributes 15 min
        {
          uuid: "22222222-2222-4222-8222-222222222201",
          start: "2030-03-15T00:45:00.000Z",
          end: "2030-03-15T01:15:00.000Z",
          source: "Boundary Watch",
          unit: null,
          value: null,
          parts: 0,
          label: "asleepCore",
        },
        // REM inside window: excluded when scoped to asleepCore, included for sleep_duration
        {
          uuid: "22222222-2222-4222-8222-222222222202",
          start: "2030-03-15T04:00:00.000Z",
          end: "2030-03-15T04:45:00.000Z",
          source: "REM Watch",
          unit: null,
          value: null,
          parts: 0,
          label: "asleepREM",
        },
        // Awake inside window: excluded from health.sleep_duration
        {
          uuid: "22222222-2222-4222-8222-222222222203",
          start: "2030-03-15T05:00:00.000Z",
          end: "2030-03-15T05:20:00.000Z",
          source: "Awake Sensor",
          unit: null,
          value: null,
          parts: 0,
          label: "awake",
        },
        // inBed inside window: always ignored
        {
          uuid: "22222222-2222-4222-8222-222222222204",
          start: "2030-03-15T03:00:00.000Z",
          end: "2030-03-15T06:00:00.000Z",
          source: "InBed Phone",
          unit: null,
          value: null,
          parts: 0,
          label: "inBed",
        },
        // Previous night (non-overlapping): excluded
        {
          uuid: "22222222-2222-4222-8222-222222222205",
          start: "2030-03-14T10:00:00.000Z",
          end: "2030-03-14T12:00:00.000Z",
          source: "Prior Night Watch",
          unit: null,
          value: null,
          parts: 0,
          label: "asleepDeep",
        },
      ],
      nextCursor: null,
    });

    const { rerender } = render(
      <PlotEvidenceInspector
        selection={{
          series: sleepDurationSeries,
          bucket: null,
          value: 1,
          range: sleepRange,
          requestFilters: { member: memberA },
        }}
        onClose={() => {}}
      >
        <div>Plot content</div>
      </PlotEvidenceInspector>,
      { wrapper: harness.wrapper },
    );

    expect(screen.getByText("15 min")).toBeInTheDocument();
    expect(screen.getByText(/Clipped from/)).toBeInTheDocument();
    expect(screen.getByText(/of 30 min/)).toBeInTheDocument();
    expect(screen.getByText("Boundary Watch")).toBeInTheDocument();
    expect(screen.getByText("REM Watch")).toBeInTheDocument();
    expect(screen.queryByText("Awake Sensor")).not.toBeInTheDocument();
    expect(screen.queryByText("InBed Phone")).not.toBeInTheDocument();
    expect(screen.queryByText("Prior Night Watch")).not.toBeInTheDocument();

    // Switch to health.sleep_stages scoped to asleepREM
    const remSeries = makeSeries({
      id: "s0:asleepREM",
      requestId: "s0",
      metric: "health.sleep_stages",
      label: "REM",
      unit: "hours",
      missingPolicy: "gap",
      aggregation: "avg",
      additive: false,
      countNoun: ["night", "nights"],
      breakdownKey: "asleepREM",
      breakdownLabel: "REM",
      values: [0.75],
      total: 0.75,
      drill: null,
    });

    const remQuery = health.browse.queryOptions({
      ...durationPlan.input,
      overlapLabels: ["asleepREM"],
    });
    harness.queryClient.setQueryDefaults(remQuery.queryKey, {
      staleTime: Infinity,
      refetchOnMount: false,
    });
    harness.queryClient.setQueryData(
      remQuery.queryKey,
      harness.queryClient.getQueryData(healthOpts.queryKey),
    );
    rerender(
      <PlotEvidenceInspector
        selection={{
          series: remSeries,
          bucket: null,
          value: 0.75,
          range: sleepRange,
          requestFilters: { member: memberA },
        }}
        onClose={() => {}}
      >
        <div>Plot content</div>
      </PlotEvidenceInspector>,
    );

    expect(screen.getByText("REM Watch")).toBeInTheDocument();
    expect(screen.getByText("45 min")).toBeInTheDocument();
    expect(screen.queryByText("Boundary Watch")).not.toBeInTheDocument();
    expect(screen.queryByText("Awake Sensor")).not.toBeInTheDocument();
  });
});
