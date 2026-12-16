import { hasKnownEstimate } from "@cubby/schemas/nutrition";

import { ingredientSources } from "./ingredient-sources";
import {
  calculateFoodAmount,
  type FoodAmountSource,
} from "./meal-food-nutrition";

type Ingredient = Extract<
  FoodAmountSource,
  { kind: "ingredient" }
>["ingredient"];

/** Each package supplies its own serving conversion before alternatives combine. */
export function ingredientServingComparison(ingredient: Ingredient) {
  const amount = { value: 1, unit: "serving" };
  const result = calculateFoodAmount(amount, {
    kind: "ingredient",
    ingredient,
  });
  if (
    !hasKnownEstimate(result.weight) &&
    !Object.values(result.totals.nutrition).some(hasKnownEstimate)
  )
    return undefined;
  const attribution = new Map(
    ingredientSources(
      ingredient.product,
      amount,
      result.totals.nutrition,
    ).flatMap(({ supplies, formulationKey, referenceFdcId }) =>
      supplies.map(
        ({ product, lowerFor, upperFor }) =>
          [
            product.id,
            { formulationKey, referenceFdcId, lowerFor, upperFor },
          ] as const,
      ),
    ),
  );
  return {
    nutrition: result.totals.nutrition,
    weight: result.weight,
    products: ingredient.product.map((product) => {
      const values = calculateFoodAmount(amount, { kind: "product", product });
      return {
        productId: product.id,
        nutrition: values.totals.nutrition,
        weight: values.weight,
        ...attribution.get(product.id),
      };
    }),
  };
}
