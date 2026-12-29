import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { buildNutrition, withMacros } from "@cubby/schemas/nutrition";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { insertAndReturn } from "~/server/db/helpers/crud";
import {
  mealRecipePortion,
  recipeSection,
  recipeSectionIngredient,
} from "~/server/db/schema";

import { addRecipeToMeal, updateMealRecipeWithEntityId } from "./crud";
import { getMealPreparations, saveMealRecipePreparation } from "./portions";

describe("meal recipe product choices", () => {
  const ctx = withTestDb();

  it("rejects a product from another ingredient and keeps leftovers tied to their chosen batch", async () => {
    const recipe = await insertFieldsFixture(ctx.db, "recipe", {
      name: "Fixture recipe",
    });
    const cooked = await insertFieldsFixture(ctx.db, "meal", {
      date: "2026-09-14",
    });
    const leftovers = await insertFieldsFixture(ctx.db, "meal", {
      date: "2026-09-15",
      mealKind: "leftovers",
    });
    const eater = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Fixture eater",
      kind: "member",
    });
    const paste = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "Fixture paste",
    });
    const spice = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "Fixture spice",
    });
    const selected = await insertFieldsFixture(ctx.db, "product", {
      name: "Fixture spread",
      ingredientId: paste.id,
    });
    const unrelated = await insertFieldsFixture(ctx.db, "product", {
      name: "Fixture powder",
      ingredientId: spice.id,
    });
    const section = await insertAndReturn(ctx.db, recipeSection, {
      recipeId: recipe.id,
    });
    const line = await insertAndReturn(ctx.db, recipeSectionIngredient, {
      recipeSectionId: section.id,
      ingredientId: paste.id,
      amounts: [{ value: 100, unit: "g" }],
    });
    const recipeInput = {
      recipeId: parseShortcodeFor("recipe", recipe.shortcode),
      scale: 1,
      estimatedYieldGrams: 100,
    };
    const productId = parseShortcodeFor("product", selected.shortcode);
    const { mealRecipeId } = await addRecipeToMeal(
      ctx.db,
      cooked.id,
      recipeInput,
      ctx.actor,
    );
    const { mealRecipeId: secondBatchId } = await addRecipeToMeal(
      ctx.db,
      cooked.id,
      recipeInput,
      ctx.actor,
    );
    const invalidDecisions = {
      [line.id]: {
        productId: parseShortcodeFor("product", unrelated.shortcode),
      },
    };
    await expect(
      updateMealRecipeWithEntityId(
        ctx.db,
        mealRecipeId,
        { decisions: invalidDecisions },
        ctx.actor,
      ),
    ).rejects.toThrow(/linked to the ingredient/);
    const decisions = { [line.id]: { productId } };
    await updateMealRecipeWithEntityId(
      ctx.db,
      mealRecipeId,
      { decisions, expectedBatch: { scale: 1, decisions: {} } },
      ctx.actor,
    );
    for (const expectedBatch of [
      { scale: 1, decisions: {} },
      { scale: 2, decisions },
    ]) {
      await expect(
        updateMealRecipeWithEntityId(
          ctx.db,
          mealRecipeId,
          { decisions: {}, expectedBatch },
          ctx.actor,
        ),
      ).rejects.toThrow(/batch changed/);
    }
    await expect(
      updateMealRecipeWithEntityId(
        ctx.db,
        mealRecipeId,
        { scale: 3, expectedBatch: { scale: 1, decisions: {} } },
        ctx.actor,
      ),
    ).rejects.toThrow(/batch changed/);
    await insertAndReturn(ctx.db, mealRecipePortion, {
      mealRecipeId,
      mealId: leftovers.id,
      ledgerPartyId: eater.id,
      amountValue: 50,
      amountUnit: "g",
    });

    const batchTotals = withMacros({
      cost: {
        status: "complete",
        lower: 8,
        upper: null,
        coverage: { covered: 1, total: 1 },
      },
      nutrition: buildNutrition((key) =>
        key === "kcal"
          ? {
              status: "complete",
              lower: 400,
              upper: null,
              coverage: { covered: 1, total: 1 },
            }
          : { status: "unavailable", reason: "no_data" },
      ),
    });
    const costing = {
      computeTotalsWithDecisions: vi
        .fn()
        .mockResolvedValue(new Map([[0, batchTotals]])),
    };
    const read = (shortcode: string) =>
      getMealPreparations(
        ctx.db,
        { mealId: parseShortcodeFor("meal", shortcode) },
        costing,
      );
    const sourceView = await read(cooked.shortcode);
    expect(
      sourceView.preparations.find(
        (batch) => batch.mealRecipeId === secondBatchId,
      )?.decisions,
    ).toBeUndefined();
    const leftoverView = await read(leftovers.shortcode);
    expect(leftoverView.preparations).toHaveLength(1);
    expect(leftoverView.preparations[0]).toMatchObject({
      mealRecipeId,
      preparedHere: false,
      decisions,
      portions: [
        {
          servedHere: true,
          totals: { cost: { lower: 4 }, nutrition: { kcal: { lower: 200 } } },
        },
      ],
    });
    expect(costing.computeTotalsWithDecisions).toHaveBeenLastCalledWith([
      { recipeId: recipe.id, decisions },
    ]);

    const revision = leftoverView.preparations[0]?.revision;
    expect(revision).toMatch(/^[a-f0-9]{64}$/);
    expect(
      sourceView.preparations.find(
        (batch) => batch.mealRecipeId === mealRecipeId,
      )?.revision,
    ).toBe(revision);
    await saveMealRecipePreparation(
      ctx.db,
      {
        mealRecipeId,
        expectedRevision: revision,
        cookNote: "New batch note",
        changes: [],
      },
      ctx.actor,
    );
    await expect(
      saveMealRecipePreparation(
        ctx.db,
        {
          mealRecipeId,
          expectedRevision: revision,
          cookNote: "Older draft",
          changes: [],
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/preparation changed/);
    expect((await read(leftovers.shortcode)).preparations[0]?.cookNote).toBe(
      "New batch note",
    );
  });
});
