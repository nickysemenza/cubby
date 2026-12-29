import type { RecipeShortcode } from "@cubby/schemas/identifiers";
import type { RecipeGraphOut } from "@cubby/schemas/recipe";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { useMemo } from "react";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { getIngredientName } from "~/entity/presentation/recipe-utils";
import type { RecipeCostingIngredient } from "~/lib/recipe-costing";
import {
  computeRecipeCosting,
  computeRecipeCostingList,
} from "~/lib/recipe-costing";
import {
  type DecisionRecipeGraph,
  joinLinePath,
  resolveLineChoice,
  resolveRecipeDecisions,
} from "~/lib/recipe-decisions";

import { buildRecipeTree } from "./recipe-tree";
import { WASM_YIELD_PORTS } from "./yield-ports";

/** Each expanded occurrence inherits the decisions authored under its path. */
const collectSubRecipeOccurrences = (
  root: DecisionRecipeGraph,
  recipeMap: Readonly<Record<string, RecipeGraphOut>>,
  decisions?: RecipeDecisions,
) => {
  const { resolvedByPath } = resolveRecipeDecisions(root, recipeMap, decisions);
  const occurrences: { recipe: RecipeGraphOut; path: string }[] = [];
  const walk = (
    recipe: DecisionRecipeGraph,
    prefix: string,
    visited: ReadonlySet<RecipeShortcode>,
  ) => {
    for (const section of recipe.sections) {
      for (const row of section.ingredients) {
        const linePath = joinLinePath(prefix, row.id);
        const resolved =
          resolvedByPath.get(linePath) ??
          resolveLineChoice(row, linePath, recipeMap, decisions);
        if (
          resolved.excluded ||
          resolved.kind !== "recipe" ||
          resolved.subRecipeMode === "on_hand" ||
          visited.has(resolved.targetId)
        ) {
          continue;
        }
        const child = recipeMap[resolved.targetId];
        if (!child) continue;
        occurrences.push({ recipe: child, path: linePath });
        walk(child, linePath, new Set([...visited, resolved.targetId]));
      }
    }
  };
  walk(root, "", new Set<RecipeShortcode>([root.id]));
  return occurrences;
};

const rebaseDecisionsForPrefix = (
  decisions: RecipeDecisions | undefined,
  prefix: string | undefined,
): RecipeDecisions => {
  if (!decisions || !prefix) return {};
  const head = `${prefix}/`;
  const out: RecipeDecisions = {};
  for (const [path, entry] of Object.entries(decisions)) {
    if (path.startsWith(head)) {
      out[path.slice(head.length)] = entry;
    }
  }
  return out;
};

/**
 * Builds the full sub-recipe tree for the prep-sheet / nested-spec views.
 *
 * Takes the already-scaled recipe plus the `{ ingMap, recipeMap }` that
 * `useRecipeCostingData` loaded — so it never refetches, and `RecipeDetail` can
 * call it alongside its existing single-root costing without double work.
 *
 * The key move: cost the WHOLE closure as roots
 * (`[scaledRoot, ...Object.values(recipeMap)]`) in one `computeRecipeCosting`
 * call, so the returned map has a `RecipeCosting` per recipe id — each
 * sub-recipe costed at its native batch, which the tree needs to render every
 * level. Gated behind `enabled` so the cheaper single-root path the other views
 * use isn't taxed when these views aren't open.
 */
export function useRecipeTree(
  scaledRecipe: RecipeOut,
  ingMap: Record<string, RecipeCostingIngredient> | null,
  recipeMap: Record<string, RecipeGraphOut>,
  enabled: boolean,
  decisions?: RecipeDecisions,
) {
  const substituteNames = useMemo(() => {
    if (!ingMap) return undefined;
    const names: Record<string, string> = {};
    for (const [id, ing] of Object.entries(ingMap)) {
      names[id] = ing.name;
    }
    return names;
  }, [ingMap]);

  const costingById = useMemo(() => {
    if (!enabled || !ingMap) return null;
    if (!decisions || Object.keys(decisions).length === 0) {
      const subRecipes = Object.values(recipeMap).filter(
        ({ id }) => id !== scaledRecipe.id,
      );
      return {
        byId: computeRecipeCosting(
          [scaledRecipe, ...subRecipes],
          ingMap,
          getIngredientName,
          recipeMap,
        ),
      };
    }
    const occurrences = collectSubRecipeOccurrences(
      scaledRecipe,
      recipeMap,
      decisions,
    );
    const [rootCosting, ...childCosting] = computeRecipeCostingList(
      [scaledRecipe, ...occurrences.map(({ recipe }) => recipe)],
      ingMap,
      getIngredientName,
      recipeMap,
      {
        rootDecisions: [
          decisions,
          ...occurrences.map(({ path }) =>
            rebaseDecisionsForPrefix(decisions, path),
          ),
        ],
      },
    );
    return {
      byId: new Map(rootCosting ? [[scaledRecipe.id, rootCosting]] : []),
      byPath: new Map(
        occurrences.flatMap(({ path }, index) => {
          const costing = childCosting[index];
          return costing ? [[path, costing] as const] : [];
        }),
      ),
    };
  }, [enabled, scaledRecipe, ingMap, recipeMap, decisions]);

  const tree = useMemo(
    () =>
      costingById
        ? buildRecipeTree(
            scaledRecipe,
            costingById.byId,
            recipeMap,
            WASM_YIELD_PORTS,
            decisions,
            substituteNames,
            costingById.byPath,
          )
        : null,
    [scaledRecipe, costingById, recipeMap, decisions, substituteNames],
  );

  return { tree, costingById: costingById?.byId ?? null };
}

type RecipeOut = DetailRecordOf<"recipe">;
