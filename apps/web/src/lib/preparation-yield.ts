import type {
  MealRecipeYieldContainer,
  MealRecipeYieldDetails,
} from "@cubby/schemas/meal";
import type { RecipeYield } from "@cubby/schemas/recipe-shared";

import { safeConvertAmount } from "~/lib/recipe-costing";

/** An authored yield as grams, directly or through a stated equivalent. */
export const recipeYieldGramRange = (
  yieldAmount: RecipeYield | null,
): {
  lower: number;
  upper: number | null;
} | null => {
  if (!yieldAmount) return null;
  const candidates: Array<{
    value: number;
    unit: string;
    upperValue?: number;
  }> = [yieldAmount, ...(yieldAmount.equivalents ?? [])];
  for (const candidate of candidates) {
    const lowerResult = safeConvertAmount(candidate, [], "weight");
    if (lowerResult.isErr()) continue;
    if (candidate.upperValue == null)
      return { lower: lowerResult.value.value, upper: null };
    const upperResult = safeConvertAmount(
      { value: candidate.upperValue, unit: candidate.unit },
      [],
      "weight",
    );
    if (upperResult.isErr()) continue;
    return {
      lower: lowerResult.value.value,
      upper: upperResult.value.value,
    };
  }
  return null;
};

/** One unscaled batch in grams; null when unstated or only a range. */
export const recipeYieldGrams = (
  yieldAmount: RecipeYield | null,
): number | null => {
  const range = recipeYieldGramRange(yieldAmount);
  return range && range.upper == null ? range.lower : null;
};

/** Net food grams for one weighed container row (`grossGrams - tareGrams`). */
const containerNetGrams = (
  container: Pick<MealRecipeYieldContainer, "grossGrams" | "tareGrams">,
): number => container.grossGrams - container.tareGrams;

/**
 * Total rounded positive net food grams across all containers in `yieldDetails`,
 * or `null` if any container has invalid (`gross <= tare`) weights.
 */
export const totalNetGramsForYieldDetails = (
  yieldDetails: MealRecipeYieldDetails | null | undefined,
): number | null => {
  if (!yieldDetails || yieldDetails.containers.length === 0) return null;
  let sum = 0;
  for (const container of yieldDetails.containers) {
    const net = containerNetGrams(container);
    if (!Number.isFinite(net) || net <= 0) return null;
    sum += net;
  }
  const rounded = Math.round(sum);
  return rounded > 0 ? rounded : null;
};

/**
 * Physical remaining grams of a preparation: produced yield minus consumed
 * portions (`targetMeal.date <= today`) and `sharedGrams`.
 * Never counts future planned portions as already eaten.
 */
export const computePhysicalRemainingGrams = (input: {
  producedGrams: number | null;
  consumedGrams: number | null;
  sharedGrams: number;
}): number | null => {
  if (input.producedGrams == null || input.consumedGrams == null) return null;
  return input.producedGrams - input.consumedGrams - input.sharedGrams;
};

/**
 * Propose additional `sharedGrams` from a post-service reweigh reading.
 * Returns `null` when the remaining weight cannot be computed or does not
 * leave positive unexplained food to classify as shared.
 */
export const proposeAdditionalSharedGrams = (input: {
  producedGrams: number | null;
  consumedGrams: number | null;
  currentSharedGrams: number;
  reweighedRemainingGrams: number;
}): number | null => {
  if (
    !Number.isFinite(input.reweighedRemainingGrams) ||
    input.reweighedRemainingGrams < 0
  )
    return null;
  const expectedRemaining = computePhysicalRemainingGrams({
    producedGrams: input.producedGrams,
    consumedGrams: input.consumedGrams,
    sharedGrams: input.currentSharedGrams,
  });
  if (expectedRemaining == null) return null;
  const diff = Math.round(expectedRemaining - input.reweighedRemainingGrams);
  return diff > 0 ? diff : null;
};

/** Format a compact container summary like `"4 qt container + 2 qt container"`. */
export const formatYieldContainersLabel = (
  yieldDetails: MealRecipeYieldDetails | null | undefined,
): string | null => {
  if (!yieldDetails || yieldDetails.containers.length === 0) return null;
  return yieldDetails.containers.map((c) => c.label).join(" + ");
};
