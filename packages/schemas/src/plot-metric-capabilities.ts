import { z } from "zod";

import type {
  CompiledEntityAnalyticsMeasure,
  PlotSourceId,
  PlotUnit,
  plotAggregationSchema,
} from "./plot-primitives";

/** Compatibility keys for cross-panel date filtering and highlight linking. */
export const plotDateBasisSchema = z.enum([
  "expense",
  "shipment_activity",
  "shipment_delivery",
  "health_day",
  "coaching_day",
  "utility_day",
  "ai_usage",
  "entity_record",
]);

const plotMetricTimeBasisSchema = z.object({
  /** Compatibility key used to guard cross-panel date filtering and linking. */
  basis: plotDateBasisSchema,
  /** Human-readable date or window basis shown in provenance disclosures. */
  label: z.string().min(1),
  /** Backing record date column when sourced from a table field. */
  field: z.string().min(1).optional(),
});

const plotMetricDrillKindSchema = z.enum([
  "entity_list",
  "expense_rows",
  "shipment_rows",
  "health_readings",
  "coaching_days",
  "none",
]);

const plotMetricDrillCapabilitySchema = z.object({
  supported: z.boolean(),
  kind: plotMetricDrillKindSchema,
  supportsPivot: z.boolean(),
  dateFilterId: z.string().min(1).optional(),
});
export type PlotMetricDrillCapability = z.infer<
  typeof plotMetricDrillCapabilitySchema
>;

const plotMetricFreshnessKindSchema = z.enum([
  "live_query",
  "live_replay",
  "synced_archive",
  "live_and_archived",
]);

const plotMetricFreshnessSchema = z.object({
  kind: plotMetricFreshnessKindSchema,
  label: z.string().min(1),
});
type PlotMetricFreshness = z.infer<typeof plotMetricFreshnessSchema>;

export const plotMetricCapabilitiesSchema = z.object({
  /** Unit of observation before time bucketing (e.g. "Expense allocation", "Coaching day"). */
  grain: z.string().min(1),
  timeBasis: plotMetricTimeBasisSchema,
  /** Inclusion/exclusion rule confirmed by the backing source provider. */
  eligibility: z.string().min(1),
  drill: plotMetricDrillCapabilitySchema,
  freshness: plotMetricFreshnessSchema,
});
export type PlotMetricCapabilities = z.infer<
  typeof plotMetricCapabilitiesSchema
>;

interface PlotMetricCapabilityInput {
  readonly source: PlotSourceId;
  readonly defaultAggregation: z.infer<typeof plotAggregationSchema>;
  readonly unit: PlotUnit;
  readonly countNoun: readonly [string, string];
}

function capitalize(value: string): string {
  return value.length > 0 ? value[0]!.toUpperCase() + value.slice(1) : value;
}

const LIVE_QUERY_FRESHNESS: PlotMetricFreshness = {
  kind: "live_query",
  label: "Live database read",
};

type SourceCapabilityResolver = (
  metric: PlotMetricCapabilityInput,
  entityMeasure?: CompiledEntityAnalyticsMeasure,
) => PlotMetricCapabilities;

/**
 * Source-descriptor capability resolvers confirmed against each server source
 * provider (`domains/plot/server/sources/*`). Derives grain, time basis,
 * eligibility, drill capability, and freshness without per-metric-ID tables.
 */
const SOURCE_CAPABILITY_RESOLVERS: Record<
  PlotSourceId,
  SourceCapabilityResolver
> = {
  entity: (metric, measure) => {
    const dateField = measure?.dateField;
    const dateFilterId = measure?.dateFilterId;
    return {
      grain: `${capitalize(metric.countNoun[0])} record`,
      timeBasis: {
        basis: "entity_record",
        label: "Record date",
        ...(dateField ? { field: dateField } : {}),
      },
      eligibility: dateField
        ? `Records dated within the selected period.`
        : "Non-deleted records with a populated record date.",
      drill: {
        supported: true,
        kind: "entity_list",
        supportsPivot: true,
        ...(dateFilterId ? { dateFilterId } : {}),
      },
      freshness: LIVE_QUERY_FRESHNESS,
    };
  },

  expense: (metric) => ({
    grain:
      metric.defaultAggregation === "count"
        ? "Distinct expense"
        : "Expense allocation",
    timeBasis: {
      basis: "expense",
      label: "Expense date",
      field: "date",
    },
    eligibility:
      "Expenses in the selected period. Future expenses are excluded by default.",
    drill: {
      supported: true,
      kind: "expense_rows",
      supportsPivot: true,
      dateFilterId: "date",
    },
    freshness: LIVE_QUERY_FRESHNESS,
  }),

  shipment: (metric, measure) => {
    if (metric.defaultAggregation === "count") {
      return {
        grain: "Shipment record",
        timeBasis: {
          basis: "shipment_activity",
          label: "Shipment activity date",
          field: measure?.dateField,
        },
        eligibility: "Shipments with activity in the selected period.",
        drill: {
          supported: true,
          kind: "entity_list",
          supportsPivot: true,
          dateFilterId: measure?.dateFilterId,
        },
        freshness: LIVE_QUERY_FRESHNESS,
      };
    }

    const isCarrierHours = metric.unit === "hours";
    return {
      grain: isCarrierHours
        ? "Verified carrier-transit shipment"
        : "Delivered incoming package",
      timeBasis: {
        basis: "shipment_delivery",
        label: "Delivery date cohort",
      },
      eligibility: isCarrierHours
        ? "Incoming packages with exact verified carrier possession and delivery timestamps."
        : "Incoming packages with confirmed delivery day and non-conflicting start evidence.",
      drill: {
        supported: true,
        kind: "shipment_rows",
        supportsPivot: false,
      },
      freshness: LIVE_QUERY_FRESHNESS,
    };
  },

  health: () => ({
    grain: "Household day",
    timeBasis: { basis: "health_day", label: "Health activity day" },
    eligibility:
      "Synced HealthKit readings grouped by household day. Days without readings stay blank.",
    drill: {
      supported: true,
      kind: "health_readings",
      supportsPivot: false,
    },
    freshness: {
      kind: "synced_archive",
      label: "Synced HealthKit archive",
    },
  }),

  coaching: () => ({
    grain: "Coaching day",
    timeBasis: {
      basis: "coaching_day",
      label: "Coaching log day",
    },
    eligibility:
      "Observed or modeled daily coaching state. Missing days stay blank. Replay covers up to 3,650 days.",
    drill: {
      supported: true,
      kind: "coaching_days",
      supportsPivot: false,
    },
    freshness: {
      kind: "live_replay",
      label: "Live coaching replay",
    },
  }),

  utility: () => ({
    grain: "Meter day",
    timeBasis: { basis: "utility_day", label: "Day of use" },
    eligibility:
      "Daily meter readings loaded by hand. Days without a reading stay blank, so a period with gaps reads low.",
    drill: { supported: false, kind: "none", supportsPivot: false },
    freshness: { kind: "synced_archive", label: "Loaded meter readings" },
  }),

  ai: (metric) => ({
    grain: "AI call",
    timeBasis: {
      basis: "ai_usage",
      label: "AI usage date",
    },
    eligibility:
      metric.unit === "usd"
        ? "Live and archived AI costs. Unpriced calls are reported separately."
        : "All live and archived AI calls, including calls without pricing.",
    drill: {
      supported: false,
      kind: "none",
      supportsPivot: false,
    },
    freshness: {
      kind: "live_and_archived",
      label: "Live + archived usage",
    },
  }),
};

export function derivePlotMetricCapabilities(
  metric: PlotMetricCapabilityInput,
  entityMeasure?: CompiledEntityAnalyticsMeasure,
): PlotMetricCapabilities {
  return SOURCE_CAPABILITY_RESOLVERS[metric.source](metric, entityMeasure);
}
