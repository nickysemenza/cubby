import { withNativeMeta } from "@cubby/schemas/values/native-schema-meta";
import { z } from "zod";

import { plainDate } from "./base-entity";
import { epochDayOf, plainDateOfEpochDay } from "./values/calendar-layout/days";

const realPlotDay = (value: string): boolean =>
  !value.startsWith("0000-") &&
  plainDateOfEpochDay(epochDayOf(value)) === value;

export const plotInputPlainDate = withNativeMeta(
  plainDate.refine(realPlotDay, "Expected a valid calendar date"),
  { swiftType: "CubbyAPISupport.PlainDate" },
);

export const plotDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD date")
  .refine(realPlotDay, "Expected a valid calendar date");

/** Whether text is a real `YYYY-MM-DD` day within the supported year range. */
export function isValidCalendarDate(value: string): boolean {
  return plotDateSchema.safeParse(value).success;
}

export const plotGranularitySchema = z.enum(["day", "week", "month"]);
export type PlotGranularity = z.infer<typeof plotGranularitySchema>;

export const plotDomainSchema = z.enum([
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

export const plotUnitSchema = z.enum([
  "currency_cents",
  "count",
  "hours",
  "days",
  "minutes",
  "kcal",
  "kilograms",
  "pounds",
  "grams",
  "bpm",
  "ms",
  "steps",
  "percent",
  "bmi",
  "usd",
  "kilowatt_hours",
  "therms",
  "gallons",
  "points",
]);
export type PlotUnit = z.infer<typeof plotUnitSchema>;

/** Missing-data policy is intentionally separate from aggregation. */
export const plotMissingPolicySchema = z.enum(["zero", "gap"]);

export const plotAggregationSchema = z.enum([
  "sum",
  "avg",
  "min",
  "max",
  "count",
  "p50",
  "p90",
]);

export const plotDefaultChartSchema = z.enum([
  "bar",
  "stacked_bar",
  "line",
  "area",
]);
type PlotDefaultChart = z.infer<typeof plotDefaultChartSchema>;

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

export const plotSourceIdSchema = z.enum([
  "entity",
  "expense",
  "shipment",
  "health",
  "coaching",
  "utility",
  "ai",
]);
export type PlotSourceId = z.infer<typeof plotSourceIdSchema>;

export const plotSeriesRoleSchema = z.enum([
  "named",
  "other",
  "unresolved",
  "rollup",
]);

/**
 * Semantic tone hints for series whose visual encoding carries domain meaning
 * (e.g. sleep stages, credits/positive adjustments, deficits). Clients resolve
 * tones locally into Orchard tokens or Swift Charts styles — never CSS on the wire.
 */
export const plotSemanticToneSchema = z.enum([
  "positive",
  "destructive",
  "neutral",
  "sleep_deep",
  "sleep_rem",
  "sleep_core",
  "sleep_unspecified",
  "sleep_awake",
]);
export type PlotSemanticTone = z.infer<typeof plotSemanticToneSchema>;

const entityDimensionKeys = [
  "purpose",
  "trigger",
  "status",
  "routine",
  "ledgerPartyId",
  "vendorId",
  "classification",
  "importOutcome",
  "plantId",
  "locationId",
  "outcome",
  "accountId",
  "kind",
  "proofTier",
] as const;

export const plotGroupBySchema = z.enum([
  "catalogSpec",
  "spendingCategory",
  "vendor",
  "project",
  "costType",
  "trade",
  "beneficiary",
  "funder",
  "carrier",
  "shipmentStatus",
  "sleepStage",
  "aiFeature",
  "aiModel",
  "aiProvider",
  "aiTransport",
  ...entityDimensionKeys,
]);
export type PlotGroupBy = z.infer<typeof plotGroupBySchema>;

export const plotFilterKeySchema = z.enum([
  "catalogSpec",
  "product",
  "productCategory",
  "spendingCategoryParent",
  "spendingCategory",
  "vendor",
  "project",
  "carrier",
  "costType",
  "lineKind",
  "includeFuture",
  "beneficiaries",
  "funders",
  "attributionRole",
  "effectiveHouseholdSplit",
  "member",
  ...entityDimensionKeys,
]);
export type PlotFilterKey = z.infer<typeof plotFilterKeySchema>;

export interface CompiledEntityAnalyticsMeasure {
  readonly id: string;
  readonly entity: string;
  readonly localId: string;
  readonly label: string;
  readonly shortLabel: string;
  readonly domain: PlotDomain;
  readonly description: string;
  readonly dateField: string;
  readonly dateKind: "date" | "timestamp";
  readonly dateFilterId: string;
  readonly value: "count" | Readonly<{ sum: string; unit: PlotUnit }>;
  readonly defaultChart: PlotDefaultChart;
  readonly countNoun: readonly [string, string];
  readonly dimensions: readonly Readonly<{
    groupBy: PlotGroupBy;
    field: string;
    filterId: string;
  }>[];
  readonly filters: readonly Readonly<{
    key: PlotFilterKey;
    filterId: string;
  }>[];
  readonly population: readonly Readonly<{
    filterId: string;
    values: readonly string[];
  }>[];
  readonly supportsCompare: boolean;
}

export type CompiledEntityAnalyticsMeasures =
  readonly CompiledEntityAnalyticsMeasure[];

/** Report dates are ordered independently of any endpoint-specific span cap. */
export function validatePlotDateOrder(
  input: { dateFrom: string; dateTo: string },
  ctx: z.RefinementCtx,
): boolean {
  if (input.dateFrom <= input.dateTo) return true;
  ctx.addIssue({
    code: "custom",
    path: ["dateTo"],
    message: "dateTo must be on or after dateFrom",
  });
  return false;
}

export const plotSeriesQualitySchema = z.enum([
  "observed",
  "missing",
  "partial",
  "estimated",
  "projected",
]);

export const plotSeriesMetaBaseFields = {
  sampleCount: z.number().int().nonnegative().optional(),
  sampleCounts: z.array(z.number().int().nonnegative()).optional(),
  eligibleCounts: z.array(z.number().int().nonnegative()).optional(),
  exclusions: z
    .array(
      z.object({
        reason: z.string().min(1),
        count: z.number().int().nonnegative(),
      }),
    )
    .optional(),
  quality: z.array(plotSeriesQualitySchema).optional(),
};

/** Shared output fields between ordinary plot series and formula series. */
export const plotSeriesOutCommonFields = {
  id: z.string(),
  requestId: z.string(),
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
};
