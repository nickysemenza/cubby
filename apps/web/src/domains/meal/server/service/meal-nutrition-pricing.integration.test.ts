import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { saveMealFood } from "~/domains/meal/server/repo/food";
import { getMealNutrition } from "~/domains/meal/server/service/meal-nutrition.service";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { recipe } from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { drainFixtureDerivedWrites } from "~/server/testing/derived-refresh";
import {
  createIngredientFixture,
  createProductFixture,
  createRecipeFixture,
  ingredientRef,
  makeExpenseInput,
  makeProductInput,
  makeRecipeInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

const noopUsdaClient = {
  findFoodsBatch: async (lookups: readonly unknown[]) =>
    lookups.map(() => null),
};

describe("diary product costing from average prices", () => {
  const ctx = withTestDb();

  const kernel = (command: unknown) =>
    executeEntity(
      entityKernelContextSchema.parse(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      ),
      entityCommandSchema.parse(command),
    );

  const createSavedPrice = async (
    productCode: string,
    {
      price,
      amount,
      seenOn = "2026-04-02",
    }: {
      price: number;
      amount: { value: number; unit: string };
      seenOn?: string;
    },
  ) =>
    z.object({ item: z.object({ id: z.string() }) }).parse(
      await kernel({
        action: "create",
        entity: "price",
        data: {
          productId: productCode,
          vendorId: null,
          seenOn,
          price,
          amount,
          estimated: false,
          sourceUrl: null,
        },
      }),
    ).item.id;

  const createPurchaseExpense = async (
    productCode: string,
    {
      name,
      cost,
      quantity = 1,
      unit,
      date = "2026-04-01",
    }: {
      name: string;
      cost: number;
      quantity?: number;
      unit?: "g" | "kg" | "lb" | "oz";
      date?: string;
    },
  ) =>
    z.object({ item: z.object({ id: z.string() }) }).parse(
      await kernel({
        action: "create",
        entity: "expense",
        data: makeExpenseInput({
          name,
          productId: productCode as never,
          date,
          cost,
          productQuantity: quantity,
          ...(unit ? { productQuantityUnit: unit } : {}),
        }),
      }),
    ).item.id;

  it("averages paid and saved prices ($4 + $6 -> $5), prices per-lb Products, and matches loose Product across diary, ingredient, and recipe", async () => {
    const eater = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Diary Member",
      kind: "member",
    });
    const eaterCode = parseShortcodeFor("ledgerParty", eater.shortcode);
    const mealRow = await insertFieldsFixture(ctx.db, "meal", {
      date: "2026-04-05",
      mealType: "lunch",
    });
    const mealCode = parseShortcodeFor("meal", mealRow.shortcode);

    // 1. Loose product: $4 paid + $6 saved -> $5 average, priced per each, logged as "1 whole".
    const onionIngredient = await createIngredientFixture(
      ctx.db,
      { name: "Synthetic yellow onion" },
      ctx.actor,
    );
    const looseOnion = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic Yellow Onion, 1 Each",
        packageForm: null,
        ingredientId: onionIngredient.id,
      }),
      ctx.actor,
    );
    await createPurchaseExpense(looseOnion.id, {
      name: "Synthetic onion receipt",
      cost: 4,
      quantity: 1,
    });
    await createSavedPrice(looseOnion.id, {
      price: 6,
      amount: { value: 1, unit: "each" },
    });

    // 2. Product priced only per lb ($8/lb), logged directly as 8 oz -> $4.
    const bulkSquash = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic bulk squash",
      }),
      ctx.actor,
    );
    await createSavedPrice(bulkSquash.id, {
      price: 8,
      amount: { value: 1, unit: "lb" },
    });

    // 3. Recipe using 1 whole synthetic yellow onion.
    const onionRecipe = await createRecipeFixture(
      ctx.db,
      makeRecipeInput({
        name: "Synthetic onion roast",
        sections: [
          {
            name: "Main",
            ingredients: [
              ingredientRef(onionIngredient.id, {
                amounts: [{ value: 1, unit: "whole" }],
              }),
            ],
          },
        ],
      }),
      ctx.actor,
    );

    await drainFixtureDerivedWrites(ctx.db);

    await saveMealFood(
      ctx.db,
      {
        mealId: mealCode,
        ledgerPartyId: eaterCode,
        sourceKind: "product",
        productId: looseOnion.id,
        amount: { value: 1, unit: "whole" },
      },
      ctx.actor,
    );
    await saveMealFood(
      ctx.db,
      {
        mealId: mealCode,
        ledgerPartyId: eaterCode,
        sourceKind: "ingredient",
        ingredientId: onionIngredient.id,
        amount: { value: 1, unit: "whole" },
      },
      ctx.actor,
    );
    await saveMealFood(
      ctx.db,
      {
        mealId: mealCode,
        ledgerPartyId: eaterCode,
        sourceKind: "product",
        productId: bulkSquash.id,
        amount: { value: 8, unit: "oz" },
      },
      ctx.actor,
    );

    const nutrition = await getMealNutrition(
      ctx.db,
      { mealId: mealCode },
      noopUsdaClient,
    );
    const foods = nutrition.people[0]?.foods ?? [];
    const directOnion = foods.find(
      (food) =>
        food.sourceKind === "product" && food.productId === looseOnion.id,
    );
    const ingredientOnion = foods.find(
      (food) =>
        food.sourceKind === "ingredient" &&
        food.ingredientId === onionIngredient.id,
    );
    const directSquash = foods.find(
      (food) =>
        food.sourceKind === "product" && food.productId === bulkSquash.id,
    );
    const [storedRecipe] = await getDb(ctx.db)
      .select({ totals: recipe.totals })
      .from(recipe)
      .where(eq(recipe.id, onionRecipe.entityId));

    // $4 paid + $6 saved gives $5, and loose onion matches across direct product, ingredient, and recipe.
    expect(directOnion?.totals.cost).toMatchObject({
      status: "complete",
      lower: 5,
    });
    expect(ingredientOnion?.totals.cost).toMatchObject({
      status: "complete",
      lower: 5,
    });
    expect(storedRecipe?.totals?.cost).toMatchObject({
      status: "complete",
      lower: 5,
    });

    // Per-lb-only product gets a cost when logged directly.
    expect(directSquash?.totals.cost).toMatchObject({
      status: "complete",
      lower: 4,
    });

    // Another snapshot of the same prices is behind: the diary must not read it.
    await getDb(ctx.db).execute(sql`
      UPDATE "ProductReadSnapshot"
      SET "readFacts" = jsonb_set("readFacts", '{pricing,averagePrices}',
        '[{"unit":"each","price":3,"count":1,"estimated":false}]'::jsonb)
      WHERE "entityId" = (SELECT id FROM "Product" WHERE shortcode = ${looseOnion.id})`);
    const behind = await getMealNutrition(
      ctx.db,
      { mealId: mealCode },
      noopUsdaClient,
    );
    expect(
      behind.people[0]?.foods.find(
        (food) =>
          food.sourceKind === "product" && food.productId === looseOnion.id,
      )?.totals.cost,
    ).toMatchObject({ status: "complete", lower: 5 });
  });
});
