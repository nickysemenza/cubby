import {
  hasKnownEstimate,
  type NutritionEstimate,
} from "@cubby/schemas/nutrition";
import {
  TIER1_NUTRIENT_KEYS,
  type NutrientKey,
} from "@cubby/schemas/usda-food";
import { groupBy } from "es-toolkit";

import { formulationId, genericReferenceId } from "./label-nutrition";
import {
  calculateFoodAmount,
  type FoodAmountSource,
} from "./meal-food-nutrition";

type Product = Extract<FoodAmountSource, { kind: "product" }>["product"];

// Reuse the engine's formulation pool so a label on one package can supply
// another package of the same formulation. Never infer ties from display text.
export function ingredientSources<P extends Product>(
  products: P[],
  amount: { value: number; unit: string },
  combined: NutritionEstimate,
) {
  const groups = groupBy(
    products,
    (p) => formulationId(p.labelNutrition, p.food) ?? p.id,
  );
  return Object.values(groups).map((packages) => {
    packages.sort((a, b) => a.id.localeCompare(b.id));
    const first = packages[0]!;
    const nutrition = calculateFoodAmount(amount, {
      kind: "ingredient",
      ingredient: { product: packages, naKinds: [] },
    }).totals.nutrition;
    const lowerFor: NutrientKey[] = [];
    const upperFor: NutrientKey[] = [];
    for (const key of TIER1_NUTRIENT_KEYS) {
      const span = combined[key],
        value = nutrition[key];
      if (!hasKnownEstimate(span) || !hasKnownEstimate(value)) continue;
      // An inferred zero can be suppressed in the combined calculation.
      if (value.coverage.inferredZero && (span.upper ?? span.lower) > 0)
        continue;
      if (value.lower === span.lower) lowerFor.push(key);
      if (span.upper != null && (value.upper ?? value.lower) === span.upper)
        upperFor.push(key);
    }
    // A shared formulation can still have different printed values. Attribute
    // the ends to packages using unrounded amounts on the same basis.
    const supplies = packages.map((product) => {
      const values =
        packages.length === 1
          ? nutrition
          : calculateFoodAmount(amount, { kind: "product", product }).totals
              .nutrition;
      return {
        product,
        lowerFor: lowerFor.filter((key) => {
          const value = values[key],
            span = combined[key];
          return (
            hasKnownEstimate(value) &&
            hasKnownEstimate(span) &&
            value.lower === span.lower &&
            !(value.coverage.inferredZero && (span.upper ?? span.lower) > 0)
          );
        }),
        upperFor: upperFor.filter((key) => {
          const value = values[key],
            span = combined[key];
          return (
            hasKnownEstimate(value) &&
            hasKnownEstimate(span) &&
            (value.upper ?? value.lower) === span.upper
          );
        }),
      };
    });
    return {
      supplies,
      packages,
      formulationKey: first.id,
      lowerFor,
      upperFor,
      nutrition,
      referenceFdcId: first.labelNutrition
        ? undefined
        : genericReferenceId(first.food),
    };
  });
}
