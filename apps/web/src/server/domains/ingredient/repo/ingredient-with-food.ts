import type { DerivedNutritionMode } from "@cubby/schemas/codec";
import {
  type IngredientId,
  type IngredientShortcode,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import type { RawIngredientWithFoodLean as IngredientWithFoodLeanOut } from "@cubby/schemas/ingredient-raw-read";
import {
  rawProductWithMappings,
  type RawProductWithMappings as ProductWithMappings,
  type RawProductWithMappingsAndFood,
} from "@cubby/schemas/product-raw-read";
import type { FoodSummary } from "@cubby/usda";
import { and, inArray } from "drizzle-orm";
import type { z } from "zod";

import type { Database } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ingredient } from "~/server/db/schema";
import { foodLookupParamFromProduct } from "~/server/domains/product/repo/helpers";
import {
  batchEnrichNestedItems,
  batchEnrichWithFood,
} from "~/server/domains/usda-food/repo/usda-helpers";
import type { UsdaFoodBatchPort } from "~/server/domains/usda-food/repo/usda-helpers";
import { TraceNames, withTrace } from "~/server/observability/tracing";

import {
  getIngredientsByIDsLean as getIngredientsByIDsLeanRepo,
  loadIngredientProducts,
} from "./search";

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

/** A product's unit-conversion inputs: identity, mappings, label and food keys. */
const availabilityProduct = rawProductWithMappings.pick({
  id: true,
  fdc_id: true,
  primaryGtin: true,
  price: true,
  labelNutrition: true,
  unitMappings: true,
});
/** Shortfall costing also needs the selected price. */
const pricedAvailabilityProduct = availabilityProduct.extend({
  pricing: rawProductWithMappings.shape.pricing,
});

type AvailabilityProduct = z.output<typeof availabilityProduct> &
  Partial<Pick<z.output<typeof pricedAvailabilityProduct>, "pricing">> & {
    food: FoodSummary | null;
  };

export type AvailabilityIngredient = {
  id: IngredientShortcode;
  internalId: IngredientId;
  name: string;
  usuallyOnHand: boolean;
  derivedFromIngredientInternalId: IngredientId | null;
  yieldFactor: number | null;
  nutritionMode: DerivedNutritionMode | null;
  product: AvailabilityProduct[];
};

/**
 * Only what availability reads: the ingredient's name and on-hand assumption
 * plus each live product's conversion inputs and USDA food. The full scaffold
 * read ({@link getIngredientsByIDs}) also resolves field envelopes, quality,
 * images, covers and live stock per product, which "what can I make?" pays for
 * across every ingredient of every candidate recipe and never shows.
 */
export const getIngredientAvailabilityInputs = async (
  db: Database,
  usdaClient: UsdaFoodBatchPort,
  ids: readonly IngredientId[],
  { pricing }: { pricing: boolean },
): Promise<AvailabilityIngredient[]> =>
  withTrace(
    TraceNames.service("ingredient", "getIngredientAvailabilityInputs"),
    async (span) => {
      span.setAttribute("ingredient.requested_count", ids.length);
      if (ids.length === 0) return [];
      const [rows, productsById] = await Promise.all([
        unwrapDb(db)
          .select({
            id: ingredient.id,
            shortcode: ingredient.shortcode,
            name: ingredient.name,
            usuallyOnHand: ingredient.usuallyOnHand,
            derivedFromIngredientId: ingredient.derivedFromIngredientId,
            yieldFactor: ingredient.yieldFactor,
            nutritionMode: ingredient.nutritionMode,
          })
          .from(ingredient)
          .where(and(inArray(ingredient.id, [...ids]), notDeleted(ingredient))),
        loadIngredientProducts(
          db,
          ids,
          pricing ? pricedAvailabilityProduct : availabilityProduct,
        ),
      ]);
      const byId = new Map(rows.map((row) => [row.id, row]));
      const ingredients = ids.flatMap((id) => {
        const row = byId.get(id);
        return row
          ? [
              {
                id: parseShortcodeFor("ingredient", row.shortcode),
                internalId: row.id,
                name: row.name,
                usuallyOnHand: row.usuallyOnHand,
                derivedFromIngredientInternalId: row.derivedFromIngredientId,
                yieldFactor: row.yieldFactor,
                nutritionMode: row.nutritionMode,
                product: productsById.get(id) ?? [],
              },
            ]
          : [];
      });
      return batchEnrichNestedItems(
        ingredients,
        (entry) => entry.product,
        (products) =>
          batchEnrichWithFood(products, foodLookupParamFromProduct, usdaClient),
        (entry, product) => ({ ...entry, product }),
      );
    },
  );
