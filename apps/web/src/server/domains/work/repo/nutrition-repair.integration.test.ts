import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { shiftPlainDate } from "~/lib/household-date";
import { createIntakeClock } from "~/lib/meal-intake";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { insertAndReturn } from "~/server/db/helpers/crud";
import {
  mealRecipePortion,
  recipeSection,
  recipeSectionIngredient,
} from "~/server/db/schema";
import { addRecipeToMeal } from "~/server/domains/meal/repo/crud";
import { readNeedsYouQuestions } from "~/server/domains/needs-you/repo/read-needs-you";
import { loadStoredNutritionProducts } from "~/server/domains/product/repo/nutrition-facts";
import {
  createIngredientFixture,
  createProductFixture,
  makeProductInput,
  renameFixtureRaw,
} from "~/server/testing/repo.fixtures";

import {
  stageNutritionRepair,
  previewNutritionRepair,
  approveNutritionRepair,
} from "./nutrition-repair";
import { discoverNutritionRepairs } from "./nutrition-repair-discovery";

describe("nutrition repair review", () => {
  const ctx = withTestDb();
  it("keeps packages without meal history out of daily review", async () => {
    const ing = await createIngredientFixture(
      ctx.db,
      { name: "Unused flakes" },
      ctx.actor,
    );
    await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Flakes cereal box 400 g",
        ingredientId: ing.id,
      }),
      ctx.actor,
    );
    expect((await discoverNutritionRepairs(ctx.db)).staged).toBe(0);
  });
  it("stages a single linked package from a recent portion with its saved quantity", async () => {
    const ing = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "Rye",
    });
    await insertFieldsFixture(ctx.db, "product", {
      name: "Rye flour bag 500 g",
      ingredientId: ing.id,
    });
    const recipe = await insertFieldsFixture(ctx.db, "recipe", {
      name: "Flatbread",
    });
    const section = await insertAndReturn(ctx.db, recipeSection, {
      recipeId: recipe.id,
    });
    await insertAndReturn(ctx.db, recipeSectionIngredient, {
      ingredientId: ing.id,
      recipeSectionId: section.id,
      amounts: [{ value: 75, unit: "g" }],
    });
    const meal = await insertFieldsFixture(ctx.db, "meal", {
      date: shiftPlainDate(createIntakeClock().today, -2),
    });
    const eater = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Example",
      kind: "member",
    });
    const { mealRecipeId } = await addRecipeToMeal(
      ctx.db,
      meal.id,
      {
        recipeId: parseShortcodeFor("recipe", recipe.shortcode),
        scale: 1,
        estimatedYieldGrams: 120,
      },
      ctx.actor,
    );
    await insertAndReturn(ctx.db, mealRecipePortion, {
      mealRecipeId,
      mealId: meal.id,
      ledgerPartyId: eater.id,
      amountValue: 60,
      amountUnit: "g",
    });
    expect((await discoverNutritionRepairs(ctx.db)).staged).toBe(1);
    expect((await discoverNutritionRepairs(ctx.db)).staged).toBe(0);
    const list = await readNeedsYouQuestions(ctx.db, {
      clusterKey: "nutrition-repair:" + ing.shortcode,
    });
    const preview = await previewNutritionRepair(ctx.db, {
      questionId: list.items[0]!.id,
    });
    expect(preview.portions[0]?.mealId).toBe(meal.shortcode);
    expect(preview.recipes[0]?.amount).toContain("75");
    expect(preview.products[0]?.change.packageAmount?.value).toBe(500);
  });
  async function setup() {
    const ing = await createIngredientFixture(
      ctx.db,
      { name: "Rolled grains" },
      ctx.actor,
    );
    const products = [];
    for (const name of ["Old mill", "New mill"])
      products.push(
        await createProductFixture(
          ctx.db,
          makeProductInput({ name, ingredientId: ing.id }),
          ctx.actor,
        ),
      );
    const request = {
      ingredientId: ing.id,
      products: products.map(({ id }, index) => ({
        id,
        source: "Synthetic label",
        packageAmount: { value: 300, unit: "g" as const },
        label: {
          servingGrams: 30 + index * 10,
          nutrients: { kcal: 120 + index * 20, protein: 5 },
          source: null,
        },
      })),
    };
    expect(await stageNutritionRepair(ctx.db, request)).toEqual({
      staged: true,
    });
    expect(await stageNutritionRepair(ctx.db, request)).toEqual({
      staged: false,
    });
    const result = await readNeedsYouQuestions(ctx.db, {
      clusterKey: "nutrition-repair:" + ing.id,
    });
    const questionId = result.items[0]!.id;
    return { ing, questionId, products };
  }
  it("previews the exact selection and saves only selected products once", async () => {
    const { ing, questionId, products } = await setup();
    const selected = [products[0]!.id];
    const all = await previewNutritionRepair(ctx.db, { questionId });
    const preview = await previewNutritionRepair(ctx.db, {
      questionId,
      selected,
    });
    expect(
      preview.comparisons.find((c) => c.basis === "1 serving")?.after,
    ).toContain("120 kcal");
    expect(all.revision).not.toBe(preview.revision);
    const rows = () =>
      loadStoredNutritionProducts(ctx.db, { ingredientIds: [ing.entityId] });
    expect((await rows()).every((r) => !r.labelNutrition)).toBe(true);
    await expect(
      approveNutritionRepair(ctx.db, ctx.actor, {
        questionId,
        selected,
        revision: all.revision,
      }),
    ).rejects.toThrow(/changed/);
    const choice = { questionId, selected, revision: preview.revision };
    expect(await approveNutritionRepair(ctx.db, ctx.actor, choice)).toEqual({
      applied: 1,
    });
    await expect(
      approveNutritionRepair(ctx.db, ctx.actor, choice),
    ).rejects.toThrow(/changed/);
    const saved = await rows();
    expect(saved.filter((p) => p.labelNutrition).map((p) => p.id)).toEqual(
      selected,
    );
    expect(saved.flatMap((p) => p.unitMappings)).toHaveLength(1);
  });
  it("rejects an intervening identity change before either product is written", async () => {
    const { ing, questionId, products } = await setup();
    const { revision } = await previewNutritionRepair(ctx.db, { questionId });
    await renameFixtureRaw(
      ctx.db,
      "product",
      products[1]!.entityId,
      "Different grain",
    );
    await expect(
      approveNutritionRepair(ctx.db, ctx.actor, {
        revision,
        questionId,
        selected: products.map((p) => p.id),
      }),
    ).rejects.toThrow(/changed/);
    expect(
      (
        await loadStoredNutritionProducts(ctx.db, {
          ingredientIds: [ing.entityId],
        })
      ).every((r) => !r.labelNutrition),
    ).toBe(true);
  });
});
