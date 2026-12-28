import { z } from "zod";

import { entitySchema, type Entity } from "./entity-core";
import { ENTITY_ANALYTICS_MEASURES } from "./generated/entity-analytics-measures.gen";
import {
  ledgerPartyShortcode,
  outingShortcode,
  productCategoryShortcode,
  productShortcode,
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
  OTHER_CARRIER_KEY,
  UNKNOWN_CARRIER_KEY,
  plotShipmentRowsOutputSchema,
  type PlotShipmentRowsInput,
  type PlotShipmentRowsOutput,
  type PlotShipmentRow,
  type ShipmentTimingExclusionReason,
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
  plotDateSchema,
  plotDefaultChartSchema,
  plotDomainSchema,
  plotFilterKeySchema,
  plotGranularitySchema,
  plotGroupBySchema,
  plotLayoutModeSchema,
  plotMissingPolicySchema,
  plotSemanticToneSchema,
  plotSeriesMetaBaseFields,
  plotSeriesOutCommonFields,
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
  "expense.purchased_weight",
  "expense.purchased_weight_unknown_count",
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
  "health.bmi",
  "health.lean_body_mass",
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

const plotCatalogSpecSchema = z.strictObject({
  categoryId: productCategoryShortcode,
  tableTitle: z.string().min(1),
  columnKey: z.string().trim().min(1).max(40),
});

const plotSparklineFiltersSchema = z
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

const plotSeriesFiltersSchema = plotSparklineFiltersSchema
  .unwrap()
  .extend({
    catalogSpec: plotCatalogSpecSchema
      .extend({ value: z.string().trim().min(1).nullable() })
      .optional(),
    productId: productShortcode.optional(),
    productCategoryId: productCategoryShortcode.optional(),
  })
  .strict()
  .optional();

export const plotSeriesRequestSchema = z.object({
  seriesKey: z.string().min(1).max(64).optional(),
  metric: plotMetricIdSchema,
  groupBy: plotGroupBySchema.nullish(),
  dimensions: z.array(plotGroupBySchema).min(1).max(3).optional(),
  /** Required with the catalogSpec breakdown. Identifies the source column. */
  catalogSpec: plotCatalogSpecSchema.optional(),
  topN: z.number().int().min(1).max(20).optional(),
  filters: plotSeriesFiltersSchema,
});
export type PlotSeriesRequest = z.infer<typeof plotSeriesRequestSchema>;

function calendarDaysBetween(from: string, to: string): number {
  const [fy, fm, fd] = from.split("-").map(Number);
  const [ty, tm, td] = to.split("-").map(Number);
  return Math.round(
    (Date.UTC(ty!, tm! - 1, td) - Date.UTC(fy!, fm! - 1, fd)) / 86_400_000,
  );
}

const MAX_PLOT_SPAN_DAYS = 7305;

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
    dateFrom: plotDateSchema,
    dateTo: plotDateSchema,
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
      start: plotDateSchema,
      end: plotDateSchema,
      attendedSetDates: z.array(plotDateSchema),
    }),
  ),
});
export type PlotEventsOutput = z.infer<typeof plotEventsOutputSchema>;

export const plotQueryInputSchema = z
  .object({
    dateFrom: plotDateSchema,
    dateTo: plotDateSchema,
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
      const catalogGrouped =
        request.groupBy === "catalogSpec" ||
        dimensions?.includes("catalogSpec");
      if (Boolean(catalogGrouped) !== Boolean(request.catalogSpec)) {
        ctx.addIssue({
          code: "custom",
          path: ["series", index, "catalogSpec"],
          message:
            "Catalog spec breakdown requires a category, table title and column key.",
        });
      }
      if (
        request.catalogSpec &&
        request.filters?.catalogSpec &&
        (request.catalogSpec.categoryId !==
          request.filters.catalogSpec.categoryId ||
          request.catalogSpec.tableTitle !==
            request.filters.catalogSpec.tableTitle)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["series", index, "filters", "catalogSpec", "tableTitle"],
          message: "Use the same catalog table for the breakdown and filter.",
        });
      }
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
  start: plotDateSchema,
  end: plotDateSchema,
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
    dateFrom: plotDateSchema,
    dateTo: plotDateSchema,
    granularity: plotGranularitySchema.default("month"),
    filters: plotSparklineFiltersSchema,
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
  asOfDate: plotDateSchema,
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
    /** Purchased lines whose weight could not be established, including zero when all weights are known. */
    unknownCount: z.number().int().nonnegative().optional(),
    unknownCounts: z.array(z.number().int().nonnegative()).optional(),
    compareUnknownCount: z.number().int().nonnegative().optional(),
    compareUnknownCounts: z.array(z.number().int().nonnegative()).optional(),
    grossCents: z.number().int().optional(),
    creditsCents: z.number().int().optional(),
    unpricedCount: z.number().int().nonnegative().optional(),
    /** Cents in this spending-category total that rest on saved AI suggestions
     * nobody confirmed. Absent when none do. */
    suggestedCents: z.number().int().optional(),
    /** True when `compareTotal` includes such suggestions. Absent otherwise. */
    compareSuggested: z.boolean().optional(),
    sampleCount: plotSeriesMetaBaseFields.sampleCount,
    sampleCounts: plotSeriesMetaBaseFields.sampleCounts,
    eligibleCounts: plotSeriesMetaBaseFields.eligibleCounts,
    /** Compact per-bucket 31-bit day-of-bucket coverage bitmask (week/month grain only). */
    dayMasks: z.array(z.number().int().min(0).max(0x7fffffff)).optional(),
    exclusions: plotSeriesMetaBaseFields.exclusions,
    quality: plotSeriesMetaBaseFields.quality,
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
  ...plotSeriesOutCommonFields,
  metric: plotMetricIdSchema,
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
  dateFrom: plotDateSchema,
  dateTo: plotDateSchema,
  granularity: plotGranularitySchema,
  compare: plotCompareModeSchema,
  compareRange: z
    .object({
      dateFrom: plotDateSchema,
      dateTo: plotDateSchema,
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
    includeCatalogSpecs: z.boolean().optional(),
  })
  .optional();

export const plotCatalogOutputSchema = z.object({
  metrics: z.array(plotMetricDescriptorSchema),
  presets: z.array(plotPresetSchema),
  healthAuthorized: z.boolean(),
  catalogSpecTables: z
    .array(
      z.object({
        categoryId: productCategoryShortcode,
        title: z.string(),
        categoryName: z.string(),
        columns: z.array(z.object({ key: z.string(), label: z.string() })),
      }),
    )
    .optional(),
});
export type PlotCatalogOutput = z.infer<typeof plotCatalogOutputSchema>;
export type PlotCatalogSpecTable = NonNullable<
  PlotCatalogOutput["catalogSpecTables"]
>[number];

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
/** Fields a metric family shares; a metric overrides only what differs. */
type PlotMetricFamily = Pick<
  PlotMetricDescriptor,
  | "source"
  | "domain"
  | "missingPolicy"
  | "defaultAggregation"
  | "defaultChart"
  | "additive"
  | "countNoun"
  | "entity"
  | "supportedGranularities"
  | "supportedGroupBys"
  | "supportedFilters"
  | "requiresHealthAccess"
  | "supportsCompare"
>;
const metrics = (
  family: PlotMetricFamily,
  rows: readonly (Omit<PlotMetricDescriptor, keyof PlotMetricFamily> &
    Partial<PlotMetricFamily>)[],
): PlotMetricDescriptor[] => rows.map((row) => ({ ...family, ...row }));

const EXPENSE_METRIC: PlotMetricFamily = {
  source: "expense",
  domain: "finance",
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
};
const PURCHASED_WEIGHT_METRIC: PlotMetricFamily = {
  ...EXPENSE_METRIC,
  missingPolicy: "gap",
  countNoun: ["purchased line", "purchased lines"],
  supportedGroupBys: ["catalogSpec"],
  supportedFilters: ["productId", "productCategoryId", "catalogSpec"],
};
const PURCHASED_WEIGHT_CAPABILITIES = {
  grain: "Purchased expense line",
  eligibility:
    "Positive principal expenses linked to a purchase or product. Future expenses are excluded.",
  drill: { supported: false, kind: "none", supportsPivot: false },
} as const;
const MEMBER_DAY_METRIC: Omit<PlotMetricFamily, "source" | "domain"> = {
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
};
const UTILITY_METRIC: PlotMetricFamily = {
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
const AI_METRIC: PlotMetricFamily = {
  source: "ai",
  domain: "system",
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
  ...metrics(EXPENSE_METRIC, [
    {
      id: "expense.spending_net",
      label: "Net spending",
      shortLabel: "Net spend",
      description:
        "Allocation-backed net spend (SUM(Expense.cost), settled + credits, integer cents).",
      unit: "currency_cents",
      defaultChart: "stacked_bar",
    },
    {
      id: "expense.spending_gross",
      label: "Gross spending",
      shortLabel: "Gross spend",
      description: "Positive spend before credits and refunds (integer cents).",
      unit: "currency_cents",
    },
    {
      id: "expense.spending_credits",
      label: "Credits & refunds",
      shortLabel: "Credits",
      description:
        "Negative adjustments, refunds, and credits (integer cents).",
      unit: "currency_cents",
    },
    {
      id: "expense.spending_cumulative",
      label: "Cumulative net spending",
      shortLabel: "Cumulative",
      description: "Running cumulative net spending over the selected window.",
      unit: "currency_cents",
      defaultChart: "area",
      additive: false,
      cumulative: true,
      supportedGroupBys: ["beneficiary", "funder"],
    },
    {
      id: "expense.spending_count",
      label: "Expense count",
      shortLabel: "Expenses",
      description: "Distinct expenses recorded in each bucket.",
      unit: "count",
      defaultAggregation: "count",
    },
  ]),
  ...metrics(PURCHASED_WEIGHT_METRIC, [
    {
      ...PURCHASED_WEIGHT_CAPABILITIES,
      id: "expense.purchased_weight",
      label: "Purchased weight",
      shortLabel: "Purchased weight",
      description:
        "Known pounds on paid purchase lines. Lines with unknown weight are counted separately.",
      unit: "pounds",
    },
    {
      ...PURCHASED_WEIGHT_CAPABILITIES,
      id: "expense.purchased_weight_unknown_count",
      label: "Purchased lines with unknown weight",
      shortLabel: "Unknown weights",
      description:
        "Paid purchase lines without enough evidence to determine their weight.",
      unit: "count",
      missingPolicy: "zero",
      defaultAggregation: "count",
    },
  ]),
  // Coaching provider
  ...metrics({ ...MEMBER_DAY_METRIC, source: "coaching", domain: "coaching" }, [
    {
      id: "coaching.trend_weight",
      label: "Trend weight",
      shortLabel: "Trend wt",
      description:
        "Adaptive smoothed trend weight from live coaching replay (lb).",
      unit: "pounds",
      defaultChart: "line",
    },
    {
      id: "coaching.scale_weight",
      label: "Scale weight",
      shortLabel: "Scale wt",
      description: "Measured scale weigh-ins (lb). Missing days remain blank.",
      unit: "pounds",
      defaultChart: "line",
      countNoun: ["weigh-in", "weigh-ins"],
    },
    {
      id: "coaching.expenditure",
      label: "Adaptive expenditure",
      shortLabel: "Expenditure",
      description: "Estimated daily energy expenditure (kcal/day).",
      unit: "kcal",
      defaultChart: "line",
    },
    {
      id: "coaching.intake",
      eligibility: LOGGED_NUTRITION_ELIGIBILITY,
      label: "Logged calorie intake",
      shortLabel: "Calories in",
      description: "Complete and fasting daily calorie intake (kcal/day).",
      unit: "kcal",
    },
    {
      id: "coaching.protein",
      eligibility: LOGGED_NUTRITION_ELIGIBILITY,
      label: "Protein intake",
      shortLabel: "Protein",
      description: "Daily logged protein (grams).",
      unit: "grams",
      supportsCompare: false,
    },
    {
      id: "coaching.carbs",
      eligibility: LOGGED_NUTRITION_ELIGIBILITY,
      label: "Carbohydrate intake",
      shortLabel: "Carbs",
      description: "Daily logged carbohydrates (grams).",
      unit: "grams",
      supportsCompare: false,
    },
    {
      id: "coaching.fat",
      eligibility: LOGGED_NUTRITION_ELIGIBILITY,
      label: "Fat intake",
      shortLabel: "Fat",
      description: "Daily logged fat (grams).",
      unit: "grams",
      supportsCompare: false,
    },
    {
      id: "coaching.fiber",
      eligibility: LOGGED_NUTRITION_ELIGIBILITY,
      label: "Fiber intake",
      shortLabel: "Fiber",
      description: "Daily logged fiber (grams).",
      unit: "grams",
      supportsCompare: false,
    },
  ]),
  // Utilities provider
  ...metrics(UTILITY_METRIC, [
    {
      id: "utility.electricity",
      label: "Electricity",
      shortLabel: "Electricity",
      description: "Electricity used each day (kWh).",
      unit: "kilowatt_hours",
    },
    {
      id: "utility.electricity_peak",
      label: "Peak electricity",
      shortLabel: "Peak power",
      description:
        "Electricity used in the rate plan's peak hours (kWh). Days with only a daily total stay blank.",
      unit: "kilowatt_hours",
    },
    {
      id: "utility.electricity_off_peak",
      label: "Off-peak electricity",
      shortLabel: "Off-peak power",
      description:
        "Electricity used outside the rate plan's peak hours (kWh). Days with only a daily total stay blank.",
      unit: "kilowatt_hours",
    },
    {
      id: "utility.gas",
      label: "Gas",
      shortLabel: "Gas",
      description: "Gas used each day (therms).",
      unit: "therms",
    },
    {
      id: "utility.water",
      label: "Water",
      shortLabel: "Water",
      description: "Water used each day (gallons).",
      unit: "gallons",
    },
    {
      id: "utility.sewer",
      label: "Sewer",
      shortLabel: "Sewer",
      description:
        "Sewer discharge as it is billed, 90% of metered water (gallons).",
      unit: "gallons",
    },
  ]),
  // HealthKit provider
  ...metrics({ ...MEMBER_DAY_METRIC, source: "health", domain: "health" }, [
    {
      ...SLEEP_WINDOW,
      id: "health.sleep_duration",
      label: "Sleep duration",
      shortLabel: "Sleep",
      description:
        "Total measured asleep duration per wake date (18:00–18:00 local window, overlapping interval union, hours).",
      unit: "hours",
      countNoun: ["night", "nights"],
    },
    {
      ...SLEEP_WINDOW,
      id: "health.sleep_stages",
      label: "Sleep stages",
      shortLabel: "Sleep stages",
      description:
        "Measured REM, Deep, Core, Unspecified asleep, and Awake duration per wake date (hours, conflict-resolved union).",
      unit: "hours",
      defaultChart: "stacked_bar",
      additive: true,
      countNoun: ["night", "nights"],
      supportedGroupBys: ["sleepStage"],
    },
    {
      id: "health.steps",
      label: "Steps",
      shortLabel: "Steps",
      description: "Daily step count from HealthKit (missing days stay blank).",
      unit: "steps",
    },
    {
      id: "health.active_energy",
      label: "Active energy burned",
      shortLabel: "Active kcal",
      description: "Daily active energy burned (kcal, unit-normalized).",
      unit: "kcal",
    },
    {
      id: "health.resting_hr",
      label: "Resting heart rate",
      shortLabel: "Resting HR",
      description: "Daily average resting heart rate (bpm).",
      unit: "bpm",
      defaultChart: "line",
    },
    {
      ...SLEEP_WINDOW,
      eligibility:
        "Heart rate readings taken while asleep, averaged in 5-minute steps so a device that samples more often does not count more. Nights without sleep or heart rate readings stay blank.",
      id: "health.sleeping_hr",
      label: "Sleeping heart rate",
      shortLabel: "Sleeping HR",
      description:
        "Average heart rate while asleep per wake date (bpm), calculated from raw readings.",
      unit: "bpm",
      defaultChart: "line",
      countNoun: ["night", "nights"],
    },
    {
      id: "health.hrv",
      label: "Heart rate variability (SDNN)",
      shortLabel: "HRV",
      description: "Daily average HRV SDNN (ms).",
      unit: "ms",
      defaultChart: "line",
    },
    {
      id: "health.exercise_minutes",
      label: "Exercise minutes",
      shortLabel: "Exercise",
      description: "Apple Exercise Time per day (minutes).",
      unit: "minutes",
    },
    {
      id: "health.body_fat",
      label: "Body fat %",
      shortLabel: "Body fat",
      description:
        "Body fat percentage from HealthKit (0–100%, InBody preferred).",
      unit: "percent",
      defaultChart: "line",
      countNoun: ["reading", "readings"],
    },
    {
      id: "health.bmi",
      label: "Body mass index",
      shortLabel: "BMI",
      description: "Body mass index (kg/m²) from HealthKit (InBody preferred).",
      unit: "bmi",
      defaultChart: "line",
      countNoun: ["reading", "readings"],
    },
    {
      id: "health.lean_body_mass",
      label: "Lean body mass",
      shortLabel: "Lean mass",
      description:
        "Lean (fat-free) body mass from HealthKit (lb, InBody preferred), filled from weight × (1 − body fat %) on days without a direct sample.",
      eligibility:
        "Uses direct HealthKit lean body mass readings first (InBody preferred). On days with weight and body fat % but no direct lean body mass sample, derives fat-free mass as weight × (1 − body fat %).",
      unit: "pounds",
      defaultChart: "line",
      countNoun: ["reading", "readings"],
    },
  ]),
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
  ...metrics(AI_METRIC, [
    {
      id: "ai.charged_cost",
      label: "AI charged cost",
      shortLabel: "AI cost",
      description:
        "Combined live + archived AI charged cost (USD), optionally grouped by feature, model, provider, or transport.",
      unit: "usd",
      defaultChart: "stacked_bar",
    },
    {
      id: "ai.standard_cost",
      label: "AI list-price cost",
      shortLabel: "AI list cost",
      description:
        "Combined live + archived standard list-price AI cost (USD).",
      unit: "usd",
    },
    {
      id: "ai.calls_count",
      label: "AI calls",
      shortLabel: "AI calls",
      description: "Combined live + archived AI invocations.",
      unit: "count",
      supportedGroupBys: ["aiFeature", "aiModel", "aiProvider"],
    },
  ]),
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

type PresetInput = Pick<PlotPreset, "id" | "title" | "subtitle" | "domain"> &
  Partial<Omit<PlotPreset, "series">> & {
    series: readonly (readonly [
      metric: PlotMetricId,
      groupBy?: PlotGroupBy,
      topN?: number,
    ])[];
  };
const preset = ({ series, ...rest }: PresetInput): PlotPreset => ({
  featured: false,
  defaultDays: 365,
  granularity: "month",
  layout: "overlay",
  compare: "none",
  ...rest,
  series: series.map(([metric, groupBy, topN]) => ({
    metric,
    ...(groupBy && { groupBy }),
    ...(topN && { topN }),
  })),
});

/** Code-defined preset gallery across every household domain (zero DB dashboards). */
export const PLOT_PRESETS: readonly PlotPreset[] = [
  preset({
    id: "finance-spending-by-category",
    title: "Spending by category over time",
    subtitle: "Monthly top-7 root categories + Other + unresolved gaps",
    domain: "finance",
    featured: true,
    layout: "breakdown",
    series: [["expense.spending_net", "spendingCategory", 7]],
  }),
  preset({
    id: "finance-ytd-cumulative",
    title: "Cumulative spending vs prior year",
    subtitle: "Running net spend overlaid with prior year pace",
    domain: "finance",
    featured: true,
    compare: "prior_year",
    series: [["expense.spending_cumulative"]],
  }),
  preset({
    id: "finance-top-vendors",
    title: "Top vendors",
    subtitle: "Net spending by vendor over time",
    domain: "finance",
    defaultDays: 180,
    layout: "breakdown",
    series: [["expense.spending_net", "vendor", 8]],
  }),
  preset({
    id: "finance-credits-refunds",
    title: "Credits & refunds",
    subtitle: "Monthly refunds and credit adjustments",
    domain: "finance",
    series: [["expense.spending_credits"]],
  }),
  preset({
    id: "finance-grocery-vs-meals",
    title: "Spending vs meals logged",
    subtitle: "Cross-domain dual-axis comparison",
    domain: "finance",
    featured: true,
    defaultDays: 180,
    granularity: "week",
    series: [["expense.spending_net"], ["meal.count"]],
  }),
  preset({
    id: "health-weight-calories-sleep-spend",
    title: "Weight, calories, sleep & spend",
    subtitle: "Synced timeline lanes across health, nutrition, and spending",
    domain: "health",
    featured: true,
    defaultDays: 60,
    granularity: "day",
    layout: "lanes",
    series: [
      ["coaching.trend_weight"],
      ["coaching.intake"],
      ["health.sleep_duration"],
      ["expense.spending_net"],
    ],
  }),
  preset({
    id: "health-sleep-stages",
    title: "Sleep duration & stages",
    subtitle: "Measured REM, Deep, Core, and Awake hours per night",
    domain: "health",
    featured: true,
    defaultDays: 30,
    granularity: "day",
    layout: "breakdown",
    series: [["health.sleep_stages", "sleepStage"]],
  }),
  preset({
    id: "health-energy-balance",
    title: "Expenditure vs calorie intake",
    subtitle: "Adaptive expenditure compared against daily intake",
    domain: "coaching",
    featured: true,
    defaultDays: 60,
    granularity: "day",
    series: [["coaching.expenditure"], ["coaching.intake"]],
  }),
  preset({
    id: "health-macros",
    title: "Daily macros",
    subtitle: "Protein, carbs, and fat grams over time",
    domain: "coaching",
    defaultDays: 30,
    granularity: "day",
    layout: "lanes",
    series: [["coaching.protein"], ["coaching.carbs"], ["coaching.fat"]],
  }),
  preset({
    id: "health-steps-active-energy",
    title: "Steps & active energy",
    subtitle: "Daily movement across dual lanes",
    domain: "health",
    defaultDays: 60,
    granularity: "day",
    layout: "lanes",
    series: [["health.steps"], ["health.active_energy"]],
  }),
  preset({
    id: "health-heart-hrv",
    title: "Heart rate & HRV",
    subtitle: "Recovery trends over time",
    domain: "health",
    defaultDays: 90,
    granularity: "day",
    layout: "lanes",
    series: [["health.resting_hr"], ["health.sleeping_hr"], ["health.hrv"]],
  }),
  preset({
    id: "health-body-composition",
    title: "Body composition (BMI, lean mass & body fat)",
    subtitle:
      "Weight, lean body mass, body fat %, and BMI from InBody / HealthKit",
    domain: "health",
    featured: true,
    defaultDays: 365,
    granularity: "week",
    layout: "lanes",
    series: [
      ["coaching.scale_weight"],
      ["health.lean_body_mass"],
      ["health.body_fat"],
      ["health.bmi"],
    ],
  }),
  preset({
    id: "utility-usage",
    title: "Electricity, gas & water",
    subtitle: "Monthly use against the year before",
    domain: "household",
    featured: true,
    layout: "lanes",
    compare: "prior_year",
    series: [["utility.electricity"], ["utility.gas"], ["utility.water"]],
  }),
  preset({
    id: "utility-peak-power",
    title: "Peak & off-peak electricity",
    subtitle: "Weekly use inside and outside peak hours",
    domain: "household",
    defaultDays: 180,
    granularity: "week",
    series: [["utility.electricity_peak"], ["utility.electricity_off_peak"]],
  }),
  preset({
    id: "shipments-carrier-volume",
    title: "Shipments over time by carrier",
    subtitle: "Monthly shipments by activity date, stacked by carrier",
    domain: "shipments",
    featured: true,
    layout: "breakdown",
    series: [["shipment.count", "carrier", 7]],
  }),
  preset({
    id: "shipments-carrier-share",
    title: "Carrier share",
    subtitle: "Share of household deliveries by carrier",
    domain: "shipments",
    layout: "donut",
    series: [["shipment.count", "carrier", 8]],
  }),
  preset({
    id: "shipments-order-to-delivery",
    title: "Order to package delivery",
    subtitle:
      "Median and 90th percentile in calendar days per incoming package",
    domain: "shipments",
    featured: true,
    series: [
      ["shipment.order_to_delivery_p50_days"],
      ["shipment.order_to_delivery_p90_days"],
    ],
  }),
  preset({
    id: "shipments-notice-to-delivery",
    title: "Shipping notice to delivery",
    subtitle:
      "Median and 90th percentile in calendar days per incoming package",
    domain: "shipments",
    series: [
      ["shipment.notice_to_delivery_p50_days"],
      ["shipment.notice_to_delivery_p90_days"],
    ],
  }),
  preset({
    id: "shipments-transit-time",
    title: "Carrier transit time (p50 & p90)",
    subtitle: "Evidence-backed hours from carrier possession to delivery",
    domain: "shipments",
    featured: true,
    layout: "lanes",
    series: [
      ["shipment.transit_p50_hours", "carrier", 6],
      ["shipment.transit_p90_hours", "carrier", 6],
    ],
  }),
  preset({
    id: "kitchen-meals-cadence",
    title: "Meals cadence",
    subtitle: "Weekly meals planned and logged",
    domain: "kitchen",
    defaultDays: 180,
    granularity: "week",
    compare: "previous_period",
    series: [["meal.count"]],
  }),
  preset({
    id: "household-tasks-completed",
    title: "Tasks completed",
    subtitle: "Completed household tasks over time",
    domain: "household",
    defaultDays: 180,
    granularity: "week",
    compare: "previous_period",
    series: [["task.completed"]],
  }),
  preset({
    id: "garden-entries-cadence",
    title: "Garden activity",
    subtitle: "Log entries and harvests over time",
    domain: "garden",
    series: [["gardenEntry.count"]],
  }),
  preset({
    id: "system-ai-cost",
    title: "AI cost by feature",
    subtitle: "Daily charged AI spend across live and archived usage",
    domain: "system",
    featured: true,
    defaultDays: 30,
    granularity: "day",
    layout: "breakdown",
    series: [["ai.charged_cost", "aiFeature", 7]],
  }),
];

export * from "./plot-outings";

export * from "./plot-expense-rows";

export * from "./plot-rankings";

export type PlotAggregation = z.infer<typeof plotAggregationSchema>;
