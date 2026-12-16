import { z } from "zod";

import {
  ledgerPartyShortcode,
  projectShortcode,
  spendingCategoryShortcode,
  vendorShortcode,
} from "./identifiers";

export const plotGranularitySchema = z.enum(["day", "week", "month"]);
export type PlotGranularity = z.infer<typeof plotGranularitySchema>;

const plotDomainSchema = z.enum([
  "finance",
  "health",
  "coaching",
  "shipments",
  "kitchen",
  "household",
  "garden",
  "system",
]);
export type PlotDomain = z.infer<typeof plotDomainSchema>;

const plotUnitSchema = z.enum([
  "currency_cents",
  "count",
  "hours",
  "minutes",
  "kcal",
  "kilograms",
  "grams",
  "bpm",
  "ms",
  "steps",
  "percent",
  "usd",
]);
export type PlotUnit = z.infer<typeof plotUnitSchema>;

/** Missing-data policy is intentionally separate from aggregation. */
const plotMissingPolicySchema = z.enum(["zero", "gap"]);

const plotAggregationSchema = z.enum([
  "sum",
  "avg",
  "min",
  "max",
  "count",
  "p50",
  "p90",
]);

export const plotCompareModeSchema = z.enum([
  "none",
  "previous_period",
  "prior_year",
]);
export type PlotCompareMode = z.infer<typeof plotCompareModeSchema>;

export const plotLayoutModeSchema = z.enum([
  "auto",
  "overlay",
  "lanes",
  "normalized",
  "breakdown",
  "donut",
  "scatter",
]);
export type PlotLayoutMode = z.infer<typeof plotLayoutModeSchema>;

const plotMetricIdSchema = z.enum([
  // Finance (backed exclusively by expense.analyze)
  "spending_net",
  "spending_gross",
  "spending_credits",
  "spending_cumulative",
  "spending_count",
  // Coaching (backed by live coaching replay)
  "coaching_trend_weight",
  "coaching_scale_weight",
  "coaching_expenditure",
  "coaching_intake",
  "coaching_protein",
  "coaching_carbs",
  "coaching_fat",
  "coaching_fiber",
  // HealthKit (backed by health archive + sleep interval union)
  "health_sleep_duration",
  "health_sleep_stages",
  "health_steps",
  "health_active_energy",
  "health_resting_hr",
  "health_hrv",
  "health_exercise_minutes",
  "health_body_fat",
  // Shipments & Purchases
  "shipments_count",
  "shipments_transit_p50_hours",
  "shipments_transit_p90_hours",
  "purchases_count",
  // Kitchen, Household, Garden
  "meals_count",
  "tasks_completed_count",
  "garden_entries_count",
  "inventory_received_count",
  // System / AI
  "ai_charged_cost",
  "ai_standard_cost",
  "ai_calls_count",
]);
export type PlotMetricId = z.infer<typeof plotMetricIdSchema>;

const plotGroupBySchema = z.enum([
  "spendingCategory",
  "vendor",
  "project",
  "costType",
  "trade",
  "carrier",
  "shipmentStatus",
  "sleepStage",
  "aiFeature",
  "aiModel",
  "aiProvider",
  "aiTransport",
]);
export type PlotGroupBy = z.infer<typeof plotGroupBySchema>;

const plotFilterKeySchema = z.enum([
  "spendingCategoryParent",
  "spendingCategory",
  "vendor",
  "project",
  "carrier",
  "costType",
  "lineKind",
  "includeFuture",
  "member",
]);
type PlotFilterKey = z.infer<typeof plotFilterKeySchema>;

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
    member: ledgerPartyShortcode.optional(),
  })
  .optional();

export const plotSeriesRequestSchema = z.object({
  seriesKey: z.string().min(1).max(64).optional(),
  metric: plotMetricIdSchema,
  groupBy: plotGroupBySchema.nullish(),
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
    (Date.UTC(ty!, tm! - 1, td!) - Date.UTC(fy!, fm! - 1, fd!)) / 86_400_000,
  );
}

const MAX_PLOT_SPAN_DAYS = 7305;

const plainDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD date")
  .refine(isValidCalendarDate, "Expected a valid calendar date");

export const plotQueryInputSchema = z
  .object({
    dateFrom: plainDateSchema,
    dateTo: plainDateSchema,
    granularity: plotGranularitySchema.default("month"),
    compare: plotCompareModeSchema.default("none"),
    /** When true, trims leading empty buckets and advances `dateFrom` to the first populated bucket. */
    trimLeadingEmpty: z.boolean().optional(),
    series: z.array(plotSeriesRequestSchema).min(1).max(6),
  })
  .superRefine((input, ctx) => {
    if (input.dateFrom > input.dateTo) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["dateTo"],
        message: "dateTo must be on or after dateFrom",
      });
      return;
    }
    if (
      calendarDaysBetween(input.dateFrom, input.dateTo) > MAX_PLOT_SPAN_DAYS
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["dateTo"],
        message: `Date range cannot exceed ${MAX_PLOT_SPAN_DAYS} days`,
      });
    }
  });
export type PlotQueryInput = z.infer<typeof plotQueryInputSchema>;

const plotBucketSchema = z.object({
  key: z.string(),
  label: z.string(),
  start: plainDateSchema,
  end: plainDateSchema,
  isPartial: z.boolean(),
});
export type PlotBucket = z.infer<typeof plotBucketSchema>;

const plotSeriesMetaSchema = z
  .object({
    grossCents: z.number().int().optional(),
    creditsCents: z.number().int().optional(),
    unpricedCount: z.number().int().nonnegative().optional(),
    sampleCount: z.number().int().nonnegative().optional(),
    positiveShareDenominatorCents: z.number().int().nonnegative().optional(),
  })
  .optional();

const plotSeriesOutSchema = z.object({
  id: z.string(),
  requestId: z.string(),
  metric: plotMetricIdSchema,
  label: z.string(),
  unit: plotUnitSchema,
  missingPolicy: plotMissingPolicySchema,
  aggregation: plotAggregationSchema,
  breakdownKey: z.string().nullable(),
  breakdownLabel: z.string().nullable(),
  emoji: z.string().nullable(),
  colorToken: z.string(),
  pattern: z.enum(["hatch", "dots"]).nullable(),
  isRemainder: z.boolean(),
  values: z.array(z.number().nullable()),
  compareValues: z.array(z.number().nullable()).nullable(),
  total: z.number().nullable(),
  compareTotal: z.number().nullable(),
  count: z.number().int().nonnegative().nullable(),
  drillFilter: z.record(z.string(), z.string()).nullable(),
  meta: plotSeriesMetaSchema,
});
export type PlotSeriesOut = z.infer<typeof plotSeriesOutSchema>;

export const plotQueryOutputSchema = z.object({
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
  warnings: z.array(z.string()),
});
export type PlotQueryOutput = z.infer<typeof plotQueryOutputSchema>;

const plotMetricDescriptorSchema = z.object({
  id: plotMetricIdSchema,
  label: z.string(),
  shortLabel: z.string(),
  domain: plotDomainSchema,
  description: z.string(),
  unit: plotUnitSchema,
  missingPolicy: plotMissingPolicySchema,
  defaultAggregation: plotAggregationSchema,
  defaultChart: z.enum(["bar", "stacked_bar", "line", "area"]),
  supportedGranularities: z.array(plotGranularitySchema),
  supportedGroupBys: z.array(plotGroupBySchema),
  supportedFilters: z.array(plotFilterKeySchema),
  requiresHealthAccess: z.boolean(),
  supportsCompare: z.boolean(),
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
];
const MEMBER_FILTERS: PlotFilterKey[] = ["member"];
const SHIPMENT_FILTERS: PlotFilterKey[] = ["carrier"];
const PURCHASE_FILTERS: PlotFilterKey[] = ["vendor"];
const TASK_FILTERS: PlotFilterKey[] = ["project"];
const NO_FILTERS: PlotFilterKey[] = [];

/** Canonical typed metric catalog shared across Web, Apple, and MCP. */
export const PLOT_METRICS: readonly PlotMetricDescriptor[] = [
  // Finance
  {
    id: "spending_net",
    label: "Net spending",
    shortLabel: "Net spend",
    domain: "finance",
    description:
      "Allocation-backed net spend (SUM(Expense.cost), settled + credits, integer cents).",
    unit: "currency_cents",
    missingPolicy: "zero",
    defaultAggregation: "sum",
    defaultChart: "stacked_bar",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [
      "spendingCategory",
      "vendor",
      "project",
      "costType",
      "trade",
    ],
    supportedFilters: FINANCE_FILTERS,
    requiresHealthAccess: false,
    supportsCompare: true,
  },
  {
    id: "spending_gross",
    label: "Gross spending",
    shortLabel: "Gross spend",
    domain: "finance",
    description: "Positive spend before credits and refunds (integer cents).",
    unit: "currency_cents",
    missingPolicy: "zero",
    defaultAggregation: "sum",
    defaultChart: "bar",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: ["spendingCategory", "vendor", "project", "costType"],
    supportedFilters: FINANCE_FILTERS,
    requiresHealthAccess: false,
    supportsCompare: true,
  },
  {
    id: "spending_credits",
    label: "Credits & refunds",
    shortLabel: "Credits",
    domain: "finance",
    description: "Negative adjustments, refunds, and credits (integer cents).",
    unit: "currency_cents",
    missingPolicy: "zero",
    defaultAggregation: "sum",
    defaultChart: "bar",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: ["spendingCategory", "vendor", "project"],
    supportedFilters: FINANCE_FILTERS,
    requiresHealthAccess: false,
    supportsCompare: true,
  },
  {
    id: "spending_cumulative",
    label: "Cumulative net spending",
    shortLabel: "Cumulative",
    domain: "finance",
    description: "Running cumulative net spending over the selected window.",
    unit: "currency_cents",
    missingPolicy: "zero",
    defaultAggregation: "sum",
    defaultChart: "area",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: FINANCE_FILTERS,
    requiresHealthAccess: false,
    supportsCompare: true,
  },
  {
    id: "spending_count",
    label: "Expense count",
    shortLabel: "Expenses",
    domain: "finance",
    description: "Distinct expenses recorded in each bucket.",
    unit: "count",
    missingPolicy: "zero",
    defaultAggregation: "count",
    defaultChart: "bar",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: FINANCE_FILTERS,
    requiresHealthAccess: false,
    supportsCompare: true,
  },
  // Coaching
  {
    id: "coaching_trend_weight",
    label: "Trend weight",
    shortLabel: "Trend wt",
    domain: "coaching",
    description:
      "Adaptive smoothed trend weight from live coaching replay (kg).",
    unit: "kilograms",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "line",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: true,
  },
  {
    id: "coaching_scale_weight",
    label: "Scale weight",
    shortLabel: "Scale wt",
    domain: "coaching",
    description: "Measured scale weigh-ins (kg). Missing days remain blank.",
    unit: "kilograms",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "line",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: true,
  },
  {
    id: "coaching_expenditure",
    label: "Adaptive expenditure",
    shortLabel: "Expenditure",
    domain: "coaching",
    description: "Estimated daily energy expenditure (kcal/day).",
    unit: "kcal",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "line",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: true,
  },
  {
    id: "coaching_intake",
    label: "Logged calorie intake",
    shortLabel: "Calories in",
    domain: "coaching",
    description: "Complete and fasting daily calorie intake (kcal/day).",
    unit: "kcal",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "bar",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: true,
  },
  {
    id: "coaching_protein",
    label: "Protein intake",
    shortLabel: "Protein",
    domain: "coaching",
    description: "Daily logged protein (grams).",
    unit: "grams",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "bar",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: false,
  },
  {
    id: "coaching_carbs",
    label: "Carbohydrate intake",
    shortLabel: "Carbs",
    domain: "coaching",
    description: "Daily logged carbohydrates (grams).",
    unit: "grams",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "bar",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: false,
  },
  {
    id: "coaching_fat",
    label: "Fat intake",
    shortLabel: "Fat",
    domain: "coaching",
    description: "Daily logged fat (grams).",
    unit: "grams",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "bar",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: false,
  },
  {
    id: "coaching_fiber",
    label: "Fiber intake",
    shortLabel: "Fiber",
    domain: "coaching",
    description: "Daily logged fiber (grams).",
    unit: "grams",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "bar",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: false,
  },
  // HealthKit
  {
    id: "health_sleep_duration",
    label: "Sleep duration",
    shortLabel: "Sleep",
    domain: "health",
    description:
      "Total measured asleep duration per wake date (18:00–18:00 local window, overlapping interval union, hours).",
    unit: "hours",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "bar",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: true,
  },
  {
    id: "health_sleep_stages",
    label: "Sleep stages",
    shortLabel: "Sleep stages",
    domain: "health",
    description:
      "Measured REM, Deep, Core, Unspecified asleep, and Awake duration per wake date (hours, conflict-resolved union).",
    unit: "hours",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "stacked_bar",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: ["sleepStage"],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: false,
  },
  {
    id: "health_steps",
    label: "Steps",
    shortLabel: "Steps",
    domain: "health",
    description: "Daily step count from HealthKit (missing days stay blank).",
    unit: "steps",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "bar",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: true,
  },
  {
    id: "health_active_energy",
    label: "Active energy burned",
    shortLabel: "Active kcal",
    domain: "health",
    description: "Daily active energy burned (kcal, unit-normalized).",
    unit: "kcal",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "bar",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: true,
  },
  {
    id: "health_resting_hr",
    label: "Resting heart rate",
    shortLabel: "Resting HR",
    domain: "health",
    description: "Daily average resting heart rate (bpm).",
    unit: "bpm",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "line",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: true,
  },
  {
    id: "health_hrv",
    label: "Heart rate variability (SDNN)",
    shortLabel: "HRV",
    domain: "health",
    description: "Daily average HRV SDNN (ms).",
    unit: "ms",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "line",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: true,
  },
  {
    id: "health_exercise_minutes",
    label: "Exercise minutes",
    shortLabel: "Exercise",
    domain: "health",
    description: "Apple Exercise Time per day (minutes).",
    unit: "minutes",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "bar",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: true,
  },
  {
    id: "health_body_fat",
    label: "Body fat %",
    shortLabel: "Body fat",
    domain: "health",
    description: "Body fat percentage from HealthKit (0–100%).",
    unit: "percent",
    missingPolicy: "gap",
    defaultAggregation: "avg",
    defaultChart: "line",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: MEMBER_FILTERS,
    requiresHealthAccess: true,
    supportsCompare: false,
  },
  // Shipments & Purchases
  {
    id: "shipments_count",
    label: "Shipments",
    shortLabel: "Shipments",
    domain: "shipments",
    description:
      "Shipments by activity/delivery date, optionally grouped by carrier, status, or vendor.",
    unit: "count",
    missingPolicy: "zero",
    defaultAggregation: "count",
    defaultChart: "stacked_bar",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: ["carrier", "shipmentStatus", "vendor"],
    supportedFilters: SHIPMENT_FILTERS,
    requiresHealthAccess: false,
    supportsCompare: true,
  },
  {
    id: "shipments_transit_p50_hours",
    label: "Median carrier transit time",
    shortLabel: "Transit p50",
    domain: "shipments",
    description:
      "Median hours from verified carrier possession to verified delivery (evidence-backed observations only).",
    unit: "hours",
    missingPolicy: "gap",
    defaultAggregation: "p50",
    defaultChart: "bar",
    supportedGranularities: ["week", "month"],
    supportedGroupBys: ["carrier"],
    supportedFilters: SHIPMENT_FILTERS,
    requiresHealthAccess: false,
    supportsCompare: false,
  },
  {
    id: "shipments_transit_p90_hours",
    label: "p90 carrier transit time",
    shortLabel: "Transit p90",
    domain: "shipments",
    description:
      "90th-percentile hours from verified carrier possession to verified delivery.",
    unit: "hours",
    missingPolicy: "gap",
    defaultAggregation: "p90",
    defaultChart: "bar",
    supportedGranularities: ["week", "month"],
    supportedGroupBys: ["carrier"],
    supportedFilters: SHIPMENT_FILTERS,
    requiresHealthAccess: false,
    supportsCompare: false,
  },
  {
    id: "purchases_count",
    label: "Purchases & orders",
    shortLabel: "Purchases",
    domain: "shipments",
    description:
      "Recorded purchases/orders over time, optionally grouped by vendor.",
    unit: "count",
    missingPolicy: "zero",
    defaultAggregation: "count",
    defaultChart: "bar",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: ["vendor"],
    supportedFilters: PURCHASE_FILTERS,
    requiresHealthAccess: false,
    supportsCompare: true,
  },
  // Kitchen, Household, Garden
  {
    id: "meals_count",
    label: "Meals logged",
    shortLabel: "Meals",
    domain: "kitchen",
    description: "Planned and cooked meals per bucket.",
    unit: "count",
    missingPolicy: "zero",
    defaultAggregation: "count",
    defaultChart: "bar",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: NO_FILTERS,
    requiresHealthAccess: false,
    supportsCompare: true,
  },
  {
    id: "tasks_completed_count",
    label: "Tasks completed",
    shortLabel: "Tasks done",
    domain: "household",
    description: "Completed tasks over time, optionally grouped by project.",
    unit: "count",
    missingPolicy: "zero",
    defaultAggregation: "count",
    defaultChart: "bar",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: ["project"],
    supportedFilters: TASK_FILTERS,
    requiresHealthAccess: false,
    supportsCompare: true,
  },
  {
    id: "garden_entries_count",
    label: "Garden log entries",
    shortLabel: "Garden logs",
    domain: "garden",
    description: "Garden entries, harvests, and observations per bucket.",
    unit: "count",
    missingPolicy: "zero",
    defaultAggregation: "count",
    defaultChart: "bar",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: NO_FILTERS,
    requiresHealthAccess: false,
    supportsCompare: true,
  },
  {
    id: "inventory_received_count",
    label: "Inventory additions",
    shortLabel: "Inventory in",
    domain: "household",
    description: "New inventory items received over time.",
    unit: "count",
    missingPolicy: "zero",
    defaultAggregation: "count",
    defaultChart: "bar",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: [],
    supportedFilters: NO_FILTERS,
    requiresHealthAccess: false,
    supportsCompare: true,
  },
  // System / AI
  {
    id: "ai_charged_cost",
    label: "AI charged cost",
    shortLabel: "AI cost",
    domain: "system",
    description:
      "Combined live + archived AI charged cost (USD), optionally grouped by feature, model, provider, or transport.",
    unit: "usd",
    missingPolicy: "zero",
    defaultAggregation: "sum",
    defaultChart: "stacked_bar",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: ["aiFeature", "aiModel", "aiProvider", "aiTransport"],
    supportedFilters: NO_FILTERS,
    requiresHealthAccess: false,
    supportsCompare: false,
  },
  {
    id: "ai_standard_cost",
    label: "AI list-price cost",
    shortLabel: "AI list cost",
    domain: "system",
    description: "Combined live + archived standard list-price AI cost (USD).",
    unit: "usd",
    missingPolicy: "zero",
    defaultAggregation: "sum",
    defaultChart: "bar",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: ["aiFeature", "aiModel", "aiProvider", "aiTransport"],
    supportedFilters: NO_FILTERS,
    requiresHealthAccess: false,
    supportsCompare: false,
  },
  {
    id: "ai_calls_count",
    label: "AI calls",
    shortLabel: "AI calls",
    domain: "system",
    description: "Combined live + archived AI invocations.",
    unit: "count",
    missingPolicy: "zero",
    defaultAggregation: "sum",
    defaultChart: "bar",
    supportedGranularities: ["day", "week", "month"],
    supportedGroupBys: ["aiFeature", "aiModel", "aiProvider"],
    supportedFilters: NO_FILTERS,
    requiresHealthAccess: false,
    supportsCompare: false,
  },
];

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
    series: [{ metric: "spending_net", groupBy: "spendingCategory", topN: 7 }],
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
    series: [{ metric: "spending_cumulative" }],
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
    series: [{ metric: "spending_net", groupBy: "vendor", topN: 8 }],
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
    series: [{ metric: "spending_credits" }],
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
    series: [{ metric: "spending_net" }, { metric: "meals_count" }],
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
      { metric: "coaching_trend_weight" },
      { metric: "coaching_intake" },
      { metric: "health_sleep_duration" },
      { metric: "spending_net" },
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
    series: [{ metric: "health_sleep_stages", groupBy: "sleepStage" }],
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
    series: [{ metric: "coaching_expenditure" }, { metric: "coaching_intake" }],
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
      { metric: "coaching_protein" },
      { metric: "coaching_carbs" },
      { metric: "coaching_fat" },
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
    series: [{ metric: "health_steps" }, { metric: "health_active_energy" }],
  },
  {
    id: "health-heart-hrv",
    title: "Resting heart rate & HRV",
    subtitle: "Recovery trends over time",
    domain: "health",
    featured: false,
    defaultDays: 90,
    granularity: "day",
    layout: "lanes",
    compare: "none",
    series: [{ metric: "health_resting_hr" }, { metric: "health_hrv" }],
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
    series: [{ metric: "shipments_count", groupBy: "carrier", topN: 7 }],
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
    series: [{ metric: "shipments_count", groupBy: "carrier", topN: 8 }],
  },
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
      { metric: "shipments_transit_p50_hours", groupBy: "carrier", topN: 6 },
      { metric: "shipments_transit_p90_hours", groupBy: "carrier", topN: 6 },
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
    series: [{ metric: "meals_count" }],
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
    series: [{ metric: "tasks_completed_count" }],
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
    series: [{ metric: "garden_entries_count" }],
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
    series: [{ metric: "ai_charged_cost", groupBy: "aiFeature", topN: 7 }],
  },
];
