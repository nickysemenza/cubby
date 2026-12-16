import type {
  WMeasureEstimate,
  WNamedEstimate,
  WNutritionTotals,
} from "@cubby/recipebridge";
import {
  buildNutrition,
  type MeasureEstimate,
  NUTRITION_TOTALS_CALCULATION_VERSION,
  type NutritionEstimate,
  type NutritionTotals,
  type StoredNutritionTotals,
  withMacros,
} from "@cubby/schemas/nutrition";
import {
  isNutrientKey,
  TIER1_NUTRIENT_KEYS,
  TIER1_NUTRIENTS,
} from "@cubby/schemas/usda-food";

import { wasm } from "~/lib/wasm";

/** Base measurement exclusions never become nutrient zeros. */
export const nutrientOptOutCodes = (keys: readonly string[]) =>
  keys.filter(isNutrientKey).map((key) => TIER1_NUTRIENTS[key].code);

export const fromWMeasureEstimate = (
  estimate: WMeasureEstimate,
): MeasureEstimate =>
  estimate.status === "complete" || estimate.status === "partial"
    ? { ...estimate, upper: estimate.upper ?? null }
    : estimate;

const toNamedEstimates = (nutrition: NutritionEstimate): WNamedEstimate[] =>
  TIER1_NUTRIENT_KEYS.map((key) => ({
    code: TIER1_NUTRIENTS[key].code,
    estimate: nutrition[key],
  }));

export const fromNamedEstimates = (
  entries: readonly WNamedEstimate[],
  missingReason: "no_data" | "empty" = "no_data",
): NutritionEstimate => {
  const byCode = new Map(
    entries.map((entry) => [entry.code, fromWMeasureEstimate(entry.estimate)]),
  );
  return buildNutrition(
    (key) =>
      byCode.get(TIER1_NUTRIENTS[key].code) ?? {
        status: "unavailable",
        reason: missingReason,
      },
  );
};

const toWTotals = (totals: StoredNutritionTotals): WNutritionTotals => ({
  cost: totals.cost,
  nutrition: toNamedEstimates(totals.nutrition),
});

const fromWTotals = (
  totals: WNutritionTotals,
  missingReason: "no_data" | "empty" = "no_data",
): NutritionTotals =>
  withMacros({
    cost: fromWMeasureEstimate(totals.cost),
    nutrition: fromNamedEstimates(totals.nutrition, missingReason),
  });

export const scaleEstimate = (
  estimate: MeasureEstimate,
  lowerFactor: number,
  upperFactor?: number,
): MeasureEstimate =>
  fromWMeasureEstimate(wasm.scale_estimate(estimate, lowerFactor, upperFactor));

export const scaleNutrition = (
  nutrition: NutritionEstimate,
  lowerFactor: number,
  upperFactor?: number,
): NutritionEstimate =>
  fromNamedEstimates(
    wasm.scale_nutrition_estimates(
      toNamedEstimates(nutrition),
      lowerFactor,
      upperFactor,
    ),
  );

export const scaleTotals = (
  totals: StoredNutritionTotals & Pick<NutritionTotals, "stale">,
  factor: number,
): NutritionTotals => ({
  ...fromWTotals(wasm.scale_nutrition_totals(toWTotals(totals), factor)),
  ...(totals.stale ? { stale: true } : {}),
});

export const aggregateEstimates = (
  entries: readonly MeasureEstimate[],
): MeasureEstimate =>
  fromWMeasureEstimate(wasm.aggregate_estimates([...entries]));

export const aggregateTotals = (
  entries: readonly (StoredNutritionTotals & Pick<NutritionTotals, "stale">)[],
): NutritionTotals => ({
  ...fromWTotals(
    wasm.aggregate_nutrition_totals(entries.map(toWTotals)),
    entries.length === 0 ? "empty" : "no_data",
  ),
  ...(entries.some((entry) => entry.stale) ? { stale: true } : {}),
});

type PendingTotalsReason = "totals_missing" | "totals_stale";

const pendingTotals = (reason: PendingTotalsReason): NutritionTotals => {
  const estimate = { status: "pending" as const, reason };
  return withMacros({
    cost: estimate,
    nutrition: buildNutrition(() => estimate),
  });
};

export const hasCurrentNutritionTotals = (
  totals: StoredNutritionTotals | null | undefined,
): totals is StoredNutritionTotals & {
  calculationVersion: typeof NUTRITION_TOTALS_CALCULATION_VERSION;
} => totals?.calculationVersion === NUTRITION_TOTALS_CALCULATION_VERSION;

/** Keep published numbers available while a new engine version backfills.
 * Version freshness remains available to catch-up jobs and the costing inspector.
 * An invalidated projection keeps its last result, with an explicit stale cue. */
export const totalsForRead = (
  totals: StoredNutritionTotals | null,
  totalsComputedAt: Date | null,
): NutritionTotals =>
  totals == null
    ? pendingTotals("totals_missing")
    : {
        ...withMacros(totals),
        ...(!totalsComputedAt ? { stale: true } : {}),
      };
