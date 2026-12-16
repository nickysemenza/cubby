import {
  recipeServingsForRead,
  type RawRecipeTopLevel,
  type RecipeServingBasis,
  type RecipeServingBounds,
  type RecipeYield,
} from "@cubby/schemas/recipe-shared";

import { wasm } from "./wasm";

function bounds(
  y: RecipeYield | null | undefined,
  count: number | null | undefined,
  inherited: boolean,
): RecipeServingBounds | null {
  const result = wasm.recipe_serving_bounds(
    count ?? undefined,
    inherited,
    y?.servings?.min,
    y?.servings?.max,
    y
      ? [y, ...(y.equivalents ?? [])].map((a) => ({
          value: a.value,
          unit: a.unit,
          upper_value: a.upperValue ?? undefined,
        }))
      : [],
  );
  if (!result) return null;
  return result.upper_value == null
    ? { lower: result.value }
    : { lower: result.value, upper: result.upper_value };
}
export const recipeYieldServingBounds = (y: RecipeYield | null | undefined) =>
  bounds(y, null, true);
type Stored = Pick<RawRecipeTopLevel, "servings" | "yield">;
export const resolveRecipeServingBounds = (recipe: Stored) =>
  bounds(recipe.yield, recipe.servings, false);
export const resolveRecipeServingValue = (recipe: Stored) =>
  resolveRecipeServingBounds(recipe)?.lower ?? null;

export function recipeServingBoundsForRead(
  recipe: RecipeServingBasis,
): RecipeServingBounds | null {
  const count = recipeServingsForRead(recipe);
  if (count === null) return null;
  const assignment = recipe.fields.servings.current.assignment;
  return bounds(
    recipe.yield,
    count,
    assignment == null || assignment.kind === "inherit",
  );
}
