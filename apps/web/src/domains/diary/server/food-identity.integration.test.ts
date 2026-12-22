import { buildActorContext } from "@cubby/schemas/context";
import { diaryFoodHistoryOut, diaryRecentFoodsOut } from "@cubby/schemas/diary";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  NUTRITION_TOTALS_CALCULATION_VERSION,
  buildNutrition,
} from "@cubby/schemas/nutrition";
import type { StoredRecipeTotals } from "@cubby/schemas/recipe-shared";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { loadIngredientFacts } from "~/domains/ingredient/server/repo/search-facts";
import { productSearch } from "~/domains/product/server/repo/search-read-product";
import { recipeSearch } from "~/domains/recipe/server/repo/search-read-recipe";
import { shiftPlainDate } from "~/lib/household-date";
import { createIntakeClock } from "~/lib/meal-intake";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { insertAndReturn } from "~/server/db/helpers/crud";
import { amountToColumns } from "~/server/db/helpers/transform";
import {
  ingredient,
  mealFoodEntry,
  mealRecipe,
  mealRecipePortion,
  recipe,
  recipeSection,
  recipeSectionIngredient,
  recipeSectionIngredientOption,
} from "~/server/db/schema";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import {
  diaryFoodEditImpact,
  diaryFoodHistory,
  diaryRecentFoods,
  diarySuggestions,
  diaryUsualAmounts,
} from "./operations.server";

/** Stored totals of one unscaled batch, with only calories known. */
const batchKcal = (kcal: number): StoredRecipeTotals => ({
  calculationVersion: NUTRITION_TOTALS_CALCULATION_VERSION,
  cost: { status: "unavailable", reason: "no_data" },
  nutrition: buildNutrition((key) =>
    key === "kcal"
      ? {
          status: "complete",
          lower: kcal,
          upper: null,
          coverage: { covered: 1, total: 1 },
        }
      : { status: "unavailable", reason: "no_data" },
  ),
});

describe("diary food identity reads", () => {
  const ctx = withTestDb();
  const today = createIntakeClock().today;
  const daysAgo = (days: number) => shiftPlainDate(today, -days);

  const context = (actorContext = ctx.actor) =>
    fromPartial<AuthenticatedOperationContext>({
      db: ctx.db,
      actorContext,
      usdaClient: {
        findFoodsBatch: async (lookups: readonly unknown[]) =>
          lookups.map(() => null),
      },
    });

  async function setup() {
    const member = async (name: string, userId?: typeof ctx.actor.userId) => {
      const row = await insertFieldsFixture(ctx.db, "ledgerParty", {
        name,
        kind: "member",
        ...(userId ? { userId } : {}),
      });
      return {
        id: row.id,
        code: parseShortcodeFor("ledgerParty", row.shortcode),
      };
    };
    const first = await member("First eater", ctx.actor.userId);
    const second = await member("Second eater");
    const grain = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "Synthetic grain",
    });
    const pack = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic grain pouch",
      ingredientId: grain.id,
      labelNutrition: {
        servingGrams: 50,
        nutrients: { kcal: 100 },
        source: null,
      },
    });
    return {
      first,
      second,
      grain,
      pack,
      grainCode: parseShortcodeFor("ingredient", grain.shortcode),
      packCode: parseShortcodeFor("product", pack.shortcode),
    };
  }
  type Setup = Awaited<ReturnType<typeof setup>>;

  async function eat(
    world: Setup,
    who: "first" | "second",
    days: number,
    value: number,
    options: {
      mealType?: "breakfast" | "lunch" | "dinner";
      intakeIntent?: "logged" | "planned" | "skipped";
    } = {},
  ) {
    const row = await insertFieldsFixture(ctx.db, "meal", {
      date: daysAgo(days),
      mealType: options.mealType ?? "lunch",
    });
    await insertAndReturn(ctx.db, mealFoodEntry, {
      mealId: row.id,
      ledgerPartyId: world[who].id,
      sourceKind: "product",
      productId: world.pack.id,
      ...amountToColumns({ value, unit: "g" }),
      intakeIntent: options.intakeIntent ?? "logged",
    });
  }

  it("learns an independent usual amount for each person", async () => {
    const world = await setup();
    for (const days of [5, 6]) await eat(world, "first", days, 60);
    await eat(world, "first", 2, 200, { mealType: "dinner" });
    await eat(world, "first", 1, 500, { intakeIntent: "skipped" });
    await eat(world, "second", 4, 35);
    const read = async (mealType?: "lunch" | "dinner") =>
      (
        await diaryUsualAmounts(context(), {
          subjects: [
            { kind: "product", productId: world.packCode },
            { kind: "ingredient", ingredientId: world.grainCode },
          ],
          ledgerPartyIds: [world.first.code, world.second.code],
          ...(mealType ? { mealType } : {}),
        })
      ).amounts;
    const amounts = await read();
    expect(amounts).toHaveLength(4);
    const product = (rows: typeof amounts, code: string) =>
      rows.find(
        (row) => row.subject.kind === "product" && row.ledgerPartyId === code,
      );
    expect(product(amounts, world.first.code)).toMatchObject({
      usualAmount: { value: 60, unit: "g" },
      timesEaten: 3,
      lastEatenOn: daysAgo(2),
    });
    expect(product(amounts, world.second.code)).toMatchObject({
      usualAmount: { value: 35, unit: "g" },
      timesEaten: 1,
    });
    expect(
      amounts.filter((row) => row.subject.kind === "ingredient"),
    ).toMatchObject([
      { usualAmount: null, timesEaten: 0 },
      { usualAmount: null, timesEaten: 0 },
    ]);
    const dinner = await read("dinner");
    expect(product(dinner, world.first.code)?.usualAmount?.value).toBe(200);
    expect(product(dinner, world.second.code)?.usualAmount?.value).toBe(35);
  });

  it("lists the household's recent and frequent foods with one person's portions first", async () => {
    const world = await setup();
    await eat(world, "first", 9, 60);
    await eat(world, "second", 3, 35);
    await eat(world, "second", 2, 40, { mealType: "dinner" });
    await eat(world, "first", 1, 500, { intakeIntent: "skipped" });
    await eat(world, "first", 30, 900);
    const unslotted = await insertFieldsFixture(ctx.db, "meal", {
      date: today,
      mealType: null,
    });
    await insertAndReturn(ctx.db, mealFoodEntry, {
      mealId: unslotted.id,
      ledgerPartyId: world.first.id,
      sourceKind: "manual",
      name: "Synthetic loaf",
      nutrients: {
        kcal: 80,
        usda: {
          food: {
            fdcId: 1234,
            dataType: "branded_food",
            dataTypeLabel: "Branded",
            description: "Synthetic loaf",
          },
          basis: { value: 100, unit: "g" },
          nutritionInfo: { nutrientSummary: [], nutrientsPer100: {} },
          portionDescription: "Thin slice",
        },
      },
      ...amountToColumns({ value: 20.25, unit: "g" }),
      evidence: { localTime: "08:15", grams: 20 },
      intakeIntent: "logged",
    });
    const dish = await insertFieldsFixture(ctx.db, "recipe", {
      name: "Synthetic stew",
    });
    const cooked = await insertFieldsFixture(ctx.db, "meal", {
      date: daysAgo(5),
      mealType: "dinner",
    });
    await insertAndReturn(ctx.db, mealRecipe, {
      mealId: cooked.id,
      recipeId: dish.id,
    });

    const grain = `product:${world.packCode}`;
    const loaf = "usda:1234";
    const stew = `recipe:${dish.shortcode}`;
    const own = await diaryRecentFoods(context(), {
      ledgerPartyId: world.first.code,
    });
    expect(own.recent.map((item) => item.key)).toEqual([loaf, grain, stew]);
    expect(own.frequent.map((item) => item.key)).toEqual([grain, loaf, stew]);
    expect(own.frequent[0]).toMatchObject({
      amount: { value: 60, unit: "g" },
      amountLoggedBy: world.first.code,
      timesLogged: 3,
      lastLoggedOn: daysAgo(2),
    });
    // Logged today, without a slot, and still offered with its portion name.
    expect(own.recent[0]).toMatchObject({
      source: {
        sourceKind: "manual",
        fdcId: 1234,
        portionDescription: "Thin slice",
        nutrients: { kcal: 80 },
      },
      amount: { value: 20.25, unit: "g" },
      evidence: { localTime: "08:15", grams: 20 },
    });

    const household = await diaryRecentFoods(context(), {});
    expect(household.frequent[0]).toMatchObject({
      key: grain,
      amount: { value: 40, unit: "g" },
      amountLoggedBy: world.second.code,
    });
    const dinner = await diaryRecentFoods(context(), { mealType: "dinner" });
    expect(dinner.recent.map((item) => item.key)).toEqual([grain, stew]);
    expect(dinner.recent[0]?.timesLogged).toBe(1);
    expect(diaryRecentFoodsOut.parse(own)).toEqual(own);
  });

  it("suggests repeated recipes with what is left of the newest batch", async () => {
    const world = await setup();
    const base = await insertFieldsFixture(ctx.db, "recipe", {
      name: "Base stew",
    });
    const variation = await insertFieldsFixture(ctx.db, "recipe", {
      name: "Seasonal stew",
      forkedFromRecipeId: base.id,
    });
    const dish = await insertFieldsFixture(ctx.db, "recipe", {
      forkedFromRecipeId: variation.id,
      name: "Synthetic stew",
      servings: 4,
      yield: { value: 1000, unit: "g" },
      totals: batchKcal(1200),
      totalsComputedAt: new Date(),
    });
    const cook = async (days: number, eaten: number) => {
      const cooked = await insertFieldsFixture(ctx.db, "meal", {
        date: daysAgo(days),
        mealType: "dinner",
      });
      const batch = await insertAndReturn(ctx.db, mealRecipe, {
        mealId: cooked.id,
        recipeId: dish.id,
        actualYieldGrams: 1000,
      });
      await insertAndReturn(ctx.db, mealRecipePortion, {
        mealRecipeId: batch.id,
        mealId: cooked.id,
        ledgerPartyId: world.first.id,
        ...amountToColumns({ value: eaten, unit: "g" }),
        intakeIntent: "logged",
      });
      return { cooked, batch };
    };
    const open = await cook(6, 250);
    // Newer, but nothing is left of it.
    await cook(2, 1000);
    const read = () =>
      diarySuggestions(context(), {
        ledgerPartyId: world.first.code,
        mealType: "dinner",
        date: today,
        limit: 5,
      });
    const { recipeSuggestions, foods } = await read();
    expect(foods).toEqual([]);
    expect(recipeSuggestions).toEqual([
      {
        recipeId: dish.shortcode,
        baseRecipeId: base.shortcode,
        recentPreparations: [
          expect.objectContaining({ mealRecipeId: open.batch.id }),
        ],
        name: "Synthetic stew",
        reason: expect.stringMatching(/^(frequent|recent)$/),
        // One helping each: the newer one wins the tie.
        usualAmount: { value: 1000, unit: "g" },
        timesLogged: 2,
        timesInMealType: 2,
        lastLoggedOn: daysAgo(2),
        servings: 4,
        yieldGrams: 1000,
        kcalPerServing: 300,
        recentPreparation: {
          mealRecipeId: open.batch.id,
          mealId: open.cooked.shortcode,
          cookedOn: daysAgo(6),
          remainingGrams: 750,
          remainingServings: 3,
          totalYieldGrams: 1000,
        },
      },
    ]);

    await getDb(ctx.db)
      .update(mealRecipe)
      .set({ closedAt: new Date() })
      .where(eq(mealRecipe.id, open.batch.id));
    expect((await read()).recipeSuggestions[0]?.recentPreparation).toBeNull();
    const first = await cook(3, 150);
    const second = await cook(1, 400);
    expect(
      (await read()).recipeSuggestions[0]?.recentPreparations,
    ).toMatchObject([
      { mealRecipeId: second.batch.id, remainingGrams: 600 },
      { mealRecipeId: first.batch.id, remainingGrams: 850 },
    ]);
  });

  it("keeps serving and weight bounds for suggested recipes and leftovers", async () => {
    const world = await setup();
    const dish = await insertFieldsFixture(ctx.db, "recipe", {
      name: "Synthetic ranged stew",
      yield: {
        value: 800,
        upperValue: 1000,
        unit: "g",
        servings: { min: 4, max: 6 },
      },
      totals: batchKcal(1200),
      totalsComputedAt: new Date(),
    });
    const facts = await recipeSearch.facts(ctx.db, [
      { entityKind: "recipe", entityId: dish.id },
    ]);
    expect(facts.get(dish.id)).toEqual([
      "800–1000 g batch",
      "200–300 kcal/serving",
    ]);
    const cooked = await insertFieldsFixture(ctx.db, "meal", {
      date: daysAgo(1),
      mealType: "dinner",
    });
    const batch = await insertAndReturn(ctx.db, mealRecipe, {
      mealId: cooked.id,
      recipeId: dish.id,
    });
    await insertAndReturn(ctx.db, mealRecipePortion, {
      mealRecipeId: batch.id,
      mealId: cooked.id,
      ledgerPartyId: world.first.id,
      ...amountToColumns({ value: 1, unit: "serving" }),
      intakeIntent: "logged",
    });
    const read = () =>
      diarySuggestions(context(), {
        ledgerPartyId: world.first.code,
        mealType: "dinner",
        date: today,
        limit: 5,
      });
    expect((await read()).recipeSuggestions[0]).toMatchObject({
      servings: 4,
      servingsUpper: 6,
      yieldGrams: 800,
      yieldGramsUpper: 1000,
      kcalPerServing: 200,
      kcalPerServingUpper: 300,
      recentPreparation: { remainingServings: 3, remainingServingsUpper: 5 },
    });

    await getDb(ctx.db)
      .update(recipe)
      .set({ totalsComputedAt: null })
      .where(eq(recipe.id, dish.id));
    const [stale] = (await read()).recipeSuggestions;
    expect(stale).toMatchObject({
      servings: 4,
      servingsUpper: 6,
      kcalPerServing: null,
      recentPreparation: { remainingServings: 3, remainingServingsUpper: 5 },
    });
    expect(stale?.kcalPerServingUpper).toBeUndefined();
  });

  /** One recipe using grain outright, one offering it, one using the first. */
  async function usages(world: Setup) {
    const make = async (name: string) => {
      const row = await insertFieldsFixture(ctx.db, "recipe", { name });
      const section = await insertAndReturn(ctx.db, recipeSection, {
        recipeId: row.id,
        name: "Base",
        sortOrder: 0,
      });
      return { row, section };
    };
    const line = (
      section: Awaited<ReturnType<typeof make>>["section"],
      target: Partial<typeof recipeSectionIngredient.$inferInsert>,
    ) =>
      insertAndReturn(ctx.db, recipeSectionIngredient, {
        recipeSectionId: section.id,
        sortOrder: 0,
        amounts: [{ value: 120, unit: "g" }],
        ...target,
      });
    const other = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "Other grain",
    });
    const direct = await make("Alpha bowl");
    await line(direct.section, { ingredientId: world.grain.id });
    const optional = await make("Beta bowl");
    const swapped = await line(optional.section, { ingredientId: other.id });
    await insertAndReturn(ctx.db, recipeSectionIngredientOption, {
      recipeSectionIngredientId: swapped.id,
      sortOrder: 0,
      ingredientId: world.grain.id,
      amounts: [{ value: 90, unit: "g" }],
    });
    const parent = await make("Gamma platter");
    await line(parent.section, { subRecipeId: direct.row.id });
    const gone = await make("Deleted bowl");
    await line(gone.section, { ingredientId: world.grain.id });
    await getDb(ctx.db)
      .update(recipe)
      .set({ deletedAt: new Date() })
      .where(eq(recipe.id, gone.row.id));
    return { direct: direct.row, optional: optional.row, parent: parent.row };
  }

  it("lists the live recipes that use a food", async () => {
    const world = await setup();
    const { direct, optional, parent } = await usages(world);
    const usedIn = async (
      subject: Parameters<typeof diaryFoodHistory>[1]["subject"],
    ) => {
      const history = await diaryFoodHistory(context(), {
        subject,
        days: 90,
        entriesPerPerson: 5,
      });
      diaryFoodHistoryOut.parse(history);
      expect(history.usedInRecipeCount).toBe(history.usedInRecipes.length);
      return history.usedInRecipes;
    };
    const grainUsage = [
      {
        recipeId: direct.shortcode,
        name: "Alpha bowl",
        sectionName: "Base",
        role: "primary",
        quantityText: "120 g",
      },
      {
        recipeId: optional.shortcode,
        name: "Beta bowl",
        sectionName: "Base",
        role: "option",
        quantityText: "90 g",
      },
    ];
    expect(
      await usedIn({ kind: "ingredient", ingredientId: world.grainCode }),
    ).toEqual(grainUsage);
    expect(
      await usedIn({ kind: "product", productId: world.packCode }),
    ).toEqual(grainUsage);
    expect(
      await usedIn({
        kind: "recipe",
        recipeId: parseShortcodeFor("recipe", direct.shortcode),
      }),
    ).toMatchObject([{ recipeId: parent.shortcode, role: "primary" }]);
  });

  it("reports what a nutrition edit touches, within the caller's access", async () => {
    const world = await setup();
    await usages(world);
    await eat(world, "first", 9, 50);
    await eat(world, "first", 3, 50);
    await eat(world, "second", 5, 50);
    await eat(world, "second", 1, 50, { intakeIntent: "skipped" });
    const subject = { kind: "product", productId: world.packCode } as const;

    const impact = await diaryFoodEditImpact(context(), {
      subject,
      proposedKcalPer100g: 260,
    });
    expect(impact).toMatchObject({
      subject,
      totalDirectServings: 3,
      dateSpan: { firstDate: daysAgo(9), lastDate: daysAgo(3) },
      usedInRecipes: [
        { name: "Alpha bowl", role: "primary" },
        { name: "Beta bowl", role: "option" },
      ],
      estimatedKcalDelta: {
        currentKcalPerUnit: 200,
        proposedKcalPerUnit: 260,
        deltaKcalPerUnit: 60,
        unitLabel: "100 g",
      },
      coachingTargetsPreserved: true,
    });
    expect(
      Object.fromEntries(
        impact.affectedMembers.map((row) => [row.eater.id, row.servings]),
      ),
    ).toEqual({ [world.first.code]: 2, [world.second.code]: 1 });

    expect(
      (
        await diaryFoodEditImpact(context(), {
          subject,
          proposedKcalPerServing: 90,
        })
      ).estimatedKcalDelta,
    ).toMatchObject({ currentKcalPerUnit: 100, deltaKcalPerUnit: -10 });
    expect(
      (
        await diaryFoodEditImpact(context(), {
          subject,
          proposedKcalPerServing: 90,
          proposedKcalPerServingUpper: 120,
        })
      ).estimatedKcalDelta,
    ).toMatchObject({
      currentKcalPerUnit: 100,
      proposedKcalPerUnit: 90,
      proposedKcalPerUnitUpper: 120,
      deltaKcalPerUnit: -10,
      deltaKcalPerUnitUpper: 20,
    });
    expect(
      (await diaryFoodEditImpact(context(), { subject })).estimatedKcalDelta,
    ).toBeNull();

    // Member MCP sessions have full household diary visibility.
    const memberMcp = await diaryFoodEditImpact(
      context(buildActorContext(ctx.actor.userId, "mcp")),
      { subject },
    );
    expect(memberMcp.totalDirectServings).toBe(3);
    expect(
      Object.fromEntries(
        memberMcp.affectedMembers.map((row) => [row.eater.id, row.servings]),
      ),
    ).toEqual({ [world.first.code]: 2, [world.second.code]: 1 });

    // A delegated Pi run without health access learns the reach, not whose diary it is.
    const agent = await diaryFoodEditImpact(
      context(
        buildActorContext(ctx.actor.userId, "mcp", { agentId: "pi:test" }),
      ),
      { subject },
    );
    expect(agent).toMatchObject({
      totalDirectServings: 3,
      affectedMembers: [],
    });

    await expect(
      diaryFoodEditImpact(
        context(
          buildActorContext("stranger" as typeof ctx.actor.userId, "web"),
        ),
        { subject },
      ),
    ).rejects.toThrow(/household member/);
  });

  it("tells same-named search hits apart by source and calories", async () => {
    const world = await setup();
    const bare = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "Synthetic grain, plain",
    });
    const ingredientFacts = await loadIngredientFacts(ctx.db, [
      { entityKind: "ingredient", entityId: world.grain.id },
      { entityKind: "ingredient", entityId: bare.id },
    ]);
    expect(ingredientFacts.get(world.grain.id)).toEqual([
      "200 kcal/100 g",
      "package label",
    ]);
    expect(ingredientFacts.get(bare.id)).toEqual(["No nutrition"]);

    const productFacts = await productSearch.facts(ctx.db, [
      { entityKind: "product", entityId: world.pack.id },
    ]);
    expect(productFacts.get(world.pack.id)?.at(-1)).toBe(
      "1 serving = 50 g · 100 kcal/serving · 200 kcal/100 g · package label",
    );

    const base = await insertFieldsFixture(ctx.db, "recipe", {
      name: "Base stew",
    });
    const variation = await insertFieldsFixture(ctx.db, "recipe", {
      name: "Seasonal stew",
      forkedFromRecipeId: base.id,
    });
    const dish = await insertFieldsFixture(ctx.db, "recipe", {
      forkedFromRecipeId: variation.id,
      name: "Synthetic stew",
      servings: 4,
      yield: { value: 1000, unit: "g" },
      totals: batchKcal(1200),
      totalsComputedAt: new Date(),
    });
    const recipeFacts = await recipeSearch.facts(ctx.db, [
      { entityKind: "recipe", entityId: dish.id },
    ]);
    expect(recipeFacts.get(dish.id)?.join(" · ")).toMatch(/300 kcal\/serving/);

    // A derived food that conserves its source's calories says where it came from.
    const derived = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "Soaked grain",
    });
    await getDb(ctx.db)
      .update(ingredient)
      .set({
        derivedFromIngredientId: world.grain.id,
        yieldFactor: 2,
        nutritionMode: "conserved",
      })
      .where(eq(ingredient.id, derived.id));
    expect(
      (
        await loadIngredientFacts(ctx.db, [
          { entityKind: "ingredient", entityId: derived.id },
        ])
      ).get(derived.id),
    ).toEqual(["made from Synthetic grain", "100 kcal/100 g", "package label"]);
  });
});
