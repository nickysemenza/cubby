import { keyBy } from "es-toolkit";
import { it, expect } from "vite-plus/test";

import { computeRecipeCosting } from "~/lib/recipe-costing";
import {
  g,
  ingredientWith,
  makeEntry,
  makeProduct,
  makeSubRecipe,
  makeSubRecipeEntry,
} from "~/lib/recipe-costing.fixtures";
import { getRecipeIngredientName } from "~/lib/recipe-graph";

import { costWaterfallRecipes } from "./recipe";

it("keeps nested dependencies across batches and counts every root once", () => {
  const ingredient = ingredientWith("oats", "Oats", [
    makeProduct("Grain", { price: 3, nutrientsPer100: { "208": 340 } }),
  ]);
  const ingredients = { [ingredient.id]: ingredient };
  const base = makeSubRecipe("base", "Base", g(100), [
    makeEntry("oats", "Oats", [g(100)]),
  ]);
  const middle = makeSubRecipe("middle", "Middle", g(100), [
    makeSubRecipeEntry(base, [g(100)]),
  ]);
  const roots = Array.from({ length: 33 }, (_, i) =>
    makeSubRecipe("bowl" + i, "Bowl", null, [
      makeSubRecipeEntry(middle, [g(50)]),
    ]),
  );
  const recipes = [...roots, middle, base];
  const expected = computeRecipeCosting(
    recipes,
    ingredients,
    getRecipeIngredientName,
    keyBy(recipes, (r) => r.id),
  );
  expect([...costWaterfallRecipes(recipes, ingredients, recipes)]).toEqual([
    ...expected.values(),
  ]);
  // Both descendants live outside this page. Only the bowls count as roots.
  expect([...costWaterfallRecipes(roots, ingredients, recipes)]).toEqual(
    roots.map((root) => expected.get(root.id)),
  );
});
