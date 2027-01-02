import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { mealStockOut } from "@cubby/schemas/meal";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it, vi } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import * as changeRepo from "~/server/generic/changes/repo/change";
import { createMcpServer } from "~/server/mcp/server";
import {
  callMcpTool,
  kernelRequestContext,
} from "~/server/testing/mcp-test-utils";
import {
  createIngredientFixture,
  createInventoryFixture,
  createLocationFixture,
  createProductFixture,
  createRecipeFixture,
  ingredientRef,
  makeLocationInput,
  makeProductInput,
  makeRecipeInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  getMealStockWorkflow,
  updateMealRecipeWorkflow,
} from "./operations.server";
import * as mealCrud from "./repo/crud";
import { addRecipeToMeal } from "./repo/crud";

const ctx = withTestDb();

it("gives a single onion to lunch and shows the same day's dinner one short", async () => {
  const date = "2026-09-14";
  const dinner = await insertFieldsFixture(ctx.db, "meal", {
    date,
    mealType: "dinner",
  });
  const lunch = await insertFieldsFixture(ctx.db, "meal", {
    date,
    mealType: "lunch",
  });
  const lunchId = parseShortcodeFor("meal", lunch.shortcode);
  const dinnerId = parseShortcodeFor("meal", dinner.shortcode);
  const onion = await createIngredientFixture(
    ctx.db,
    { name: "Synthetic onion" },
    ctx.actor,
  );
  const herb = await createIngredientFixture(
    ctx.db,
    { name: "Synthetic herb" },
    ctx.actor,
  );
  const salt = await createIngredientFixture(
    ctx.db,
    { name: "Synthetic salt", usuallyOnHand: true },
    ctx.actor,
  );
  const product = await createProductFixture(
    ctx.db,
    makeProductInput({ name: "Synthetic onion", ingredientId: onion.id }),
    ctx.actor,
  );
  const shelf = await createLocationFixture(
    ctx.db,
    makeLocationInput({ name: "Synthetic pantry shelf" }),
    ctx.actor,
  );
  const one = { value: 1, unit: "each" };
  await createInventoryFixture(
    ctx.db,
    { productId: product.id, locationId: shelf.id, amount: one },
    ctx.actor,
  );
  const recipe = await createRecipeFixture(
    ctx.db,
    makeRecipeInput({
      name: "Synthetic onion soup",
      sections: [
        {
          name: "Main",
          ingredients: [
            ingredientRef(onion.id, { amounts: [one] }),
            ingredientRef(herb.id, { amounts: [] }),
            ingredientRef(salt.id, { amounts: [{ value: 2, unit: "g" }] }),
          ],
        },
      ],
    }),
    ctx.actor,
  );
  for (const mealId of [dinner.id, lunch.id]) {
    await addRecipeToMeal(
      ctx.db,
      mealId,
      { recipeId: recipe.id, scale: 1 },
      ctx.actor,
    );
  }

  const request = createTestRequestContext(ctx.db, {
    auth: { userId: ctx.actor.userId },
  });
  const { availability } = request.services;
  const lunchStock = mealStockOut.parse(
    await getMealStockWorkflow(ctx.db, { mealId: lunchId }, availability),
  );
  const dinnerStock = mealStockOut.parse(
    await getMealStockWorkflow(ctx.db, { mealId: dinnerId }, availability),
  );

  const none = { least: 0, most: 0 };
  const single = { least: 1, most: 1 };
  expect(lunchStock.toBuy).toBe(0);
  const unknown = { name: "Synthetic herb", status: "unknown", missing: null };
  const staple = { name: "Synthetic salt", status: "staple", missing: null };
  expect(lunchStock.items).toMatchObject([
    unknown,
    staple,
    {
      name: "Synthetic onion",
      status: "covered",
      need: single,
      available: single,
      missing: none,
      earlierMeals: [],
    },
  ]);
  expect(dinnerStock.toBuy).toBe(1);
  expect(dinnerStock.items).toMatchObject([
    {
      name: "Synthetic onion",
      status: "missing",
      need: single,
      available: none,
      missing: single,
      earlierMeals: [{ mealId: lunchId, date, used: single }],
    },
    unknown,
    staple,
  ]);

  const context = entityKernelContextSchema.parse(request);
  const result = await callMcpTool(
    createMcpServer(),
    "nutrition_read",
    { action: "get_stock", input: { mealId: dinnerId } },
    kernelRequestContext(context),
    { entityKernel: context },
  );
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toEqual(dinnerStock);
});

it("keeps a confirmed shortage when another line for the same ingredient is unmeasured", async () => {
  const scallion = await createIngredientFixture(
    ctx.db,
    { name: "Synthetic Scallion" },
    ctx.actor,
  );
  const soup = await createRecipeFixture(
    ctx.db,
    makeRecipeInput({
      name: "Synthetic Scallion Soup",
      sections: [
        {
          name: "Pot",
          ingredients: [
            ingredientRef(scallion.id, {
              amounts: [{ value: 2, unit: "each" }],
            }),
          ],
          instructions: [{ instruction: "Simmer with scallions." }],
        },
      ],
    }),
    ctx.actor,
  );
  const garnish = await createRecipeFixture(
    ctx.db,
    makeRecipeInput({
      name: "Synthetic Garnish Bowl",
      sections: [
        {
          name: "Top",
          ingredients: [
            ingredientRef(scallion.id, {
              amounts: [],
              rawLine: "scallions, chopped",
            }),
          ],
          instructions: [{ instruction: "Top with scallions to taste." }],
        },
      ],
    }),
    ctx.actor,
  );
  const meal = await insertFieldsFixture(ctx.db, "meal", {
    date: "2027-01-06",
    mealType: "dinner",
    name: "Scallion Dinner",
  });
  await addRecipeToMeal(
    ctx.db,
    meal.id,
    { recipeId: soup.id, scale: 1 },
    ctx.actor,
  );
  await addRecipeToMeal(
    ctx.db,
    meal.id,
    { recipeId: garnish.id, scale: 1 },
    ctx.actor,
  );
  const request = createTestRequestContext(ctx.db, {
    auth: { userId: ctx.actor.userId },
  });
  const stock = mealStockOut.parse(
    await getMealStockWorkflow(
      ctx.db,
      { mealId: parseShortcodeFor("meal", meal.shortcode) },
      request.services.availability,
    ),
  );
  expect(stock.toBuy).toBe(1);
  expect(stock.items).toEqual([
    expect.objectContaining({
      name: "Synthetic Scallion",
      status: "missing",
      missing: { least: 2, most: 2 },
      hasUnmeasuredNeed: true,
    }),
  ]);
});

it("records a meal source change when updateMealRecipeWorkflow updates a planned recipe", async () => {
  const herb = await createIngredientFixture(
    ctx.db,
    { name: "Synthetic Parsley" },
    ctx.actor,
  );
  const dish = await createRecipeFixture(
    ctx.db,
    makeRecipeInput({
      name: "Synthetic Herb Pasta",
      sections: [
        {
          name: "Main",
          ingredients: [
            ingredientRef(herb.id, { amounts: [{ value: 10, unit: "g" }] }),
          ],
        },
      ],
    }),
    ctx.actor,
  );
  const meal = await insertFieldsFixture(ctx.db, "meal", {
    date: "2027-01-08",
    mealType: "dinner",
  });
  const added = await addRecipeToMeal(
    ctx.db,
    meal.id,
    { recipeId: dish.id, scale: 1 },
    ctx.actor,
  );
  const recordChangeSpy = vi.spyOn(changeRepo, "recordChange");
  try {
    await updateMealRecipeWorkflow(
      { db: ctx.db, actorContext: ctx.actor },
      { id: added.mealRecipeId, scale: 2 },
    );
    expect(recordChangeSpy).toHaveBeenCalledWith(expect.anything(), {
      kind: "source",
      categories: ["meal"],
    });
  } finally {
    recordChangeSpy.mockRestore();
  }
});

it("throws MEAL_NOT_FOUND instead of returning empty stock if the target meal disappears mid-flight", async () => {
  const meal = await insertFieldsFixture(ctx.db, "meal", {
    date: "2027-01-09",
    mealType: "dinner",
  });
  const mealCode = parseShortcodeFor("meal", meal.shortcode);
  const request = createTestRequestContext(ctx.db, {
    auth: { userId: ctx.actor.userId },
  });

  const rangeSpy = vi
    .spyOn(mealCrud, "getMealsByDateRange")
    .mockResolvedValueOnce([]);

  try {
    await expect(
      getMealStockWorkflow(
        ctx.db,
        { mealId: mealCode },
        request.services.availability,
      ),
    ).rejects.toMatchObject({ reason: "MEAL_NOT_FOUND" });
  } finally {
    rangeSpy.mockRestore();
  }
});
