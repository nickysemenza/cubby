import { describe, expect, it } from "vite-plus/test";

import {
  PLOT_METRIC_BY_ID,
  PLOT_METRICS,
  plotQueryInputSchema,
  type PlotMetricId,
} from "./plot";
import {
  validateFormulaRequest,
  type PlotFormulaSeriesDescriptor,
} from "./plot-formula-eval";
import {
  PLOT_FORMULA_STARTER_BY_ID,
  PLOT_FORMULA_STARTERS,
  PLOT_FORMULA_URL_MAX_LENGTH,
  PLOT_FORMULA_URL_VERSION,
  SHIPPED_PLOT_STARTERS,
  decodeStarterUrlState,
  encodeStarterUrlState,
  filterPlotStarters,
  validateStartersAgainstMetrics,
  type PlotFormulaStarter,
} from "./plot-formula-starters";

describe("PLOT_FORMULA_STARTERS catalog integrity", () => {
  it("validates every starter definition against schema, catalog capabilities, and plotQueryInputSchema", () => {
    const knownMetricIds = new Set<string>(PLOT_METRICS.map((m) => m.id));
    const groupBysByMetric = new Map(
      PLOT_METRICS.map((m) => [m.id as string, m.supportedGroupBys]),
    );
    expect(
      validateStartersAgainstMetrics(
        PLOT_FORMULA_STARTERS,
        knownMetricIds,
        groupBysByMetric,
      ),
    ).toEqual([]);

    expect(PLOT_FORMULA_STARTER_BY_ID.size).toBe(PLOT_FORMULA_STARTERS.length);

    const unavailable = PLOT_FORMULA_STARTERS.filter(
      (s) => s.availability !== "available",
    );
    expect(new Set(SHIPPED_PLOT_STARTERS.map(({ id }) => id)).size).toBe(
      PLOT_FORMULA_STARTERS.length - unavailable.length,
    );
    expect(
      SHIPPED_PLOT_STARTERS.every((s) => s.availability === "available"),
    ).toBe(true);
    for (const starter of unavailable) {
      expect(starter.featured, `${starter.id} must not be featured`).toBe(
        false,
      );
      expect(starter.unavailableReason?.length).toBeGreaterThan(0);
      expect(starter.nextAction?.length).toBeGreaterThan(0);
    }

    for (const starter of SHIPPED_PLOT_STARTERS) {
      // Every shipped starter must strictly match live metric capabilities.
      const descriptors = starter.series.map((s) => {
        const descriptor = PLOT_METRIC_BY_ID.get(s.metric as PlotMetricId);
        expect(
          descriptor,
          `${starter.id}: missing metric ${s.metric}`,
        ).toBeDefined();
        return { spec: s, descriptor: descriptor! };
      });

      const capabilityErrors: string[] = [];
      for (const { spec, descriptor } of descriptors) {
        if (!descriptor.supportedGranularities.includes(starter.granularity)) {
          capabilityErrors.push(
            `${starter.id}: ${spec.metric} missing granularity=${starter.granularity}`,
          );
        }
        if (
          spec.groupBy &&
          !descriptor.supportedGroupBys.includes(spec.groupBy)
        ) {
          capabilityErrors.push(
            `${starter.id}: ${spec.metric} missing groupBy=${spec.groupBy}`,
          );
        }
        if (starter.compare !== "none" && !descriptor.supportsCompare) {
          capabilityErrors.push(
            `${starter.id}: ${spec.metric} does not support compare=${starter.compare}`,
          );
        }
      }
      expect(capabilityErrors).toEqual([]);

      // Security invariant: health-gating flag must match underlying metrics exactly.
      const expectsHealthAccess = descriptors.some(
        ({ descriptor }) => descriptor.requiresHealthAccess,
      );
      expect(
        starter.requiresHealthAccess,
        `${starter.id}: requiresHealthAccess mismatch`,
      ).toBe(expectsHealthAccess);

      // Every shipped starter must construct a valid PlotQueryInput.
      const queryParse = plotQueryInputSchema.safeParse({
        dateFrom: "2026-01-01",
        dateTo: "2026-03-31",
        granularity: starter.granularity,
        compare: starter.compare,
        series: starter.series.map((s) => ({
          ...(s.seriesKey ? { seriesKey: s.seriesKey } : {}),
          metric: s.metric,
          ...(s.groupBy ? { groupBy: s.groupBy } : {}),
          ...(s.topN !== undefined ? { topN: s.topN } : {}),
        })),
        formulas: starter.formulas.length > 0 ? starter.formulas : undefined,
      });
      expect(
        queryParse.success,
        `${starter.id}: plotQueryInputSchema failed: ${!queryParse.success ? queryParse.error.message : ""}`,
      ).toBe(true);
    }
  });

  it("validates every shipped formula statically with canonical breakdown keys", () => {
    for (const starter of SHIPPED_PLOT_STARTERS) {
      if (starter.formulas.length === 0) continue;

      const descriptors: PlotFormulaSeriesDescriptor[] = [];
      starter.series.forEach((s, idx) => {
        const meta = PLOT_METRIC_BY_ID.get(s.metric as PlotMetricId)!;
        const requestId = s.seriesKey ?? `s${idx}`;
        if (s.groupBy === "sleepStage") {
          for (const stageKey of ["asleepDeep", "asleepCore", "asleepREM"]) {
            descriptors.push({
              requestId,
              metric: meta.id,
              label: meta.label,
              unit: meta.unit,
              missingPolicy: meta.missingPolicy,
              aggregation: meta.defaultAggregation,
              additive: meta.additive,
              breakdownKey: stageKey,
              supportedGranularities: meta.supportedGranularities,
            });
          }
        } else {
          descriptors.push({
            requestId,
            metric: meta.id,
            label: meta.label,
            unit: meta.unit,
            missingPolicy: meta.missingPolicy,
            aggregation: meta.defaultAggregation,
            additive: meta.additive,
            supportedGranularities: meta.supportedGranularities,
          });
        }
      });

      for (const formula of starter.formulas) {
        const check = validateFormulaRequest(
          formula,
          descriptors,
          starter.granularity,
        );
        expect(
          check.valid,
          `${starter.id}/${formula.id}: ${check.reason ?? "invalid"}`,
        ).toBe(true);
        expect(check.inferredUnit).not.toBeNull();
      }
    }
  });

  it("covers every household plot domain and never leaks health starters when unauthorized", () => {
    const domainsWithShipped = new Set(
      SHIPPED_PLOT_STARTERS.map((s) => s.domain),
    );
    expect(domainsWithShipped).toEqual(
      new Set([
        "shipments",
        "finance",
        "health",
        "coaching",
        "household",
        "kitchen",
        "garden",
        "system",
      ]),
    );

    const unauthorized = filterPlotStarters({ healthAuthorized: false });
    expect(unauthorized.length).toBeGreaterThan(0);
    for (const starter of unauthorized) {
      expect(starter.requiresHealthAccess).toBe(false);
      for (const s of starter.series) {
        const meta = PLOT_METRIC_BY_ID.get(s.metric as PlotMetricId);
        expect(meta?.requiresHealthAccess).toBe(false);
      }
    }

    const searchHits = filterPlotStarters({
      domain: "shipments",
      query: "spread",
      healthAuthorized: false,
    });
    expect(searchHits.map((s) => s.id)).toEqual(
      expect.arrayContaining([
        "shipping-transit-spread",
        "shipping-order-to-delivery-spread",
      ]),
    );
  });

  it("reports synthetic invalid starter definitions via validateStartersAgainstMetrics", () => {
    const known = new Set(["expense.spending_net"]);
    const groupBys = new Map<string, readonly "vendor"[]>([
      ["expense.spending_net", ["vendor"]],
    ]);
    const base: PlotFormulaStarter = {
      id: "synthetic-valid",
      title: "Synthetic valid",
      description: "Valid synthetic starter.",
      domain: "finance",
      featured: false,
      availability: "available",
      defaultDays: 30,
      granularity: "day",
      layout: "overlay",
      compare: "none",
      requiresHealthAccess: false,
      series: [{ seriesKey: "net", metric: "expense.spending_net" }],
      formulas: [],
    };

    const errors = validateStartersAgainstMetrics(
      [
        base,
        { ...base }, // duplicate ID
        {
          ...base,
          id: "synthetic-unknown-metric",
          series: [{ metric: "nonexistent.metric" }],
        },
        {
          ...base,
          id: "synthetic-bad-group",
          series: [{ metric: "expense.spending_net", groupBy: "carrier" }],
        },
        {
          ...base,
          id: "synthetic-missing-reason",
          availability: "needs_base_measure",
        },
      ],
      known,
      groupBys,
    );

    expect(errors).toHaveLength(4);
    expect(errors.map((e) => e.starterId)).toEqual([
      "synthetic-valid",
      "synthetic-unknown-metric",
      "synthetic-bad-group",
      "synthetic-missing-reason",
    ]);
  });
});

describe("starter URL codec round-trip and repair handling", () => {
  it("round-trips every shipped starter with minimal override encoding", () => {
    for (const starter of SHIPPED_PLOT_STARTERS) {
      const encoded = encodeStarterUrlState({
        starterId: starter.id,
        from: "2026-01-01",
        to: "2026-03-31",
        granularity: starter.granularity,
        compare: starter.compare,
        layout: starter.layout,
        series: starter.series,
        formulas: starter.formulas,
      });

      expect(encoded.params.starter).toBe(starter.id);
      expect(encoded.params.series).toBeUndefined();
      expect(encoded.params.formula).toBeUndefined();
      expect(encoded.params.fv).toBeUndefined();
      expect(encoded.params.granularity).toBeUndefined();
      expect(encoded.params.compare).toBeUndefined();
      expect(encoded.params.layout).toBeUndefined();
      expect(encoded.exceedsRecommendedLength).toBe(false);

      const decoded = decodeStarterUrlState(
        encoded.params as Record<string, string | undefined>,
      );
      expect(decoded.ok, `failed decode for ${starter.id}`).toBe(true);
      expect(decoded.warnings).toEqual([]);
      expect(decoded.repairHint).toBeNull();
      expect(decoded.state).toEqual({
        starterId: starter.id,
        preset: undefined,
        from: "2026-01-01",
        to: "2026-03-31",
        granularity: starter.granularity,
        compare: starter.compare,
        layout: starter.layout,
        series: starter.series,
        formulas: starter.formulas,
      });
    }
  });

  it("handles unknown starter, invalid enums, malformed JSON, and flags oversized URLs", () => {
    const unknownStarter = decodeStarterUrlState({
      starter: "retired-starter-id",
      granularity: "quarter",
      compare: "invalid_mode",
      layout: "mosaic",
    });
    expect(unknownStarter.ok).toBe(false);
    expect(unknownStarter.repairHint).toContain("retired or unknown starter");
    expect(unknownStarter.warnings).toHaveLength(4);

    const badSeriesJson = decodeStarterUrlState({
      series: "[not-json",
    });
    expect(badSeriesJson.ok).toBe(false);
    expect(badSeriesJson.repairHint).toContain("truncated or corrupted");

    const invalidSeriesSchema = decodeStarterUrlState({
      series: JSON.stringify([{ metric: "" }]),
    });
    expect(invalidSeriesSchema.ok).toBe(false);
    expect(invalidSeriesSchema.warnings).toContain(
      "Ignored invalid series parameter.",
    );

    const invalidFormulaSchema = decodeStarterUrlState({
      fv: String(PLOT_FORMULA_URL_VERSION),
      formula: JSON.stringify({
        v: PLOT_FORMULA_URL_VERSION,
        formulas: [{ id: "bad", label: "Bad", expression: { nodes: [] } }],
      }),
    });
    expect(invalidFormulaSchema.ok).toBe(false);
    expect(invalidFormulaSchema.repairHint).toContain("failed validation");

    const longFormula = encodeStarterUrlState({
      series: [
        { seriesKey: "a", metric: "expense.spending_net" },
        { seriesKey: "b", metric: "expense.spending_gross" },
      ],
      formulas: [1, 2, 3, 4].map((n) => ({
        id: `custom-formula-${n}`,
        label: `Custom formula ${n} with a long descriptive label`,
        description: "x".repeat(220),
        expression: {
          nodes: [
            { op: "ref", requestId: "a", label: "Net spend series" },
            { op: "ref", requestId: "b", label: "Gross spend series" },
            { op: "sub", left: 0, right: 1 },
          ],
          root: 2,
        },
      })),
    });
    expect(longFormula.length).toBeGreaterThan(PLOT_FORMULA_URL_MAX_LENGTH);
    expect(longFormula.exceedsRecommendedLength).toBe(true);
  });

  it("elides default starter series and formulas regardless of key order or nullish groupBy", () => {
    const starter = SHIPPED_PLOT_STARTERS.find((s) => s.formulas.length > 0)!;
    const reorderedSeries = starter.series.map((s) => ({
      metric: s.metric,
      groupBy: s.groupBy ?? null,
      ...(s.topN !== undefined ? { topN: s.topN } : {}),
      ...(s.seriesKey ? { seriesKey: s.seriesKey } : {}),
    }));
    const reorderedFormulas = starter.formulas.map((f) => ({
      ...Object.fromEntries(Object.entries(f).reverse()),
      semanticTone: f.semanticTone ?? null,
    })) as typeof starter.formulas;
    const encoded = encodeStarterUrlState({
      starterId: starter.id,
      series: reorderedSeries,
      formulas: reorderedFormulas,
    });
    expect(encoded.params.series).toBeUndefined();
    expect(encoded.params.formula).toBeUndefined();
  });
});
