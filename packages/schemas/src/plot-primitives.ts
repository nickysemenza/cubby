import { z } from "zod";

/** Whether text is a real `YYYY-MM-DD` day, so `2026-02-30` fails. */
export function isValidCalendarDate(value: string): boolean {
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

export const plotDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD date")
  .refine(isValidCalendarDate, "Expected a valid calendar date");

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
