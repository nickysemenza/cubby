import type { PlotSeriesOut } from "@cubby/schemas/plot";
import { describe, expect, it } from "vite-plus/test";

import {
  buildPlotLedgerTree,
  collectExpandableKeys,
  computeHeatIntensity,
  computeLedgerHeatScales,
  flattenLedgerTree,
  heatCellBackground,
  ledgerSeriesCsvLabel,
  nextLedgerSort,
  orderLedgerBuckets,
  paginateRows,
  pathNodeKey,
  prepareFullLedgerCsvData,
  resolveExpandedKeys,
  sortLedgerNodes,
  toggleExpandedKey,
} from "./plot-ledger-model";
import { data, series } from "./plot-readout.fixtures";

function pathSeries(
  overrides: Partial<PlotSeriesOut> & {
    id: string;
    path?: NonNullable<PlotSeriesOut["path"]>;
  },
): PlotSeriesOut {
  return series({
    metric: "shipment.count",
    unit: "count",
    countNoun: ["shipment", "shipments"],
    ...overrides,
  });
}

describe("plot-ledger-model", () => {
  it("builds a multi-level path hierarchy preserving server subtotals and grand total", () => {
    const grandTotal = pathSeries({
      id: "r0:__rollup__",
      role: "rollup",
      label: "All shipments",
      values: [10, 14, 6],
      total: 30,
      count: 30,
    });
    const carrierASubtotal = pathSeries({
      id: "r0:carrier_a",
      role: "rollup",
      label: "Carrier A",
      path: [{ dimension: "carrier", key: "carrier_a", label: "Carrier A" }],
      values: [7, 9, 4],
      total: 20,
      count: 20,
    });
    const carrierADelivered = pathSeries({
      id: "r0:carrier_a/delivered",
      label: "Delivered",
      path: [
        { dimension: "carrier", key: "carrier_a", label: "Carrier A" },
        { dimension: "status", key: "delivered", label: "Delivered" },
      ],
      values: [6, 8, 3],
      total: 17,
      count: 17,
    });
    const carrierAOpen = pathSeries({
      id: "r0:carrier_a/open",
      label: "In transit",
      path: [
        { dimension: "carrier", key: "carrier_a", label: "Carrier A" },
        { dimension: "status", key: "open", label: "In transit" },
      ],
      values: [1, 1, 1],
      total: 3,
      count: 3,
    });
    const carrierBLeaf = pathSeries({
      id: "r0:carrier_b/delivered",
      label: "Delivered",
      path: [
        { dimension: "carrier", key: "carrier_b", label: "Carrier B" },
        { dimension: "status", key: "delivered", label: "Delivered" },
      ],
      values: [3, 5, 2],
      total: 10,
      count: 10,
    });

    const output = data([
      grandTotal,
      carrierASubtotal,
      carrierADelivered,
      carrierAOpen,
      carrierBLeaf,
    ]);

    const tree = buildPlotLedgerTree(output);

    expect(tree.hasHierarchy).toBe(true);
    expect(tree.dimensions).toEqual(["carrier", "status"]);
    expect(tree.grandTotals).toHaveLength(1);
    expect(tree.grandTotals[0]?.total).toBe(30);
    expect(tree.roots).toHaveLength(2);

    const nodeA = tree.roots[0];
    if (!nodeA) throw new Error("expected nodeA");
    expect(nodeA.label).toBe("Carrier A");
    expect(nodeA.series?.id).toBe("r0:carrier_a");
    expect(nodeA.total).toBe(20);
    expect(nodeA.children.map((c) => c.label)).toEqual([
      "Delivered",
      "In transit",
    ]);

    const nodeB = tree.roots[1];
    if (!nodeB) throw new Error("expected nodeB");
    expect(nodeB.label).toBe("Carrier B");
    expect(nodeB.series).toBeNull();
    // Additive single-unit synthetic parent sums its children safely.
    expect(nodeB.values).toEqual([3, 5, 2]);
    expect(nodeB.total).toBe(10);
  });

  it("never sums non-additive groups when a server subtotal is absent", () => {
    const leaf1 = pathSeries({
      id: "p50:a/x",
      metric: "shipment.order_to_delivery_p50_days",
      unit: "days",
      aggregation: "p50",
      additive: false,
      path: [
        { dimension: "carrier", key: "carrier_a", label: "Carrier A" },
        { dimension: "status", key: "delivered", label: "Delivered" },
      ],
      values: [3.2, 4.1, null],
      total: 3.6,
    });
    const leaf2 = pathSeries({
      id: "p50:a/y",
      metric: "shipment.order_to_delivery_p50_days",
      unit: "days",
      aggregation: "p50",
      additive: false,
      path: [
        { dimension: "carrier", key: "carrier_a", label: "Carrier A" },
        { dimension: "status", key: "delayed", label: "Delayed" },
      ],
      values: [7.5, 8.0, 6.2],
      total: 7.4,
    });

    const tree = buildPlotLedgerTree(data([leaf1, leaf2]));
    const parent = tree.roots[0];
    if (!parent) throw new Error("expected parent node");

    expect(parent.series).toBeNull();
    expect(parent.additive).toBe(false);
    expect(parent.total).toBeNull();
    expect(parent.values).toEqual([null, null, null]);
  });

  it("preserves server-supplied subtotals for non-additive percentile groups", () => {
    const subtotal = pathSeries({
      id: "p50:a",
      metric: "shipment.order_to_delivery_p50_days",
      unit: "days",
      aggregation: "p50",
      additive: false,
      role: "rollup",
      path: [{ dimension: "carrier", key: "carrier_a", label: "Carrier A" }],
      values: [4.0, 5.0, 6.2],
      total: 4.8,
    });
    const leaf = pathSeries({
      id: "p50:a/x",
      metric: "shipment.order_to_delivery_p50_days",
      unit: "days",
      aggregation: "p50",
      additive: false,
      path: [
        { dimension: "carrier", key: "carrier_a", label: "Carrier A" },
        { dimension: "status", key: "delivered", label: "Delivered" },
      ],
      values: [3.2, 4.1, null],
      total: 3.6,
    });

    const tree = buildPlotLedgerTree(data([subtotal, leaf]));
    const root = tree.roots[0];
    if (!root) throw new Error("expected root node");
    expect(root.total).toBe(4.8);
    expect(root.values).toEqual([4.0, 5.0, 6.2]);
  });

  it("sorts siblings within each parent and keeps null values last", () => {
    const d = data([
      pathSeries({
        id: "a:1",
        path: [
          { dimension: "carrier", key: "a", label: "Alpha" },
          { dimension: "status", key: "a1", label: "Small" },
        ],
        values: [2, null, 1],
        total: 3,
        rank: 0,
      }),
      pathSeries({
        id: "a:2",
        path: [
          { dimension: "carrier", key: "a", label: "Alpha" },
          { dimension: "status", key: "a2", label: "Large" },
        ],
        values: [8, null, 4],
        total: 12,
        rank: 1,
      }),
      pathSeries({
        id: "b:1",
        path: [
          { dimension: "carrier", key: "b", label: "Beta" },
          { dimension: "status", key: "b1", label: "Mid" },
        ],
        values: [5, 10, 0],
        total: 15,
        rank: 2,
      }),
      pathSeries({
        id: "b:2",
        path: [
          { dimension: "carrier", key: "b", label: "Beta" },
          { dimension: "status", key: "b2", label: "Top" },
        ],
        values: [15, 30, 1],
        total: 46,
        rank: 3,
      }),
      pathSeries({
        id: "c",
        path: [{ dimension: "carrier", key: "c", label: "Gamma" }],
        values: [null, 5, 2],
        total: null,
        rank: 4,
      }),
    ]);

    const tree = buildPlotLedgerTree(d);
    const byTotalDesc = sortLedgerNodes(
      tree.roots,
      { column: "total", direction: "desc" },
      d.buckets,
    );
    expect(byTotalDesc.map((n) => n.label)).toEqual(["Beta", "Alpha", "Gamma"]);
    expect(byTotalDesc[0]?.children.map((n) => n.label)).toEqual([
      "Top",
      "Mid",
    ]);
    expect(byTotalDesc[1]?.children.map((n) => n.label)).toEqual([
      "Large",
      "Small",
    ]);

    const byTotalAsc = sortLedgerNodes(
      tree.roots,
      { column: "total", direction: "asc" },
      d.buckets,
    );
    // Null stays last even on ascending sort, and children re-order within each parent.
    expect(byTotalAsc.map((n) => n.label)).toEqual(["Alpha", "Beta", "Gamma"]);
    expect(byTotalAsc[0]?.children.map((n) => n.label)).toEqual([
      "Small",
      "Large",
    ]);
    expect(byTotalAsc[1]?.children.map((n) => n.label)).toEqual(["Mid", "Top"]);

    const byBucket2Desc = sortLedgerNodes(
      tree.roots,
      { column: "bucket:2030-02", direction: "desc" },
      d.buckets,
    );
    expect(byBucket2Desc.map((n) => n.label)).toEqual([
      "Beta",
      "Gamma",
      "Alpha",
    ]);
  });

  it("auto-expands ancestors when searching for a nested child", () => {
    const d = data([
      pathSeries({
        id: "a/1",
        path: [
          { dimension: "carrier", key: "a", label: "Carrier A" },
          { dimension: "vendor", key: "v1", label: "Widget Co" },
        ],
        values: [2, 3, 4],
        total: 9,
      }),
      pathSeries({
        id: "b/1",
        path: [
          { dimension: "carrier", key: "b", label: "Carrier B" },
          { dimension: "vendor", key: "v2", label: "Gadget Inc" },
        ],
        values: [1, 1, 1],
        total: 3,
      }),
    ]);

    const tree = buildPlotLedgerTree(d);
    const collapsed = flattenLedgerTree(tree.roots, {
      expandedKeys: new Set(),
      search: "",
    });
    expect(collapsed.map((r) => r.node.label)).toEqual([
      "Carrier A",
      "Carrier B",
    ]);

    const searched = flattenLedgerTree(tree.roots, {
      expandedKeys: new Set(),
      search: "widget",
    });
    expect(searched.map((r) => [r.node.label, r.depth, r.isExpanded])).toEqual([
      ["Carrier A", 0, true],
      ["Widget Co", 1, false],
    ]);

    expect(collectExpandableKeys(tree.roots)).toEqual([
      pathNodeKey("r0", [
        { dimension: "carrier", key: "a", label: "Carrier A" },
      ]),
      pathNodeKey("r0", [
        { dimension: "carrier", key: "b", label: "Carrier B" },
      ]),
    ]);
  });

  it("computes signed heat intensities, pagination, and sort cycling", () => {
    const d = data([
      series({ id: "s1", values: [100, -50, 0], total: 50 }),
      series({ id: "s2", values: [null, 25, 100], total: 125 }),
    ]);
    const tree = buildPlotLedgerTree(d);
    const rows = flattenLedgerTree(tree.roots, {
      expandedKeys: new Set(),
      search: "",
    });
    const scales = computeLedgerHeatScales(rows);
    const scale = scales.get("currency_cents");
    expect(scale).toEqual({ maxAbs: 100 });

    expect(computeHeatIntensity(100, scale)).toBe(1);
    expect(computeHeatIntensity(-50, scale)).toBe(-0.5);
    expect(computeHeatIntensity(0, scale)).toBe(0);
    expect(computeHeatIntensity(null, scale)).toBe(0);

    expect(heatCellBackground(1)).toContain("var(--chart-1)");
    expect(heatCellBackground(-0.5)).toContain("var(--destructive)");
    expect(heatCellBackground(0)).toBeUndefined();

    const page = paginateRows([1, 2, 3, 4, 5], 99, 2);
    expect(page).toEqual({
      items: [5],
      page: 2,
      pageCount: 3,
      totalRows: 5,
      startIndex: 4,
      endIndex: 5,
    });

    expect(nextLedgerSort(null, "total")).toEqual({
      column: "total",
      direction: "desc",
    });
    expect(
      nextLedgerSort({ column: "total", direction: "desc" }, "total"),
    ).toEqual({
      column: "total",
      direction: "asc",
    });
    expect(
      nextLedgerSort({ column: "total", direction: "asc" }, "total"),
    ).toBeNull();
  });

  it("preserves the ['*', ...exceptions] expansion contract", () => {
    const all = ["k1", "k2", "k3"];

    expect([...resolveExpandedKeys([], all)]).toEqual([]);
    expect(toggleExpandedKey([], "k1")).toEqual(["k1"]);
    expect(toggleExpandedKey(["k1"], "k1")).toEqual([]);

    expect([...resolveExpandedKeys(["*"], all)]).toEqual(["k1", "k2", "k3"]);
    const collapsedOne = toggleExpandedKey(["*"], "k2");
    expect(collapsedOne).toEqual(["*", "k2"]);
    expect([...resolveExpandedKeys(collapsedOne, all)]).toEqual(["k1", "k3"]);

    const reexpanded = toggleExpandedKey(collapsedOne, "k2");
    expect(reexpanded).toEqual(["*"]);
    expect([...resolveExpandedKeys(reexpanded, all)]).toEqual([
      "k1",
      "k2",
      "k3",
    ]);

    expect([...resolveExpandedKeys(["*", "k1", "k2", "k3"], all)]).toEqual([]);
  });

  it("orders buckets chronologically while preserving original indices", () => {
    const d = data([series({ id: "s1", values: [10, 20, 30], total: 60 })]);
    const asc = orderLedgerBuckets(d.buckets, "asc");
    expect(asc.map((b) => [b.bucket.key, b.index])).toEqual([
      ["2030-01", 0],
      ["2030-02", 1],
      ["2030-03", 2],
    ]);

    const desc = orderLedgerBuckets(d.buckets, "desc");
    expect(desc.map((b) => [b.bucket.key, b.index])).toEqual([
      ["2030-03", 2],
      ["2030-02", 1],
      ["2030-01", 0],
    ]);
  });

  it("prepares full unsampled CSV data with disambiguated hierarchical labels", () => {
    const d = data([
      pathSeries({
        id: "r0:__rollup__",
        role: "rollup",
        label: "All shipments",
        values: [10, 20, 30],
        total: 60,
      }),
      pathSeries({
        id: "r0:a/del",
        label: "Delivered",
        path: [
          { dimension: "carrier", key: "a", label: "Carrier A" },
          { dimension: "status", key: "del", label: "Delivered" },
        ],
        values: [6, 12, 18],
        total: 36,
      }),
      pathSeries({
        id: "r0:b/del",
        label: "Delivered",
        path: [
          { dimension: "carrier", key: "b", label: "Carrier B" },
          { dimension: "status", key: "del", label: "Delivered" },
        ],
        values: [4, 8, 12],
        total: 24,
      }),
    ]);

    const prepared = prepareFullLedgerCsvData(d);
    expect(prepared.buckets).toHaveLength(3);
    expect(prepared.series.map((s) => s.label)).toEqual([
      "All shipments",
      "Carrier A › Delivered",
      "Carrier B › Delivered",
    ]);
    expect(
      ledgerSeriesCsvLabel(
        pathSeries({
          id: "qualified",
          label: "Carrier A · Delivered",
          path: [
            { dimension: "carrier", key: "a", label: "Carrier A" },
            { dimension: "status", key: "del", label: "Delivered" },
          ],
        }),
      ),
    ).toBe("Carrier A · Delivered");
  });
  it("qualifies CSV columns with the missing middle hierarchy level", () => {
    const labels = ["East", "West"].map((region) =>
      ledgerSeriesCsvLabel(
        pathSeries({
          id: region,
          label: "Carrier A · Delivered",
          path: [
            { dimension: "carrier", key: "a", label: "Carrier A" },
            { dimension: "vendor", key: region, label: region },
            { dimension: "status", key: "del", label: "Delivered" },
          ],
        }),
      ),
    );
    expect(labels).toEqual([
      "Carrier A › East › Delivered",
      "Carrier A › West › Delivered",
    ]);
  });
});
