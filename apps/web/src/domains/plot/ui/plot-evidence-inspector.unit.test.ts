import type {
  PlotBucket,
  PlotSeriesOut,
  PlotSeriesRequest,
} from "@cubby/schemas/plot";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { aggregateSleepByWakeDate } from "../server/sleep-aggregation";
import {
  canInspectPlotSeries,
  clipSleepEvidenceSamples,
  collectExpenseOtherExcludedKeys,
  computeEvidencePageSummary,
  describeActiveScopeChips,
  describeEvidenceTimeBasis,
  findRequestFiltersForSeries,
  formatShipmentExclusionReason,
  inferExpenseRowsFilters,
  isRightAlignedEvidenceField,
  resolvePlotEvidencePlan,
  selectEvidenceColumns,
  SLEEP_EVIDENCE_FETCH_LIMIT,
  stepEvidenceRowIndex,
  type EvidenceFieldCandidate,
} from "./plot-evidence-inspector-model";

const CAT_A = testShortcode("spendingCategory", "CAT-2222");
const CAT_B = testShortcode("spendingCategory", "CAT-2223");
const CAT_PARENT = testShortcode("spendingCategory", "CAT-2229");
const VND_A = testShortcode("vendor", "VND-2222");
const VND_B = testShortcode("vendor", "VND-2223");
const PRJ_A = testShortcode("project", "PRJ-2222");

function field(
  overrides: Partial<EvidenceFieldCandidate> & { key: string; label: string },
): EvidenceFieldCandidate {
  return {
    kind: "text",
    reference: null,
    display: { list: true },
    ...overrides,
  };
}

function makeSeries(overrides: Partial<PlotSeriesOut>): PlotSeriesOut {
  return {
    id: "s0",
    requestId: "s0",
    metric: "expense.spending_net",
    label: "Net spend",
    unit: "currency_cents",
    missingPolicy: "zero",
    aggregation: "sum",
    role: "named",
    rank: 0,
    additive: true,
    countNoun: ["expense", "expenses"],
    semanticTone: null,
    breakdownKey: null,
    breakdownLabel: null,
    emoji: null,
    values: [1000, 2000],
    compareValues: null,
    total: 3000,
    compareTotal: null,
    count: 2,
    drill: {
      entity: "expense",
      filters: [{ id: "future", value: false }],
      supportsPivot: true,
      dateFilterId: "date",
    },
    ...overrides,
  };
}

const MARCH_BUCKET: PlotBucket = {
  key: "2030-03",
  label: "Mar 2030",
  start: "2030-03-01",
  end: "2030-03-31",
  isPartial: false,
};

describe("plot-evidence-inspector-model", () => {
  it("selects up to maxColumns high-signal typed fields and skips identity/prose/hidden", () => {
    const fields: EvidenceFieldCandidate[] = [
      field({ key: "id", label: "ID", kind: "identifier" }),
      field({ key: "name", label: "Name", kind: "text" }),
      field({
        key: "notes",
        label: "Notes",
        kind: "text",
        display: { list: true, multiline: true },
      }),
      field({
        key: "rawJson",
        label: "Payload",
        kind: "json",
      }),
      field({
        key: "hiddenField",
        label: "Hidden",
        kind: "date",
        display: { list: true, listHidden: true },
      }),
      field({ key: "status", label: "Status", kind: "enum" }),
      field({
        key: "vendorId",
        label: "Merchant",
        kind: "text",
        reference: { entity: "vendor" },
      }),
      field({ key: "amountCents", label: "Amount", kind: "number" }),
      field({ key: "date", label: "Date", kind: "date" }),
      field({ key: "extraFlag", label: "Flag", kind: "boolean" }),
    ];

    const selected = selectEvidenceColumns(fields, { maxColumns: 4 });
    expect(selected.map((f) => f.key)).toEqual([
      "date",
      "amountCents",
      "vendorId",
      "status",
    ]);
  });

  it("honors explicit listOrder before type priority", () => {
    const fields: EvidenceFieldCandidate[] = [
      field({
        key: "date",
        label: "Date",
        kind: "date",
        display: { list: true, listOrder: 2 },
      }),
      field({
        key: "carrier",
        label: "Carrier",
        kind: "enum",
        display: { list: true, listOrder: 1 },
      }),
    ];

    const selected = selectEvidenceColumns(fields, { maxColumns: 2 });
    expect(selected.map((f) => f.key)).toEqual(["carrier", "date"]);
  });

  it("aligns numeric and currency fields right", () => {
    expect(
      isRightAlignedEvidenceField({ kind: "number", display: { list: true } }),
    ).toBe(true);
    expect(
      isRightAlignedEvidenceField({
        kind: "text",
        display: { list: true, format: "currency" },
      }),
    ).toBe(true);
    expect(
      isRightAlignedEvidenceField({ kind: "date", display: { list: true } }),
    ).toBe(false);
  });

  it("computes pagination bounds for known and unknown totals", () => {
    expect(
      computeEvidencePageSummary({
        pageIndex: 0,
        pageSize: 20,
        itemCount: 20,
        totalCount: 55,
      }),
    ).toEqual({
      pageIndex: 0,
      pageCount: 3,
      start: 1,
      end: 20,
      hasPrev: false,
      hasNext: true,
    });

    expect(
      computeEvidencePageSummary({
        pageIndex: 2,
        pageSize: 20,
        itemCount: 15,
        totalCount: 55,
      }),
    ).toEqual({
      pageIndex: 2,
      pageCount: 3,
      start: 41,
      end: 55,
      hasPrev: true,
      hasNext: false,
    });

    expect(
      computeEvidencePageSummary({
        pageIndex: 0,
        pageSize: 20,
        itemCount: 0,
        totalCount: 0,
      }),
    ).toEqual({
      pageIndex: 0,
      pageCount: 1,
      start: 0,
      end: 0,
      hasPrev: false,
      hasNext: false,
    });
  });

  it("steps keyboard active row index safely within bounds", () => {
    expect(stepEvidenceRowIndex(null, 1, 5)).toBe(0);
    expect(stepEvidenceRowIndex(null, -1, 5)).toBe(4);
    expect(stepEvidenceRowIndex(0, -1, 5)).toBe(0);
    expect(stepEvidenceRowIndex(4, 1, 5)).toBe(4);
    expect(stepEvidenceRowIndex(2, 1, 5)).toBe(3);
    expect(stepEvidenceRowIndex(0, 1, 0)).toBeNull();
  });

  it("plans expense bucket drills with server bucketKey and granularity", () => {
    const s = makeSeries({
      metric: "expense.spending_credits",
      path: [{ dimension: "spendingCategory", key: CAT_A, label: "Groceries" }],
    });
    const plan = resolvePlotEvidencePlan({
      series: s,
      bucket: MARCH_BUCKET,
      range: { start: "2030-03-01", end: "2030-03-31" },
      windowRange: { start: "2030-01-01", end: "2030-06-30" },
      granularity: "month",
    });

    expect(plan.kind).toBe("expense_rows");
    if (plan.kind !== "expense_rows") return;
    expect(plan.isCumulative).toBe(false);
    expect(plan.cumulativeThrough).toBeNull();
    expect(plan.input).toEqual({
      metric: "expense.spending_credits",
      dateFrom: "2030-01-01",
      dateTo: "2030-06-30",
      bucketKey: "2030-03",
      granularity: "month",
      path: [{ dimension: "spendingCategory", key: CAT_A }],
    });
    expect(plan.timeBasis.label).toBe("Expense date");
  });

  it("plans cumulative spending drills from window start through clicked bucket end", () => {
    const s = makeSeries({ metric: "expense.spending_cumulative" });
    const plan = resolvePlotEvidencePlan({
      series: s,
      bucket: MARCH_BUCKET,
      range: { start: "2030-03-01", end: "2030-03-31" },
      windowRange: { start: "2030-01-01", end: "2030-06-30" },
      granularity: "month",
    });

    expect(plan.kind).toBe("expense_rows");
    if (plan.kind !== "expense_rows") return;
    expect(plan.isCumulative).toBe(true);
    expect(plan.cumulativeThrough).toBe("2030-03-31");
    expect(plan.effectiveRange).toEqual({
      start: "2030-01-01",
      end: "2030-03-31",
    });
    expect(plan.input.dateFrom).toBe("2030-01-01");
    expect(plan.input.dateTo).toBe("2030-03-31");
    expect(plan.input.bucketKey).toBeUndefined();
    expect(plan.input.granularity).toBeUndefined();
    expect(plan.timeBasis.label).toBe("Expense date (cumulative)");
  });

  it("proves reproducible Other excludedKeys for multi-dimensional expense pivots and omits generic list", () => {
    const siblings: PlotSeriesOut[] = [
      makeSeries({
        id: "s0:catA/vndA",
        path: [
          { dimension: "spendingCategory", key: CAT_A, label: "Groceries" },
          { dimension: "vendor", key: VND_A, label: "Harbor Market" },
        ],
      }),
      makeSeries({
        id: "s0:catA/__unattributed_vendor__",
        role: "unresolved",
        path: [
          { dimension: "spendingCategory", key: CAT_A, label: "Groceries" },
          {
            dimension: "vendor",
            key: "__unattributed_vendor__",
            label: "No vendor",
          },
        ],
      }),
      makeSeries({
        id: "s0:catB/vndB",
        path: [
          { dimension: "spendingCategory", key: CAT_B, label: "Travel" },
          { dimension: "vendor", key: VND_B, label: "Metro Transit" },
        ],
      }),
      makeSeries({
        id: "s0:catA/__other__",
        role: "other",
        drill: null,
        path: [
          { dimension: "spendingCategory", key: CAT_A, label: "Groceries" },
          { dimension: "vendor", key: "__other__", label: "Other (4)" },
        ],
      }),
    ];

    const otherSeries = siblings[3]!;
    const excluded = collectExpenseOtherExcludedKeys(
      siblings,
      "s0",
      [{ dimension: "spendingCategory", key: CAT_A }],
      "vendor",
    );
    expect(excluded).toEqual(["__unattributed_vendor__", VND_A]);

    const plan = resolvePlotEvidencePlan({
      series: otherSeries,
      bucket: null,
      range: { start: "2030-01-01", end: "2030-03-31" },
      siblingSeries: siblings,
    });
    expect(plan.kind).toBe("expense_rows");
    if (plan.kind !== "expense_rows") return;
    expect(plan.drill).toBeNull();
    expect(plan.otherExcludedCount).toBe(2);
    expect(plan.listUnavailableReason).toContain("excludes 2");
    expect(plan.input.path).toEqual([
      { dimension: "spendingCategory", key: CAT_A },
      {
        dimension: "vendor",
        key: "__other__",
        excludedKeys: ["__unattributed_vendor__", VND_A],
      },
    ]);

    const chips = describeActiveScopeChips(otherSeries, plan);
    expect(chips.map((c) => `${c.label}:${c.value}`)).toEqual([
      "Category:Groceries",
      "Vendor:Other (excludes 2 groups)",
    ]);
  });

  it("refuses to issue an unprovable expense Other drill when siblings are absent", () => {
    const otherSeries = makeSeries({
      id: "s0:__other__",
      role: "other",
      drill: null,
      path: [
        { dimension: "spendingCategory", key: "__other__", label: "Other" },
      ],
    });
    const plan = resolvePlotEvidencePlan({
      series: otherSeries,
      bucket: null,
      range: { start: "2030-01-01", end: "2030-03-31" },
    });
    expect(plan.kind).toBe("unavailable");
    if (plan.kind !== "unavailable") return;
    expect(plan.reason).toContain("sibling series");
  });

  it("resolves explicit request filters or falls back to rollup and direct-parent siblings", () => {
    const requests: PlotSeriesRequest[] = [
      {
        seriesKey: "cat",
        metric: "expense.spending_net",
        groupBy: "spendingCategory",
        filters: {
          spendingCategoryParent: CAT_PARENT,
          project: PRJ_A,
          includeFuture: true,
        },
      },
    ];
    expect(findRequestFiltersForSeries(requests, "cat")).toEqual({
      spendingCategoryParent: CAT_PARENT,
      project: PRJ_A,
      includeFuture: true,
    });

    const rollup = makeSeries({
      id: "cat:__rollup__",
      requestId: "cat",
      role: "rollup",
      drill: {
        entity: "expense",
        filters: [
          { id: "spendingCategoryId", value: [CAT_PARENT] },
          { id: "projectId", value: [PRJ_A] },
          { id: "future", value: false },
        ],
        supportsPivot: true,
        dateFilterId: "date",
      },
    });
    const direct = makeSeries({
      id: "cat:__direct__",
      requestId: "cat",
      path: [
        { dimension: "spendingCategory", key: "__direct__", label: "Direct" },
      ],
      drill: {
        entity: "expense",
        filters: [
          { id: "spendingCategoryId", value: [CAT_PARENT] },
          { id: "includeSubSpendingCategories", value: false },
        ],
        supportsPivot: true,
        dateFilterId: "date",
      },
    });
    const other = makeSeries({
      id: "cat:__other__",
      requestId: "cat",
      role: "other",
      drill: null,
      path: [
        { dimension: "spendingCategory", key: "__other__", label: "Other" },
      ],
    });

    expect(inferExpenseRowsFilters(other, [rollup, direct, other])).toEqual({
      spendingCategoryParent: CAT_PARENT,
      project: PRJ_A,
    });
  });

  it("plans shipment timing metrics for named, unknown, and reproducible Other carriers", () => {
    const namedA = makeSeries({
      id: "t0:vndA",
      requestId: "t0",
      metric: "shipment.order_to_delivery_p50_days",
      unit: "days",
      aggregation: "p50",
      role: "named",
      countNoun: ["shipment", "shipments"],
      breakdownKey: VND_A,
      breakdownLabel: "Northbound Express",
      path: [{ dimension: "carrier", key: VND_A, label: "Northbound Express" }],
      drill: null,
    });
    const unknown = makeSeries({
      ...namedA,
      id: "t0:__unknown_carrier__",
      role: "unresolved",
      breakdownKey: "__unknown_carrier__",
      breakdownLabel: "Unknown carrier",
      path: [
        {
          dimension: "carrier",
          key: "__unknown_carrier__",
          label: "Unknown carrier",
        },
      ],
    });
    const other = makeSeries({
      ...namedA,
      id: "t0:__other__",
      role: "other",
      breakdownKey: "__other__",
      breakdownLabel: "Other (3)",
      path: [{ dimension: "carrier", key: "__other__", label: "Other (3)" }],
    });

    const otherPlan = resolvePlotEvidencePlan({
      series: other,
      bucket: MARCH_BUCKET,
      range: { start: "2030-03-01", end: "2030-03-31" },
      siblingSeries: [namedA, unknown, other],
    });
    expect(otherPlan.kind).toBe("shipment_rows");
    if (otherPlan.kind !== "shipment_rows") return;
    expect(otherPlan.basis).toBe("order");
    expect(otherPlan.unit).toBe("days");
    expect(otherPlan.isOther).toBe(true);
    expect(otherPlan.excludedCarrierCount).toBe(1);
    expect(otherPlan.input).toEqual({
      dateFrom: "2030-03-01",
      dateTo: "2030-03-31",
      basis: "order",
      carrier: "__other__",
      excludeCarriers: [VND_A],
    });
    expect(otherPlan.listUnavailableReason).toContain("delivery date");

    // Without siblings, shipment Other cannot be proven and must not broaden.
    const unprovableOther = resolvePlotEvidencePlan({
      series: other,
      bucket: null,
      range: { start: "2030-03-01", end: "2030-03-31" },
    });
    expect(unprovableOther.kind).toBe("unavailable");

    // Verified carrier transit uses hours.
    const carrierTransit = makeSeries({
      ...namedA,
      metric: "shipment.transit_p90_hours",
      unit: "hours",
    });
    const carrierPlan = resolvePlotEvidencePlan({
      series: carrierTransit,
      bucket: null,
      range: { start: "2030-03-01", end: "2030-03-31" },
    });
    expect(carrierPlan.kind).toBe("shipment_rows");
    if (carrierPlan.kind !== "shipment_rows") return;
    expect(carrierPlan.basis).toBe("carrier");
    expect(carrierPlan.unit).toBe("hours");
  });

  it("keeps shipment.count on entity drill and gives actionable reasons when drill is null", () => {
    const countNamed = makeSeries({
      metric: "shipment.count",
      unit: "count",
      countNoun: ["shipment", "shipments"],
      drill: {
        entity: "shipment",
        filters: [{ id: "carrierId", value: [VND_A] }],
        supportsPivot: true,
        dateFilterId: "activityDate",
      },
    });
    const namedPlan = resolvePlotEvidencePlan({
      series: countNamed,
      bucket: null,
      range: { start: "2030-03-01", end: "2030-03-31" },
    });
    expect(namedPlan.kind).toBe("entity_drill");
    expect(namedPlan.timeBasis.label).toBe("Activity date");

    const countOther = makeSeries({
      ...countNamed,
      role: "other",
      drill: null,
    });
    const otherPlan = resolvePlotEvidencePlan({
      series: countOther,
      bucket: null,
      range: { start: "2030-03-01", end: "2030-03-31" },
    });
    expect(otherPlan.kind).toBe("unavailable");
    if (otherPlan.kind !== "unavailable") return;
    expect(otherPlan.reason).toContain("Other combines");

    const aiSeries = makeSeries({
      metric: "ai.charged_cost",
      unit: "usd",
      drill: null,
    });
    const aiPlan = resolvePlotEvidencePlan({
      series: aiSeries,
      bucket: null,
      range: { start: "2030-03-01", end: "2030-03-31" },
    });
    expect(aiPlan.kind).toBe("unavailable");
    if (aiPlan.kind !== "unavailable") return;
    expect(aiPlan.reason).toContain("model usage telemetry");
  });

  it("resolves health and coaching metrics to authorized source evidence plans", () => {
    const memberA = testShortcode("ledgerParty", "LPY-2222");
    const sleepSeries = makeSeries({
      metric: "health.sleep_duration",
      unit: "hours",
      countNoun: ["night", "nights"],
      drill: null,
    });
    expect(canInspectPlotSeries(sleepSeries)).toBe(true);
    const sleepPlan = resolvePlotEvidencePlan({
      series: sleepSeries,
      bucket: null,
      range: { start: "2030-03-15", end: "2030-03-15" },
      requestFilters: { member: memberA },
    });
    expect(sleepPlan.kind).toBe("health_readings");
    if (sleepPlan.kind !== "health_readings") return;
    expect(sleepPlan.input.type).toBe("HKCategoryTypeIdentifierSleepAnalysis");
    expect(sleepPlan.input.member).toBe(memberA);
    expect(sleepPlan.input.limit).toBe(SLEEP_EVIDENCE_FETCH_LIMIT);
    // Wake date 2030-03-15 spans 18:00 on 2030-03-14 through 18:00 on 2030-03-15 (24h).
    expect(sleepPlan.sleepWindow).not.toBeNull();
    expect(
      Date.parse(sleepPlan.sleepWindow!.end) -
        Date.parse(sleepPlan.sleepWindow!.start),
    ).toBe(24 * 60 * 60 * 1000);
    // Browse query pads left before 18:00 so boundary-crossing intervals are fetched,
    // while preserving the exact right bound.
    expect(Date.parse(sleepPlan.input.from)).toBeLessThan(
      Date.parse(sleepPlan.sleepWindow!.start),
    );
    expect(sleepPlan.input.before).toBe(sleepPlan.sleepWindow!.end);
    expect(sleepPlan.timeBasis.label).toContain("Wake date");
    expect(describeActiveScopeChips(sleepSeries, sleepPlan)).toContainEqual(
      expect.objectContaining({
        label: "Stages",
        value: "Asleep (excl. awake)",
      }),
    );

    const weightSeries = makeSeries({
      metric: "coaching.scale_weight",
      unit: "pounds",
      countNoun: ["weigh-in", "weigh-ins"],
      drill: null,
    });
    expect(canInspectPlotSeries(weightSeries)).toBe(true);
    const weightPlan = resolvePlotEvidencePlan({
      series: weightSeries,
      bucket: null,
      range: { start: "2030-03-15", end: "2030-03-15" },
      requestFilters: { member: memberA },
    });
    expect(weightPlan.kind).toBe("coaching_days");
    if (weightPlan.kind !== "coaching_days") return;
    expect(weightPlan.input).toEqual({
      memberId: memberA,
      asOfDate: "2030-03-15",
      rangeDays: 7,
    });
    expect(weightPlan.timeBasis.label).toContain("Coaching day");
  });

  it("formats shipment exclusion reasons and time bases clearly", () => {
    expect(formatShipmentExclusionReason("missing_purchase_link")).toBe(
      "Missing purchase link",
    );
    expect(formatShipmentExclusionReason("notification_only_delivery")).toBe(
      "Notification-only delivery",
    );
    expect(
      describeEvidenceTimeBasis("shipment.notice_to_delivery_p50_days").label,
    ).toBe("Delivery date (household calendar)");
  });

  it("clips boundary-crossing sleep intervals to match wake-date aggregation across ordinary and DST nights", () => {
    const memberA = testShortcode("ledgerParty", "LPY-2222");
    const sleepSeries = makeSeries({
      metric: "health.sleep_duration",
      unit: "hours",
      countNoun: ["night", "nights"],
      drill: null,
    });

    // Ordinary night: 2030-03-15 (PDT, UTC-7) -> [2030-03-15T01:00Z, 2030-03-16T01:00Z)
    const ordinaryPlan = resolvePlotEvidencePlan({
      series: sleepSeries,
      bucket: null,
      range: { start: "2030-03-15", end: "2030-03-15" },
      requestFilters: { member: memberA },
    });
    expect(ordinaryPlan.kind).toBe("health_readings");
    if (ordinaryPlan.kind !== "health_readings" || !ordinaryPlan.sleepWindow) {
      return;
    }

    const rawSamples = [
      // Straddles start 18:00 PDT boundary: 17:45 -> 18:15 (contributes 15 min)
      {
        uuid: "10000000-0000-4000-8000-000000000001",
        start: "2030-03-15T00:45:00.000Z",
        end: "2030-03-15T01:15:00.000Z",
        source: "Test Watch",
        label: "asleepCore",
        value: null,
        unit: null,
        parts: 0,
      },
      // Straddles end 18:00 PDT boundary: 17:45 -> 18:15 on wake date (contributes 15 min)
      {
        uuid: "10000000-0000-4000-8000-000000000002",
        start: "2030-03-16T00:45:00.000Z",
        end: "2030-03-16T01:15:00.000Z",
        source: "Test Watch",
        label: "asleepREM",
        value: null,
        unit: null,
        parts: 0,
      },
      // Ends exactly at 18:00 start boundary -> 0 overlap, excluded
      {
        uuid: "10000000-0000-4000-8000-000000000003",
        start: "2030-03-15T00:00:00.000Z",
        end: "2030-03-15T01:00:00.000Z",
        source: "Test Watch",
        label: "asleepCore",
        value: null,
        unit: null,
        parts: 0,
      },
      // Starts exactly at 18:00 end boundary -> 0 overlap, excluded
      {
        uuid: "10000000-0000-4000-8000-000000000004",
        start: "2030-03-16T01:00:00.000Z",
        end: "2030-03-16T02:00:00.000Z",
        source: "Test Watch",
        label: "asleepCore",
        value: null,
        unit: null,
        parts: 0,
      },
      // Awake & inBed inside window -> excluded from health.sleep_duration
      {
        uuid: "10000000-0000-4000-8000-000000000005",
        start: "2030-03-15T05:00:00.000Z",
        end: "2030-03-15T05:30:00.000Z",
        source: "Test Watch",
        label: "awake",
        value: null,
        unit: null,
        parts: 0,
      },
      {
        uuid: "10000000-0000-4000-8000-000000000006",
        start: "2030-03-15T04:00:00.000Z",
        end: "2030-03-15T06:00:00.000Z",
        source: "Test Phone",
        label: "inBed",
        value: null,
        unit: null,
        parts: 0,
      },
    ];

    const clipped = clipSleepEvidenceSamples(rawSamples, {
      window: ordinaryPlan.sleepWindow,
      metric: "health.sleep_duration",
      sleepStageKey: null,
    });
    expect(clipped).toHaveLength(2);
    expect(clipped[0]).toMatchObject({
      stage: "asleepCore",
      clippedStart: "2030-03-15T01:00:00.000Z",
      clippedEnd: "2030-03-15T01:15:00.000Z",
      clippedDurationMs: 15 * 60_000,
      rawDurationMs: 30 * 60_000,
      clippedAtStart: true,
      clippedAtEnd: false,
      isClipped: true,
    });
    expect(clipped[1]).toMatchObject({
      stage: "asleepREM",
      clippedStart: "2030-03-16T00:45:00.000Z",
      clippedEnd: "2030-03-16T01:00:00.000Z",
      clippedDurationMs: 15 * 60_000,
      rawDurationMs: 30 * 60_000,
      clippedAtStart: false,
      clippedAtEnd: true,
      isClipped: true,
    });

    // Parity with server aggregateSleepByWakeDate: 15m + 15m = 0.5h.
    const agg = aggregateSleepByWakeDate(
      rawSamples.map((s) => ({
        start: new Date(s.start),
        end: new Date(s.end),
        label: s.label,
      })),
      { dateFrom: "2030-03-15", dateTo: "2030-03-15" },
    ).get("2030-03-15");
    const clippedHours =
      clipped.reduce((sum, r) => sum + r.clippedDurationMs, 0) / 3_600_000;
    expect(agg?.totalAsleepHours).toBe(0.5);
    expect(clippedHours).toBe(agg?.totalAsleepHours);

    // Stage scoping: health.sleep_stages with breakdownKey = "asleepREM" or "awake"
    const remOnly = clipSleepEvidenceSamples(rawSamples, {
      window: ordinaryPlan.sleepWindow,
      metric: "health.sleep_stages",
      sleepStageKey: "asleepREM",
    });
    expect(remOnly.map((r) => r.sample.uuid)).toEqual([
      "10000000-0000-4000-8000-000000000002",
    ]);
    const awakeOnly = clipSleepEvidenceSamples(rawSamples, {
      window: ordinaryPlan.sleepWindow,
      metric: "health.sleep_stages",
      sleepStageKey: "awake",
    });
    expect(awakeOnly.map((r) => r.sample.uuid)).toEqual([
      "10000000-0000-4000-8000-000000000005",
    ]);

    // DST spring-forward night (2030-03-10): 23-hour wake window
    const springPlan = resolvePlotEvidencePlan({
      series: sleepSeries,
      bucket: null,
      range: { start: "2030-03-10", end: "2030-03-10" },
      requestFilters: { member: memberA },
    });
    expect(springPlan.kind).toBe("health_readings");
    if (springPlan.kind !== "health_readings" || !springPlan.sleepWindow) {
      return;
    }
    expect(
      Date.parse(springPlan.sleepWindow.end) -
        Date.parse(springPlan.sleepWindow.start),
    ).toBe(23 * 60 * 60 * 1000);
    // 2030-03-10 17:45 PDT -> 18:15 PDT straddles the shifted 18:00 PDT end bound
    const springClipped = clipSleepEvidenceSamples(
      [
        {
          uuid: "20000000-0000-4000-8000-000000000001",
          start: "2030-03-11T00:45:00.000Z",
          end: "2030-03-11T01:15:00.000Z",
          source: "Test Watch",
          label: "asleepDeep",
          value: null,
          unit: null,
          parts: 0,
        },
      ],
      {
        window: springPlan.sleepWindow,
        metric: "health.sleep_duration",
        sleepStageKey: null,
      },
    );
    expect(springClipped).toHaveLength(1);
    expect(springClipped[0]?.clippedDurationMs).toBe(15 * 60_000);
    expect(springClipped[0]?.clippedAtEnd).toBe(true);

    // DST fall-back night (2030-11-03): 25-hour wake window
    const fallPlan = resolvePlotEvidencePlan({
      series: sleepSeries,
      bucket: null,
      range: { start: "2030-11-03", end: "2030-11-03" },
      requestFilters: { member: memberA },
    });
    expect(fallPlan.kind).toBe("health_readings");
    if (fallPlan.kind !== "health_readings" || !fallPlan.sleepWindow) {
      return;
    }
    expect(
      Date.parse(fallPlan.sleepWindow.end) -
        Date.parse(fallPlan.sleepWindow.start),
    ).toBe(25 * 60 * 60 * 1000);
    // 2030-11-03 17:45 PST -> 18:15 PST straddles the shifted 18:00 PST end bound
    const fallClipped = clipSleepEvidenceSamples(
      [
        {
          uuid: "30000000-0000-4000-8000-000000000001",
          start: "2030-11-04T01:45:00.000Z",
          end: "2030-11-04T02:15:00.000Z",
          source: "Test Watch",
          label: "asleepCore",
          value: null,
          unit: null,
          parts: 0,
        },
      ],
      {
        window: fallPlan.sleepWindow,
        metric: "health.sleep_duration",
        sleepStageKey: null,
      },
    );
    expect(fallClipped).toHaveLength(1);
    expect(fallClipped[0]?.clippedDurationMs).toBe(15 * 60_000);
    expect(fallClipped[0]?.clippedAtEnd).toBe(true);
  });
});
