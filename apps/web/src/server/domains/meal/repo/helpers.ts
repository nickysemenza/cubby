import {
  type MealId,
  parseShortcodeFor,
  type RecipeId,
} from "@cubby/schemas/identifiers";
import type {
  MealKind,
  MealRecipeYieldDetails,
  MealType,
} from "@cubby/schemas/meal";
import { type RawMealRecipeOut } from "@cubby/schemas/meal-raw-read";
import {
  type NutritionTotals,
  totalsPreview,
  withMacros,
} from "@cubby/schemas/nutrition";
import type {
  RecipeDecisions,
  StoredRecipeTotals,
} from "@cubby/schemas/recipe-shared";

import { hasCurrentNutritionTotals } from "~/lib/nutrition-estimates";
import {
  aggregateTotals,
  pendingTotals,
  scaleTotals,
} from "~/lib/nutrition-estimates";
import {
  hasNutritionAffectingDecisions,
  hasRecipeProductChoices,
} from "~/lib/recipe-decisions";
import type { MappableImageRecord } from "~/server/db/helpers/transform";
import { mealCostLabel } from "~/server/generic/list/repo/list-display-labels";

const scaledRecipeTotals = (
  totals: StoredRecipeTotals | null,
  totalsComputedAt: Date | null,
  scale: number,
): NutritionTotals => {
  if (!totals) return pendingTotals("totals_missing");
  if (!totalsComputedAt || !hasCurrentNutritionTotals(totals))
    return pendingTotals("totals_stale");
  return scaleTotals(totals, scale);
};

/** A planned occurrence's stored totals inputs: its decisions' and its recipe's. */
type MealRecipeTotalsSource = {
  decisions: RecipeDecisions | null;
  decisionTotals: StoredRecipeTotals | null;
  decisionTotalsComputedAt: Date | null;
  recipe: {
    totals: StoredRecipeTotals | null;
    totalsComputedAt: Date | null;
  };
};

/**
 * The unscaled stored totals a planned occurrence contributes: its
 * decision-adjusted `decisionTotals` while its decisions change cost or
 * nutrition and the drain has stored them, else its recipe's `totals`. A
 * stale `decisionTotalsComputedAt` reads as stale, like a stale recipe.
 * Product choices require their own totals so the batch can never display
 * the unresolved recipe estimate as though it describes the chosen product.
 */
export const effectiveMealRecipeTotals = (
  entry: MealRecipeTotalsSource,
): { totals: StoredRecipeTotals | null; computedAt: Date | null } =>
  (hasNutritionAffectingDecisions(entry.decisions) && entry.decisionTotals) ||
  hasRecipeProductChoices(entry.decisions)
    ? {
        totals: entry.decisionTotals,
        computedAt: entry.decisionTotalsComputedAt,
      }
    : {
        totals: entry.recipe.totals,
        computedAt: entry.recipe.totalsComputedAt,
      };

/**
 * True when an occurrence's decisions change its totals but no fresh stored
 * decision totals exist yet, so a reader that can afford the engine should
 * compute them live instead of reading the fallback.
 */
export const needsLiveDecisionTotals = (
  entry: Pick<
    MealRecipeTotalsSource,
    "decisions" | "decisionTotals" | "decisionTotalsComputedAt"
  >,
): boolean =>
  hasNutritionAffectingDecisions(entry.decisions) &&
  (!hasCurrentNutritionTotals(entry.decisionTotals) ||
    entry.decisionTotalsComputedAt == null);

const scaledMealRecipeTotals = (
  entry: MealRecipeTotalsSource & { scale: number },
): NutritionTotals => {
  const { totals, computedAt } = effectiveMealRecipeTotals(entry);
  return scaledRecipeTotals(totals, computedAt, entry.scale);
};

type PlannedRecipeForTotals = MealRecipeTotalsSource & {
  deletedAt: Date | null;
  scale: number;
  recipe: MealRecipeTotalsSource["recipe"] & { deletedAt: Date | null };
};

/** Soft-deleted associations and Recipes never contribute to Meal totals. */
const livePlannedRecipes = <T extends PlannedRecipeForTotals>(
  recipes: readonly T[],
): T[] =>
  recipes.filter(
    (entry) => entry.deletedAt === null && entry.recipe.deletedAt === null,
  );

/** Compact Home totals use the same live-recipe scaling as the full projection. */
export const rollupMealTotals = (
  recipes: readonly PlannedRecipeForTotals[],
): NutritionTotals =>
  aggregateTotals(livePlannedRecipes(recipes).map(scaledMealRecipeTotals));

/** Shape of a meal row loaded with `relations.meal.full`. */
type MealRow = {
  id: MealId;
  shortcode: string;
  date: string;
  name: string | null;
  sortOrder: number | null;
  mealType: MealType | null;
  mealKind: MealKind;
  createdAt: Date;
  updatedAt: Date;
  recipes: Array<{
    id: RawMealRecipeOut["id"];
    mealId: MealId;
    recipeId: RecipeId;
    scale: number;
    sortOrder: number | null;
    estimatedYieldGrams: number | null;
    actualYieldGrams: number | null;
    yieldDetails: MealRecipeYieldDetails | null;
    cookNote: string | null;
    sharedGrams: number;
    closedAt: Date | null;
    decisions: RecipeDecisions | null;
    decisionTotals: StoredRecipeTotals | null;
    decisionTotalsComputedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
    deletedAt: Date | null;
    recipe: {
      id: RecipeId;
      shortcode: string;
      name: string;
      servings: number | null;
      yield: RawMealRecipeOut["recipe"]["yield"];
      totals: StoredRecipeTotals | null;
      totalsComputedAt: Date | null;
      totalsPublishedAt: Date | null;
      deletedAt: Date | null;
    };
  }>;
  images: Array<{ image: MappableImageRecord; deletedAt: Date | null }>;
};

export const mealRecipeFields = (
  row: Pick<MealRow, "shortcode" | "recipes">,
) => {
  const recipes: RawMealRecipeOut[] = livePlannedRecipes(row.recipes)
    // `relations.meal.full.recipes` already filters soft-deleted occurrences
    // (`where: notDeleted(mealRecipe)`); the to-one `recipe` join can't be
    // filtered in `with`, so `mr.recipe.deletedAt` is the backstop here.
    .map((mr) => ({
      id: mr.id,
      mealId: parseShortcodeFor("meal", row.shortcode),
      recipeId: parseShortcodeFor("recipe", mr.recipe.shortcode),
      estimatedYieldGrams: mr.estimatedYieldGrams,
      actualYieldGrams: mr.actualYieldGrams,
      yieldDetails: mr.yieldDetails,
      cookNote: mr.cookNote,
      sharedGrams: mr.sharedGrams,
      closedAt: mr.closedAt,
      ...(mr.decisions ? { decisions: mr.decisions } : {}),
      recipe: {
        id: parseShortcodeFor("recipe", mr.recipe.shortcode),
        name: mr.recipe.name,
        servings: mr.recipe.servings,
        yield: mr.recipe.yield,
        totals:
          mr.recipe.totals && hasCurrentNutritionTotals(mr.recipe.totals)
            ? withMacros(mr.recipe.totals)
            : null,
        storedProjectionVersions: {
          totals: mr.recipe.totalsPublishedAt?.toISOString() ?? null,
        },
      },
      scale: mr.scale,
      sortOrder: mr.sortOrder,
      scaledTotals: scaledMealRecipeTotals(mr),
      createdAt: mr.createdAt,
      updatedAt: mr.updatedAt,
    }));

  return { recipes, recipeNames: recipes.map((recipe) => recipe.recipe.name) };
};

export const mealTotalsFields = (recipes: readonly RawMealRecipeOut[]) => {
  const totals = aggregateTotals(recipes.map((recipe) => recipe.scaledTotals));
  const preview = totalsPreview(totals);
  return {
    totals,
    cost: preview.cost,
    calories: preview.calories,
    costTotalLabel: mealCostLabel(totals.cost),
  };
};
