import { describe, expect, it } from "vite-plus/test";
import {
  ENTITY_ANALYTICS_MEASURES,
  PLOT_METRIC_BY_ID,
  PLOT_METRICS,
  PLOT_PRESETS,
  plotCatalogOutputSchema,
  plotEventsInputSchema,
  plotMetricCapabilitiesSchema,
  plotMetricIdSchema,
  plotQueryInputSchema,
  SHIPMENT_TIMING_METRIC_BY_ID,
  SHIPMENT_TIMING_METRICS,
} from "./plot";

describe("plot schema & compiled entity analytics measures", () => {
  it("registers a descriptor for every canonical namespaced plotMetricIdSchema entry", () => {
    const enumIds = [...plotMetricIdSchema.options].sort();
    const metricIds = PLOT_METRICS.map((m) => m.id).sort();
    expect(metricIds).toEqual(enumIds);
    expect(PLOT_METRIC_BY_ID.size).toBe(enumIds.length);
  });

  it("compiles all entity-declared analytics measures into PLOT_METRICS and preserves shipment.count source", () => {
    // Preserve published IDs while allowing new declarations without another registration.
    const entityIds = ENTITY_ANALYTICS_MEASURES.map((m) => m.id);
    expect(entityIds).toEqual(
      expect.arrayContaining([
        "email.count",
        "financialTransaction.count",
        "gardenEntry.count",
        "inventory.received",
        "meal.count",
        "planting.count",
        "purchase.count",
        "run.count",
        "shipment.count",
        "task.completed",
      ]),
    );

    for (const measure of ENTITY_ANALYTICS_MEASURES) {
      const desc = PLOT_METRIC_BY_ID.get(measure.id);
      expect(desc).toBeDefined();
      expect(desc?.source).toBe(
        measure.id === "shipment.count" ? "shipment" : "entity",
      );
      expect(desc?.additive).toBe(true);
      expect(desc?.entity).toBe(measure.entity);
      expect(desc?.countNoun).toEqual(measure.countNoun);
      expect(measure.dateFilterId).not.toBeNull();
    }

    expect(PLOT_METRIC_BY_ID.get("shipment.count")).toMatchObject({
      id: "shipment.count",
      source: "shipment",
      label: "Shipments",
      shortLabel: "Shipments",
      domain: "shipments",
      description:
        "Shipments by activity/delivery date, optionally grouped by carrier, status, or vendor.",
      unit: "count",
      missingPolicy: "zero",
      defaultAggregation: "count",
      defaultChart: "stacked_bar",
      additive: true,
      countNoun: ["shipment", "shipments"],
      entity: "shipment",
      supportedGranularities: ["day", "week", "month"],
      supportedGroupBys: ["carrier", "shipmentStatus", "vendor"],
      supportedFilters: ["carrier"],
      requiresHealthAccess: false,
      supportsCompare: true,
    });
  });

  it("derives shipment timing catalog descriptors from the single SHIPMENT_TIMING_METRICS definition", () => {
    expect(SHIPMENT_TIMING_METRIC_BY_ID.size).toBe(
      SHIPMENT_TIMING_METRICS.length,
    );
    expect(SHIPMENT_TIMING_METRICS.map((m) => m.id)).toEqual([
      "shipment.order_to_delivery_p50_days",
      "shipment.order_to_delivery_p90_days",
      "shipment.notice_to_delivery_p50_days",
      "shipment.notice_to_delivery_p90_days",
      "shipment.transit_p50_hours",
      "shipment.transit_p90_hours",
    ]);

    for (const timing of SHIPMENT_TIMING_METRICS) {
      expect(SHIPMENT_TIMING_METRIC_BY_ID.get(timing.id)).toBe(timing);
      expect(plotMetricIdSchema.safeParse(timing.id).success).toBe(true);
    }

    expect(
      PLOT_METRIC_BY_ID.get("shipment.order_to_delivery_p50_days"),
    ).toMatchObject({
      source: "shipment",
      domain: "shipments",
      unit: "days",
      missingPolicy: "gap",
      defaultAggregation: "p50",
      defaultChart: "line",
      additive: false,
      countNoun: ["package", "packages"],
      entity: "shipment",
      supportedGranularities: ["day", "week", "month"],
      supportedGroupBys: ["carrier"],
      supportedFilters: ["carrier"],
      requiresHealthAccess: false,
      supportsCompare: false,
    });
    expect(PLOT_METRIC_BY_ID.get("shipment.transit_p90_hours")).toMatchObject({
      source: "shipment",
      domain: "shipments",
      unit: "hours",
      missingPolicy: "gap",
      defaultAggregation: "p90",
      defaultChart: "bar",
      additive: false,
      countNoun: ["shipment", "shipments"],
      entity: "shipment",
      supportedGranularities: ["week", "month"],
      supportedGroupBys: ["carrier"],
      supportedFilters: ["carrier"],
      requiresHealthAccess: false,
      supportsCompare: false,
    });
  });

  it("validates every preset series against its metric descriptor capabilities", () => {
    const unsupportedGroupBys: string[] = [];
    for (const preset of PLOT_PRESETS) {
      for (const req of preset.series) {
        const desc = PLOT_METRIC_BY_ID.get(req.metric);
        expect(desc).toBeDefined();
        expect(desc!.supportedGranularities).toContain(preset.granularity);
        if (req.groupBy && !desc!.supportedGroupBys.includes(req.groupBy)) {
          unsupportedGroupBys.push(`${preset.id}:${req.metric}:${req.groupBy}`);
        }
      }
    }
    expect(unsupportedGroupBys).toEqual([]);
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

describe("plot metric catalog capabilities (§5.1)", () => {
  it("populates valid grain, timeBasis, eligibility, drill, and freshness on every catalog metric", () => {
    for (const metric of PLOT_METRICS) {
      const parsed = plotMetricCapabilitiesSchema.safeParse(metric);
      expect(parsed.success, `invalid capabilities for ${metric.id}`).toBe(
        true,
      );
    }
  });

  it("derives entity measure timeBasis.field and drill.dateFilterId from manifest metadata", () => {
    for (const measure of ENTITY_ANALYTICS_MEASURES) {
      const desc = PLOT_METRIC_BY_ID.get(measure.id);
      expect(desc?.timeBasis?.field).toBe(measure.dateField);
      expect(desc?.timeBasis?.basis).toBe(
        measure.id === "shipment.count" ? "shipment_activity" : "entity_record",
      );
      expect(desc?.drill).toEqual({
        supported: true,
        kind: "entity_list",
        supportsPivot: true,
        dateFilterId: measure.dateFilterId,
      });
      expect(desc?.freshness?.kind).toBe("live_query");
    }
  });

  it("derives provider-verified capabilities across shipment, expense, health, coaching, and ai sources", () => {
    const shipmentCount = PLOT_METRIC_BY_ID.get("shipment.count")!;
    expect(shipmentCount.source).toBe("shipment");
    expect(shipmentCount.timeBasis?.basis).toBe("shipment_activity");
    expect(shipmentCount.timeBasis?.field).toBe("activityDate");
    expect(shipmentCount.drill).toEqual({
      supported: true,
      kind: "entity_list",
      supportsPivot: true,
      dateFilterId: "activityDate",
    });

    const transit = PLOT_METRIC_BY_ID.get("shipment.transit_p50_hours")!;
    expect(transit.timeBasis?.basis).toBe("shipment_delivery");
    expect(transit.drill).toEqual({
      supported: true,
      kind: "shipment_rows",
      supportsPivot: false,
    });

    const spend = PLOT_METRIC_BY_ID.get("expense.spending_net")!;
    expect(spend.grain).toBe("Expense allocation");
    expect(spend.timeBasis).toEqual({
      basis: "expense",
      label: "Expense date",
      field: "date",
    });
    expect(spend.drill).toEqual({
      supported: true,
      kind: "expense_rows",
      supportsPivot: true,
      dateFilterId: "date",
    });

    const sleep = PLOT_METRIC_BY_ID.get("health.sleep_duration")!;
    expect(sleep.timeBasis?.basis).toBe("health_day");
    expect(sleep.timeBasis?.label).toContain("Wake date");
    expect(sleep.drill?.kind).toBe("health_readings");
    expect(sleep.freshness?.kind).toBe("synced_archive");

    const intake = PLOT_METRIC_BY_ID.get("coaching.intake")!;
    expect(intake.timeBasis?.basis).toBe("coaching_day");
    expect(intake.eligibility).toContain("Complete or fasting");
    expect(intake.drill?.kind).toBe("coaching_days");
    expect(intake.freshness?.kind).toBe("live_replay");

    const aiCost = PLOT_METRIC_BY_ID.get("ai.charged_cost")!;
    expect(aiCost.eligibility).toContain("reported separately");
    expect(PLOT_METRIC_BY_ID.get("ai.calls_count")?.eligibility).toContain(
      "including calls without pricing",
    );
    expect(aiCost.timeBasis?.basis).toBe("ai_usage");
    expect(aiCost.drill).toEqual({
      supported: false,
      kind: "none",
      supportsPivot: false,
    });
    expect(aiCost.freshness?.kind).toBe("live_and_archived");
  });

  it("keeps plotCatalogOutputSchema backward-compatible with fixtures omitting capability fields", () => {
    const legacyMetric = {
      ...PLOT_METRIC_BY_ID.get("expense.spending_net")!,
    };
    delete legacyMetric.grain;
    delete legacyMetric.timeBasis;
    delete legacyMetric.eligibility;
    delete legacyMetric.drill;
    delete legacyMetric.freshness;

    const parsed = plotCatalogOutputSchema.safeParse({
      metrics: [legacyMetric],
      presets: [],
      healthAuthorized: false,
    });
    expect(parsed.success).toBe(true);
  });
});

describe("report date inputs", () => {
  it("validates and measures plot ranges across early years", () => {
    expect(
      plotEventsInputSchema.safeParse({
        dateFrom: "0099-12-31",
        dateTo: "0100-01-01",
      }).success,
    ).toBe(true);
    expect(() =>
      plotEventsInputSchema.parse({
        dateFrom: "0099-01-01",
        dateTo: "0120-01-01",
      }),
    ).toThrow("Date range cannot exceed");
  });

  it("rejects impossible days and accepts leap days in all report inputs", async () => {
    const { plotOutingsInputSchema } = await import("./plot-outings");
    const { plotRankingsInputSchema } = await import("./plot-rankings");
    const { plotShipmentRowsInputSchema } =
      await import("./plot-shipment-rows");
    for (const schema of [
      plotOutingsInputSchema,
      plotRankingsInputSchema,
      plotShipmentRowsInputSchema,
    ]) {
      expect(
        schema.safeParse({ dateFrom: "2026-02-30", dateTo: "2026-03-01" })
          .success,
      ).toBe(false);
      expect(
        schema.safeParse({ dateFrom: "2024-02-29", dateTo: "2024-03-01" })
          .success,
      ).toBe(true);
      expect(
        schema.safeParse({ dateFrom: "0001-01-01", dateTo: "0001-01-02" })
          .success,
      ).toBe(true);
    }
  });
});

it("applies report date ordering without imposing the ordinary plot span cap", async () => {
  const { plotOutingsInputSchema } = await import("./plot-outings");
  const { plotRankingsInputSchema } = await import("./plot-rankings");
  for (const schema of [plotOutingsInputSchema, plotRankingsInputSchema]) {
    const reversed = schema.safeParse({
      dateFrom: "0100-01-01",
      dateTo: "0099-12-31",
    });
    expect(reversed.error?.issues).toEqual([
      expect.objectContaining({
        path: ["dateTo"],
        message: "dateTo must be on or after dateFrom",
      }),
    ]);
    expect(
      schema.safeParse({ dateFrom: "0099-12-31", dateTo: "2026-01-01" })
        .success,
    ).toBe(true);
  }
});

it("declares synchronized lanes for weekly spending and meal counts", () => {
  expect(
    PLOT_PRESETS.find(({ id }) => id === "finance-grocery-vs-meals"),
  ).toMatchObject({
    granularity: "week",
    layout: "lanes",
  });
});
