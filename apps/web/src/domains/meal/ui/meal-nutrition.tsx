import type { NutritionTotals } from "@cubby/schemas/nutrition";
import type { ServingYieldWarning } from "@cubby/schemas/recipe-shared";
import {
  KEY_NUTRIENT_KEYS,
  type NutrientKey,
  TIER1_NUTRIENT_KEYS,
  TIER1_NUTRIENTS,
} from "@cubby/schemas/usda-food";

import { formatEstimate } from "~/lib/nutrition-format";
import { Disclosure } from "~/ui/surfaces/disclosure";

import { EstimateEvidence, SpokenMeasure } from "./meal-contributions";
import { mealEstimateText } from "./meal-measurement";

const DEFAULT_NUTRIENTS = new Set<NutrientKey>(KEY_NUTRIENT_KEYS);

export const formatCostEstimate = (totals: NutritionTotals): string =>
  formatEstimate(totals.cost, "cost");

function NutrientRows({
  totals,
  keys,
}: {
  totals: NutritionTotals;
  keys: readonly NutrientKey[];
}) {
  return (
    <dl className="grid grid-cols-1 gap-x-6 gap-y-1 text-2xs sm:grid-cols-2">
      {keys.map((key) => (
        <div
          key={key}
          className="flex min-w-0 items-baseline justify-between gap-2 border-b border-border/40 pb-0.5"
        >
          <dt className="min-w-0 text-muted-foreground">
            {TIER1_NUTRIENTS[key].displayName}
          </dt>
          <dd className="min-w-0 text-right font-mono tabular-nums">
            <SpokenMeasure
              {...mealEstimateText(
                totals.nutrition[key],
                key === "kcal" ? "kcal" : "macro",
                TIER1_NUTRIENTS[key].unit.toLowerCase(),
              )}
            />
            <EstimateEvidence
              estimate={totals.nutrition[key]}
              unit={TIER1_NUTRIENTS[key].unit.toLowerCase()}
            />
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** Six everyday measures first, with the complete current catalog disclosed. */
export function MealNutritionEstimates({
  totals,
}: {
  totals: NutritionTotals;
}) {
  const more = TIER1_NUTRIENT_KEYS.filter((key) => !DEFAULT_NUTRIENTS.has(key));
  return (
    <div className="space-y-2">
      {totals.stale && (
        <p className="text-xs text-muted-foreground">
          Stale · linked food totals may change
        </p>
      )}
      <NutrientRows totals={totals} keys={KEY_NUTRIENT_KEYS} />
      <Disclosure summary="More nutrients" keepFolded className="text-xs">
        <div className="border-t pt-2">
          <NutrientRows totals={totals} keys={more} />
        </div>
      </Disclosure>
    </div>
  );
}

export function ServingYieldWarnings({
  warnings,
}: {
  warnings?: readonly ServingYieldWarning[];
}) {
  if (!warnings?.length) return null;
  return (
    <ul
      aria-label="Serving and yield warnings"
      className="space-y-1 text-xs text-warning-ink"
    >
      {warnings.map(({ code, message }) => (
        <li key={code}>{message}</li>
      ))}
    </ul>
  );
}
