import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import type { PlotSeriesOut } from "@cubby/schemas/plot";
import { describe, expect, it } from "vite-plus/test";

import {
  FACET_OTHER_KEY,
  MAX_FACET_COLORS,
  MAX_FACET_PANES,
  assignFacetRole,
  extractFacetDimensions,
  resolveFacetPlan,
  resolveFacetRoles,
  swapFacetColorAndPanel,
} from "./plot-facets-model";
import { plotFacetStateSchema } from "./plot-facets-state";
import {
  data as makePlotData,
  series as makeSeries,
} from "./plot-readout.fixtures";

function shipmentLeaf(opts: {
  id: string;
  carrierKey: string;
  carrierLabel: string;
  statusKey: string;
  statusLabel: string;
  vendorKey?: string;
  vendorLabel?: string;
  values: (number | null)[];
  compareValues?: (number | null)[];
  total: number;
  role?: PlotSeriesOut["role"];
  metric?: PlotSeriesOut["metric"];
  unit?: PlotSeriesOut["unit"];
  aggregation?: PlotSeriesOut["aggregation"];
  additive?: boolean;
}): PlotSeriesOut {
  const path: NonNullable<PlotSeriesOut["path"]> = [
    { dimension: "carrier", key: opts.carrierKey, label: opts.carrierLabel },
    {
      dimension: "shipmentStatus",
      key: opts.statusKey,
      label: opts.statusLabel,
    },
  ];
  const drillFilters: NonNullable<PlotSeriesOut["drill"]>["filters"] = [
    { id: "carrierId", value: [opts.carrierKey] },
    { id: "status", value: [opts.statusKey] },
  ];
  if (opts.vendorKey !== undefined) {
    path.push({
      dimension: "vendor",
      key: opts.vendorKey,
      label: opts.vendorLabel ?? opts.vendorKey,
    });
    drillFilters.push({ id: "vendorId", value: [opts.vendorKey] });
  }
  return makeSeries({
    id: opts.id,
    requestId: "r0",
    metric: opts.metric ?? "shipment.count",
    label: path.map((p) => p.label).join(" › "),
    unit: opts.unit ?? "count",
    aggregation: opts.aggregation ?? "sum",
    additive: opts.additive ?? true,
    role: opts.role ?? "named",
    countNoun: ["shipment", "shipments"],
    breakdownKey: path.map((p) => p.key).join("|"),
    breakdownLabel: path.map((p) => p.label).join(" › "),
    values: opts.values,
    compareValues: opts.compareValues,
    total: opts.total,
    count: Math.round(Math.abs(opts.total)),
    path,
    drill: {
      entity: "shipment",
      filters: drillFilters,
      supportsPivot: true,
      dateFilterId: "activityDate",
    },
  });
}

describe("plotFacetStateSchema", () => {
  it("parses empty and valid 2D/3D facet states and rejects invalid inputs", () => {
    expect(plotFacetStateSchema.parse({})).toEqual({});
    expect(
      plotFacetStateSchema.parse({
        raw: false,
        color: "carrier",
        panel: "shipmentStatus",
        choice: "vendor",
        choiceKey: "VEN-A",
        display: "share",
      }),
    ).toEqual({
      raw: false,
      color: "carrier",
      panel: "shipmentStatus",
      choice: "vendor",
      choiceKey: "VEN-A",
      display: "share",
    });
    expect(plotFacetStateSchema.parse({ raw: true })).toEqual({ raw: true });

    expect(plotFacetStateSchema.safeParse({ color: "not_a_dim" }).success).toBe(
      false,
    );
    expect(plotFacetStateSchema.safeParse({ display: "donut" }).success).toBe(
      false,
    );
    expect(plotFacetStateSchema.safeParse({ choiceKey: "" }).success).toBe(
      false,
    );
    expect(
      plotFacetStateSchema.safeParse({ choiceKey: "x".repeat(161) }).success,
    ).toBe(false);
  });
});

describe("resolveFacetPlan eligibility and role management", () => {
  it("rejects 1D and multi-request responses", () => {
    const oneDim = makePlotData([
      makeSeries({
        id: "s1",
        path: [{ dimension: "carrier", key: "C1", label: "Carrier Alpha" }],
      }),
    ]);
    expect(extractFacetDimensions(oneDim)).toEqual([]);
    expect(resolveFacetPlan(oneDim).eligible).toBe(false);

    const multiReq = makePlotData([
      shipmentLeaf({
        id: "s1",
        carrierKey: "C1",
        carrierLabel: "Carrier Alpha",
        statusKey: "delivered",
        statusLabel: "Delivered",
        values: [2, 3, 1],
        total: 6,
      }),
      {
        ...shipmentLeaf({
          id: "s2",
          carrierKey: "C2",
          carrierLabel: "Carrier Beta",
          statusKey: "delivered",
          statusLabel: "Delivered",
          values: [1, 1, 1],
          total: 3,
        }),
        requestId: "r1",
      },
    ]);
    expect(resolveFacetPlan(multiReq).eligible).toBe(false);
  });

  it("swaps 2D and 3D roles cleanly and clears choiceKey when choice dimension changes", () => {
    const roles2d = resolveFacetRoles(["carrier", "shipmentStatus"]);
    expect(roles2d).toEqual({
      color: "carrier",
      panel: "shipmentStatus",
      choice: null,
    });
    expect(swapFacetColorAndPanel(roles2d, { display: "overlay" })).toEqual({
      raw: false,
      color: "shipmentStatus",
      panel: "carrier",
      display: "overlay",
    });

    const roles3d = resolveFacetRoles(["carrier", "shipmentStatus", "vendor"]);
    expect(roles3d).toEqual({
      color: "carrier",
      panel: "shipmentStatus",
      choice: "vendor",
    });
    // Assigning vendor to color swaps vendor with carrier and clears choiceKey
    const reassigned = assignFacetRole(roles3d, "color", "vendor", {
      choiceKey: "VEN-1",
      display: "volume",
    });
    expect(reassigned).toEqual({
      raw: false,
      color: "vendor",
      panel: "shipmentStatus",
      choice: "carrier",
      choiceKey: undefined,
      display: "volume",
    });
  });
});

describe("resolveFacetPlan data integrity, color keys, and display modes", () => {
  it("avoids double counting rollups, shares color keys across panes, and preserves drill + full path", () => {
    const leafA1 = shipmentLeaf({
      id: "c1|del",
      carrierKey: "C1",
      carrierLabel: "Carrier Alpha",
      statusKey: "delivered",
      statusLabel: "Delivered",
      values: [4, 5, 2],
      total: 11,
    });
    const leafB1 = shipmentLeaf({
      id: "c2|del",
      carrierKey: "C2",
      carrierLabel: "Carrier Beta",
      statusKey: "delivered",
      statusLabel: "Delivered",
      values: [2, 1, 1],
      total: 4,
    });
    const leafA2 = shipmentLeaf({
      id: "c1|trn",
      carrierKey: "C1",
      carrierLabel: "Carrier Alpha",
      statusKey: "in_transit",
      statusLabel: "In transit",
      values: [1, 2, 1],
      total: 4,
    });
    const leafB2 = shipmentLeaf({
      id: "c2|trn",
      carrierKey: "C2",
      carrierLabel: "Carrier Beta",
      statusKey: "in_transit",
      statusLabel: "In transit",
      values: [3, 2, 0],
      total: 5,
    });
    const grandRollup = makeSeries({
      id: "rollup:all",
      requestId: "r0",
      metric: "shipment.count",
      unit: "count",
      role: "rollup",
      path: undefined,
      values: [10, 10, 4],
      total: 24,
    });
    const prefixRollup = makeSeries({
      id: "rollup:c1",
      requestId: "r0",
      metric: "shipment.count",
      unit: "count",
      role: "rollup",
      path: [{ dimension: "carrier", key: "C1", label: "Carrier Alpha" }],
      values: [5, 7, 3],
      total: 15,
    });

    const data = makePlotData([
      leafA1,
      leafB1,
      leafA2,
      leafB2,
      prefixRollup,
      grandRollup,
    ]);

    // Default roles: color = carrier, panel = shipmentStatus
    const plan = resolveFacetPlan(data);
    expect(plan.eligible).toBe(true);
    if (!plan.eligible) return;

    expect(plan.panes).toHaveLength(2);
    // Rollups are never plotted as leaf series
    for (const pane of plan.panes) {
      expect(pane.series.every((s) => s.role !== "rollup")).toBe(true);
      // Prefix rollup was keyed by carrier, NOT shipmentStatus, so not attached here
      expect(pane.data.series.some((s) => s.role === "rollup")).toBe(false);
    }

    // Shared color keys & ranks across both panes
    const pane0 = plan.panes[0]!;
    const pane1 = plan.panes[1]!;
    expect(pane0.colorKeys).toEqual(["carrier:C1", "carrier:C2"]);
    expect(pane1.colorKeys).toEqual(["carrier:C1", "carrier:C2"]);
    expect(pane0.series.map((s) => s.rank)).toEqual([0, 1]);
    expect(pane1.series.map((s) => s.rank)).toEqual([0, 1]);

    // Full path and drill filters preserved verbatim
    expect(pane0.series[0]!.id).toBe("c1|del");
    expect(pane0.series[0]!.path).toEqual(leafA1.path);
    expect(pane0.series[0]!.drill).toEqual(leafA1.drill);
    expect(plan.originalSeriesById.get("c1|del")).toBe(leafA1);

    // Additive nonnegative count with 2+ colors offers all 4 modes, defaults to volume
    expect(plan.availableDisplayModes).toEqual([
      "volume",
      "share",
      "overlay",
      "separate",
    ]);
    expect(plan.displayMode).toBe("volume");
    expect(plan.canvasLayout).toBe("breakdown");
    expect(plan.canvasBreakdownMode).toBe("amount");

    // When swapped so panel = carrier, exact server prefix rollup attaches to Carrier Alpha pane
    const swapped = resolveFacetPlan(data, {
      color: "shipmentStatus",
      panel: "carrier",
    });
    expect(swapped.eligible).toBe(true);
    if (!swapped.eligible) return;
    const alphaPane = swapped.panes.find((p) => p.key === "C1")!;
    const attachedRollups = alphaPane.data.series.filter(
      (s) => s.role === "rollup",
    );
    expect(attachedRollups).toHaveLength(1);
    expect(attachedRollups[0]!.id).toBe("rollup:c1");
    expect(attachedRollups[0]!.path).toBeUndefined();
  });

  it("restricts display modes to meaningful options for non-additive and signed series", () => {
    const p50Data = makePlotData([
      shipmentLeaf({
        id: "p50:c1:del",
        carrierKey: "C1",
        carrierLabel: "Carrier Alpha",
        statusKey: "delivered",
        statusLabel: "Delivered",
        values: [3.2, 4.1, 2.8],
        total: 3.4,
        metric: "shipment.order_to_delivery_p50_days",
        unit: "days",
        aggregation: "p50",
        additive: false,
      }),
      shipmentLeaf({
        id: "p50:c2:del",
        carrierKey: "C2",
        carrierLabel: "Carrier Beta",
        statusKey: "delivered",
        statusLabel: "Delivered",
        values: [5.0, 4.5, 4.8],
        total: 4.8,
        metric: "shipment.order_to_delivery_p50_days",
        unit: "days",
        aggregation: "p50",
        additive: false,
      }),
    ]);
    const p50Plan = resolveFacetPlan(p50Data, { display: "share" });
    expect(p50Plan.eligible).toBe(true);
    if (!p50Plan.eligible) return;
    expect(p50Plan.availableDisplayModes).toEqual(["overlay", "separate"]);
    expect(p50Plan.displayMode).toBe("overlay");
    expect(p50Plan.canvasLayout).toBe("overlay");

    const signedData = makePlotData([
      shipmentLeaf({
        id: "exp:1",
        carrierKey: "C1",
        carrierLabel: "Cat A",
        statusKey: "v1",
        statusLabel: "Vendor 1",
        values: [500, -100, 200],
        total: 600,
        metric: "expense.spending_net",
        unit: "currency_cents",
        aggregation: "sum",
        additive: true,
      }),
      shipmentLeaf({
        id: "exp:2",
        carrierKey: "C2",
        carrierLabel: "Cat B",
        statusKey: "v1",
        statusLabel: "Vendor 1",
        values: [300, 150, 100],
        total: 550,
        metric: "expense.spending_net",
        unit: "currency_cents",
        aggregation: "sum",
        additive: true,
      }),
    ]);
    const signedPlan = resolveFacetPlan(signedData, { display: "share" });
    expect(signedPlan.eligible).toBe(true);
    if (!signedPlan.eligible) return;
    expect(signedPlan.availableDisplayModes).toEqual([
      "volume",
      "overlay",
      "separate",
    ]);
    expect(signedPlan.displayMode).toBe("volume");
  });

  it("slices 3D queries by explicit choice without inventing aggregates across the 3rd dimension", () => {
    const data3d = makePlotData([
      shipmentLeaf({
        id: "c1|del|v1",
        carrierKey: "C1",
        carrierLabel: "Carrier Alpha",
        statusKey: "delivered",
        statusLabel: "Delivered",
        vendorKey: "V1",
        vendorLabel: "Merchant One",
        values: [5, 4, 3],
        total: 12,
      }),
      shipmentLeaf({
        id: "c2|del|v1",
        carrierKey: "C2",
        carrierLabel: "Carrier Beta",
        statusKey: "delivered",
        statusLabel: "Delivered",
        vendorKey: "V1",
        vendorLabel: "Merchant One",
        values: [2, 2, 1],
        total: 5,
      }),
      shipmentLeaf({
        id: "c1|del|v2",
        carrierKey: "C1",
        carrierLabel: "Carrier Alpha",
        statusKey: "delivered",
        statusLabel: "Delivered",
        vendorKey: "V2",
        vendorLabel: "Merchant Two",
        values: [1, 1, 0],
        total: 2,
      }),
    ]);

    const defaultPlan = resolveFacetPlan(data3d);
    expect(defaultPlan.eligible).toBe(true);
    if (!defaultPlan.eligible) return;
    expect(defaultPlan.roles.choice).toBe("vendor");
    expect(defaultPlan.activeChoiceKey).toBe("V1");
    expect(defaultPlan.choiceOptions.map((o) => o.key)).toEqual(["V1", "V2"]);
    // Only V1 leaves appear (2 series); V2 is excluded, never summed into V1
    expect(defaultPlan.panes).toHaveLength(1);
    expect(defaultPlan.panes[0]!.series.map((s) => s.id)).toEqual([
      "c1|del|v1",
      "c2|del|v1",
    ]);

    const v2Plan = resolveFacetPlan(data3d, { choiceKey: "V2" });
    expect(v2Plan.eligible).toBe(true);
    if (!v2Plan.eligible) return;
    expect(v2Plan.activeChoiceKey).toBe("V2");
    expect(v2Plan.panes[0]!.series.map((s) => s.id)).toEqual(["c1|del|v2"]);
  });

  it("labels remainder and missing categories explicitly and never duplicates unsplit Other leaves", () => {
    const unsplitOther = makeSeries({
      id: "other:root",
      requestId: "r0",
      metric: "shipment.count",
      unit: "count",
      aggregation: "sum",
      additive: true,
      role: "other",
      breakdownKey: FACET_OTHER_KEY,
      breakdownLabel: "Other (4)",
      values: [1, 1, 1],
      total: 3,
      path: [
        { dimension: "carrier", key: FACET_OTHER_KEY, label: "Other (4)" },
      ],
    });
    const missingLeaf = shipmentLeaf({
      id: "none|del",
      carrierKey: FILTER_NONE,
      carrierLabel: "",
      statusKey: "delivered",
      statusLabel: "Delivered",
      values: [2, 0, 1],
      total: 3,
      role: "unresolved",
    });
    const namedLeaf = shipmentLeaf({
      id: "c1|del",
      carrierKey: "C1",
      carrierLabel: "Carrier Alpha",
      statusKey: "delivered",
      statusLabel: "Delivered",
      values: [4, 5, 2],
      total: 11,
    });

    const data = makePlotData([namedLeaf, missingLeaf, unsplitOther]);
    const plan = resolveFacetPlan(data);
    expect(plan.eligible).toBe(true);
    if (!plan.eligible) return;

    // Missing carrier normalized to explicit label + unresolved role
    const missingColor = plan.colors.find((c) => c.key === FILTER_NONE)!;
    expect(missingColor.kind).toBe("missing");
    expect(missingColor.label).toBe("No carrier");
    expect(missingColor.role).toBe("unresolved");

    // Unsplit Other leaf placed in its own dedicated remainder pane, NOT duplicated
    const totalSeriesAcrossPanes = plan.panes.reduce(
      (sum, p) => sum + p.series.length,
      0,
    );
    expect(totalSeriesAcrossPanes).toBe(3);
    const remainderPane = plan.panes.find((p) => p.kind === "other")!;
    expect(remainderPane.label).toBe("Other (4) (unsplit)");
    expect(remainderPane.series).toHaveLength(1);
    expect(remainderPane.series[0]!.id).toBe("other:root");
    expect(remainderPane.series[0]!.role).toBe("other");
  });

  it("caps visual density with exact ledger cue and disables share when colors are capped", () => {
    const seriesList: PlotSeriesOut[] = [];
    // 8 statuses (panes) x 8 carriers (colors) = 64 leaf series
    for (let sIdx = 0; sIdx < 8; sIdx++) {
      for (let cIdx = 0; cIdx < 8; cIdx++) {
        const val = (8 - sIdx) * 10 + (8 - cIdx);
        seriesList.push(
          shipmentLeaf({
            id: `c${cIdx}|s${sIdx}`,
            carrierKey: `C${cIdx}`,
            carrierLabel: `Carrier ${cIdx}`,
            statusKey: `S${sIdx}`,
            statusLabel: `Status ${sIdx}`,
            values: [val, val, val],
            total: val * 3,
          }),
        );
      }
    }

    const plan = resolveFacetPlan(makePlotData(seriesList));
    expect(plan.eligible).toBe(true);
    if (!plan.eligible) return;

    expect(plan.panes).toHaveLength(MAX_FACET_PANES);
    expect(plan.colors).toHaveLength(MAX_FACET_COLORS);
    expect(plan.density.isCapped).toBe(true);
    expect(plan.density.shownPaneCount).toBe(6);
    expect(plan.density.totalPaneCount).toBe(8);
    expect(plan.density.hiddenPaneCount).toBe(2);
    expect(plan.density.shownColorCount).toBe(6);
    expect(plan.density.totalColorCount).toBe(8);
    expect(plan.density.hiddenColorCount).toBe(2);
    expect(plan.density.shownSeriesCount).toBe(36);
    expect(plan.density.totalSliceSeriesCount).toBe(64);
    expect(plan.density.hiddenSeriesCount).toBe(28);
    expect(plan.density.message).toContain("6 of 8 Status panes");
    expect(plan.density.message).toContain("6 of 8 Carrier categories");
    expect(plan.density.message).toContain("36 of 64 series");
    expect(plan.density.message).toContain("Pivot or Rows");
    // Share is withheld when colors are capped so percentages are never distorted
    expect(plan.availableDisplayModes).not.toContain("share");
  });

  it("omits colors that are drawn only in a pane outside the cap", () => {
    const data = makePlotData([
      shipmentLeaf({
        id: "leading",
        carrierKey: "carrier-a",
        carrierLabel: "Carrier A",
        statusKey: "status-a",
        statusLabel: "Status A",
        values: [10, 10, 10],
        total: 30,
      }),
      shipmentLeaf({
        id: "capped",
        carrierKey: "carrier-b",
        carrierLabel: "Carrier B",
        statusKey: "status-b",
        statusLabel: "Status B",
        values: [1, 1, 1],
        total: 3,
      }),
    ]);
    const plan = resolveFacetPlan(data, undefined, { maxPanes: 1 });
    expect(plan.eligible).toBe(true);
    if (!plan.eligible) return;
    expect(plan.colors.map((color) => color.key)).toEqual(["carrier-a"]);
    expect(plan.density).toMatchObject({
      shownColorCount: 1,
      hiddenColorCount: 1,
      hiddenPaneCount: 1,
    });
    expect(plan.availableDisplayModes).not.toContain("separate");
  });
});

describe("resolveFacetPlan shared Y extents (L30 same-scale facets)", () => {
  it("shares zero-anchored Y extents across signed stacked volume panes incl comparison and average line", () => {
    const p1Pos = shipmentLeaf({
      id: "catA|m1",
      carrierKey: "catA",
      carrierLabel: "Category A",
      statusKey: "m1",
      statusLabel: "Merchant One",
      values: [5000, 4000, 3000],
      compareValues: [7500, 4500, 3200],
      total: 12000,
      metric: "expense.spending_net",
      unit: "currency_cents",
    });
    const p1Neg = shipmentLeaf({
      id: "catB|m1",
      carrierKey: "catB",
      carrierLabel: "Refunds",
      statusKey: "m1",
      statusLabel: "Merchant One",
      values: [-1800, -400, 0],
      compareValues: [-200, 0, -100],
      total: -2200,
      metric: "expense.spending_net",
      unit: "currency_cents",
    });
    const p2Pos = shipmentLeaf({
      id: "catA|m2",
      carrierKey: "catA",
      carrierLabel: "Category A",
      statusKey: "m2",
      statusLabel: "Merchant Two",
      values: [800, 900, 700],
      compareValues: [600, 700, 500],
      total: 2400,
      metric: "expense.spending_net",
      unit: "currency_cents",
    });

    const data = {
      ...makePlotData([p1Pos, p1Neg, p2Pos]),
      compare: "previous_period" as const,
    };

    // Without averageLine, comparison total (7300) independently sets the upper bound above positive stack (5000).
    const compareOnlyPlan = resolveFacetPlan(
      data,
      { display: "volume" },
      { showNetLine: true },
    );
    expect(compareOnlyPlan.eligible).toBe(true);
    if (!compareOnlyPlan.eligible) return;
    expect(compareOnlyPlan.sharedYScale.status).toBe("shared");
    expect(compareOnlyPlan.sharedYScale.extent!.min).toBeLessThanOrEqual(-1800);
    expect(compareOnlyPlan.sharedYScale.extent!.max).toBeGreaterThanOrEqual(
      7300,
    );

    const plan = resolveFacetPlan(
      data,
      { display: "volume" },
      {
        showNetLine: true,
        averageLine: { value: 9200, label: "Avg" },
      },
    );
    expect(plan.eligible).toBe(true);
    if (!plan.eligible) return;

    expect(plan.sharedYScale.status).toBe("shared");
    expect(plan.sharedYScale.reason).toBeNull();
    expect(plan.sharedYScale.extent?.yAxisType).toBe("value");
    // averageLine (9200) pushes the upper bound beyond the comparison-only extent.
    expect(plan.sharedYScale.extent!.min).toBeLessThanOrEqual(-1800);
    expect(plan.sharedYScale.extent!.max).toBeGreaterThanOrEqual(9200);
  });

  it("preserves exact 0–100 bounds for share mode", () => {
    const s1 = shipmentLeaf({
      id: "c1|del",
      carrierKey: "C1",
      carrierLabel: "Carrier Alpha",
      statusKey: "del",
      statusLabel: "Delivered",
      values: [10, 20, 30],
      total: 60,
    });
    const s2 = shipmentLeaf({
      id: "c2|del",
      carrierKey: "C2",
      carrierLabel: "Carrier Beta",
      statusKey: "del",
      statusLabel: "Delivered",
      values: [5, 5, 5],
      total: 15,
    });
    const s3 = shipmentLeaf({
      id: "c1|trn",
      carrierKey: "C1",
      carrierLabel: "Carrier Alpha",
      statusKey: "trn",
      statusLabel: "In transit",
      values: [2, 1, 3],
      total: 6,
    });
    const s4 = shipmentLeaf({
      id: "c2|trn",
      carrierKey: "C2",
      carrierLabel: "Carrier Beta",
      statusKey: "trn",
      statusLabel: "In transit",
      values: [1, 2, 1],
      total: 4,
    });

    const plan = resolveFacetPlan(makePlotData([s1, s2, s3, s4]), {
      display: "share",
    });
    expect(plan.eligible).toBe(true);
    if (!plan.eligible) return;

    expect(plan.sharedYScale).toEqual({
      status: "percent",
      extent: { min: 0, max: 100, yAxisType: "value" },
      reason: null,
    });
  });

  it("shares Y extents in overlay and separate modes, including comparison values and unclipped trends", () => {
    const buckets = Array.from({ length: 6 }, (_, i) => ({
      key: `2030-01-0${i + 1}`,
      label: `Jan ${i + 1}`,
      start: `2030-01-0${i + 1}`,
      end: `2030-01-0${i + 1}`,
      isPartial: false,
    }));
    const s1 = shipmentLeaf({
      id: "c1|del",
      carrierKey: "C1",
      carrierLabel: "Carrier Alpha",
      statusKey: "del",
      statusLabel: "Delivered",
      // Raw max is 20 (no-trend extent caps at 25), while linear trend overshoots to ~24.76 (padded > 25 -> 30).
      values: [0, 0, 20, 20, 20, 20],
      compareValues: [12, 15, 14, 18, 35, 19],
      total: 15,
      metric: "shipment.order_to_delivery_p50_days",
      unit: "days",
      aggregation: "p50",
      additive: false,
    });
    const s2 = shipmentLeaf({
      id: "c2|del",
      carrierKey: "C2",
      carrierLabel: "Carrier Beta",
      statusKey: "del",
      statusLabel: "Delivered",
      values: [3, 4, 3, 5, 4, 5],
      compareValues: [2, 3, 3, 4, 3, 4],
      total: 4,
      metric: "shipment.order_to_delivery_p50_days",
      unit: "days",
      aggregation: "p50",
      additive: false,
    });
    const s3 = shipmentLeaf({
      id: "c1|trn",
      carrierKey: "C1",
      carrierLabel: "Carrier Alpha",
      statusKey: "trn",
      statusLabel: "In transit",
      values: [2, 2.5, 2.2, 2.8, 2.6, 3.0],
      compareValues: [2.1, 2.3, 2.4, 2.5, 2.5, 2.7],
      total: 2.5,
      metric: "shipment.order_to_delivery_p50_days",
      unit: "days",
      aggregation: "p50",
      additive: false,
    });
    const data = {
      ...makePlotData([s1, s2, s3]),
      buckets,
      compare: "previous_period" as const,
    };

    const overlayPlan = resolveFacetPlan(
      data,
      { display: "overlay" },
      { trendline: "linear" },
    );
    expect(overlayPlan.eligible).toBe(true);
    if (!overlayPlan.eligible) return;
    expect(overlayPlan.sharedYScale.status).toBe("shared");
    // Must include the 35 comparison peak.
    expect(overlayPlan.sharedYScale.extent!.min).toBe(0);
    expect(overlayPlan.sharedYScale.extent!.max).toBeGreaterThanOrEqual(35);

    // No-trend control with hidden comparison settles at the raw max extent (25).
    const noTrendPlan = resolveFacetPlan(
      data,
      { display: "overlay" },
      {
        trendline: "none",
        seriesDisplay: { r0: { showCompare: false } },
      },
    );
    expect(noTrendPlan.eligible).toBe(true);
    if (!noTrendPlan.eligible) return;

    // When per-series override hides comparison, the 35 compare peak is excluded
    // while the linear trend endpoint (~27.71) pushes max strictly above the no-trend extent.
    const hiddenComparePlan = resolveFacetPlan(
      data,
      { display: "overlay" },
      {
        trendline: "linear",
        seriesDisplay: { r0: { showCompare: false } },
      },
    );
    expect(hiddenComparePlan.eligible).toBe(true);
    if (!hiddenComparePlan.eligible) return;
    expect(hiddenComparePlan.sharedYScale.status).toBe("shared");
    expect(hiddenComparePlan.sharedYScale.extent!.max).toBeGreaterThan(
      noTrendPlan.sharedYScale.extent!.max,
    );
    expect(hiddenComparePlan.sharedYScale.extent!.max).toBeGreaterThanOrEqual(
      24.76,
    );
    expect(hiddenComparePlan.sharedYScale.extent!.max).toBeLessThan(35);

    // Separate mode shares one extent across all lanes in all panes.
    const separatePlan = resolveFacetPlan(
      data,
      { display: "separate" },
      { trendline: "linear" },
    );
    expect(separatePlan.eligible).toBe(true);
    if (!separatePlan.eligible) return;
    expect(separatePlan.sharedYScale.status).toBe("shared");
    expect(separatePlan.sharedYScale.extent!.max).toBeGreaterThanOrEqual(35);
  });

  it("shares positive log bounds when all panes qualify and explains local log exception otherwise", () => {
    const positiveP1 = shipmentLeaf({
      id: "c1|p1",
      carrierKey: "C1",
      carrierLabel: "Carrier Alpha",
      statusKey: "p1",
      statusLabel: "Pane One",
      values: [2, 8, 40],
      total: 16.7,
      metric: "shipment.order_to_delivery_p50_days",
      unit: "days",
      aggregation: "p50",
      additive: false,
    });
    const positiveP2 = shipmentLeaf({
      id: "c1|p2",
      carrierKey: "C1",
      carrierLabel: "Carrier Alpha",
      statusKey: "p2",
      statusLabel: "Pane Two",
      values: [5, 10, 15],
      total: 10,
      metric: "shipment.order_to_delivery_p50_days",
      unit: "days",
      aggregation: "p50",
      additive: false,
    });

    const compatibleLog = resolveFacetPlan(
      makePlotData([positiveP1, positiveP2]),
      { display: "overlay" },
      { scaleMode: "log" },
    );
    expect(compatibleLog.eligible).toBe(true);
    if (!compatibleLog.eligible) return;
    expect(compatibleLog.sharedYScale.status).toBe("shared");
    expect(compatibleLog.sharedYScale.extent?.yAxisType).toBe("log");
    expect(compatibleLog.sharedYScale.extent!.min).toBeGreaterThan(0);
    expect(compatibleLog.sharedYScale.extent!.min).toBeLessThanOrEqual(2);
    expect(compatibleLog.sharedYScale.extent!.max).toBeGreaterThanOrEqual(40);

    // Pane Two contains a zero -> incompatible with log on Pane One -> local exception with reason.
    const zeroP2 = shipmentLeaf({
      id: "c1|p2z",
      carrierKey: "C1",
      carrierLabel: "Carrier Alpha",
      statusKey: "p2",
      statusLabel: "Pane Two",
      values: [0, 5, 15],
      total: 6.7,
      metric: "shipment.order_to_delivery_p50_days",
      unit: "days",
      aggregation: "p50",
      additive: false,
    });
    const mixedLog = resolveFacetPlan(
      makePlotData([positiveP1, zeroP2]),
      { display: "overlay" },
      { scaleMode: "log" },
    );
    expect(mixedLog.eligible).toBe(true);
    if (!mixedLog.eligible) return;
    expect(mixedLog.sharedYScale.status).toBe("local_log");
    expect(mixedLog.sharedYScale.extent).toBeNull();
    expect(mixedLog.sharedYScale.reason).toContain("Local Y scales");
    expect(mixedLog.sharedYScale.reason).toContain("log");
  });

  it("explains local focus exception when a pane clips outliers, and shares linear bounds when no outliers exist", () => {
    const buckets = Array.from({ length: 8 }, (_, i) => ({
      key: `2030-01-0${i + 1}`,
      label: `Jan ${i + 1}`,
      start: `2030-01-0${i + 1}`,
      end: `2030-01-0${i + 1}`,
      isPartial: false,
    }));
    const outlierP1 = shipmentLeaf({
      id: "c1|p1",
      carrierKey: "C1",
      carrierLabel: "Carrier Alpha",
      statusKey: "p1",
      statusLabel: "Pane One",
      values: [4.0, 4.1, 4.0, 4.2, 4.1, 4.0, 4.2, 25.0],
      total: 6.7,
      metric: "shipment.order_to_delivery_p50_days",
      unit: "days",
      aggregation: "p50",
      additive: false,
    });
    const calmP2 = shipmentLeaf({
      id: "c1|p2",
      carrierKey: "C1",
      carrierLabel: "Carrier Alpha",
      statusKey: "p2",
      statusLabel: "Pane Two",
      values: [3.0, 3.2, 3.1, 3.3, 3.2, 3.4, 3.1, 3.3],
      total: 3.2,
      metric: "shipment.order_to_delivery_p50_days",
      unit: "days",
      aggregation: "p50",
      additive: false,
    });

    const focusedPlan = resolveFacetPlan(
      { ...makePlotData([outlierP1, calmP2]), buckets },
      { display: "overlay" },
      { scaleMode: "focus" },
    );
    expect(focusedPlan.eligible).toBe(true);
    if (!focusedPlan.eligible) return;
    expect(focusedPlan.sharedYScale.status).toBe("local_focus");
    expect(focusedPlan.sharedYScale.extent).toBeNull();
    expect(focusedPlan.sharedYScale.reason).toContain("Local Y scales");
    expect(focusedPlan.sharedYScale.reason).toContain("focus");

    // Without outliers, focus falls back to auto linear on every pane -> shared linear extent.
    const calmP1 = shipmentLeaf({
      id: "c1|p1calm",
      carrierKey: "C1",
      carrierLabel: "Carrier Alpha",
      statusKey: "p1",
      statusLabel: "Pane One",
      values: [4.0, 4.1, 4.0, 4.2, 4.1, 4.0, 4.2, 4.3],
      total: 4.1,
      metric: "shipment.order_to_delivery_p50_days",
      unit: "days",
      aggregation: "p50",
      additive: false,
    });
    const fallbackPlan = resolveFacetPlan(
      { ...makePlotData([calmP1, calmP2]), buckets },
      { display: "overlay" },
      { scaleMode: "focus" },
    );
    expect(fallbackPlan.eligible).toBe(true);
    if (!fallbackPlan.eligible) return;
    expect(fallbackPlan.sharedYScale.status).toBe("shared");
    expect(fallbackPlan.sharedYScale.extent?.yAxisType).toBe("value");
    expect(fallbackPlan.sharedYScale.reason).toBeNull();
  });
});
