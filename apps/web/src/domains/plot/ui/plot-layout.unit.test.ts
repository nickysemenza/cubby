import type { PlotDrillTarget, PlotSeriesOut } from "@cubby/schemas/plot";
import { describe, expect, it } from "vite-plus/test";

import { drillListFilters } from "./plot-format";
import {
  canUseShareLayout,
  formatSeriesSampleCount,
  hasSignedValues,
  resolveBreakdownTotals,
  resolveCardTotal,
  resolveEffectiveLayout,
  shareLayoutUnavailableReason,
  splitRollupSeries,
} from "./plot-layout";

function series(overrides: Partial<PlotSeriesOut>): PlotSeriesOut {
  return {
    id: "s",
    requestId: "r0",
    metric: "shipment.count",
    label: "Series",
    unit: "count",
    missingPolicy: "zero",
    aggregation: "count",
    role: "named",
    rank: 0,
    additive: true,
    countNoun: ["shipment", "shipments"],
    semanticTone: null,
    breakdownKey: "carrier-a",
    breakdownLabel: "Carrier A",
    emoji: null,
    values: [1, 2],
    compareValues: null,
    total: 3,
    compareTotal: null,
    count: 3,
    drill: null,
    meta: undefined,
    ...overrides,
  };
}

describe("plot layout resolution", () => {
  it("keeps rollups out of the drawn breakdown", () => {
    const named = series({ id: "a" });
    const rollup = series({ id: "t", role: "rollup", breakdownKey: null });
    const { plotted, rollups } = splitRollupSeries([
      named,
      series({
        id: "subtotal",
        role: "rollup",
        path: [{ dimension: "vendor", key: "vendor", label: "Example" }],
      }),
      rollup,
    ]);
    expect(plotted).toEqual([named]);
    expect(rollups).toEqual([rollup]);
  });

  it("allows donut and share only for additive siblings of one request", () => {
    const a = series({ id: "a" });
    const b = series({ id: "b", rank: 1 });
    expect(canUseShareLayout([a, b])).toBe(true);
    expect(resolveEffectiveLayout("donut", [a, b])).toBe("donut");

    const p50a = series({ id: "a", unit: "hours", additive: false });
    const p50b = series({ id: "b", unit: "hours", additive: false });
    expect(canUseShareLayout([p50a, p50b])).toBe(false);
    expect(resolveEffectiveLayout("donut", [p50a, p50b])).toBe("overlay");
    expect(resolveEffectiveLayout("breakdown", [p50a, p50b])).toBe("overlay");
  });

  it("routes unlike units to lanes instead of dual-axis overlays while keeping normalized and scatter", () => {
    const money = series({
      id: "a",
      unit: "currency_cents",
      requestId: "r0",
      breakdownKey: null,
    });
    const meals = series({
      id: "b",
      unit: "count",
      requestId: "r1",
      breakdownKey: null,
    });
    expect(resolveEffectiveLayout("auto", [money, meals])).toBe("lanes");
    expect(resolveEffectiveLayout("overlay", [money, meals])).toBe("lanes");
    expect(resolveEffectiveLayout("breakdown", [money, meals])).toBe("lanes");
    expect(resolveEffectiveLayout("normalized", [money, meals])).toBe(
      "normalized",
    );
    expect(resolveEffectiveLayout("scatter", [money, meals])).toBe("scatter");
  });

  it("disables shares and donut for signed populations with negative values or totals", () => {
    const spend = series({
      id: "spend",
      unit: "currency_cents",
      values: [5000, 3000],
      total: 8000,
    });
    const refund = series({
      id: "refund",
      unit: "currency_cents",
      breakdownKey: "refunds",
      values: [-1200, 0],
      total: -1200,
      rank: 1,
    });
    expect(hasSignedValues([spend, refund])).toBe(true);
    expect(canUseShareLayout([spend, refund])).toBe(false);
    expect(shareLayoutUnavailableReason([spend, refund])).toContain(
      "nonnegative",
    );
    expect(resolveEffectiveLayout("donut", [spend, refund])).toBe("breakdown");

    // Negated keys (e.g. sleep Awake) also disable shares when passed.
    const deep = series({
      id: "deep",
      unit: "hours",
      breakdownKey: "asleepDeep",
      values: [1.5, 1.2],
      total: 2.7,
    });
    const awake = series({
      id: "awake",
      unit: "hours",
      breakdownKey: "awake",
      values: [0.5, 0.4],
      total: 0.9,
      rank: 1,
    });
    const negativeKeys = new Set(["awake"]);
    expect(canUseShareLayout([deep, awake], negativeKeys)).toBe(false);
    expect(shareLayoutUnavailableReason([deep, awake], negativeKeys)).toContain(
      "below zero",
    );
    expect(resolveEffectiveLayout("donut", [deep, awake], negativeKeys)).toBe(
      "breakdown",
    );
  });

  it("names samples with the series' own noun", () => {
    const sleep = series({ countNoun: ["night", "nights"] });
    expect(formatSeriesSampleCount(sleep, 1)).toBe("1 night");
    expect(formatSeriesSampleCount(sleep, 12)).toBe("12 nights");
  });

  it("excludes negativeKeys (such as sleep Awake) from compareTotal and card total", () => {
    const deep = series({
      id: "r0:asleepDeep",
      metric: "health.sleep_stages",
      unit: "hours",
      aggregation: "avg",
      additive: true,
      breakdownKey: "asleepDeep",
      values: [1.5, 1.2],
      compareValues: [1.4, 1.3],
      total: 1.35,
      compareTotal: 1.35,
    });
    const core = series({
      id: "r0:asleepCore",
      metric: "health.sleep_stages",
      unit: "hours",
      aggregation: "avg",
      additive: true,
      breakdownKey: "asleepCore",
      values: [4.5, 4.8],
      compareValues: [4.2, 4.6],
      total: 4.65,
      compareTotal: 4.4,
    });
    const awake = series({
      id: "r0:awake",
      metric: "health.sleep_stages",
      unit: "hours",
      aggregation: "avg",
      additive: true,
      breakdownKey: "awake",
      values: [0.8, 0.9],
      compareValues: [0.7, 0.6],
      total: 0.85,
      compareTotal: 0.65,
    });
    const negativeKeys = new Set(["awake"]);
    const totals = resolveBreakdownTotals({
      data: {
        dateFrom: "2030-01-01",
        dateTo: "2030-01-02",
        granularity: "day",
        compare: "previous_period",
        compareRange: null,
        buckets: [
          {
            key: "2030-01-01",
            label: "Jan 1",
            start: "2030-01-01",
            end: "2030-01-01",
            isPartial: false,
          },
          {
            key: "2030-01-02",
            label: "Jan 2",
            start: "2030-01-02",
            end: "2030-01-02",
            isPartial: false,
          },
        ],
        series: [deep, core, awake],
        warnings: [],
      },
      plotted: [deep, core, awake],
      rollup: null,
      layout: "breakdown",
      breakdownMode: "amount",
      hideRemainder: false,
      showNetLine: false,
      negativeKeys,
    });
    expect(totals.compareTotal?.[0]).toBeCloseTo(5.6, 6);
    expect(totals.compareTotal?.[1]).toBeCloseTo(5.9, 6);
    expect(
      resolveCardTotal(null, [deep, core, awake], true, negativeKeys),
    ).toBeCloseTo(6, 6);
  });
});

describe("drill list filters", () => {
  const drill: PlotDrillTarget = {
    entity: "shipment",
    filters: [
      { id: "carrierId", value: "carrier-a" },
      { id: "deliveredAt", value: "2026-01-01..2026-12-31" },
      { id: "archived", value: false },
    ],
    supportsPivot: true,
    pivotGroupBy: "carrier",
    dateFilterId: "deliveredAt",
  };

  it("narrows the date filter to a clicked bucket", () => {
    expect(
      drillListFilters(drill, { start: "2026-03-01", end: "2026-03-31" }),
    ).toEqual([
      { id: "carrierId", value: "carrier-a" },
      { id: "archived", value: "false" },
      { id: "deliveredAt", value: "2026-03-01..2026-03-31" },
    ]);
  });

  it("keeps the target's own filters when no bucket is selected", () => {
    expect(drillListFilters(drill)).toEqual([
      { id: "carrierId", value: "carrier-a" },
      { id: "deliveredAt", value: "2026-01-01..2026-12-31" },
      { id: "archived", value: "false" },
    ]);
  });
});
