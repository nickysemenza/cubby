import type { ServingYieldWarning } from "@cubby/schemas/recipe-shared";

/** Plausible cooked weight of one serving: a spoon of sauce up to a huge bowl. */
const MIN_SERVING_GRAMS = 10;
const MAX_SERVING_GRAMS = 2000;
/** Cooking loses or gains water, but rarely halves or doubles a recipe. */
const MIN_YIELD_RATIO = 0.5;
const MAX_YIELD_RATIO = 2;

const grams = (value: number) =>
  `${value < 10 ? Math.round(value * 10) / 10 : Math.round(value)} g`;

/**
 * Flag a serving count or weight that looks mistyped. Bounds are exclusive:
 * exactly 10 g, 2,000 g, half, or double is still plausible. Pass the batch
 * actually being looked at, so `servings` and weights share one scale.
 */
export function servingYieldWarnings(batch: {
  servings: number | null;
  /** Best known weight of the whole batch. */
  yieldGrams: number | null;
  /** Weight the recipe predicts, when a batch was also weighed. */
  expectedYieldGrams?: number | null;
  actualYieldGrams?: number | null;
  /** Someone's portion of this batch is stated by weight. */
  portionedByWeight?: boolean;
}): ServingYieldWarning[] {
  const warnings: ServingYieldWarning[] = [];
  const { servings, yieldGrams, expectedYieldGrams, actualYieldGrams } = batch;
  if (servings && yieldGrams != null) {
    const perServing = yieldGrams / servings;
    if (perServing < MIN_SERVING_GRAMS)
      warnings.push({
        code: "serving_weight_low",
        message: `One serving works out to only ${grams(perServing)}. Check the servings and yield.`,
      });
    else if (perServing > MAX_SERVING_GRAMS)
      warnings.push({
        code: "serving_weight_high",
        message: `One serving works out to ${grams(perServing)}. Check the servings and yield.`,
      });
  }
  if (batch.portionedByWeight && yieldGrams == null)
    warnings.push({
      code: "yield_missing",
      message:
        "Portions are by weight but the batch has no weight, so their calories are unknown. Add the cooked yield.",
    });
  if (actualYieldGrams && expectedYieldGrams) {
    const ratio = actualYieldGrams / expectedYieldGrams;
    if (ratio < MIN_YIELD_RATIO || ratio > MAX_YIELD_RATIO)
      warnings.push({
        code: ratio < 1 ? "actual_yield_low" : "actual_yield_high",
        message: `The weighed yield of ${grams(actualYieldGrams)} is far from the ${grams(expectedYieldGrams)} this recipe should make. Check the scale reading and batch size.`,
      });
  }
  return warnings;
}
