import type {
  IngredientId,
  IngredientShortcode,
} from "@cubby/schemas/identifiers";
import { rawProductDetail } from "@cubby/schemas/product-raw-read";

import type { FoodAmountSource } from "~/lib/meal-food-nutrition";
import type { Database } from "~/server/db";
import { getCostingIngredientsByIDs } from "~/server/domains/ingredient/repo/ingredient-with-food";
import { productScaffold } from "~/server/domains/product/repo/crud";
import { foodLookupParamFromProduct } from "~/server/domains/product/repo/helpers";
import {
  batchEnrichWithFood,
  type UsdaFoodBatchPort,
} from "~/server/domains/usda-food/repo/usda-helpers";
import { resolveAllPresent } from "~/server/generic/shortcode/repo/shortcode-resolver";

const nutritionProduct = rawProductDetail.pick({
  id: true,
  price: true,
  // Costing prefers the retained effective price over the manual assignment.
  pricing: true,
  unitMappings: true,
  labelNutrition: true,
  primaryGtin: true,
  fdc_id: true,
});

export async function loadMealFoodCatalog(
  db: Database,
  usdaClient: UsdaFoodBatchPort,
  productShortcodes: string[],
  ingredientInternalIds: IngredientId[],
) {
  const productCodes = [...new Set(productShortcodes)];
  const ingredientIds = [...new Set(ingredientInternalIds)];
  const products = productCodes.length
    ? await batchEnrichWithFood(
        (
          await productScaffold.get(
            db,
            productCodes.map((code) => code.toUpperCase()),
            Object.keys(nutritionProduct.shape),
          )
        ).data.map((row) => nutritionProduct.parse(row)),
        foodLookupParamFromProduct,
        usdaClient,
      )
    : [];
  const productById = new Map(products.map((p) => [p.id, p]));

  const initialIngredients = ingredientIds.length
    ? await getCostingIngredientsByIDs(db, usdaClient, ingredientIds)
    : [];
  const loadedIngCodes = new Set(initialIngredients.map((i) => i.id));
  const derivedSourceCodes = [
    ...new Set(
      initialIngredients.flatMap((i) =>
        i.derivedFromIngredientId &&
        !loadedIngCodes.has(i.derivedFromIngredientId)
          ? [i.derivedFromIngredientId]
          : [],
      ),
    ),
  ];
  const derivedSources =
    derivedSourceCodes.length > 0
      ? await getCostingIngredientsByIDs(
          db,
          usdaClient,
          await resolveAllPresent(db, "ingredient", derivedSourceCodes),
        )
      : [];
  const ingredientById = new Map(
    [...initialIngredients, ...derivedSources].map((i) => [i.id, i]),
  );

  function ingredientSource(id: IngredientShortcode): FoodAmountSource {
    const source = ingredientById.get(id);
    if (!source) return { kind: "unavailable" };
    const derivedParent = source.derivedFromIngredientId
      ? ingredientById.get(source.derivedFromIngredientId)
      : undefined;
    return {
      kind: "ingredient",
      ingredient: source,
      ...(derivedParent && source.yieldFactor != null && source.nutritionMode
        ? {
            derivedSource: {
              ingredient: derivedParent,
              yieldFactor: source.yieldFactor,
              nutritionMode: source.nutritionMode,
            },
          }
        : {}),
    };
  }
  return { productById, ingredientSource };
}
