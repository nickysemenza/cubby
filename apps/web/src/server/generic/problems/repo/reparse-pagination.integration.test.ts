import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { wasm } from "~/lib/wasm";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { insertAndReturn } from "~/server/db/helpers/crud";
import { recipeSection, recipeSectionIngredient } from "~/server/db/schema";

import { findStaleIngredientParses } from "./reparse";

const ctx = withTestDb();

it("pages past unchanged older lines to find a drifted line", async () => {
  const recipe = await insertFieldsFixture(ctx.db, "recipe", {
    name: "Synthetic test recipe",
  });
  const ingredient = await insertFieldsFixture(ctx.db, "ingredient", {
    name: "onion",
  });
  const section = await insertAndReturn(ctx.db, recipeSection, {
    recipeId: recipe.id,
  });
  const rawLine = "1 cup onion";
  const [parsed] = wasm.parse_ingredient_lines([rawLine]);
  const values = {
    recipeSectionId: section.id,
    ingredientId: ingredient.id,
    amounts: parsed!.effective_amounts.map(({ value, unit }) => ({
      value,
      unit,
    })),
    modifier: parsed!.modifier,
    parserVersion: "synthetic-old-version",
  };
  await insertAndReturn(ctx.db, recipeSectionIngredient, {
    ...values,
    id: "00000000-0000-4000-8000-000000000001",
    rawLine,
  });
  const changed = await insertAndReturn(ctx.db, recipeSectionIngredient, {
    ...values,
    id: "00000000-0000-4000-8000-000000000002",
    rawLine: "2 cups onion",
  });
  expect(await findStaleIngredientParses(ctx.db, { limit: 1 })).toMatchObject([
    { recipeSectionIngredientId: changed.id, amountDrift: true },
  ]);
});
