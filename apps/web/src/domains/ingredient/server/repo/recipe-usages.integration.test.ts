import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { insertAndReturn } from "~/server/db/helpers/crud";
import {
  mealRecipe,
  recipeSection,
  recipeSectionIngredient,
} from "~/server/db/schema";

import { loadIngredientRecipeUsages } from "./recipe-usages";

describe("recipe history across linked ingredients", () => {
  const ctx = withTestDb();
  it("keeps measured cooking separate from newer plans and unlinked ingredients", async () => {
    const ingredient = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "Synthetic beans",
    });
    const other = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "Synthetic peas",
    });
    const recipe = await insertFieldsFixture(ctx.db, "recipe", {
      name: "Bean soup",
    });
    const section = await insertAndReturn(ctx.db, recipeSection, {
      recipeId: recipe.id,
    });
    await insertAndReturn(ctx.db, recipeSectionIngredient, {
      recipeSectionId: section.id,
      ingredientId: ingredient.id,
      amounts: [{ value: 100, unit: "g" }],
    });
    for (const date of ["2024-03-01", "2024-03-02"]) {
      const meal = await insertFieldsFixture(ctx.db, "meal", {
        date,
        mealKind: "cooked",
      });
      await insertAndReturn(ctx.db, mealRecipe, {
        mealId: meal.id,
        recipeId: recipe.id,
        scale: 1,
        actualYieldGrams: date === "2024-03-01" ? 240 : null,
      });
    }
    const uses = await loadIngredientRecipeUsages(ctx.db, [
      ingredient.id,
      other.id,
    ]);
    expect(uses.get(ingredient.id)).toMatchObject([
      { lastCookedAt: "2024-03-01", recipe: { name: "Bean soup" } },
    ]);
    expect(uses.get(other.id)).toEqual([]);
  });
});
