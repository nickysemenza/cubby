import type {
  IngredientShortcode,
  RecipeShortcode,
} from "@cubby/schemas/identifiers";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { toast } from "sonner";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { useRecipeCostingData } from "~/entity/hooks/use-recipe-costing-data";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { entityMutation } from "~/integrations/tanstack-query/generated/domains/entityMutation.gen";
import { recipe as recipeOperations } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import type { RecipeCosting } from "~/lib/recipe-costing";
import {
  collectSubRecipeLinePaths,
  pruneDefaultDecisions,
} from "~/lib/recipe-decisions";
import { deriveRecipeTotalsGaps } from "~/lib/recipe-totals-gaps";

import { missingWeightLinksFor } from "./recipe-costing-coverage";
import { scaleRecipe } from "./recipe-scaling";
import {
  costingRowFor,
  type RecipeTreeNode,
  type RecipeTreeRow,
} from "./recipe-tree";
import { useRecipeTree } from "./use-recipe-tree";

type RecipeOut = DetailRecordOf<"recipe">;

const updateLineChoices = (
  decisions: RecipeDecisions,
  update: (
    path: string,
    entry: RecipeDecisions[string],
  ) => RecipeDecisions[string],
): RecipeDecisions => {
  return pruneDefaultDecisions(
    Object.fromEntries(
      Object.entries(decisions).map(([path, entry]) => [
        path,
        update(path, entry),
      ]),
    ),
  );
};

/**
 * The recipe data behind every view of the workflow: scale → costing data →
 * full sub-recipe tree → root costing, plus the two saved line defaults.
 */
export function useRecipeWorkflowModel({
  recipe,
  factor,
  decisions,
  onDecisionsChange,
}: {
  recipe: RecipeOut;
  factor: number;
  decisions: RecipeDecisions;
  onDecisionsChange: (
    update: (current: RecipeDecisions) => RecipeDecisions,
  ) => void;
}) {
  const queryClient = useQueryClient();
  const scaledRecipe = useMemo(
    () => scaleRecipe(recipe, factor),
    [recipe, factor],
  );
  // Keyed by ids (scaling never changes them) so scaling does not refetch.
  const recipesForData = useMemo(() => [recipe], [recipe]);
  const { ingMap, recipeMap } = useRecipeCostingData(recipesForData, decisions);
  const { tree, costingById } = useRecipeTree(
    scaledRecipe,
    ingMap,
    recipeMap,
    decisions,
  );
  const costing: RecipeCosting | null = costingById?.get(recipe.id) ?? null;
  const totals = costing?.totals ?? null;

  const totalsGaps = useMemo(
    () => (costing && ingMap ? deriveRecipeTotalsGaps(costing, ingMap) : []),
    [costing, ingMap],
  );
  const missingWeightLinks = useMemo(
    () => missingWeightLinksFor(totalsGaps),
    [totalsGaps],
  );

  const patchLineMutation = useMutation(
    recipeOperations.patchLine.mutationOptions(),
  );
  const updateSubRecipeDefaultMutation = useMutation(
    entityMutation.mutate.forEntity("recipe").mutationOptions(),
  );

  const onPromoteOption = (
    ownerRecipeId: RecipeShortcode,
    lineId: string,
    optionIndex: number,
  ) => {
    patchLineMutation.mutate(
      {
        recipeId: ownerRecipeId,
        lineId,
        patch: { promoteOptionIndex: optionIndex },
      },
      {
        onSuccess: () => {
          onDecisionsChange((current) =>
            updateLineChoices(current, (path, entry) => {
              if (path !== lineId && !path.endsWith(`/${lineId}`)) return entry;
              // Promotion swaps the selected slot with the old primary.
              if (entry.optionIndex === optionIndex)
                return { ...entry, optionIndex: 0 };
              if (entry.optionIndex === 0) return { ...entry, optionIndex };
              return entry;
            }),
          );
          void invalidateOperationTags(queryClient, ripple.recipe);
          toast.success("Updated recipe default option");
        },
      },
    );
  };

  const onSetSubRecipeDefault = (
    subRecipeId: RecipeShortcode,
    ingredientId: IngredientShortcode | null,
  ) => {
    const paths = new Set(
      collectSubRecipeLinePaths(recipe, recipeMap, subRecipeId, decisions),
    );
    updateSubRecipeDefaultMutation.mutate(
      {
        action: "update",
        entity: "recipe",
        id: subRecipeId,
        data: { defaultSubstituteIngredientId: ingredientId },
      },
      {
        onSuccess: () => {
          onDecisionsChange((current) =>
            updateLineChoices(current, (path, entry) => {
              const previous = decisions[path];
              if (
                !paths.has(path) ||
                entry.optionIndex !== previous?.optionIndex ||
                entry.substituteIngredientId !==
                  previous?.substituteIngredientId ||
                entry.productId !== previous?.productId
              )
                return entry;
              const {
                optionIndex: _option,
                productId: _product,
                ...rest
              } = entry;
              return rest;
            }),
          );
          void invalidateOperationTags(queryClient, ripple.recipe);
          toast.success(
            ingredientId
              ? "Saved store-bought substitute as default"
              : "Cleared store-bought default",
          );
        },
      },
    );
  };

  return {
    scaledRecipe,
    ingMap,
    recipeMap,
    tree,
    costing,
    totals,
    totalsGaps,
    missingWeightLinks,
    onPromoteOption,
    onSetSubRecipeDefault,
    isMutating:
      patchLineMutation.isPending || updateSubRecipeDefaultMutation.isPending,
  };
}

export type RecipeWorkflowModel = ReturnType<typeof useRecipeWorkflowModel>;

/** One leaf line in the summary views, with every figure already as-used. */
export type SummaryLine = {
  linePath: string;
  row: RecipeTreeRow;
  depth: number;
  factor: number;
  name: string;
  grams: number | null;
  gramsUpper: number | null;
  cost: number | null;
  costUpper: number | null;
  kcal: number | null;
  kcalUpper: number | null;
  /** Cost or weight is a known floor (some contributor missing). */
  costPartial: boolean;
  kcalPartial: boolean;
  estimated: boolean;
  excluded: boolean;
};

/** Build an as-used summary line for a tree row at its node's cumulative factor. */
export const summaryLineFor = (
  node: RecipeTreeNode,
  row: RecipeTreeRow,
): SummaryLine => {
  const item = costingRowFor(node.costing, row.id);
  const factor = node.cumulativeFactor;
  const scale = (value: number | null) =>
    value == null ? null : value * factor;
  const kcalEstimate = item?.nutrition.kcal;
  const kcal =
    kcalEstimate &&
    (kcalEstimate.status === "complete" || kcalEstimate.status === "partial")
      ? kcalEstimate.lower
      : null;
  const kcalUpper =
    kcalEstimate?.status === "complete" || kcalEstimate?.status === "partial"
      ? kcalEstimate.upper
      : null;
  const gram = item?.priceInfo?.gram;
  const price = item?.priceInfo?.price;
  const weight = gram?.isOk() ? gram.value : null;
  const cost = price?.isOk() ? price.value : null;
  return {
    linePath: row.linePath,
    row,
    depth: node.depth,
    factor,
    name: row.resolved.name,
    grams: row.resolved.excluded ? null : scale(weight?.value ?? null),
    gramsUpper: row.resolved.excluded
      ? null
      : scale(weight?.upper_value ?? null),
    cost: row.resolved.excluded ? null : scale(cost?.value ?? null),
    costUpper: row.resolved.excluded ? null : scale(cost?.upper_value ?? null),
    kcal: row.resolved.excluded ? null : scale(kcal),
    kcalUpper: row.resolved.excluded ? null : scale(kcalUpper),
    costPartial: item?.totalsMissing.price ?? false,
    kcalPartial: kcalEstimate?.status === "partial",
    estimated: node.costing?.estimatedRows.has(row.id) ?? false,
    excluded: row.resolved.excluded,
  };
};
