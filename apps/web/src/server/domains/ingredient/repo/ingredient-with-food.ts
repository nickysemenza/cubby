import type { IngredientId } from "@cubby/schemas/identifiers";
import type { RawIngredientWithFoodLean as IngredientWithFoodLeanOut } from "@cubby/schemas/ingredient-raw-read";
import type {
  RawProductWithMappings as ProductWithMappings,
  RawProductWithMappingsAndFood,
} from "@cubby/schemas/product-raw-read";

import type { Database } from "~/server/db";
import { foodLookupParamFromProduct } from "~/server/domains/product/repo/helpers";
import {
  batchEnrichNestedItems,
  batchEnrichWithFood,
} from "~/server/domains/usda-food/repo/usda-helpers";
import type { UsdaFoodBatchPort } from "~/server/domains/usda-food/repo/usda-helpers";
import { TraceNames, withTrace } from "~/server/observability/tracing";

import { getIngredientsByIDsLean as getIngredientsByIDsLeanRepo } from "./search";

const enrichProductsWithFood = async (
  usdaClient: UsdaFoodBatchPort,
  products: ProductWithMappings[],
): Promise<RawProductWithMappingsAndFood[]> => {
  return batchEnrichWithFood(products, foodLookupParamFromProduct, usdaClient);
};

/**
 * Batched scaffold records with one cross-ingredient USDA enrichment pass.
 * Costing and unit-mapping analysis need products and food, not recipe usages.
 */
export const getIngredientsByIDs = async (
  db: Database,
  usdaClient: UsdaFoodBatchPort,
  ids: IngredientId[],
): Promise<IngredientWithFoodLeanOut[]> => {
  return withTrace(
    TraceNames.service("ingredient", "getIngredientsByIDs"),
    async (span) => {
      span.setAttribute("ingredient.requested_count", ids.length);
      const ingredients = await getIngredientsByIDsLeanRepo(db, ids);
      return enrichPreparedIngredients(usdaClient, ingredients);
    },
  );
};

/** Enrich an already captured costing snapshot without reading mutable inputs again. */
export const enrichPreparedIngredients = (
  usdaClient: UsdaFoodBatchPort,
  ingredients: Awaited<ReturnType<typeof getIngredientsByIDsLeanRepo>>,
): Promise<IngredientWithFoodLeanOut[]> =>
  batchEnrichNestedItems(
    ingredients,
    (ingredient) => ingredient.product,
    (products) => enrichProductsWithFood(usdaClient, products),
    (ingredient, product) => ({ ...ingredient, product }),
  );
