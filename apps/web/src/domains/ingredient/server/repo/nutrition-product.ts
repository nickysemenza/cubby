import { type IngredientNutritionProductOut } from "@cubby/schemas/ingredient";
import type { RawProductWithMappingsAndFood } from "@cubby/schemas/product-raw-read";

import { buildNutritionDisplay } from "~/domains/product/server/repo/nutrition-display";

type NutritionCandidate = Pick<
  RawProductWithMappingsAndFood,
  "labelNutrition" | "food"
>;

/** A single display cannot describe an unresolved group of substitutes. */
export function selectNutritionProduct<P extends NutritionCandidate>(
  products: readonly P[],
): P | undefined {
  if (products.length !== 1) return undefined;
  const product = products[0];
  return product?.labelNutrition != null || product?.food?.nutritionInfo
    ? product
    : undefined;
}

export function buildIngredientNutritionProduct(
  products: RawProductWithMappingsAndFood[],
): IngredientNutritionProductOut | null {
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
