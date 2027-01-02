import type {
  PlotQueryOutput,
  PlotSeriesOut,
  PlotSeriesRequest,
} from "@cubby/schemas/plot";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { TEST_CHART_TOKENS } from "~/ui/data-ink/chart-tokens.fixtures";

import type { ExploreHighlight } from "./explore-state";
import {
  findCompatibleBucketIndex,
  resolveLaneHighlight,
  resolvePlotHighlight,
} from "./plot-highlight";
import {
  buildPlotLaneOptions,
  buildPlotMainOption,
  isBarSeriesForPlot,
  resolveSeriesStyles,
} from "./plot-options";
import {
  bucket,
  data as makePlotData,
  series as makeSeries,
} from "./plot-readout.fixtures";

function makeHighlight(
  overrides: Partial<ExploreHighlight> & { series: PlotSeriesOut },
): ExploreHighlight {
  return {
    sourcePanelId: "p1",
    label: overrides.series.breakdownLabel ?? overrides.series.label,
    value: overrides.series.total,
    dateBasis: "expense",
    ...overrides,
  };
}

describe("findCompatibleBucketIndex", () => {
  it("matches identical key and date span and rejects day-vs-week key collisions", () => {
    const weekBuckets = [
      bucket("2030-01-07", "2030-01-07", "2030-01-13"),
      bucket("2030-01-14", "2030-01-14", "2030-01-20"),
    ];
    const mondayDay = bucket("2030-01-07", "2030-01-07", "2030-01-07");
    const mondayWeek = bucket("2030-01-07", "2030-01-07", "2030-01-13");
    const janMonth = bucket("2030-01", "2030-01-01", "2030-01-31");

    expect(findCompatibleBucketIndex(weekBuckets, mondayDay)).toBeNull();
    expect(findCompatibleBucketIndex(weekBuckets, janMonth)).toBeNull();
    expect(findCompatibleBucketIndex(weekBuckets, mondayWeek)).toBe(0);
  });
});

describe("resolvePlotHighlight", () => {
  it("returns empty resolution when highlight is null", () => {
    const s1 = makeSeries({ id: "food", label: "Food" });
    const res = resolvePlotHighlight({
      highlight: null,
      data: makePlotData([s1]),
      plotted: [s1],
      layout: "breakdown",
      breakdownMode: "amount",
    });
    expect(res.hasMatch).toBe(false);
    expect(res.targets).toEqual([]);
    expect(res.summary).toBeNull();
  });

  it("matches exact dimension path and compatible bucket on grouped bar charts", () => {
    const foodA = makeSeries({
      id: "net:food",
      label: "Food",
      breakdownKey: "CAT-FOOD",
      breakdownLabel: "Food",
      path: [{ dimension: "spendingCategory", key: "CAT-FOOD", label: "Food" }],
      values: [10000, 25000, 5000],
      total: 40000,
    });
    const foodB = makeSeries({
      id: "gross:food",
      metric: "expense.spending_gross",
      label: "Food",
      breakdownKey: "CAT-FOOD",
      breakdownLabel: "Food",
      path: [{ dimension: "spendingCategory", key: "CAT-FOOD", label: "Food" }],
      values: [12000, 26000, 5000],
      total: 43000,
    });
    const rentB = makeSeries({
      id: "gross:rent",
      metric: "expense.spending_gross",
      label: "Rent",
      breakdownKey: "CAT-RENT",
      breakdownLabel: "Rent",
      path: [{ dimension: "spendingCategory", key: "CAT-RENT", label: "Rent" }],
      values: [80000, 80000, 80000],
      total: 240000,
    });
    const targetData = makePlotData([foodB, rentB]);

    const res = resolvePlotHighlight({
      highlight: makeHighlight({
        series: foodA,
        dimension: "spendingCategory",
        key: "CAT-FOOD",
        label: "Food",
        bucket: targetData.buckets[1],
        bucketIndex: 1,
        dateBasis: "expense",
      }),
      data: targetData,
      plotted: [foodB, rentB],
      layout: "breakdown",
      breakdownMode: "amount",
    });

    expect(res.hasMatch).toBe(true);
    expect([...res.matchedSeriesIds]).toEqual(["gross:food"]);
    expect(res.matchedBucketIndex).toBe(1);
    expect(res.targets).toEqual([{ seriesId: "gross:food", dataIndex: 1 }]);
    expect(res.summary).toContain("Food");
    expect(res.summary).toContain("2030-02");
  });

  it("matches multi-dimensional paths, coarser/finer paths, and vendor/vendorId aliases", () => {
    const sourceSeries = makeSeries({
      id: "src:ups",
      metric: "shipment.count",
      label: "Carrier A",
      unit: "count",
      breakdownKey: "CAR-A",
      breakdownLabel: "Carrier A",
      path: [
        { dimension: "carrier", key: "CAR-A", label: "Carrier A" },
        { dimension: "vendor", key: "VND-1", label: "Merchant One" },
      ],
    });
    const targetMatch = makeSeries({
      id: "tgt:a-m1",
      metric: "shipment.count",
      label: "Merchant One · Carrier A",
      unit: "count",
      path: [
        { dimension: "vendorId", key: "VND-1", label: "Merchant One" },
        { dimension: "carrier", key: "CAR-A", label: "Carrier A" },
      ],
    });
    const targetConflict = makeSeries({
      id: "tgt:a-m2",
      metric: "shipment.count",
      label: "Merchant Two · Carrier A",
      unit: "count",
      path: [
        { dimension: "vendorId", key: "VND-2", label: "Merchant Two" },
        { dimension: "carrier", key: "CAR-A", label: "Carrier A" },
      ],
    });
    const targetData = makePlotData([targetMatch, targetConflict]);

    const res = resolvePlotHighlight({
      highlight: makeHighlight({
        series: sourceSeries,
        dimension: "vendor",
        key: "VND-1",
        label: "Merchant One",
        dateBasis: "shipment_activity",
      }),
      data: targetData,
      plotted: [targetMatch, targetConflict],
      layout: "breakdown",
      breakdownMode: "amount",
    });

    expect(res.hasMatch).toBe(true);
    expect([...res.matchedSeriesIds]).toEqual(["tgt:a-m1"]);
    expect(res.targets).toEqual([{ seriesId: "tgt:a-m1" }]);

    // Finer 2D source -> coarser 1D target matches on the common dimension.
    const coarserMatch = makeSeries({
      id: "tgt:coarse-m1",
      metric: "shipment.count",
      label: "Merchant One",
      unit: "count",
      path: [{ dimension: "vendorId", key: "VND-1", label: "Merchant One" }],
    });
    const coarserConflict = makeSeries({
      id: "tgt:coarse-m2",
      metric: "shipment.count",
      label: "Merchant Two",
      unit: "count",
      path: [{ dimension: "vendorId", key: "VND-2", label: "Merchant Two" }],
    });
    const finerToCoarser = resolvePlotHighlight({
      highlight: makeHighlight({
        series: sourceSeries,
        dimension: "vendor",
        key: "VND-1",
        label: "Merchant One",
        dateBasis: "shipment_activity",
      }),
      data: makePlotData([coarserMatch, coarserConflict]),
      plotted: [coarserMatch, coarserConflict],
      layout: "breakdown",
      breakdownMode: "amount",
    });
    expect(finerToCoarser.hasMatch).toBe(true);
    expect([...finerToCoarser.matchedSeriesIds]).toEqual(["tgt:coarse-m1"]);

    // Coarser 1D source -> finer 2D targets matches every finer slice sharing the dimension.
    const coarserToFiner = resolvePlotHighlight({
      highlight: makeHighlight({
        series: coarserMatch,
        dimension: "vendorId",
        key: "VND-1",
        label: "Merchant One",
        dateBasis: "shipment_activity",
      }),
      data: targetData,
      plotted: [targetMatch, targetConflict],
      layout: "breakdown",
      breakdownMode: "amount",
    });
    expect(coarserToFiner.hasMatch).toBe(true);
    expect([...coarserToFiner.matchedSeriesIds]).toEqual(["tgt:a-m1"]);
  });

  it("checks date basis: matches carrier series across shipment_activity -> shipment_delivery without applying the activity date", () => {
    const countCarrierA = makeSeries({
      id: "cnt:a",
      metric: "shipment.count",
      label: "Carrier A",
      unit: "count",
      path: [{ dimension: "carrier", key: "CAR-A", label: "Carrier A" }],
    });
    const deliveryCarrierA = makeSeries({
      id: "del:a",
      metric: "shipment.order_to_delivery_p50_days",
      label: "Carrier A",
      unit: "days",
      aggregation: "p50",
      additive: false,
      path: [{ dimension: "carrier", key: "CAR-A", label: "Carrier A" }],
      values: [3.2, 4.1, 3.8],
      total: 3.7,
    });
    const deliveryCarrierB = makeSeries({
      id: "del:b",
      metric: "shipment.order_to_delivery_p50_days",
      label: "Carrier B",
      unit: "days",
      aggregation: "p50",
      additive: false,
      path: [{ dimension: "carrier", key: "CAR-B", label: "Carrier B" }],
      values: [5.0, 5.5, 5.1],
      total: 5.2,
    });
    const targetData = makePlotData([deliveryCarrierA, deliveryCarrierB]);

    const res = resolvePlotHighlight({
      highlight: makeHighlight({
        series: countCarrierA,
        dimension: "carrier",
        key: "CAR-A",
        label: "Carrier A",
        bucket: targetData.buckets[1],
        bucketIndex: 1,
        dateBasis: "shipment_activity",
      }),
      data: targetData,
      plotted: [deliveryCarrierA, deliveryCarrierB],
      layout: "overlay",
      breakdownMode: "amount",
      isBarSeries: isBarSeriesForPlot,
    });

    expect(res.hasMatch).toBe(true);
    expect([...res.matchedSeriesIds]).toEqual(["del:a"]);
    // Date basis differs: bucket must NOT match, so whole series (settled + partial tail) highlights.
    expect(res.matchedBucketIndex).toBeNull();
    expect(res.targets).toEqual([
      { seriesId: "del:a" },
      { seriesId: "del:a:partial" },
    ]);
  });

  it("avoids misleading bucket highlights across different date bases on ungrouped time charts", () => {
    const activitySeries = makeSeries({
      id: "ship:cnt",
      requestId: "s0",
      metric: "shipment.count",
      label: "Shipments",
      unit: "count",
      breakdownKey: null,
      breakdownLabel: null,
    });
    const deliverySeries = makeSeries({
      id: "ship:del",
      requestId: "t0",
      metric: "shipment.order_to_delivery_p50_days",
      label: "Order to delivery",
      unit: "days",
      aggregation: "p50",
      additive: false,
      breakdownKey: null,
      breakdownLabel: null,
    });
    const sameBasisGross = makeSeries({
      id: "exp:gross",
      requestId: "t1",
      metric: "expense.spending_gross",
      label: "Gross spend",
      unit: "currency_cents",
      breakdownKey: null,
      breakdownLabel: null,
    });
    const targetData = makePlotData([deliverySeries]);
    const sharedFilters = { vendor: "VND-1" as never };

    const res = resolvePlotHighlight({
      highlight: makeHighlight({
        sourcePanelId: "p1",
        sourceRequestId: "s0",
        sourceScope: {
          requestId: "s0",
          metric: "shipment.count",
          filters: sharedFilters,
        },
        series: activitySeries,
        bucket: targetData.buckets[1],
        bucketIndex: 1,
        dateBasis: "shipment_activity",
      }),
      data: targetData,
      plotted: [deliverySeries],
      layout: "overlay",
      breakdownMode: "amount",
      panelId: "p2",
      requests: [
        {
          seriesKey: "t0",
          metric: "shipment.order_to_delivery_p50_days",
          filters: sharedFilters,
        },
      ],
      isBarSeries: isBarSeriesForPlot,
    });

    expect(res.hasMatch).toBe(false);
    expect(res.targets).toEqual([]);

    // Positive control: equivalent cross-metric scope with matching date basis highlights the bucket.
    const sameBasisSource = makeSeries({
      id: "exp:net",
      requestId: "s1",
      metric: "expense.spending_net",
      label: "Net spend",
      unit: "currency_cents",
      breakdownKey: null,
      breakdownLabel: null,
    });
    const sameBasisData = makePlotData([sameBasisGross]);
    const positive = resolvePlotHighlight({
      highlight: makeHighlight({
        sourcePanelId: "p1",
        sourceRequestId: "s1",
        sourceScope: {
          requestId: "s1",
          metric: "expense.spending_net",
          filters: sharedFilters,
        },
        series: sameBasisSource,
        bucket: sameBasisData.buckets[1],
        bucketIndex: 1,
        dateBasis: "expense",
      }),
      data: sameBasisData,
      plotted: [sameBasisGross],
      layout: "overlay",
      breakdownMode: "amount",
      panelId: "p2",
      requests: [
        {
          seriesKey: "t1",
          metric: "expense.spending_gross",
          filters: sharedFilters,
        },
      ],
      isBarSeries: isBarSeriesForPlot,
    });
    expect(positive.hasMatch).toBe(true);
    expect(positive.matchedBucketIndex).toBe(1);
    expect(positive.targets).toEqual([{ seriesId: "exp:gross", dataIndex: 1 }]);
  });

  it("highlights compatible bucket on orthogonal dimensions with the same date basis", () => {
    const catSeries = makeSeries({
      id: "cat:food",
      metric: "expense.spending_net",
      label: "Food",
      path: [{ dimension: "spendingCategory", key: "CAT-FOOD", label: "Food" }],
    });
    const vendor1 = makeSeries({
      id: "vnd:1",
      metric: "expense.spending_net",
      label: "Vendor One",
      path: [{ dimension: "vendor", key: "VND-1", label: "Vendor One" }],
    });
    const vendor2 = makeSeries({
      id: "vnd:2",
      metric: "expense.spending_net",
      label: "Vendor Two",
      path: [{ dimension: "vendor", key: "VND-2", label: "Vendor Two" }],
    });
    const targetData = makePlotData([vendor1, vendor2]);

    const res = resolvePlotHighlight({
      highlight: makeHighlight({
        series: catSeries,
        dimension: "spendingCategory",
        key: "CAT-FOOD",
        label: "Food",
        bucket: targetData.buckets[0],
        bucketIndex: 0,
        dateBasis: "expense",
      }),
      data: targetData,
      plotted: [vendor1, vendor2],
      layout: "breakdown",
      breakdownMode: "amount",
    });

    expect(res.hasMatch).toBe(true);
    expect(res.matchedBucketIndex).toBe(0);
    expect(res.targets).toEqual([
      { seriesId: "vnd:1", dataIndex: 0 },
      { seriesId: "vnd:2", dataIndex: 0 },
    ]);
    expect(res.summary).toBe("Highlighted: 2030-01");
  });

  it("never treats Other membership as shared across different populations", () => {
    const otherPanelA = makeSeries({
      id: "r0:__other__",
      metric: "expense.spending_net",
      label: "Other (4)",
      role: "other",
      breakdownKey: "__other__",
      breakdownLabel: "Other (4)",
      path: [
        { dimension: "spendingCategory", key: "__other__", label: "Other (4)" },
      ],
      total: 5000,
    });
    const otherPanelB = makeSeries({
      id: "r0:__other__",
      metric: "expense.spending_net",
      label: "Other (7)",
      role: "other",
      breakdownKey: "__other__",
      breakdownLabel: "Other (7)",
      path: [
        { dimension: "spendingCategory", key: "__other__", label: "Other (7)" },
      ],
      total: 9000,
    });
    const foodPanelB = makeSeries({
      id: "r0:CAT-FOOD",
      metric: "expense.spending_net",
      label: "Food",
      path: [{ dimension: "spendingCategory", key: "CAT-FOOD", label: "Food" }],
    });
    const dataB = makePlotData([foodPanelB, otherPanelB]);

    // Different population: must NOT highlight Other in panel B.
    const crossPanel = resolvePlotHighlight({
      highlight: makeHighlight({
        series: otherPanelA,
        dimension: "spendingCategory",
        key: "__other__",
        label: "Other (4)",
        bucket: dataB.buckets[1],
        bucketIndex: 1,
        dateBasis: "expense",
      }),
      data: dataB,
      plotted: [foodPanelB, otherPanelB],
      layout: "breakdown",
      breakdownMode: "amount",
    });
    expect(crossPanel.hasMatch).toBe(false);
    expect(crossPanel.targets).toEqual([]);

    // Same population (exact same query series instance): highlights itself only.
    const samePanel = resolvePlotHighlight({
      highlight: makeHighlight({
        series: otherPanelA,
        dimension: "spendingCategory",
        key: "__other__",
        label: "Other (4)",
        bucket: dataB.buckets[1],
        bucketIndex: 1,
        dateBasis: "expense",
      }),
      data: makePlotData([otherPanelA]),
      plotted: [otherPanelA],
      layout: "breakdown",
      breakdownMode: "amount",
    });
    expect(samePanel.hasMatch).toBe(true);
    expect(samePanel.targets).toEqual([
      { seriesId: "r0:__other__", dataIndex: 1 },
    ]);
  });

  it("targets the exact donut slice index for positive series", () => {
    const sNeg = makeSeries({
      id: "refund",
      label: "Refund",
      breakdownKey: "refund",
      path: [
        { dimension: "spendingCategory", key: "CAT-REF", label: "Refund" },
      ],
      total: -500,
    });
    const s1 = makeSeries({
      id: "food",
      label: "Food",
      breakdownKey: "CAT-FOOD",
      path: [{ dimension: "spendingCategory", key: "CAT-FOOD", label: "Food" }],
      total: 2500,
    });
    const s2 = makeSeries({
      id: "travel",
      label: "Travel",
      breakdownKey: "CAT-TRV",
      path: [
        { dimension: "spendingCategory", key: "CAT-TRV", label: "Travel" },
      ],
      total: 4000,
    });
    const plotData = makePlotData([sNeg, s1, s2]);

    const res = resolvePlotHighlight({
      highlight: makeHighlight({
        series: s2,
        dimension: "spendingCategory",
        key: "CAT-TRV",
        label: "Travel",
        dateBasis: "expense",
      }),
      data: plotData,
      plotted: [sNeg, s1, s2],
      layout: "donut",
      breakdownMode: "amount",
    });

    // sNeg is excluded from donut slices, so s1 is index 0 and s2 is index 1.
    expect(res.hasMatch).toBe(true);
    expect(res.targets).toEqual([{ seriesIndex: 0, dataIndex: 1 }]);
  });

  it("resolves per-lane targets and partial line segments for PlotLanesView", () => {
    const laneA = makeSeries({
      id: "lane:a",
      metric: "shipment.order_to_delivery_p50_days",
      label: "Carrier A",
      unit: "days",
      aggregation: "p50",
      additive: false,
      path: [{ dimension: "carrier", key: "CAR-A", label: "Carrier A" }],
      values: [2.5, 3.0, 3.5],
      total: 3.0,
    });
    const laneB = makeSeries({
      id: "lane:b",
      metric: "shipment.order_to_delivery_p50_days",
      label: "Carrier B",
      unit: "days",
      aggregation: "p50",
      additive: false,
      path: [{ dimension: "carrier", key: "CAR-B", label: "Carrier B" }],
      values: [4.5, 5.0, 5.5],
      total: 5.0,
    });
    const laneData: PlotQueryOutput = makePlotData([laneA, laneB]);

    const res = resolvePlotHighlight({
      highlight: makeHighlight({
        series: laneA,
        dimension: "carrier",
        key: "CAR-A",
        label: "Carrier A",
        bucket: laneData.buckets[2], // partial bucket
        bucketIndex: 2,
        dateBasis: "shipment_delivery",
      }),
      data: laneData,
      plotted: [laneA, laneB],
      layout: "lanes",
      breakdownMode: "amount",
      isBarSeries: isBarSeriesForPlot,
    });

    const resolvedA = resolveLaneHighlight({
      resolution: res,
      series: laneA,
      data: laneData,
    });
    const resolvedB = resolveLaneHighlight({
      resolution: res,
      series: laneB,
      data: laneData,
    });

    expect(resolvedA.matched).toBe(true);
    expect(resolvedA.targets).toEqual([
      { seriesId: "lane:a:partial", dataIndex: 2 },
    ]);
    expect(resolvedA.summary).toContain("Carrier A");
    expect(resolvedB.matched).toBe(false);
    expect(resolvedB.targets).toEqual([]);
  });

  it("configures emphasis and blur in main and lane plot options", () => {
    const s1 = makeSeries({
      id: "s1",
      label: "A",
      values: [100, 200, 300],
      total: 600,
    });
    const s2 = makeSeries({
      id: "s2",
      label: "B",
      values: [50, 150, 100],
      total: 300,
    });
    const plotData = makePlotData([s1, s2]);
    const styles = resolveSeriesStyles([s1, s2], TEST_CHART_TOKENS);
    const seriesById = new Map([
      [s1.id, s1],
      [s2.id, s2],
    ]);

    const breakdownOpt = buildPlotMainOption({
      data: plotData,
      plotted: [s1, s2],
      layout: "breakdown",
      breakdownMode: "amount",
      tokens: TEST_CHART_TOKENS,
      styles,
      seriesById,
      trendline: "none",
      primaryUnit: "currency_cents",
      negativeKeys: new Set(),
      averageLine: null,
      compareTotal: null,
      netTotal: null,
    });
    const firstSeries = (
      breakdownOpt.series as Array<Record<string, unknown>>
    )[0]!;
    expect(firstSeries.emphasis).toMatchObject({ focus: "self" });
    expect(firstSeries.blur).toMatchObject({
      itemStyle: { opacity: expect.any(Number) },
    });

    const laneOpts = buildPlotLaneOptions({
      data: plotData,
      plotted: [s1, s2],
      tokens: TEST_CHART_TOKENS,
      styles,
      trendline: "none",
    });
    const laneFirstSeries = (
      laneOpts[0]!.series as Array<Record<string, unknown>>
    )[0]!;
    expect(laneFirstSeries.emphasis).toMatchObject({ focus: "self" });
    expect(laneFirstSeries.blur).toMatchObject({
      itemStyle: { opacity: expect.any(Number) },
    });
  });

  it("matches only the source reference for ungrouped requests in the same panel", () => {
    const reqA: PlotSeriesRequest = {
      seriesKey: "s0",
      metric: "expense.spending_net",
      filters: { vendor: "VND-1" as never },
    };
    const reqB: PlotSeriesRequest = {
      seriesKey: "s1",
      metric: "expense.spending_net",
      filters: { vendor: "VND-1" as never },
    };
    const seriesA = makeSeries({
      id: "s0:all",
      requestId: "s0",
      metric: "expense.spending_net",
      label: "Net spend (Vendor One)",
      breakdownKey: null,
      breakdownLabel: null,
      values: [1000, 2000, 3000],
      total: 6000,
    });
    const seriesB = makeSeries({
      id: "s1:all",
      requestId: "s1",
      metric: "expense.spending_net",
      label: "Net spend (Vendor One copy)",
      breakdownKey: null,
      breakdownLabel: null,
      values: [4000, 5000, 6000],
      total: 15000,
    });
    const panelData = makePlotData([seriesA, seriesB]);

    const res = resolvePlotHighlight({
      highlight: makeHighlight({
        sourcePanelId: "p1",
        sourceRequestId: "s0",
        sourceScope: {
          requestId: "s0",
          metric: "expense.spending_net",
          filters: { vendor: "VND-1" as never },
        },
        series: seriesA,
        bucket: panelData.buckets[1],
        bucketIndex: 1,
        dateBasis: "expense",
      }),
      data: panelData,
      plotted: [seriesA, seriesB],
      layout: "overlay",
      breakdownMode: "amount",
      panelId: "p1",
      requests: [reqA, reqB],
    });

    expect(res.hasMatch).toBe(true);
    expect([...res.matchedSeriesIds]).toEqual(["s0:all"]);
    expect(res.matchedBucketIndex).toBe(1);
    expect(res.targets).toEqual([{ seriesId: "s0:all", dataIndex: 1 }]);
  });

  it("fails closed cross-panel on ungrouped requests unless both sides prove equivalent scopes", () => {
    const sourceSeries = makeSeries({
      id: "s0:all",
      requestId: "s0",
      metric: "expense.spending_net",
      label: "Net spend",
      breakdownKey: null,
      breakdownLabel: null,
      values: [1000, 2000, 3000],
      total: 6000,
    });
    const targetSeries = makeSeries({
      id: "t0:all",
      requestId: "t0",
      metric: "expense.spending_net",
      label: "Net spend",
      breakdownKey: null,
      breakdownLabel: null,
      values: [1000, 2000, 3000],
      total: 6000,
    });
    const targetData = makePlotData([targetSeries]);
    const targetReqSameScope: PlotSeriesRequest = {
      seriesKey: "t0",
      metric: "expense.spending_net",
      filters: { vendorId: "VND-1" as never },
    };
    const targetReqDiffScope: PlotSeriesRequest = {
      seriesKey: "t0",
      metric: "expense.spending_net",
      filters: { vendor: "VND-2" as never },
    };

    // Unproven sourceScope fails closed even when target requests are supplied.
    const unprovenSource = resolvePlotHighlight({
      highlight: makeHighlight({
        sourcePanelId: "p1",
        series: sourceSeries,
        bucket: targetData.buckets[1],
        bucketIndex: 1,
        dateBasis: "expense",
      }),
      data: targetData,
      plotted: [targetSeries],
      layout: "overlay",
      breakdownMode: "amount",
      panelId: "p2",
      requests: [targetReqSameScope],
    });
    expect(unprovenSource.hasMatch).toBe(false);
    expect(unprovenSource.targets).toEqual([]);

    const resolveProven = (requests?: readonly PlotSeriesRequest[]) =>
      resolvePlotHighlight({
        highlight: makeHighlight({
          sourcePanelId: "p1",
          sourceRequestId: "s0",
          sourceScope: {
            requestId: "s0",
            metric: "expense.spending_net",
            filters: { vendor: "VND-1" as never },
          },
          series: sourceSeries,
          bucket: targetData.buckets[1],
          bucketIndex: 1,
          dateBasis: "expense",
        }),
        data: targetData,
        plotted: [targetSeries],
        layout: "overlay",
        breakdownMode: "amount",
        panelId: "p2",
        requests,
      });

    // Unproven target requests fail closed even when sourceScope is supplied.
    const unprovenTarget = resolveProven();
    expect(unprovenTarget.hasMatch).toBe(false);
    expect(unprovenTarget.targets).toEqual([]);

    // Different effective filters fail closed (no series or bucket match).
    const differentScope = resolveProven([targetReqDiffScope]);
    expect(differentScope.hasMatch).toBe(false);
    expect(differentScope.targets).toEqual([]);

    // Proven equivalent scopes (including vendor <-> vendorId alias) match cleanly.
    const equivalentScope = resolveProven([targetReqSameScope]);
    expect(equivalentScope.hasMatch).toBe(true);
    expect([...equivalentScope.matchedSeriesIds]).toEqual(["t0:all"]);
    expect(equivalentScope.targets).toEqual([
      { seriesId: "t0:all", dataIndex: 1 },
    ]);
  });
});

it("does not highlight a status for a different carrier", () => {
  const a = makeSeries({
    id: "a",
    requestId: "s0",
    metric: "shipment.count",
    breakdownKey: "delivered",
    path: [
      { dimension: "shipmentStatus", key: "delivered", label: "Delivered" },
    ],
  });
  const b = { ...a, id: "b", requestId: "s1" };
  const filters = { carrier: testShortcode("vendor", "first") };
  const result = resolvePlotHighlight({
    highlight: makeHighlight({
      series: a,
      sourceScope: { requestId: "s0", metric: "shipment.count", filters },
    }),
    data: makePlotData([a, b]),
    plotted: [a, b],
    layout: "breakdown",
    breakdownMode: "amount",
    requests: [
      { metric: "shipment.count", groupBy: "shipmentStatus", filters },
      {
        metric: "shipment.count",
        groupBy: "shipmentStatus",
        filters: { carrier: testShortcode("vendor", "second") },
      },
    ],
  });
  expect(
    result.matches.filter((m) => m.seriesMatched).map((m) => m.series.id),
  ).toEqual(["a"]);
});

it.each([true, false])(
  "checks carrier scope before bucket fallback (source grouped %s)",
  (sourceGrouped) => {
    const metric = "shipment.count";
    const grouped = makeSeries({
      id: "delivered",
      requestId: "s0",
      metric,
      breakdownKey: "delivered",
      path: [
        { dimension: "shipmentStatus", key: "delivered", label: "Delivered" },
      ],
    });
    const total = makeSeries({
      id: "total",
      requestId: "s0",
      metric,
      breakdownKey: null,
      breakdownLabel: null,
    });
    const [source, target] = sourceGrouped
      ? [grouped, total]
      : [total, grouped];
    const data = makePlotData([target]);
    const first = testShortcode("vendor", "first");
    const resolve = (carrier: typeof first) =>
      resolvePlotHighlight({
        highlight: makeHighlight({
          series: source,
          dateBasis: "shipment_activity",
          bucket: data.buckets[1],
          bucketIndex: 1,
          sourceScope: { metric, requestId: "s0", filters: { carrier: first } },
        }),
        panelId: "p2",
        data,
        plotted: [target],
        layout: "overlay",
        breakdownMode: "amount",
        requests: [
          {
            metric,
            groupBy: sourceGrouped ? undefined : "shipmentStatus",
            filters: { carrier },
          },
        ],
      });
    expect(resolve(first).matchedBucketIndex).toBe(1);
    expect(resolve(testShortcode("vendor", "second")).hasMatch).toBe(false);
  },
);
