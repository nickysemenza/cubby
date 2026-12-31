import { ID_CHUNK_SIZE } from "@cubby/schemas/entity-media";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { IngredientShortcode } from "@cubby/schemas/identifiers";
import type { RecipeGraphOut } from "@cubby/schemas/recipe";
import type { QueryClient } from "@tanstack/react-query";
import { chunk, keyBy } from "es-toolkit";

import { ingredient } from "~/integrations/tanstack-query/generated/domains/ingredient.gen";
import { recipe } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import type { RecipeCostingIngredient } from "~/lib/recipe-costing";
import {
  collectIngredientIds,
  collectSubRecipeIds,
  type RecipeGraphRecipe,
} from "~/lib/recipe-graph";
import { averagePricesOf, measuredPricesOf } from "~/lib/unit-price-format";

type RecipeCostingData = {
  ingMap: Record<string, RecipeCostingIngredient>;
  recipeMap: Record<string, RecipeGraphOut>;
};

/**
 * Loads everything the client-side cost rollup needs for a set of recipes: the
 * ingredient data for every ingredient (`ingMap`) AND the full graph of any
 * sub-recipes used as ingredients (`recipeMap`), walked transitively so nested
 * sub-recipes resolve too. The seen-set doubles as a cycle guard.
 *
 * Fetches are batched and cached via React Query (`ensureQueryData`).
 */
export async function loadRecipeCostingData(
  recipes: readonly RecipeGraphRecipe[],
  queryClient: QueryClient,
  extraIngredientIds: readonly IngredientShortcode[] = [],
): Promise<RecipeCostingData> {
  // 1. Transitive closure of sub-recipes (recipe-as-ingredient). Each fetched
  // recipe may reference further sub-recipes; loop until none are new.
  const fetched: Record<string, RecipeGraphOut> = {};
  const seen = new Set<string>();
  let frontier = collectSubRecipeIds(recipes);
  while (frontier.length > 0) {
    const toFetch = frontier.filter((id) => !seen.has(id));
    for (const id of toFetch) seen.add(id);
    if (toFetch.length === 0) break;

    const chunks = await Promise.all(
      chunk(toFetch.sort(), ID_CHUNK_SIZE).map((ids) =>
        queryClient.ensureQueryData(recipe.getManyByIDs.queryOptions({ ids })),
      ),
    );

    const batch = chunks.flat();
    for (const row of batch) fetched[row.id] = row;
    frontier = collectSubRecipeIds(batch);
  }

  // 2. Ingredient data for every ingredient across the input recipes, every
  // fetched sub-recipe, and any ad-hoc substitute ingredients referenced by
  // active cook/plan decisions, batched (sorted → stable cache keys).
  const ingredientIds = [
    ...new Set([
      ...collectIngredientIds([...recipes, ...Object.values(fetched)]),
      ...extraIngredientIds,
    ]),
  ];
  const chunkResults = await Promise.all(
    chunk(ingredientIds.sort(), ID_CHUNK_SIZE).map((ids) =>
      queryClient.ensureQueryData(
        ingredient.getManyByIDs.queryOptions({ ids }),
      ),
    ),
  );
  const ingMap = keyBy(
    chunkResults.flat().map((ing) => ({
      id: ing.id,
      name: ing.name,
      naKinds: ing.naKinds,
      product: ing.product.map((product) => {
        const price = fieldValueOf(product.fields.price) ?? null;
        const measuredPrices = measuredPricesOf(product.fields);
        const averagePrices = averagePricesOf(product.fields);
        return {
          id: product.id,
          name: product.name,
          packageForm: product.packageForm,
          unitMappings: product.unitMappings,
          labelNutrition: product.labelNutrition,
          fdc_id: product.fdc_id,
          primaryGtin: fieldValueOf(product.fields.primaryGtin) ?? null,
          food: fieldValueOf(product.fields.food) ?? null,
          price,
          measuredPrices,
          ...(averagePrices !== undefined ? { averagePrices } : {}),
        };
      }),
    })),
    (ing) => ing.id,
  );

  return { ingMap, recipeMap: fetched };
}
