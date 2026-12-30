import type { NutritionTotals } from "@cubby/schemas/nutrition";

const TOTALS_STALE_AFTER_MS = 5 * 60 * 1000;

/**
 * Raw missing totals and projected pending estimates share the recovery rule.
 */
export function totalsLookStuck(
  recipe: { totals?: Pick<NutritionTotals, "cost"> | null; updatedAt: Date },
  now: number = Date.now(),
): boolean {
  return (
    (recipe.totals == null || recipe.totals.cost.status === "pending") &&
    now - recipe.updatedAt.getTime() > TOTALS_STALE_AFTER_MS
  );
}
