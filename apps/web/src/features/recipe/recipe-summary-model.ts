import type {
  IngredientShortcode,
  RecipeShortcode,
} from "@cubby/schemas/identifiers";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { toast } from "sonner";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { entityMutation } from "~/integrations/tanstack-query/generated/domains/entityMutation.gen";
import { recipe as recipeOperations } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import type { IngredientDataItem, RecipeCosting } from "~/lib/recipe-costing";
import {
  collectSubRecipeLinePaths,
  pruneDefaultDecisions,
} from "~/lib/recipe-decisions";
import { deriveRecipeTotalsGaps } from "~/lib/recipe-totals-gaps";

import { useRecipeCostingData } from "../../entity/hooks/use-recipe-costing-data";
import type { MissingWeightLink } from "./recipe-scale-control";
import { scaleRecipe } from "./recipe-scaling";
import type { RecipeTreeNode, RecipeTreeRow } from "./recipe-tree";
import { useRecipeTree } from "./use-recipe-tree";

type RecipeOut = DetailRecordOf<"recipe">;

/** Drop `optionIndex` from every decision whose path matches, pruning empties. */
const dropOptionIndex = (
  decisions: RecipeDecisions,
  matches: (path: string) => boolean,
): RecipeDecisions => {
  const next: RecipeDecisions = {};
  for (const [path, entry] of Object.entries(decisions)) {
    if (!matches(path)) {
      next[path] = entry;
      continue;
    }
    const { optionIndex: _dropped, ...rest } = entry;
    if (Object.keys(rest).length > 0) next[path] = rest;
  }
  return pruneDefaultDecisions(next);
};

/**
 * The single recipe data pipeline behind every Summary sub-mode (Formula, Cook,
 * Prep, Matrix): scale → costing data → full sub-recipe tree → root costing,
 * plus the two persisted decision mutations. It mirrors `RecipeDetail` so the
 * Summary and Full Record lenses can never disagree about a number.
 */
export function useRecipeSummaryModel({
  recipe,
  factor,
  decisions,
  onDecisionsChange,
}: {
  recipe: RecipeOut;
  factor: number;
  decisions: RecipeDecisions;
  onDecisionsChange: (next: RecipeDecisions) => void;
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
    true,
    decisions,
  );
  const costing: RecipeCosting | null = costingById?.get(recipe.id) ?? null;
  const totals = costing?.totals ?? null;

  const totalsGaps = useMemo(
    () => (costing && ingMap ? deriveRecipeTotalsGaps(costing, ingMap) : []),
    [costing, ingMap],
  );
  const missingWeightLinks = useMemo<MissingWeightLink[]>(
    () =>
      totalsGaps.flatMap((gap) =>
        gap.source === "ingredient" && gap.missing.weight
          ? [
              {
                ingredientShortcode: gap.ingredientShortcode,
                name: gap.name,
                productShortcode: gap.productShortcode,
              },
            ]
          : [],
      ),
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
          onDecisionsChange(
            dropOptionIndex(
              decisions,
              (path) => path === lineId || path.endsWith(`/${lineId}`),
            ),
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
    updateSubRecipeDefaultMutation.mutate(
      {
        action: "update",
        entity: "recipe",
        id: subRecipeId,
        data: { defaultSubstituteIngredientId: ingredientId },
      },
      {
        onSuccess: () => {
          const paths = new Set(
            collectSubRecipeLinePaths(
              recipe,
              recipeMap,
              subRecipeId,
              decisions,
            ),
          );
          onDecisionsChange(
            dropOptionIndex(decisions, (path) => paths.has(path)),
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

export type RecipeSummaryModel = ReturnType<typeof useRecipeSummaryModel>;

/** As-used grams for one tree row: root rows read the scaled costing directly;
 * nested rows scale the child's native batch by the node's cumulative factor. */
const rowCostingItem = (
  node: RecipeTreeNode,
  row: RecipeTreeRow,
): IngredientDataItem | undefined =>
  node.costing?.rows.find((item) => item.id === row.id);

const gramsOf = (item: IngredientDataItem | undefined): number | null => {
  const gram = item?.priceInfo?.gram;
  return gram?.isOk() ? gram.value.value : null;
};

const priceOf = (item: IngredientDataItem | undefined): number | null => {
  const price = item?.priceInfo?.price;
  return price?.isOk() ? price.value.value : null;
};

/** One leaf line in the summary views, with every figure already as-used. */
export type SummaryLine = {
  key: string;
  linePath: string;
  row: RecipeTreeRow;
  node: RecipeTreeNode;
  depth: number;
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
  const item = rowCostingItem(node, row);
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
  return {
    key: row.linePath,
    linePath: row.linePath,
    row,
    node,
    depth: node.depth,
    name: row.resolved.name,
    grams: row.resolved.excluded ? null : scale(gramsOf(item)),
    gramsUpper:
      !row.resolved.excluded && gram?.isOk()
        ? scale(gram.value.upper_value ?? null)
        : null,
    cost: row.resolved.excluded ? null : scale(priceOf(item)),
    costUpper:
      !row.resolved.excluded && price?.isOk()
        ? scale(price.value.upper_value ?? null)
        : null,
    kcal: row.resolved.excluded ? null : scale(kcal),
    kcalUpper: row.resolved.excluded ? null : scale(kcalUpper),
    costPartial: item?.totalsMissing.price ?? false,
    kcalPartial: kcalEstimate?.status === "partial",
    estimated: node.costing?.estimatedRows.has(row.id) ?? false,
    excluded: row.resolved.excluded,
  };
};
