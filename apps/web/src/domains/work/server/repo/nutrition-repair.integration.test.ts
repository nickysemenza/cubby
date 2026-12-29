import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { foodSummary } from "@cubby/schemas/usda-food";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { addRecipeToMeal } from "~/domains/meal/server/repo/crud";
import { markNeedsYouAnswered } from "~/domains/needs-you/server/repo/needs-you";
import { readNeedsYouQuestions } from "~/domains/needs-you/server/repo/read-needs-you";
import { loadStoredNutritionProducts } from "~/domains/product/server/repo/nutrition-facts";
import { stageCapturedLabel } from "~/domains/retailer-capture/server/repo/captured-label";
import { shiftPlainDate } from "~/lib/household-date";
import { createIntakeClock } from "~/lib/meal-intake";
import { makeProduct } from "~/lib/recipe-costing.fixtures";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { insertAndReturn } from "~/server/db/helpers/crud";
import {
  mealFoodEntry,
  mealRecipePortion,
  recipeSection,
  recipeSectionIngredient,
} from "~/server/db/schema";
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
import {
  discoverNutritionRepairs,
  previewNutritionCatalogPage,
} from "./nutrition-repair-discovery";
import { discoverFoods } from "./nutrition-usda";

describe("nutrition repair review", () => {
  const usda = {
    findFoodsBatch: async () => [],
    listFoods: async () => ({ data: [], count: 0 }),
  };
  const ctx = withTestDb();
  it("previews inactive products with a resumable catalog cursor without opening Work", async () => {
    const ing = await createIngredientFixture(
      ctx.db,
      { name: "Example grain" },
      ctx.actor,
    );
    for (const name of [
      "Example grain pouch 400 g",
      "Example grain box 300 g",
    ]) {
      const item = await createProductFixture(
        ctx.db,
        makeProductInput({
          name: name.split(" ").slice(0, 3).join(" "),
          ingredientId: ing.id,
        }),
        ctx.actor,
      );
      // Mimic an older record whose title predates automatic package mappings.
      await renameFixtureRaw(ctx.db, "product", item.entityId, name);
    }
    const catalog = {
      ...usda,
      suggestForProduct: async () => ({ candidates: [] }),
    };
    const first = await previewNutritionCatalogPage(ctx.db, catalog, {
      batchSize: 1,
    });
    expect(first.considered).toBe(1);
    expect(first.ingredients[0]?.products[0]).toMatchObject({
      use: "inactive",
      change: { packageAmount: { unit: "g" } },
    });
    expect(first.nextBatch).not.toBeNull();
    const second = await previewNutritionCatalogPage(ctx.db, catalog, {
      batchSize: 1,
      after: first.nextBatch!,
    });
    expect(second.considered).toBe(1);
    expect(second.ingredients[0]?.products[0]?.id).not.toBe(
      first.ingredients[0]?.products[0]?.id,
    );
    expect(second.nextBatch).toBeNull();
    const questions = await readNeedsYouQuestions(ctx.db, {
      clusterKey: "nutrition-repair:" + ing.id,
    });
    expect(questions).toMatchObject({ items: [] });
  });

  it("uses only the member's own booked purchases to establish recurrence", async () => {
    const buyer = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Example buyer",
      kind: "member",
    });
    const viewer = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Example viewer",
      kind: "member",
    });
    const bank = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Example checking",
      identity: { kind: "bank_account", accountType: "checking" },
      ledgerPartyId: buyer.id,
    });
    const ing = await createIngredientFixture(
      ctx.db,
      { name: "Example grain" },
      ctx.actor,
    );
    const item = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Example cereal", ingredientId: ing.id }),
      ctx.actor,
    );
    const read = async (party: string) =>
      (
        await previewNutritionCatalogPage(
          ctx.db,
          { ...usda, suggestForProduct: async () => ({ candidates: [] }) },
          { party },
        )
      ).ingredients[0]?.products[0]?.use;
    const ranks = [];
    for (const days of [80, 24]) {
      const day = shiftPlainDate(createIntakeClock().today, -days);
      const charge = await seedBankTransaction(ctx.db, {
        accountId: bank.id,
        kind: "purchase",
        status: "posted",
        amount: moneyToMinor(4),
        postedDate: day,
        transactionDate: day,
        merchant: "Example market",
      });
      await insertFieldsFixture(ctx.db, "expense", {
        name: "Example cereal",
        cost: moneyToMinor(4),
        date: day,
        bookingTransactionCode: charge.shortcode,
        productQuantity: 1,
        productId: item.entityId,
        lineKind: "principal",
        costType: "materials",
        future: false,
      });
      ranks.push(await read(buyer.id));
    }
    expect(await read(viewer.id)).toBe("inactive");
    expect(ranks).toEqual(["inactive", "repeat purchases"]);
  });
  it("ranks distinct logged days after recent meals without inferring use from a sibling package", async () => {
    const ing = await createIngredientFixture(
      ctx.db,
      { name: "Example grain" },
      ctx.actor,
    );
    const make = (name: string) =>
      createProductFixture(
        ctx.db,
        makeProductInput({ name, ingredientId: ing.id }),
        ctx.actor,
      );
    const recent = await make("Current flakes"),
      recurring = await make("Seasonal flakes"),
      once = await make("Sample flakes");
    const eater = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Example",
      kind: "member",
    });
    const log = async (
      item: typeof recent,
      days: number,
      intakeIntent: "logged" | "skipped" = "logged",
    ) => {
      const meal = await insertFieldsFixture(ctx.db, "meal", {
        date: shiftPlainDate(createIntakeClock().today, -days),
      });
      await insertAndReturn(ctx.db, mealFoodEntry, {
        mealId: meal.id,
        ledgerPartyId: eater.id,
        productId: item.entityId,
        sourceKind: "product",
        amountValue: 20,
        amountUnit: "g",
        intakeIntent,
      });
    };
    await log(once, 100);
    await log(once, 100);
    await log(once, 120, "skipped");
    await log(once, 366);
    await log(recurring, 110);
    await log(recurring, 240);
    await log(recent, 2);
    const catalog = {
      ...usda,
      suggestForProduct: async () => ({ candidates: [] }),
    };
    let page = await previewNutritionCatalogPage(ctx.db, catalog, {
      batchSize: 1,
    });
    for (const [item, use] of [
      [recent, "recent meals"],
      [recurring, "recurring meals"],
      [once, "inactive"],
    ] as const) {
      expect(page.ingredients[0]?.products[0]).toMatchObject({
        id: item.id,
        use,
      });
      if (page.nextBatch)
        page = await previewNutritionCatalogPage(ctx.db, catalog, {
          batchSize: 1,
          after: page.nextBatch,
        });
    }
    expect(page.nextBatch).toBeNull();
  });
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
    expect((await discoverNutritionRepairs(ctx.db, usda)).staged).toBe(0);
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
    expect((await discoverNutritionRepairs(ctx.db, usda)).staged).toBe(1);
    expect((await discoverNutritionRepairs(ctx.db, usda)).staged).toBe(0);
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
  it("keeps one ingredient review when a second batch exceeds twenty packages", async () => {
    const ing = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "Dry pasta",
    });
    const products = [];
    for (let i = 0; i < 21; i++) {
      const row = await insertFieldsFixture(ctx.db, "product", {
        name: "Pasta " + i,
        ingredientId: ing.id,
      });
      products.push({
        id: parseShortcodeFor("product", row.shortcode),
        source: "Printed package size",
        packageAmount: { value: 500, unit: "g" as const },
      });
    }
    const ingredientId = parseShortcodeFor("ingredient", ing.shortcode);
    for (const batch of [products.slice(0, 20), products.slice(20)]) {
      expect(
        (await stageNutritionRepair(ctx.db, { ingredientId, products: batch }))
          .staged,
      ).toBe(true);
    }
    const { items } = await readNeedsYouQuestions(ctx.db, {
      clusterKey: "nutrition-repair:" + ingredientId,
    });
    expect(items).toHaveLength(1);
    const preview = await previewNutritionRepair(ctx.db, {
      questionId: items[0]!.id,
    });
    expect(preview.products).toHaveLength(21);
    expect(preview.coverage.after.total).toBe(21);
  });
  it("discovers the next package after the first twenty were dismissed", async () => {
    const ing = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "Dry pasta",
    });
    const products = [];
    for (let index = 0; index < 21; index++) {
      const item = await insertFieldsFixture(ctx.db, "product", {
        name: "Pasta bag 500 g",
        ingredientId: ing.id,
      });
      products.push({
        id: parseShortcodeFor("product", item.shortcode),
        source: "Printed package size",
        packageAmount: { value: 500, unit: "g" as const },
      });
    }
    products.sort((left, right) => left.id.localeCompare(right.id));
    const ingredientId = parseShortcodeFor("ingredient", ing.shortcode);
    const clusterKey = "nutrition-repair:" + ingredientId;
    await stageNutritionRepair(ctx.db, {
      ingredientId,
      products: products.slice(0, 20),
    });
    const prior = await readNeedsYouQuestions(ctx.db, { clusterKey });
    await markNeedsYouAnswered(ctx.db, {
      id: prior.items[0]!.id,
      actionId: "dismiss",
      userId: ctx.actor.userId,
    });
    const meal = await insertFieldsFixture(ctx.db, "meal", {
      date: shiftPlainDate(createIntakeClock().today, -2),
    });
    const eater = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Example",
      kind: "member",
    });
    await insertAndReturn(ctx.db, mealFoodEntry, {
      mealId: meal.id,
      ledgerPartyId: eater.id,
      ingredientId: ing.id,
      sourceKind: "ingredient",
      amountValue: 50,
      amountUnit: "g",
    });
    expect(await discoverNutritionRepairs(ctx.db, usda)).toEqual({
      considered: 21,
      staged: 1,
    });
    const open = await readNeedsYouQuestions(ctx.db, { clusterKey });
    const preview = await previewNutritionRepair(ctx.db, {
      questionId: open.items[0]!.id,
    });
    expect(preview.products.map(({ id }) => id)).toEqual([products[20]!.id]);
    expect((await discoverNutritionRepairs(ctx.db, usda)).staged).toBe(0);
  });
  it("keeps a bag separate from a sibling with known nutrition", async () => {
    const ing = await createIngredientFixture(
      ctx.db,
      { name: "Grains" },
      ctx.actor,
    );
    const bag = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Grains bag", ingredientId: ing.id }),
      ctx.actor,
    );
    const volume = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Loose grains jar",
        ingredientId: ing.id,
        unitMappings: [
          {
            a: { value: 1, unit: "each" },
            b: { value: 500, unit: "ml" },
            source: "Container volume",
          },
        ],
        labelNutrition: {
          servingGrams: 30,
          nutrients: { kcal: 120 },
          source: null,
        },
      }),
      ctx.actor,
    );
    await renameFixtureRaw(
      ctx.db,
      "product",
      volume.entityId,
      "Loose grains jar 350 g",
    );
    const catalog = await previewNutritionCatalogPage(ctx.db, {
      ...usda,
      suggestForProduct: async () => ({ candidates: [] }),
    });
    const entry = catalog.ingredients[0]?.products.find(
      ({ id }) => id === volume.id,
    );
    expect(entry?.gaps).toContain("Missing package weight conversion");
    expect(entry?.change).toBeUndefined();
    await stageNutritionRepair(ctx.db, {
      ingredientId: ing.id,
      products: [
        {
          id: bag.id,
          source: "Net weight",
          packageAmount: { value: 500, unit: "g" },
        },
      ],
    });
    const list = await readNeedsYouQuestions(ctx.db, {
      clusterKey: "nutrition-repair:" + ing.id,
    });
    const preview = await previewNutritionRepair(ctx.db, {
      questionId: list.items[0]!.id,
    });
    expect(preview.coverage.before).toEqual({
      weights: 0,
      calories: 1,
      servings: 1,
      total: 2,
    });
    expect(preview.coverage.after).toEqual({
      weights: 1,
      calories: 1,
      servings: 1,
      total: 2,
    });
    expect(
      preview.comparisons.find((c) => c.basis === "1 package"),
    ).toMatchObject({
      productId: bag.id,
      after: expect.stringContaining("500 g · Unknown kcal"),
    });
  });
  it("checks generic form, refreshes USDA evidence and only saves a reviewed FDC link", async () => {
    const ing = await createIngredientFixture(
      ctx.db,
      { name: "Blackberries" },
      ctx.actor,
    );
    const fruit = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Organic Blackberries", ingredientId: ing.id }),
      ctx.actor,
    );
    const food = foodSummary.parse({
      ...makeProduct("Berries", { nutrientsPer100: { "208": 43 } }).food,
      fdc_id: 123456,
      portionInfoRaw: [
        { amount: 1, modifier: "cup", gram_weight: 140 },
        { amount: 1, modifier: "NLEA serving", gram_weight: 120 },
      ],
      foodInfo: {
        description: "Blackberries, raw",
        data_type: "sr_legacy_food",
      },
    });
    const lookup = {
      findFoodsBatch: async () => [food],
      listFoods: async () => ({ data: [food], count: 1 }),
    };
    const row = {
      name: "Organic Blackberries",
      ingredientName: "Blackberries",
      rowId: fruit.entityId,
      hasLabelNutrition: false,
      fdc: null,
    };
    expect(
      (
        await discoverFoods(
          ctx.db,
          [{ ...row, name: "Frozen Blackberries" }],
          lookup,
        )
      ).size,
    ).toBe(0);
    const match = (await discoverFoods(ctx.db, [row], lookup)).get(row.rowId)!;
    expect(match.fdcId).toBe(food.fdc_id);
    expect(match.source).toContain("1 serving = 120 g · USDA reference (NLEA)");
    expect(match.servingGrams).toBeUndefined();
    await stageNutritionRepair(
      ctx.db,
      {
        ingredientId: ing.id,
        products: [{ id: fruit.id, fdcId: match.fdcId, source: match.source }],
      },
      lookup,
    );
    const list = await readNeedsYouQuestions(ctx.db, {
      clusterKey: "nutrition-repair:" + ing.id,
    });
    const questionId = list.items[0]!.id;
    const preview = await previewNutritionRepair(
      ctx.db,
      { questionId },
      lookup,
    );
    expect(preview.products[0]?.fdcDescription).toBe("Blackberries, raw");
    expect(preview.products[0]?.genericReference).toBe("Blackberries, raw");
    expect(preview.comparisons[0]?.after).toContain("43 kcal");
    expect(
      preview.comparisons.find((row) => row.basis === "1 serving")?.after,
    ).toContain("120 g · 51.6 kcal");
    await expect(
      approveNutritionRepair(
        ctx.db,
        ctx.actor,
        { questionId, revision: preview.revision },
        usda,
      ),
    ).rejects.toThrow(/changed/);
    expect(
      await approveNutritionRepair(
        ctx.db,
        ctx.actor,
        { questionId, revision: preview.revision },
        lookup,
      ),
    ).toEqual({ applied: 1 });
    const another = (name: string, fdc_id?: number) =>
      createProductFixture(
        ctx.db,
        makeProductInput({ name, ingredientId: ing.id, fdc_id }),
        ctx.actor,
      );
    expect((await another("Fresh Blackberries 12 oz")).fdc_id).toBe(
      food.fdc_id,
    );
    expect((await another("Frozen Blackberries")).fdc_id).toBeNull();
    expect((await another("Blackberries 6 oz", 654321)).fdc_id).toBe(654321);
  });
  it("keeps exact listing reviews for sibling packages together without replacing an open variant", async () => {
    const ing = await createIngredientFixture(
      ctx.db,
      { name: "Example cereal" },
      ctx.actor,
    );
    const item = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Example flakes",
        ingredientId: ing.id,
        barcode: "012345678905",
      }),
      ctx.actor,
    );
    const listing = {
      "@type": "Product",
      name: "Example flakes",
      gtin12: "012345678905",
      weight: "350 g",
      ingredients: "Oats, salt",
      nutrition: { servingSize: "35 g", calories: "120 kcal" },
    };
    const other = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Example other flakes",
        ingredientId: ing.id,
        barcode: "036000291452",
      }),
      ctx.actor,
    );
    expect(await stageCapturedLabel(ctx.db, item.id, [listing])).toBe(true);
    expect(
      await stageCapturedLabel(ctx.db, item.id, [
        {
          ...listing,
          nutrition: { servingSize: "35 g", calories: "150 kcal" },
        },
      ]),
    ).toBe(false);
    expect(
      await stageCapturedLabel(ctx.db, other.id, [
        { ...listing, name: "Example other flakes", gtin12: "036000291452" },
      ]),
    ).toBe(true);
    const list = await readNeedsYouQuestions(ctx.db, {
      clusterKey: "nutrition-repair:" + ing.id,
    });
    expect(list.items).toHaveLength(1);
    const preview = await previewNutritionRepair(ctx.db, {
      questionId: list.items[0]!.id,
    });
    expect(preview.products).toHaveLength(2);
    for (const p of preview.products)
      expect(p).toMatchObject({
        deliberateSelection: true,
        change: { label: { nutrients: { kcal: 120 } } },
      });
  });
  it("stages a single captured label for deliberate review only on the exact barcode", async () => {
    const ing = await createIngredientFixture(
      ctx.db,
      { name: "Example cereal" },
      ctx.actor,
    );
    const item = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Example flakes",
        ingredientId: ing.id,
        barcode: "012345678905",
      }),
      ctx.actor,
    );
    const listing = {
      "@type": "Product",
      name: "Example flakes",
      gtin12: "012345678905",
      weight: "350 g",
      ingredients: "Oats, salt",
      nutrition: { servingSize: "35 g", calories: "120 kcal" },
    };
    expect(
      await stageCapturedLabel(ctx.db, item.id, [
        { ...listing, gtin12: "036000291452" },
      ]),
    ).toBe(false);
    expect(await stageCapturedLabel(ctx.db, item.id, [listing])).toBe(true);
    expect(await stageCapturedLabel(ctx.db, item.id, [listing])).toBe(false);
    expect(
      await stageNutritionRepair(ctx.db, {
        ingredientId: ing.id,
        products: [
          {
            id: item.id,
            source: "Printed net weight",
            packageAmount: { value: 350, unit: "g" },
          },
        ],
      }),
    ).toEqual({ staged: true });
    const list = await readNeedsYouQuestions(ctx.db, {
      clusterKey: "nutrition-repair:" + ing.id,
    });
    expect(list.items).toHaveLength(1);
    const questionId = list.items[0]!.id;
    const preview = await previewNutritionRepair(ctx.db, { questionId });
    expect(preview.products[0]).toMatchObject({
      deliberateSelection: true,
      change: {
        source: expect.stringContaining("Oats, salt"),
        label: { servingGrams: 35, nutrients: { kcal: 120 } },
        packageAmount: { value: 350, unit: "g" },
      },
    });
    await expect(
      approveNutritionRepair(ctx.db, ctx.actor, {
        questionId,
        revision: preview.revision,
      }),
    ).rejects.toThrow(/changed/);
    const selected = [item.id];
    const checked = await previewNutritionRepair(ctx.db, {
      questionId,
      selected,
    });
    await approveNutritionRepair(ctx.db, ctx.actor, {
      questionId,
      selected,
      revision: checked.revision,
    });
    expect(await stageCapturedLabel(ctx.db, item.id, [listing])).toBe(false);
  });
  it("uses a matching barcode serving and refuses a different code", async () => {
    const ing = await createIngredientFixture(
      ctx.db,
      { name: "Cereal" },
      ctx.actor,
    );
    const item = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Morning flakes",
        ingredientId: ing.id,
        barcode: "012345678905",
      }),
      ctx.actor,
    );
    const food = foodSummary.parse({
      ...makeProduct("Flakes", { nutrientsPer100: { "208": 400 } }).food,
      fdc_id: 123456,
      brandedFoodInfo: {
        brand_owner: null,
        brand_name: "Morning",
        branded_food_category: null,
        ingredients: null,
        gtin_upc: "012345678905",
        serving: {
          serving_size: 30,
          serving_size_unit: "g",
          household_serving_fulltext: null,
        },
      },
    });
    const lookup = { ...usda, findFoodsBatch: async () => [food] };
    const row = {
      name: "Morning flakes",
      ingredientName: "Cereal",
      rowId: item.entityId,
      hasLabelNutrition: false,
      fdc: null,
    };
    const match = (await discoverFoods(ctx.db, [row], lookup)).get(row.rowId)!;
    expect(match.source).toContain("30 g");
    const proposal = {
      ingredientId: ing.id,
      products: [{ id: item.id, fdcId: match.fdcId, source: match.source }],
    };
    await stageNutritionRepair(ctx.db, proposal, lookup);
    const list = await readNeedsYouQuestions(ctx.db, {
      clusterKey: "nutrition-repair:" + ing.id,
    });
    const questionId = list.items[0]!.id;
    const preview = await previewNutritionRepair(
      ctx.db,
      { questionId },
      lookup,
    );
    expect(
      preview.comparisons.find((c) => c.basis === "1 serving")?.after,
    ).toContain("30 g · 120 kcal");
    food.brandedFoodInfo!.gtin_upc = "036000291452";
    await expect(
      previewNutritionRepair(ctx.db, { questionId }, lookup),
    ).rejects.toThrow(/changed/);
  });
  it("finds an explicit serving from a direct log today without turning it into a package", async () => {
    const ing = await createIngredientFixture(
      ctx.db,
      { name: "Oats" },
      ctx.actor,
    );
    const item = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Oats box · serving size 35 g",
        ingredientId: ing.id,
      }),
      ctx.actor,
    );
    const meal = await insertFieldsFixture(ctx.db, "meal", {
      date: createIntakeClock().today,
    });
    const eater = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Example",
      kind: "member",
    });
    await insertAndReturn(ctx.db, mealFoodEntry, {
      mealId: meal.id,
      ledgerPartyId: eater.id,
      productId: item.entityId,
      sourceKind: "product",
      amountValue: 20,
      amountUnit: "g",
      intakeIntent: "logged",
    });
    expect((await discoverNutritionRepairs(ctx.db, usda)).staged).toBe(1);
    const list = await readNeedsYouQuestions(ctx.db, {
      clusterKey: "nutrition-repair:" + ing.id,
    });
    const preview = await previewNutritionRepair(ctx.db, {
      questionId: list.items[0]!.id,
    });
    expect(preview.portions[0]?.mealId).toBe(meal.shortcode);
    expect(preview.products[0]?.change.servingGrams).toBe(35);
    expect(preview.products[0]?.change.packageAmount).toBeUndefined();
  });
  async function setup(single = false) {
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
    const first = single
      ? { ...request, products: request.products.slice(0, 1) }
      : request;
    expect(await stageNutritionRepair(ctx.db, first)).toEqual({
      staged: true,
    });
    expect(await stageNutritionRepair(ctx.db, first)).toEqual({
      staged: false,
    });
    const result = await readNeedsYouQuestions(ctx.db, {
      clusterKey: "nutrition-repair:" + ing.id,
    });
    const questionId = result.items[0]!.id;
    return { ing, questionId, products, request };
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
  it("keeps both packages when successive scans see only one at a time", async () => {
    const { ing, request } = await setup(true);
    const scan = (index: number) =>
      stageNutritionRepair(ctx.db, {
        ...request,
        products: request.products.slice(index, index + 1),
      });
    expect(await scan(1)).toEqual({ staged: true });
    expect(await scan(0)).toEqual({ staged: false });
    const result = await readNeedsYouQuestions(ctx.db, {
      clusterKey: "nutrition-repair:" + ing.id,
    });
    expect(result.items).toHaveLength(1);
    const preview = await previewNutritionRepair(ctx.db, {
      questionId: result.items[0]!.id,
    });
    expect(preview.products).toHaveLength(2);
  });
  it("keeps independently sourced pending fields and holds conflicting evidence", async () => {
    const ing = await createIngredientFixture(
      ctx.db,
      { name: "Grains" },
      ctx.actor,
    );
    const { id } = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Grains bag", ingredientId: ing.id }),
      ctx.actor,
    );
    const stage = (
      change: Omit<
        Parameters<typeof stageNutritionRepair>[1]["products"][number],
        "id"
      >,
    ) =>
      stageNutritionRepair(ctx.db, {
        ingredientId: ing.id,
        products: [{ id, ...change }],
      });
    const packageAmount = { value: 500, unit: "g" as const };
    const weightSource = "Printed net weight";
    const labelSource = "Measured nutrition panel";
    const label = { source: null, servingGrams: 30, nutrients: { kcal: 120 } };
    const current = async () => {
      const result = await readNeedsYouQuestions(ctx.db, {
        clusterKey: "nutrition-repair:" + ing.id,
      });
      expect(result.items).toHaveLength(1);
      return result.items[0]!.id;
    };
    expect((await stage({ source: weightSource, packageAmount })).staged).toBe(
      true,
    );
    const original = await current();
    expect((await stage({ source: labelSource, label })).staged).toBe(true);
    const questionId = await current();
    expect(questionId).not.toBe(original);
    const preview = await previewNutritionRepair(ctx.db, { questionId });
    expect(preview.products[0]?.change).toMatchObject({ packageAmount, label });
    expect(preview.products[0]?.change.source).toContain(weightSource);
    expect(preview.products[0]?.change.source).toContain(labelSource);
    expect(
      (
        await stage({
          source: "Different package claim",
          packageAmount: { ...packageAmount, value: 750 },
        })
      ).staged,
    ).toBe(false);
    expect(await current()).toBe(questionId);
    await approveNutritionRepair(ctx.db, ctx.actor, {
      questionId,
      revision: preview.revision,
    });
    const [saved] = await loadStoredNutritionProducts(ctx.db, {
      ingredientIds: [ing.entityId],
    });
    expect(saved?.unitMappings[0]).toMatchObject({ source: weightSource });
    expect(saved?.labelNutrition).toMatchObject({ source: labelSource });
  });
  it("keeps a dismissal for the same facts and asks again only for a changed package", async () => {
    const { ing, questionId, products, request } = await setup();
    await markNeedsYouAnswered(ctx.db, {
      id: questionId,
      actionId: "dismiss",
      userId: ctx.actor.userId,
    });
    expect(
      await stageNutritionRepair(ctx.db, {
        ...request,
        products: [...request.products]
          .reverse()
          .map((change) => ({ ...change, source: "Reworded evidence" })),
      }),
    ).toEqual({ staged: false });

    const correction = {
      ...request,
      products: request.products.map((change, index) =>
        index === 0
          ? { ...change, packageAmount: { value: 350, unit: "g" as const } }
          : change,
      ),
    };
    expect(await stageNutritionRepair(ctx.db, correction)).toEqual({
      staged: true,
    });
    expect(await stageNutritionRepair(ctx.db, correction)).toEqual({
      staged: false,
    });
    const { items } = await readNeedsYouQuestions(ctx.db, {
      clusterKey: "nutrition-repair:" + ing.id,
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).not.toBe(questionId);
    const preview = await previewNutritionRepair(ctx.db, {
      questionId: items[0]!.id,
    });
    expect(preview.products.map(({ id }) => id)).toEqual([products[0]!.id]);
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
