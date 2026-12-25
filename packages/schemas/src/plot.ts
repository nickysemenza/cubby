import { z } from "zod";

import { entitySchema, type Entity } from "./entity-core";
import { ENTITY_ANALYTICS_MEASURES } from "./generated/entity-analytics-measures.gen";
import {
  ledgerPartyShortcode,
  outingShortcode,
  projectShortcode,
  shortcodeSchema,
  spendingCategoryShortcode,
  vendorShortcode,
} from "./identifiers";
import { contributionRole } from "./ledger-party-fields";
import { outingKindSchema } from "./outing-fields";
import { partyFilter } from "./pagination";
import {
  PLOT_FORMULA_MAX_FORMULAS,
  plotFormulaRequestSchema,
  plotFormulaSeriesOutSchema,
} from "./plot-formula";
import {
  plotShipmentRowsInputSchema as shipmentRows,
  type PlotShipmentRowsInput,
} from "./plot-shipment-rows";
export {
  plotShipmentRowsOutputSchema,
  type PlotShipmentRowsInput,
  type PlotShipmentRowsOutput,
  type PlotShipmentRow,
} from "./plot-shipment-rows";
export * from "./plot-formula";
export * from "./plot-formula-eval";
export * from "./plot-formula-starters";
export * from "./plot-metric-capabilities";
import {
  plotMetricCapabilitiesSchema,
  derivePlotMetricCapabilities,
} from "./plot-metric-capabilities";
import {
  plotAggregationSchema,
  plotCompareModeSchema,
  plotDefaultChartSchema,
  plotDomainSchema,
  plotFilterKeySchema,
  plotGranularitySchema,
  plotGroupBySchema,
  plotLayoutModeSchema,
  plotMissingPolicySchema,
  plotSemanticToneSchema,
  plotSeriesRoleSchema,
  plotSourceIdSchema,
  plotUnitSchema,
  type CompiledEntityAnalyticsMeasure,
  type PlotCompareMode,
  type PlotDomain,
  type PlotFilterKey,
  type PlotGranularity,
  type PlotGroupBy,
  type PlotLayoutMode,
  type PlotSemanticTone,
  type PlotSourceId,
  type PlotUnit,
} from "./plot-primitives";

export const ENTITY_ANALYTICS_MEASURE_BY_ID: ReadonlyMap<
  string,
  CompiledEntityAnalyticsMeasure
> = new Map(ENTITY_ANALYTICS_MEASURES.map((measure) => [measure.id, measure]));

export {
  ENTITY_ANALYTICS_MEASURES,
  plotCompareModeSchema,
  plotGranularitySchema,
  plotLayoutModeSchema,
  type CompiledEntityAnalyticsMeasure,
  type PlotCompareMode,
  type PlotDomain,
  type PlotGranularity,
  type PlotGroupBy,
  type PlotLayoutMode,
  type PlotSemanticTone,
  type PlotSourceId,
  type PlotUnit,
};

export type ShipmentTimingBasis = PlotShipmentRowsInput["basis"];

export const SHIPMENT_TIMING_METRICS = [
  {
    id: "shipment.order_to_delivery_p50_days",
    basis: "order",
    quantile: 0.5,
    label: "Order to package delivery (p50)",
    shortLabel: "Order wait p50",
    description:
      "Median calendar days from purchase date to delivery per incoming package, grouped by delivery date.",
  },
  {
    id: "shipment.order_to_delivery_p90_days",
    basis: "order",
    quantile: 0.9,
    label: "Order to package delivery (p90)",
    shortLabel: "Order wait p90",
    description:
      "90th percentile calendar days from purchase date to delivery per incoming package, grouped by delivery date.",
  },
  {
    id: "shipment.notice_to_delivery_p50_days",
    basis: "notice",
    quantile: 0.5,
    label: "Shipping notice to package delivery (p50)",
    shortLabel: "Shipping notice wait p50",
    description:
      "Median calendar days from first shipping notice to delivery per incoming package, grouped by delivery date.",
  },
  {
    id: "shipment.notice_to_delivery_p90_days",
    basis: "notice",
    quantile: 0.9,
    label: "Shipping notice to package delivery (p90)",
    shortLabel: "Shipping notice wait p90",
    description:
      "90th percentile calendar days from first shipping notice to delivery per incoming package, grouped by delivery date.",
  },
  {
    id: "shipment.transit_p50_hours",
    basis: "carrier",
    quantile: 0.5,
    label: "Median carrier transit time",
    shortLabel: "Transit p50",
    description:
      "Median hours from verified carrier possession to verified delivery (evidence-backed observations only).",
  },
  {
    id: "shipment.transit_p90_hours",
    basis: "carrier",
    quantile: 0.9,
    label: "p90 carrier transit time",
    shortLabel: "Transit p90",
    description:
      "90th-percentile hours from verified carrier possession to verified delivery.",
  },
] as const satisfies readonly {
  readonly id: `shipment.${string}`;
  readonly basis: ShipmentTimingBasis;
  readonly quantile: 0.5 | 0.9;
  readonly label: string;
  readonly shortLabel: string;
  readonly description: string;
}[];

export type ShipmentTimingMetric = (typeof SHIPMENT_TIMING_METRICS)[number];
export const SHIPMENT_TIMING_METRIC_BY_ID: ReadonlyMap<
  string,
  ShipmentTimingMetric
> = new Map(SHIPMENT_TIMING_METRICS.map((metric) => [metric.id, metric]));

/** @public Stable names for Swift plot models. */
export { plotSemanticToneSchema, plotSeriesRoleSchema, plotUnitSchema };

export const plotMetricIdSchema = z.enum([
  // Finance (backed exclusively by Expense derived reads)
  "expense.spending_net",
  "expense.spending_gross",
  "expense.spending_credits",
  "expense.spending_cumulative",
  "expense.spending_count",
  // Coaching (backed by live coaching replay)
  "coaching.trend_weight",
  "coaching.scale_weight",
  "coaching.expenditure",
  "coaching.intake",
  "coaching.protein",
  "coaching.carbs",
  "coaching.fat",
  "coaching.fiber",
  // HealthKit (backed by health archive + sleep interval union)
  "health.sleep_duration",
  "health.sleep_stages",
  "health.steps",
  "health.active_energy",
  "health.resting_hr",
  "health.sleeping_hr",
  "health.hrv",
  "health.exercise_minutes",
  "health.body_fat",
  // Utilities (backed by daily meter readings)
  "utility.electricity",
  "utility.electricity_peak",
  "utility.electricity_off_peak",
  "utility.gas",
  "utility.water",
  "utility.sewer",
  // Shipments (evidence-backed timeline & transit percentiles)
  ...SHIPMENT_TIMING_METRICS.map(({ id }) => id),
  // System / AI
  "ai.charged_cost",
  "ai.standard_cost",
  "ai.calls_count",
  ...ENTITY_ANALYTICS_MEASURES.map(({ id }) => id),
]);
export type PlotMetricId = z.infer<typeof plotMetricIdSchema>;

const plotSeriesFiltersSchema = z
  .object({
    /** When set with `groupBy: "spendingCategory"`, drills into direct children + direct parent spend. */
    spendingCategoryParent: spendingCategoryShortcode.optional(),
    spendingCategory: spendingCategoryShortcode.optional(),
    vendor: vendorShortcode.optional(),
    project: projectShortcode.optional(),
    carrier: vendorShortcode.optional(),
    costType: z.string().min(1).optional(),
    lineKind: z.string().min(1).optional(),
    includeFuture: z.boolean().optional(),
    beneficiaries: z.array(z.string().min(1)).min(1).max(32).optional(),
    funders: z.array(z.string().min(1)).min(1).max(32).optional(),
    attributionRole: contributionRole.optional(),
    effectiveHouseholdSplit: z.boolean().optional(),
    member: ledgerPartyShortcode.optional(),
    purpose: z.string().min(1).optional(),
    trigger: z.string().min(1).optional(),
    status: z.string().min(1).optional(),
    routine: z.boolean().optional(),
    ledgerPartyId: partyFilter(ledgerPartyShortcode).optional(),
    vendorId: vendorShortcode.optional(),
    classification: z.string().min(1).optional(),
    importOutcome: z.string().min(1).optional(),
    plantId: shortcodeSchema("plant").optional(),
    locationId: shortcodeSchema("location").optional(),
    outcome: z.string().min(1).optional(),
    accountId: shortcodeSchema("financialAccount").optional(),
    kind: z.string().min(1).optional(),
    proofTier: z.string().min(1).optional(),
  })
  .optional();

export const plotSeriesRequestSchema = z.object({
  seriesKey: z.string().min(1).max(64).optional(),
  metric: plotMetricIdSchema,
  groupBy: plotGroupBySchema.nullish(),
  dimensions: z.array(plotGroupBySchema).min(1).max(3).optional(),
  topN: z.number().int().min(1).max(20).optional(),
  filters: plotSeriesFiltersSchema,
});
export type PlotSeriesRequest = z.infer<typeof plotSeriesRequestSchema>;

function isValidCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  if (!y || !m || !d || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

function calendarDaysBetween(from: string, to: string): number {
  const [fy, fm, fd] = from.split("-").map(Number);
  const [ty, tm, td] = to.split("-").map(Number);
  return Math.round(
    (Date.UTC(ty!, tm! - 1, td) - Date.UTC(fy!, fm! - 1, fd)) / 86_400_000,
  );
}

const MAX_PLOT_SPAN_DAYS = 7305;

const plainDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD date")
  .refine(isValidCalendarDate, "Expected a valid calendar date");

function validatePlotDateRange(
  input: { dateFrom: string; dateTo: string },
  ctx: z.RefinementCtx,
) {
  if (input.dateFrom > input.dateTo) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["dateTo"],
      message: "dateTo must be on or after dateFrom",
    });
    return;
  }
  if (calendarDaysBetween(input.dateFrom, input.dateTo) > MAX_PLOT_SPAN_DAYS) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["dateTo"],
      message: `Date range cannot exceed ${MAX_PLOT_SPAN_DAYS} days`,
    });
  }
}

export const plotShipmentRowsInputSchema = shipmentRows.superRefine(
  validatePlotDateRange,
);

/** Outings stay on their own calendar and never become metric samples. */
export const plotEventsInputSchema = z
  .strictObject({
    dateFrom: plainDateSchema,
    dateTo: plainDateSchema,
    member: ledgerPartyShortcode.optional(),
  })
  .superRefine(validatePlotDateRange);
export type PlotEventsInput = z.infer<typeof plotEventsInputSchema>;

export const plotEventsOutputSchema = z.object({
  events: z.array(
    z.object({
      outingId: outingShortcode,
      name: z.string(),
      kind: outingKindSchema,
      start: plainDateSchema,
      end: plainDateSchema,
      attendedSetDates: z.array(plainDateSchema),
    }),
  ),
});
export type PlotEventsOutput = z.infer<typeof plotEventsOutputSchema>;

export const plotQueryInputSchema = z
  .object({
    dateFrom: plainDateSchema,
    dateTo: plainDateSchema,
    granularity: plotGranularitySchema.default("month"),
    compare: plotCompareModeSchema.default("none"),
    /** When true, trims leading empty buckets and advances `dateFrom` to the first populated bucket. */
    trimLeadingEmpty: z.boolean().optional(),
    /** Separate household-wide bank evidence for the displayed dates. */
    includeUnmatchedSpending: z.boolean().optional(),
    /** Request every named group for a paged ledger, subject to the query cell budget. */
    exactPivot: z.boolean().optional(),
    series: z.array(plotSeriesRequestSchema).min(1).max(6),
    formulas: z
      .array(plotFormulaRequestSchema)
      .max(PLOT_FORMULA_MAX_FORMULAS)
      .optional(),
  })
  .superRefine(validatePlotDateRange)
  .superRefine(({ series, formulas }, ctx) => {
    const keys = new Set<string>();
    series.forEach((request, index) => {
      const key = request.seriesKey ?? `s${index}`;
      if (keys.has(key))
        ctx.addIssue({
          code: "custom",
          path: ["series", index, "seriesKey"],
          message: "Each measure needs a unique key.",
        });
      keys.add(key);
      const dimensions = request.dimensions;
      if (!dimensions) return;
      if (request.groupBy || new Set(dimensions).size !== dimensions.length) {
        ctx.addIssue({
          code: "custom",
          path: ["series", index, "dimensions"],
          message:
            "Choose each dimension once and omit groupBy when using dimensions.",
        });
      }
    });
    const ids = new Set<string>();
    formulas?.forEach((formula, index) => {
      if (keys.has(formula.id) || ids.has(formula.id))
        ctx.addIssue({
          code: "custom",
          path: ["formulas", index, "id"],
          message: "Choose a unique formula ID.",
        });
      ids.add(formula.id);
      formula.expression.nodes.forEach((node, position) => {
        if (node.op === "ref" && !keys.has(node.requestId))
          ctx.addIssue({
            code: "custom",
            path: [
              "formulas",
              index,
              "expression",
              "nodes",
              position,
              "requestId",
            ],
            message: "Add the referenced measure to this query first.",
          });
      });
    });
  });
export type PlotQueryInput = z.infer<typeof plotQueryInputSchema>;

/** @public Shared time bucket in generated Swift plot models. */
export const plotBucketSchema = z.object({
  key: z.string(),
  label: z.string(),
  start: plainDateSchema,
  end: plainDateSchema,
  isPartial: z.boolean(),
});
export type PlotBucket = z.infer<typeof plotBucketSchema>;

const plotSparklineMetrics = {
  "expense.spending_net": [
    "spendingCategory",
    "vendor",
    "project",
    "beneficiary",
    "funder",
  ],
  "expense.spending_gross": [
    "spendingCategory",
    "vendor",
    "project",
    "beneficiary",
    "funder",
  ],
  "purchase.count": ["vendor"],
  "financialTransaction.count": ["accountId"],
  "run.count": ["purpose"],
  "email.count": ["vendor"],
} as const;

export const plotSparklinesInputSchema = z
  .object({
    metric: z.enum([
      "expense.spending_net",
      "expense.spending_gross",
      "purchase.count",
      "financialTransaction.count",
      "run.count",
      "email.count",
    ]),
    dimension: plotGroupBySchema.extract([
      "spendingCategory",
      "vendor",
      "accountId",
      "purpose",
      "project",
      "beneficiary",
      "funder",
    ]),
    /** Match the directly recorded category and net spend used by Finance anomalies. */
    categoryMode: z.literal("exact").optional(),
    ids: z.array(z.string().min(1)).min(1).max(100),
    dateFrom: plainDateSchema,
    dateTo: plainDateSchema,
    granularity: plotGranularitySchema.default("month"),
    filters: plotSeriesFiltersSchema,
  })
  .superRefine((input, ctx) => {
    validatePlotDateRange(input, ctx);
    const dimensions: readonly string[] = plotSparklineMetrics[input.metric];
    if (!dimensions.includes(input.dimension)) {
      ctx.addIssue({
        code: "custom",
        path: ["dimension"],
        message: "Dimension is unavailable for this metric.",
      });
    }
    const exactCategoryAllowedFilters = new Set([
      "beneficiaries",
      "funders",
      "attributionRole",
      "effectiveHouseholdSplit",
    ]);
    if (
      input.categoryMode === "exact" &&
      (input.metric !== "expense.spending_net" ||
        input.dimension !== "spendingCategory" ||
        Object.entries(input.filters ?? {}).some(
          ([key, value]) =>
            value !== undefined && !exactCategoryAllowedFilters.has(key),
        ))
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["categoryMode"],
        message:
          "Exact categories require net spend by spending category (optionally scoped by attribution).",
      });
    }
  });

export const plotSparklinesOutputSchema = z.object({
  asOfDate: plainDateSchema,
  buckets: z.array(plotBucketSchema),
  unit: plotUnitSchema,
  seriesById: z.record(
    z.string(),
    z.object({
      values: z.array(z.number().nullable()),
      total: z.number(),
      min: z.number().nullable(),
      p50: z.number().nullable(),
      max: z.number().nullable(),
      latest: z.number().nullable(),
      priorPeriodDeltaPct: z.number().nullable(),
    }),
  ),
});
export type PlotSparklinesInput = z.infer<typeof plotSparklinesInputSchema>;
export type PlotSparklinesOutput = z.infer<typeof plotSparklinesOutputSchema>;

/** Typed filter item matching `savedViews.filters` (`{ id, value }`). */
const plotDrillFilterSchema = z.object({
  id: z.string().min(1),
  value: z.union([z.string(), z.array(z.string()), z.boolean()]),
});
export type PlotDrillFilter = z.infer<typeof plotDrillFilterSchema>;

/** @public Generated drill target for an entity list or kernel pivot. */
export const plotDrillTargetSchema = z.object({
  entity: entitySchema,
  filters: z.array(plotDrillFilterSchema),
  /** True when the entity list supports opening this slice directly in Pivot view. */
  supportsPivot: z.boolean(),
  /** Optional entity grouping field key to pre-select when opening as Pivot. */
  pivotGroupBy: z.string().min(1).optional(),
  /** Optional date filter descriptor columnId for narrowing a drill target to a clicked bucket. */
  dateFilterId: z.string().min(1).optional(),
});
export type PlotDrillTarget = z.infer<typeof plotDrillTargetSchema>;

const plotSeriesMetaSchema = z
  .object({
    grossCents: z.number().int().optional(),
    creditsCents: z.number().int().optional(),
    unpricedCount: z.number().int().nonnegative().optional(),
    /** Cents in this spending-category total that rest on saved AI suggestions
     * nobody confirmed. Absent when none do. */
    suggestedCents: z.number().int().optional(),
    /** True when `compareTotal` includes such suggestions. Absent otherwise. */
    compareSuggested: z.boolean().optional(),
    sampleCount: z.number().int().nonnegative().optional(),
    sampleCounts: z.array(z.number().int().nonnegative()).optional(),
    eligibleCounts: z.array(z.number().int().nonnegative()).optional(),
    /** Compact per-bucket 31-bit day-of-bucket coverage bitmask (week/month grain only). */
    dayMasks: z.array(z.number().int().min(0).max(0x7fffffff)).optional(),
    exclusions: z
      .array(
        z.object({ reason: z.string(), count: z.number().int().nonnegative() }),
      )
      .optional(),
    quality: z
      .array(
        z.enum(["observed", "missing", "partial", "estimated", "projected"]),
      )
      .optional(),
    positiveShareDenominatorCents: z.number().int().nonnegative().optional(),
  })
  .optional();

const plotSeriesOutSchema = z.object({
  path: z
    .array(
      z.object({
        dimension: plotGroupBySchema,
        key: z.string(),
        label: z.string(),
      }),
    )
    .max(3)
    .optional(),
  id: z.string(),
  requestId: z.string(),
  metric: plotMetricIdSchema,
  label: z.string(),
  unit: plotUnitSchema,
  missingPolicy: plotMissingPolicySchema,
  aggregation: plotAggregationSchema,
  /** Semantic role — clients map role + rank + semanticTone to Orchard/Swift styles. */
  role: plotSeriesRoleSchema,
  /** Stable 0-based palette rank within the query/breakdown for named series. */
  rank: z.number().int().nonnegative(),
  /** True when sibling series in a breakdown form a meaningful additive whole (Donut / 100% share safe). */
  additive: z.boolean(),
  /** Singular/plural noun for `count` samples (e.g. ["shipment", "shipments"], ["night", "nights"]). */
  countNoun: z.tuple([z.string().min(1), z.string().min(1)]),
  /** Optional domain-meaningful tone override resolved locally by each client. */
  semanticTone: plotSemanticToneSchema.nullable(),
  breakdownKey: z.string().nullable(),
  breakdownLabel: z.string().nullable(),
  emoji: z.string().nullable(),
  values: z.array(z.number().nullable()),
  compareValues: z.array(z.number().nullable()).nullable(),
  total: z.number().nullable(),
  compareTotal: z.number().nullable(),
  count: z.number().int().nonnegative().nullable(),
  drill: plotDrillTargetSchema.nullable(),
  meta: plotSeriesMetaSchema,
});
export type PlotSeriesOut = z.infer<typeof plotSeriesOutSchema>;

export const plotQueryOutputSchema = z.object({
  unmatchedSpending: z
    .object({
      count: z.number().int().nonnegative(),
      netCents: z.number().int(),
    })
    .optional(),
  dateFrom: plainDateSchema,
  dateTo: plainDateSchema,
  granularity: plotGranularitySchema,
  compare: plotCompareModeSchema,
  compareRange: z
    .object({
      dateFrom: plainDateSchema,
      dateTo: plainDateSchema,
    })
    .nullable(),
  buckets: z.array(plotBucketSchema),
  series: z.array(plotSeriesOutSchema),
  formulas: z.array(plotFormulaSeriesOutSchema).optional(),
  warnings: z.array(z.string()),
});
export type PlotQueryOutput = z.infer<typeof plotQueryOutputSchema>;

const plotMetricDescriptorSchema = z.object({
  id: plotMetricIdSchema,
  source: plotSourceIdSchema,
  label: z.string(),
  shortLabel: z.string(),
  domain: plotDomainSchema,
  description: z.string(),
  unit: plotUnitSchema,
  missingPolicy: plotMissingPolicySchema,
  defaultAggregation: plotAggregationSchema,
  defaultChart: plotDefaultChartSchema,
  additive: z.boolean(),
  cumulative: z.boolean().optional(),
  countNoun: z.tuple([z.string().min(1), z.string().min(1)]),
  entity: entitySchema.optional(),
  supportedGranularities: z.array(plotGranularitySchema),
  supportedGroupBys: z.array(plotGroupBySchema),
  supportedFilters: z.array(plotFilterKeySchema),
  requiresHealthAccess: z.boolean(),
  supportsCompare: z.boolean(),
  ...plotMetricCapabilitiesSchema.partial().shape,
});
export type PlotMetricDescriptor = z.infer<typeof plotMetricDescriptorSchema>;

const plotPresetSchema = z.object({
  id: z.string(),
  title: z.string(),
  subtitle: z.string(),
  domain: plotDomainSchema,
  featured: z.boolean(),
  defaultDays: z.number().int().positive(),
  granularity: plotGranularitySchema,
  layout: plotLayoutModeSchema,
  compare: plotCompareModeSchema,
  series: z.array(plotSeriesRequestSchema).min(1).max(6),
});
export type PlotPreset = z.infer<typeof plotPresetSchema>;

export const plotCatalogInputSchema = z
  .object({
    member: ledgerPartyShortcode.optional(),
  })
  .optional();

export const plotCatalogOutputSchema = z.object({
  metrics: z.array(plotMetricDescriptorSchema),
  presets: z.array(plotPresetSchema),
  healthAuthorized: z.boolean(),
});
export type PlotCatalogOutput = z.infer<typeof plotCatalogOutputSchema>;

const FINANCE_FILTERS: PlotFilterKey[] = [
  "spendingCategoryParent",
  "spendingCategory",
  "vendor",
  "project",
  "costType",
  "lineKind",
  "includeFuture",
  "beneficiaries",
  "funders",
  "attributionRole",
  "effectiveHouseholdSplit",
];
const MEMBER_FILTERS: PlotFilterKey[] = ["member"];
const SHIPMENT_FILTERS: PlotFilterKey[] = ["carrier"];
const NO_FILTERS: PlotFilterKey[] = [];

const ENTITY_PLOT_METRICS: readonly PlotMetricDescriptor[] =
  ENTITY_ANALYTICS_MEASURES.map((measure) => ({
    id: measure.id as PlotMetricId,
    source: measure.id === "shipment.count" ? "shipment" : "entity",
    label: measure.label,
    shortLabel: measure.shortLabel,
    domain: measure.domain,
    description: measure.description,
    unit: measure.value === "count" ? "count" : measure.value.unit,
    missingPolicy: "zero",
    defaultAggregation: measure.value === "count" ? "count" : "sum",
    defaultChart: measure.defaultChart,
    additive: true,
    countNoun: [measure.countNoun[0], measure.countNoun[1]],
    entity: measure.entity as Entity,
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: measure.dimensions.map((d) => d.groupBy),
    supportedFilters: measure.filters.map((f) => f.key),
    requiresHealthAccess: false,
    supportsCompare: measure.supportsCompare,
  }));

const LOGGED_NUTRITION_ELIGIBILITY =
  "Complete or fasting coaching days only. Partial and unlogged days stay blank. Replay covers up to 3,650 days.";
const UTILITY_METRIC: Pick<
  PlotMetricDescriptor,
  | "source"
  | "domain"
  | "missingPolicy"
  | "defaultAggregation"
  | "defaultChart"
  | "additive"
  | "countNoun"
  | "supportedGranularities"
  | "supportedGroupBys"
  | "supportedFilters"
  | "requiresHealthAccess"
  | "supportsCompare"
> = {
  source: "utility",
  domain: "household",
  missingPolicy: "gap",
  defaultAggregation: "sum",
  defaultChart: "bar",
  additive: true,
  countNoun: ["day", "days"],
  supportedGranularities: ["day", "week", "month"],
  supportedGroupBys: [],
  supportedFilters: [],
  requiresHealthAccess: false,
  supportsCompare: true,
};

const SLEEP_WINDOW = {
  grain: "Sleep night",
  timeBasis: { basis: "health_day", label: "Wake date (18:00–18:00 local)" },
  eligibility:
    "Overlapping sleep intervals count once per wake date. Nights without readings stay blank.",
} as const;

/** Canonical typed metric catalog shared across Web, Apple, and MCP. */
const RAW_PLOT_METRICS: readonly PlotMetricDescriptor[] = [
  // Finance (Expense provider)
  {
    id: "expense.spending_net",
    source: "expense",
    label: "Net spending",
    shortLabel: "Net spend",
    domain: "finance",
    description:
      "Allocation-backed net spend (SUM(Expense.cost), settled + credits, integer cents).",
    unit: "currency_cents",
    missingPolicy: "zero",
    defaultAggregation: "sum",
    defaultChart: "stacked_bar",
    additive: true,
    countNoun: ["expense", "expenses"],
    entity: "expense",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [
      "spendingCategory",
      "vendor",
      "project",
      "costType",
      "trade",
      "beneficiary",
      "funder",
    ],
    supportedFilters: FINANCE_FILTERS,
    requiresHealthAccess: false,
    supportsCompare: true,
  },
  {
    id: "expense.spending_gross",
    source: "expense",
    label: "Gross spending",
    shortLabel: "Gross spend",
    domain: "finance",
    description: "Positive spend before credits and refunds (integer cents).",
    unit: "currency_cents",
    missingPolicy: "zero",
    defaultAggregation: "sum",
    defaultChart: "bar",
    additive: true,
    countNoun: ["expense", "expenses"],
    entity: "expense",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [
      "spendingCategory",
      "vendor",
      "project",
      "costType",
      "trade",
      "beneficiary",
      "funder",
    ],
    supportedFilters: FINANCE_FILTERS,
    requiresHealthAccess: false,
    supportsCompare: true,
  },
  {
    id: "expense.spending_credits",
    source: "expense",
    label: "Credits & refunds",
    shortLabel: "Credits",
    domain: "finance",
    description: "Negative adjustments, refunds, and credits (integer cents).",
    unit: "currency_cents",
    missingPolicy: "zero",
    defaultAggregation: "sum",
    defaultChart: "bar",
    additive: true,
    countNoun: ["expense", "expenses"],
    entity: "expense",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [
      "spendingCategory",
      "vendor",
      "project",
      "costType",
      "trade",
      "beneficiary",
      "funder",
    ],
    supportedFilters: FINANCE_FILTERS,
    requiresHealthAccess: false,
    supportsCompare: true,
  },
  {
    id: "expense.spending_cumulative",
    source: "expense",
    label: "Cumulative net spending",
    shortLabel: "Cumulative",
    domain: "finance",
    description: "Running cumulative net spending over the selected window.",
    unit: "currency_cents",
    missingPolicy: "zero",
    defaultAggregation: "sum",
    defaultChart: "area",
    additive: false,
    cumulative: true,
    countNoun: ["expense", "expenses"],
    entity: "expense",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: ["beneficiary", "funder"],
    supportedFilters: FINANCE_FILTERS,
    requiresHealthAccess: false,
    supportsCompare: true,
  },
  {
    id: "expense.spending_count",
    source: "expense",
    label: "Expense count",
    shortLabel: "Expenses",
    domain: "finance",
    description: "Distinct expenses recorded in each bucket.",
    unit: "count",
    missingPolicy: "zero",
    defaultAggregation: "count",
    defaultChart: "bar",
    additive: true,
    countNoun: ["expense", "expenses"],
    entity: "expense",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [
      "spendingCategory",
      "vendor",
      "project",
      "costType",
      "trade",
      "beneficiary",
      "funder",
    ],
    supportedFilters: FINANCE_FILTERS,
    requiresHealthAccess: false,
    supportsCompare: true,
  },
  // Coaching provider
  {
    id: "coaching.trend_weight",
    source: "coaching",
    label: "Trend weight",
    shortLabel: "Trend wt",
    domain: "coaching",
    description:
      "Adaptive smoothed trend weight from live coaching replay (lb).",
    unit: "pounds",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "line",
    additive: false,
    countNoun: ["day", "days"],
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: true,
  },
  {
    id: "coaching.scale_weight",
    source: "coaching",
    label: "Scale weight",
    shortLabel: "Scale wt",
    domain: "coaching",
    description: "Measured scale weigh-ins (lb). Missing days remain blank.",
    unit: "pounds",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "line",
    additive: false,
    countNoun: ["weigh-in", "weigh-ins"],
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: true,
  },
  {
    id: "coaching.expenditure",
    source: "coaching",
    label: "Adaptive expenditure",
    shortLabel: "Expenditure",
    domain: "coaching",
    description: "Estimated daily energy expenditure (kcal/day).",
    unit: "kcal",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "line",
    additive: false,
    countNoun: ["day", "days"],
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: true,
  },
  {
    id: "coaching.intake",
    eligibility: LOGGED_NUTRITION_ELIGIBILITY,
    source: "coaching",
    label: "Logged calorie intake",
    shortLabel: "Calories in",
    domain: "coaching",
    description: "Complete and fasting daily calorie intake (kcal/day).",
    unit: "kcal",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "bar",
    additive: false,
    countNoun: ["day", "days"],
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: true,
  },
  {
    id: "coaching.protein",
    eligibility: LOGGED_NUTRITION_ELIGIBILITY,
    source: "coaching",
    label: "Protein intake",
    shortLabel: "Protein",
    domain: "coaching",
    description: "Daily logged protein (grams).",
    unit: "grams",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "bar",
    additive: false,
    countNoun: ["day", "days"],
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: false,
  },
  {
    id: "coaching.carbs",
    eligibility: LOGGED_NUTRITION_ELIGIBILITY,
    source: "coaching",
    label: "Carbohydrate intake",
    shortLabel: "Carbs",
    domain: "coaching",
    description: "Daily logged carbohydrates (grams).",
    unit: "grams",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "bar",
    additive: false,
    countNoun: ["day", "days"],
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: false,
  },
  {
    id: "coaching.fat",
    eligibility: LOGGED_NUTRITION_ELIGIBILITY,
    source: "coaching",
    label: "Fat intake",
    shortLabel: "Fat",
    domain: "coaching",
    description: "Daily logged fat (grams).",
    unit: "grams",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "bar",
    additive: false,
    countNoun: ["day", "days"],
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: false,
  },
  {
    id: "coaching.fiber",
    eligibility: LOGGED_NUTRITION_ELIGIBILITY,
    source: "coaching",
    label: "Fiber intake",
    shortLabel: "Fiber",
    domain: "coaching",
    description: "Daily logged fiber (grams).",
    unit: "grams",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "bar",
    additive: false,
    countNoun: ["day", "days"],
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: false,
  },
  // Utilities provider
  {
    id: "utility.electricity",
    ...UTILITY_METRIC,
    label: "Electricity",
    shortLabel: "Electricity",
    description: "Electricity used each day (kWh).",
    unit: "kilowatt_hours",
  },
  {
    id: "utility.electricity_peak",
    ...UTILITY_METRIC,
    label: "Peak electricity",
    shortLabel: "Peak power",
    description:
      "Electricity used in the rate plan's peak hours (kWh). Days with only a daily total stay blank.",
    unit: "kilowatt_hours",
  },
  {
    id: "utility.electricity_off_peak",
    ...UTILITY_METRIC,
    label: "Off-peak electricity",
    shortLabel: "Off-peak power",
    description:
      "Electricity used outside the rate plan's peak hours (kWh). Days with only a daily total stay blank.",
    unit: "kilowatt_hours",
  },
  {
    id: "utility.gas",
    ...UTILITY_METRIC,
    label: "Gas",
    shortLabel: "Gas",
    description: "Gas used each day (therms).",
    unit: "therms",
  },
  {
    id: "utility.water",
    ...UTILITY_METRIC,
    label: "Water",
    shortLabel: "Water",
    description: "Water used each day (gallons).",
    unit: "gallons",
  },
  {
    id: "utility.sewer",
    ...UTILITY_METRIC,
    label: "Sewer",
    shortLabel: "Sewer",
    description:
      "Sewer discharge as it is billed, 90% of metered water (gallons).",
    unit: "gallons",
  },
  // HealthKit provider
  {
    id: "health.sleep_duration",
    ...SLEEP_WINDOW,
    source: "health",
    label: "Sleep duration",
    shortLabel: "Sleep",
    domain: "health",
    description:
      "Total measured asleep duration per wake date (18:00–18:00 local window, overlapping interval union, hours).",
    unit: "hours",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "bar",
    additive: false,
    countNoun: ["night", "nights"],
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: true,
  },
  {
    id: "health.sleep_stages",
    ...SLEEP_WINDOW,
    source: "health",
    label: "Sleep stages",
    shortLabel: "Sleep stages",
    domain: "health",
    description:
      "Measured REM, Deep, Core, Unspecified asleep, and Awake duration per wake date (hours, conflict-resolved union).",
    unit: "hours",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "stacked_bar",
    additive: true,
    countNoun: ["night", "nights"],
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: ["sleepStage"],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: true,
  },
  {
    id: "health.steps",
    source: "health",
    label: "Steps",
    shortLabel: "Steps",
    domain: "health",
    description: "Daily step count from HealthKit (missing days stay blank).",
    unit: "steps",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "bar",
    additive: false,
    countNoun: ["day", "days"],
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: true,
  },
  {
    id: "health.active_energy",
    source: "health",
    label: "Active energy burned",
    shortLabel: "Active kcal",
    domain: "health",
    description: "Daily active energy burned (kcal, unit-normalized).",
    unit: "kcal",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "bar",
    additive: false,
    countNoun: ["day", "days"],
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: true,
  },
  {
    id: "health.resting_hr",
    source: "health",
    label: "Resting heart rate",
    shortLabel: "Resting HR",
    domain: "health",
    description: "Daily average resting heart rate (bpm).",
    unit: "bpm",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "line",
    additive: false,
    countNoun: ["day", "days"],
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: true,
  },
  {
    id: "health.sleeping_hr",
    ...SLEEP_WINDOW,
    eligibility:
      "Heart rate readings taken while asleep, averaged in 5-minute steps so a device that samples more often does not count more. Nights without sleep or heart rate readings stay blank.",
    source: "health",
    label: "Sleeping heart rate",
    shortLabel: "Sleeping HR",
    domain: "health",
    description:
      "Average heart rate while asleep per wake date (bpm), calculated from raw readings.",
    unit: "bpm",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "line",
    additive: false,
    countNoun: ["night", "nights"],
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: true,
  },
  {
    id: "health.hrv",
    source: "health",
    label: "Heart rate variability (SDNN)",
    shortLabel: "HRV",
    domain: "health",
    description: "Daily average HRV SDNN (ms).",
    unit: "ms",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "line",
    additive: false,
    countNoun: ["day", "days"],
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: true,
  },
  {
    id: "health.exercise_minutes",
    source: "health",
    label: "Exercise minutes",
    shortLabel: "Exercise",
    domain: "health",
    description: "Apple Exercise Time per day (minutes).",
    unit: "minutes",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "bar",
    additive: false,
    countNoun: ["day", "days"],
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: true,
  },
  {
    id: "health.body_fat",
    source: "health",
    label: "Body fat %",
    shortLabel: "Body fat",
    domain: "health",
    description: "Body fat percentage from HealthKit (0–100%).",
    unit: "percent",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "line",
    additive: false,
    countNoun: ["reading", "readings"],
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: false,
  },
  // Shipments provider (timing percentiles; shipment.count comes from ENTITY_PLOT_METRICS)
  ...SHIPMENT_TIMING_METRICS.map(
    ({
      id,
      basis,
      quantile,
      label,
      shortLabel,
      description,
    }): PlotMetricDescriptor => ({
      id,
      source: "shipment",
      label,
      shortLabel,
      domain: "shipments",
      description,
      unit: basis === "carrier" ? "hours" : "days",
      missingPolicy: "gap",
      defaultAggregation: quantile === 0.5 ? "p50" : "p90",
      defaultChart: basis === "carrier" ? "bar" : "line",
      additive: false,
      countNoun:
        basis === "carrier"
          ? ["shipment", "shipments"]
          : ["package", "packages"],
      entity: "shipment",
      supportedGranularities:
        basis === "carrier" ? ["week", "month"] : ["day", "week", "month"],
      supportedGroupBys: ["carrier"],
      supportedFilters: SHIPMENT_FILTERS,
      requiresHealthAccess: false,
      supportsCompare: false,
    }),
  ),
  // Entity-declared measures (compiled from entity definitions)
  ...ENTITY_PLOT_METRICS,
  // System / AI provider
  {
    id: "ai.charged_cost",
    source: "ai",
    label: "AI charged cost",
    shortLabel: "AI cost",
    domain: "system",
    description:
      "Combined live + archived AI charged cost (USD), optionally grouped by feature, model, provider, or transport.",
    unit: "usd",
    missingPolicy: "zero",
    defaultAggregation: "sum",
    defaultChart: "stacked_bar",
    additive: true,
    countNoun: ["call", "calls"],
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: ["aiFeature", "aiModel", "aiProvider", "aiTransport"],
    supportedFilters: NO_FILTERS,
    requiresHealthAccess: false,
    supportsCompare: true,
  },
  {
    id: "ai.standard_cost",
    source: "ai",
    label: "AI list-price cost",
    shortLabel: "AI list cost",
    domain: "system",
    description: "Combined live + archived standard list-price AI cost (USD).",
    unit: "usd",
    missingPolicy: "zero",
    defaultAggregation: "sum",
    defaultChart: "bar",
    additive: true,
    countNoun: ["call", "calls"],
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: ["aiFeature", "aiModel", "aiProvider", "aiTransport"],
    supportedFilters: NO_FILTERS,
    requiresHealthAccess: false,
    supportsCompare: true,
  },
  {
    id: "ai.calls_count",
    source: "ai",
    label: "AI calls",
    shortLabel: "AI calls",
    domain: "system",
    description: "Combined live + archived AI invocations.",
    unit: "count",
    missingPolicy: "zero",
    defaultAggregation: "sum",
    defaultChart: "bar",
    additive: true,
    countNoun: ["call", "calls"],
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: ["aiFeature", "aiModel", "aiProvider"],
    supportedFilters: NO_FILTERS,
    requiresHealthAccess: false,
    supportsCompare: true,
  },
];

export const PLOT_METRICS: readonly PlotMetricDescriptor[] =
  RAW_PLOT_METRICS.map((metric) => ({
    ...derivePlotMetricCapabilities(
      metric,
      ENTITY_ANALYTICS_MEASURE_BY_ID.get(metric.id),
    ),
    ...metric,
  }));

export const PLOT_METRIC_BY_ID: ReadonlyMap<
  PlotMetricId,
  PlotMetricDescriptor
> = new Map(PLOT_METRICS.map((m) => [m.id, m]));

/** Code-defined preset gallery across every household domain (zero DB dashboards). */
export const PLOT_PRESETS: readonly PlotPreset[] = [
  {
    id: "finance-spending-by-category",
    title: "Spending by category over time",
    subtitle: "Monthly top-7 root categories + Other + unresolved gaps",
    domain: "finance",
    featured: true,
    defaultDays: 365,
    granularity: "month",
    layout: "breakdown",
    compare: "none",
    series: [
      { metric: "expense.spending_net", groupBy: "spendingCategory", topN: 7 },
    ],
  },
  {
    id: "finance-ytd-cumulative",
    title: "Cumulative spending vs prior year",
    subtitle: "Running net spend overlaid with prior year pace",
    domain: "finance",
    featured: true,
    defaultDays: 365,
    granularity: "month",
    layout: "overlay",
    compare: "prior_year",
    series: [{ metric: "expense.spending_cumulative" }],
  },
  {
    id: "finance-top-vendors",
    title: "Top vendors",
    subtitle: "Net spending by vendor over time",
    domain: "finance",
    featured: false,
    defaultDays: 180,
    granularity: "month",
    layout: "breakdown",
    compare: "none",
    series: [{ metric: "expense.spending_net", groupBy: "vendor", topN: 8 }],
  },
  {
    id: "finance-credits-refunds",
    title: "Credits & refunds",
    subtitle: "Monthly refunds and credit adjustments",
    domain: "finance",
    featured: false,
    defaultDays: 365,
    granularity: "month",
    layout: "overlay",
    compare: "none",
    series: [{ metric: "expense.spending_credits" }],
  },
  {
    id: "finance-grocery-vs-meals",
    title: "Spending vs meals logged",
    subtitle: "Cross-domain dual-axis comparison",
    domain: "finance",
    featured: true,
    defaultDays: 180,
    granularity: "week",
    layout: "overlay",
    compare: "none",
    series: [{ metric: "expense.spending_net" }, { metric: "meal.count" }],
  },
  {
    id: "health-weight-calories-sleep-spend",
    title: "Weight, calories, sleep & spend",
    subtitle: "Synced timeline lanes across health, nutrition, and spending",
    domain: "health",
    featured: true,
    defaultDays: 60,
    granularity: "day",
    layout: "lanes",
    compare: "none",
    series: [
      { metric: "coaching.trend_weight" },
      { metric: "coaching.intake" },
      { metric: "health.sleep_duration" },
      { metric: "expense.spending_net" },
    ],
  },
  {
    id: "health-sleep-stages",
    title: "Sleep duration & stages",
    subtitle: "Measured REM, Deep, Core, and Awake hours per night",
    domain: "health",
    featured: true,
    defaultDays: 30,
    granularity: "day",
    layout: "breakdown",
    compare: "none",
    series: [{ metric: "health.sleep_stages", groupBy: "sleepStage" }],
  },
  {
    id: "health-energy-balance",
    title: "Expenditure vs calorie intake",
    subtitle: "Adaptive expenditure compared against daily intake",
    domain: "coaching",
    featured: true,
    defaultDays: 60,
    granularity: "day",
    layout: "overlay",
    compare: "none",
    series: [{ metric: "coaching.expenditure" }, { metric: "coaching.intake" }],
  },
  {
    id: "health-macros",
    title: "Daily macros",
    subtitle: "Protein, carbs, and fat grams over time",
    domain: "coaching",
    featured: false,
    defaultDays: 30,
    granularity: "day",
    layout: "lanes",
    compare: "none",
    series: [
      { metric: "coaching.protein" },
      { metric: "coaching.carbs" },
      { metric: "coaching.fat" },
    ],
  },
  {
    id: "health-steps-active-energy",
    title: "Steps & active energy",
    subtitle: "Daily movement across dual lanes",
    domain: "health",
    featured: false,
    defaultDays: 60,
    granularity: "day",
    layout: "lanes",
    compare: "none",
    series: [{ metric: "health.steps" }, { metric: "health.active_energy" }],
  },
  {
    id: "health-heart-hrv",
    title: "Heart rate & HRV",
    subtitle: "Recovery trends over time",
    domain: "health",
    featured: false,
    defaultDays: 90,
    granularity: "day",
    layout: "lanes",
    compare: "none",
    series: [
      { metric: "health.resting_hr" },
      { metric: "health.sleeping_hr" },
      { metric: "health.hrv" },
    ],
  },
  {
    id: "utility-usage",
    title: "Electricity, gas & water",
    subtitle: "Monthly use against the year before",
    domain: "household",
    featured: true,
    defaultDays: 365,
    granularity: "month",
    layout: "lanes",
    compare: "prior_year",
    series: [
      { metric: "utility.electricity" },
      { metric: "utility.gas" },
      { metric: "utility.water" },
    ],
  },
  {
    id: "utility-peak-power",
    title: "Peak & off-peak electricity",
    subtitle: "Weekly use inside and outside peak hours",
    domain: "household",
    featured: false,
    defaultDays: 180,
    granularity: "week",
    layout: "overlay",
    compare: "none",
    series: [
      { metric: "utility.electricity_peak" },
      { metric: "utility.electricity_off_peak" },
    ],
  },
  {
    id: "shipments-carrier-volume",
    title: "Shipments over time by carrier",
    subtitle: "Monthly delivery volume stacked by carrier",
    domain: "shipments",
    featured: true,
    defaultDays: 365,
    granularity: "month",
    layout: "breakdown",
    compare: "none",
    series: [{ metric: "shipment.count", groupBy: "carrier", topN: 7 }],
  },
  {
    id: "shipments-carrier-share",
    title: "Carrier share",
    subtitle: "Share of household deliveries by carrier",
    domain: "shipments",
    featured: false,
    defaultDays: 365,
    granularity: "month",
    layout: "donut",
    compare: "none",
    series: [{ metric: "shipment.count", groupBy: "carrier", topN: 8 }],
  },
  ...(["order", "notice"] as const).map((basis): PlotPreset => ({
    id: `shipments-${basis}-to-delivery`,
    title:
      basis === "order"
        ? "Order to package delivery"
        : "Shipping notice to delivery",
    subtitle:
      "Median and 90th percentile in calendar days per incoming package",
    domain: "shipments",
    featured: basis === "order",
    defaultDays: 365,
    granularity: "month",
    layout: "overlay",
    compare: "none",
    series: [
      { metric: `shipment.${basis}_to_delivery_p50_days` },
      { metric: `shipment.${basis}_to_delivery_p90_days` },
    ],
  })),
  {
    id: "shipments-transit-time",
    title: "Carrier transit time (p50 & p90)",
    subtitle: "Evidence-backed hours from carrier possession to delivery",
    domain: "shipments",
    featured: true,
    defaultDays: 365,
    granularity: "month",
    layout: "lanes",
    compare: "none",
    series: [
      { metric: "shipment.transit_p50_hours", groupBy: "carrier", topN: 6 },
      { metric: "shipment.transit_p90_hours", groupBy: "carrier", topN: 6 },
    ],
  },
  {
    id: "kitchen-meals-cadence",
    title: "Meals cadence",
    subtitle: "Weekly meals planned and logged",
    domain: "kitchen",
    featured: false,
    defaultDays: 180,
    granularity: "week",
    layout: "overlay",
    compare: "previous_period",
    series: [{ metric: "meal.count" }],
  },
  {
    id: "household-tasks-completed",
    title: "Tasks completed",
    subtitle: "Completed household tasks over time",
    domain: "household",
    featured: false,
    defaultDays: 180,
    granularity: "week",
    layout: "overlay",
    compare: "previous_period",
    series: [{ metric: "task.completed" }],
  },
  {
    id: "garden-entries-cadence",
    title: "Garden activity",
    subtitle: "Log entries and harvests over time",
    domain: "garden",
    featured: false,
    defaultDays: 365,
    granularity: "month",
    layout: "overlay",
    compare: "none",
    series: [{ metric: "gardenEntry.count" }],
  },
  {
    id: "system-ai-cost",
    title: "AI cost by feature",
    subtitle: "Daily charged AI spend across live and archived usage",
    domain: "system",
    featured: true,
    defaultDays: 30,
    granularity: "day",
    layout: "breakdown",
    compare: "none",
    series: [{ metric: "ai.charged_cost", groupBy: "aiFeature", topN: 7 }],
  },
];

export * from "./plot-outings";

export * from "./plot-expense-rows";

export * from "./plot-rankings";

export type PlotAggregation = z.infer<typeof plotAggregationSchema>;
