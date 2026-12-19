import { describe, expect, it } from "vite-plus/test";
import {
  ENTITY_ANALYTICS_MEASURES,
  PLOT_METRIC_BY_ID,
  PLOT_METRICS,
  PLOT_PRESETS,
  plotMetricIdSchema,
  plotQueryInputSchema,
} from "./plot";

describe("plot schema & compiled entity analytics measures", () => {
  it("registers a descriptor for every canonical namespaced plotMetricIdSchema entry", () => {
    const enumIds = [...plotMetricIdSchema.options].sort();
    const metricIds = PLOT_METRICS.map((m) => m.id).sort();
    expect(metricIds).toEqual(enumIds);
    expect(PLOT_METRIC_BY_ID.size).toBe(enumIds.length);
  });

  it("compiles all entity-declared analytics measures into PLOT_METRICS with source=entity", () => {
    const entityIds = ENTITY_ANALYTICS_MEASURES.map((m) => m.id).sort();
    expect(entityIds).toEqual([
      "email.count",
      "financialTransaction.count",
      "gardenEntry.count",
      "inventory.received",
      "meal.count",
      "planting.count",
      "purchase.count",
      "run.count",
      "task.completed",
    ]);

    for (const measure of ENTITY_ANALYTICS_MEASURES) {
      const desc = PLOT_METRIC_BY_ID.get(measure.id);
      expect(desc).toBeDefined();
      expect(desc?.source).toBe("entity");
      expect(desc?.additive).toBe(true);
      expect(desc?.entity).toBe(measure.entity);
      expect(desc?.countNoun).toEqual(measure.countNoun);
      expect(measure.dateFilterId).not.toBeNull();
    }
  });

  it("validates every preset series against its metric descriptor capabilities", () => {
    const groupedRequests = PLOT_PRESETS.flatMap((preset) =>
      preset.series.flatMap((req) =>
        req.groupBy ? [{ preset, req, groupBy: req.groupBy }] : [],
      ),
    );
    for (const preset of PLOT_PRESETS) {
      for (const req of preset.series) {
        const desc = PLOT_METRIC_BY_ID.get(req.metric);
        expect(desc, `missing descriptor for ${req.metric}`).toBeDefined();
        expect(desc!.supportedGranularities).toContain(preset.granularity);
      }
    }
    for (const { req, groupBy } of groupedRequests) {
      const desc = PLOT_METRIC_BY_ID.get(req.metric);
      expect(desc!.supportedGroupBys).toContain(groupBy);
    }
  });

  it("marks non-additive percentile/average/cumulative metrics as additive=false", () => {
    expect(PLOT_METRIC_BY_ID.get("shipment.transit_p50_hours")?.additive).toBe(
      false,
    );
    expect(PLOT_METRIC_BY_ID.get("shipment.transit_p90_hours")?.additive).toBe(
      false,
    );
    expect(
      PLOT_METRIC_BY_ID.get("shipment.transit_p50_hours")?.countNoun,
    ).toEqual(["shipment", "shipments"]);
    expect(
      PLOT_METRIC_BY_ID.get("expense.spending_cumulative")?.cumulative,
    ).toBe(true);
    expect(PLOT_METRIC_BY_ID.get("expense.spending_cumulative")?.additive).toBe(
      false,
    );
    expect(PLOT_METRIC_BY_ID.get("expense.spending_net")?.additive).toBe(true);
  });
});

describe("plot query dimension and measure identity", () => {
  const query = (series: unknown[]) =>
    plotQueryInputSchema.safeParse({
      dateFrom: "2026-01-01",
      dateTo: "2026-03-31",
      series,
    }).success;
  const metric = "shipment.count";
  it("preserves single grouping links and accepts three independent dimensions", () => {
    expect(query([{ metric, groupBy: "carrier" }])).toBe(true);
    expect(
      query([{ metric, dimensions: ["carrier", "shipmentStatus", "vendor"] }]),
    ).toBe(true);
  });
  it("rejects ambiguous assignments, repeated dimensions and colliding implicit IDs", () => {
    expect(
      query([{ metric, groupBy: "carrier", dimensions: ["vendor"] }]),
    ).toBe(false);
    expect(query([{ metric, dimensions: ["carrier", "carrier"] }])).toBe(false);
    expect(query([{ metric, seriesKey: "s1" }, { metric }])).toBe(false);
  });
});

it("binds formulas only to declared measures and keeps output IDs distinct", () => {
  const query = (requestId: string, id: string) =>
    plotQueryInputSchema.safeParse({
      dateFrom: "2026-01-01",
      dateTo: "2026-01-07",
      series: [{ metric: "shipment.count", seriesKey: "shipments" }],
      formulas: [
        {
          id,
          label: "Package volume",
          expression: { nodes: [{ op: "ref", requestId }] },
        },
      ],
    });
  expect(query("shipments", "volume").success).toBe(true);
  expect(query("missing", "volume").success).toBe(false);
  expect(query("shipments", "shipments").success).toBe(false);
});
