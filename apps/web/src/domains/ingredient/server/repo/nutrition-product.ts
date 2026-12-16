import { type IngredientNutritionProductOut } from "@cubby/schemas/ingredient";
import type { RawProductWithMappingsAndFood } from "@cubby/schemas/product-raw-read";

import { buildNutritionDisplay } from "~/domains/product/server/repo/nutrition-display";

type NutritionCandidate = Pick<
  RawProductWithMappingsAndFood,
  "id" | "price" | "labelNutrition" | "food"
>;

const USDA_DATA_TYPE_RANK: Record<string, number> = {
  sr_legacy_food: 3,
  foundation_food: 2,
  survey_fndds_food: 1,
};

/**
 * Nutrition richness rank matching Rust's `ProductGraphs` canonical nutrition
 * selection: explicit package label > USDA SR Legacy > Foundation > Survey > Branded.
 */
const nutritionProductRank = (p: NutritionCandidate): number => {
  if (p.labelNutrition != null) return 4;
  if (!p.food?.nutritionInfo) return -1;
  return USDA_DATA_TYPE_RANK[p.food.foodInfo.data_type ?? ""] ?? 0;
};

/**
 * Nutrition and cost-per-nutrient must share one product's basis — pricing one
 * product's protein off a different product's nutrients would silently
 * misattribute cost. Pick the richest canonical nutrition product (`label >
 * SR Legacy > Foundation > Survey > Branded`), preferring one carrying a price
 * within the same tier and breaking remaining ties deterministically by id.
 */
export function selectNutritionProduct<P extends NutritionCandidate>(
  products: readonly P[],
): P | undefined {
  let best: P | undefined;
  let bestTier = -1;
  for (const candidate of products) {
    const tier = nutritionProductRank(candidate);
    if (tier < 0) continue;
    if (!best || tier > bestTier) {
      best = candidate;
      bestTier = tier;
      continue;
    }
    if (tier < bestTier) continue;
    const candHasPrice = candidate.price != null;
    const bestHasPrice = best.price != null;
    if (candHasPrice !== bestHasPrice) {
      if (candHasPrice) best = candidate;
      continue;
    }
    if (candidate.id.localeCompare(best.id) < 0) {
      best = candidate;
    }
  }
  return best;
}

export function buildIngredientNutritionProduct(
  products: RawProductWithMappingsAndFood[],
): IngredientNutritionProductOut | null {
  // A single display cannot describe an unresolved group of substitutes.
  if (products.length !== 1) return null;
  const product = selectNutritionProduct(products);
  if (!product) return null;
  return {
    productId: product.id,
    name: product.name,
    brandName: product.brandName,
    display: buildNutritionDisplay({
      labelNutrition: product.labelNutrition,
      food: product.food,
    }),
  };
}
