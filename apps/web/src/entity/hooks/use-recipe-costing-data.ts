import { ID_CHUNK_SIZE } from "@cubby/schemas/entity-media";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { IngredientShortcode } from "@cubby/schemas/identifiers";
import type { RecipeGraphOut } from "@cubby/schemas/recipe";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { chunk, keyBy } from "es-toolkit";
import { useEffect, useMemo, useRef, useState } from "react";

import { ingredient } from "~/integrations/tanstack-query/generated/domains/ingredient.gen";
import { recipe } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import type { RecipeCostingIngredient } from "~/lib/recipe-costing";
import { collectDecisionSubstituteIds } from "~/lib/recipe-decisions";
import {
  collectIngredientIds,
  collectSubRecipeIds,
  type RecipeGraphRecipe,
  recipeLinkSignature,
} from "~/lib/recipe-graph";
import { measuredPricesOf } from "~/lib/unit-price-format";
import { showErrorToast } from "~/ui/primitives/error-details";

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
        };
      }),
    })),
    (ing) => ing.id,
  );

  return { ingMap, recipeMap: fetched };
}

/**
 * React wrapper around {@link loadRecipeCostingData} for the recipe detail view.
 * `ingMap` is `null` until the first load completes (so callers can distinguish
 * "loading" from "loaded but empty"). Fetching is gated on a stable content
 * signature so streaming/refetch re-renders don't restart the work.
 */
export function useRecipeCostingData(
  recipes: readonly RecipeGraphRecipe[],
  decisions?: RecipeDecisions,
) {
  const queryClient = useQueryClient();

  const [ingMap, setIngMap] = useState<Record<
    string,
    RecipeCostingIngredient
  > | null>(null);
  const [recipeMap, setRecipeMap] = useState<Record<string, RecipeGraphOut>>(
    {},
  );
  const [isLoading, setIsLoading] = useState(false);
  const [isError, setIsError] = useState(false);

  // Read the latest recipes & decision substitute ids through refs so the
  // effect can depend on a stable content signature instead of object/array
  // references (which change every tick).
  const recipesRef = useRef(recipes);
  recipesRef.current = recipes;
  const extraIngredientIds = useMemo(
    () => collectDecisionSubstituteIds(decisions).sort(),
    [decisions],
  );
  const extraIdsRef = useRef(extraIngredientIds);
  extraIdsRef.current = extraIngredientIds;
  const signature = useMemo(
    () => `${recipeLinkSignature(recipes)}|${extraIngredientIds.join(",")}`,
    [recipes, extraIngredientIds],
  );

  useEffect(() => {
    let cancelled = false;
    const current = recipesRef.current;
    const currentExtraIds = extraIdsRef.current;
    setIsError(false);

    if (current.length === 0) {
      setIngMap({});
      setRecipeMap({});
      setIsLoading(false);
      return;
    }

    setIsLoading(true);
    loadRecipeCostingData(current, queryClient, currentExtraIds)
      .then(({ ingMap: nextIngMap, recipeMap: nextRecipeMap }) => {
        if (cancelled) return;
        setRecipeMap(nextRecipeMap);
        setIngMap(nextIngMap);
        setIsLoading(false);
      })
      .catch((e) => {
        if (cancelled) return;
        // Callers render the empty map as a zero-cost state rather than an
        // error UI, so the failure has to surface here.
        showErrorToast(e, "Recipe costing data failed to load");
        setIsError(true);
        setIngMap({});
        setRecipeMap({});
        setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [queryClient, signature]);

  return { ingMap, recipeMap, isLoading, isError };
}
