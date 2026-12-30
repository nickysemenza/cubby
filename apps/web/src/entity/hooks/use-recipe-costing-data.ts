import type { RecipeGraphOut } from "@cubby/schemas/recipe";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import type { RecipeCostingIngredient } from "~/lib/recipe-costing";
import { collectDecisionSubstituteIds } from "~/lib/recipe-decisions";
import {
  type RecipeGraphRecipe,
  recipeLinkSignature,
} from "~/lib/recipe-graph";
import { showErrorToast } from "~/ui/primitives/error-details";

import { loadRecipeCostingData } from "./load-recipe-costing-data";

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
