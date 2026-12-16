import {
  type DiaryLogRecipeInput,
  diaryLogRecipeInput,
} from "@cubby/schemas/diary";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, eq, isNull } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { insertAndReturn } from "~/server/db/helpers/crud";
import { meal, mealRecipe, mealRecipePortion } from "~/server/db/schema";

import { logDiaryRecipeTx } from "./move";

const SLOT = { date: "2024-03-05", mealType: "lunch" } as const;
const grams = (value: number) => ({ value, unit: "g" });

describe("logging a recipe in a diary slot", () => {
  const ctx = withTestDb();

  async function setup() {
    const [first, second] = await Promise.all(
      ["Synthetic eater", "Second eater"].map((name) =>
        insertFieldsFixture(ctx.db, "ledgerParty", { name, kind: "member" }),
      ),
    );
    const dish = await insertFieldsFixture(ctx.db, "recipe", {
      name: "Synthetic stew",
      servings: 3,
      yield: { value: 900, unit: "g" },
    });
    const cooked = await insertFieldsFixture(ctx.db, "meal", {
      date: "2024-03-04",
      mealType: "dinner",
    });
    const batch = await insertAndReturn(ctx.db, mealRecipe, {
      mealId: cooked.id,
      recipeId: dish.id,
      actualYieldGrams: 600,
    });
    return {
      first: parseShortcodeFor("ledgerParty", first!.shortcode),
      second: parseShortcodeFor("ledgerParty", second!.shortcode),
      recipeId: parseShortcodeFor("recipe", dish.shortcode),
      batch,
      cooked,
    };
  }

  const log = (input: DiaryLogRecipeInput) =>
    withTransaction(ctx.db, (tx) =>
      logDiaryRecipeTx(tx, diaryLogRecipeInput.parse(input), ctx.actor),
    );
  const livePortions = () =>
    getDb(ctx.db)
      .select()
      .from(mealRecipePortion)
      .where(isNull(mealRecipePortion.deletedAt));
  const slotMeals = () =>
    getDb(ctx.db)
      .select()
      .from(meal)
      .where(and(eq(meal.date, SLOT.date), eq(meal.mealType, SLOT.mealType)));
  const batches = () => getDb(ctx.db).select().from(mealRecipe);

  it("serves leftovers to two people and adds a second helping", async () => {
    const { first, second, batch } = await setup();
    const source = {
      ...SLOT,
      mode: "existingPreparation",
      mealRecipeId: batch.id,
    } as const;
    const saved = await log({
      ...source,
      portions: [
        { ledgerPartyId: first, amount: grams(150), intakeIntent: "logged" },
        { ledgerPartyId: second, amount: grams(90), intakeIntent: "logged" },
      ],
    });
    expect(saved).toMatchObject({
      mealRecipeId: batch.id,
      createdMeal: true,
      createdBatch: false,
      savedPortions: [
        { ledgerPartyId: first, amount: grams(150), accumulated: false },
        { ledgerPartyId: second, amount: grams(90), accumulated: false },
      ],
    });
    expect(await slotMeals()).toMatchObject([{ mealKind: "leftovers" }]);

    const again = await log({
      ...source,
      portions: [
        { ledgerPartyId: first, amount: grams(50), intakeIntent: "logged" },
      ],
    });
    expect(again).toMatchObject({
      mealId: saved.mealId,
      createdMeal: false,
      savedPortions: [
        { ledgerPartyId: first, amount: grams(200), accumulated: true },
      ],
    });
    expect(
      new Set((await livePortions()).map((row) => row.amountValue)),
    ).toEqual(new Set([200, 90]));
    expect(await batches()).toHaveLength(1);
  });

  it("replaces a planned portion and never mixes eaten with planned", async () => {
    const { first, batch } = await setup();
    const serve = (value: number, intakeIntent: "planned" | "logged") =>
      log({
        ...SLOT,
        mode: "existingPreparation",
        mealRecipeId: batch.id,
        portions: [
          { ledgerPartyId: first, amount: grams(value), intakeIntent },
        ],
      });
    await serve(200, "planned");
    expect((await serve(120, "logged")).savedPortions).toMatchObject([
      { amount: grams(120), accumulated: false },
    ]);
    await expect(serve(50, "planned")).rejects.toThrow(/already ate/);
    expect(await livePortions()).toMatchObject([
      { amountValue: 120, intakeIntent: "logged" },
    ]);
  });

  it("rejects helpings past the weighed yield without leaving a meal", async () => {
    const { first, second, batch } = await setup();
    await expect(
      log({
        ...SLOT,
        mode: "existingPreparation",
        mealRecipeId: batch.id,
        portions: [
          { ledgerPartyId: first, amount: grams(400), intakeIntent: "logged" },
          { ledgerPartyId: second, amount: grams(300), intakeIntent: "logged" },
        ],
      }),
    ).rejects.toThrow(/exceed the actual cooked yield/);
    expect(await slotMeals()).toHaveLength(0);
    expect(await livePortions()).toHaveLength(0);
  });

  it("does not let concurrent helpings over-allocate a batch", async () => {
    const { first, second, batch } = await setup();
    const results = await Promise.allSettled(
      [first, second].map((ledgerPartyId) =>
        log({
          ...SLOT,
          mode: "existingPreparation",
          mealRecipeId: batch.id,
          portions: [
            { ledgerPartyId, amount: grams(400), intakeIntent: "logged" },
          ],
        }),
      ),
    );
    expect(results.map((result) => result.status).toSorted()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    expect(await livePortions()).toHaveLength(1);
    expect(await slotMeals()).toHaveLength(1);
  });

  it("cooks a new batch only together with its portions", async () => {
    const { first, second, recipeId } = await setup();
    const saved = await log({
      ...SLOT,
      mode: "newBatch",
      recipeId,
      actualYieldGrams: 500,
      cookNote: "Synthetic note",
      portions: [
        { ledgerPartyId: first, amount: grams(250), intakeIntent: "logged" },
        { ledgerPartyId: second, amount: grams(100), intakeIntent: "logged" },
      ],
    });
    expect(saved).toMatchObject({ createdMeal: true, createdBatch: true });
    const [target] = await slotMeals();
    expect(target).toMatchObject({ mealKind: "cooked" });
    const [batch] = (await batches()).filter(
      (row) => row.id === saved.mealRecipeId,
    );
    expect(batch).toMatchObject({
      mealId: target!.id,
      actualYieldGrams: 500,
      cookNote: "Synthetic note",
      scale: 1,
    });

    await expect(
      log({
        ...SLOT,
        mode: "newBatch",
        recipeId,
        actualYieldGrams: 100,
        portions: [
          { ledgerPartyId: first, amount: grams(250), intakeIntent: "logged" },
        ],
      }),
    ).rejects.toThrow(/exceed the actual cooked yield/);
    expect(await batches()).toHaveLength(2);
  });

  it.each([1, 2, 5, 7])(
    "scales a new batch to %s servings that can all be eaten",
    async (servings) => {
      const { first, recipeId } = await setup();
      const saved = await log({
        ...SLOT,
        mode: "newBatch",
        recipeId,
        servings,
        portions: [
          {
            ledgerPartyId: first,
            amount: { value: servings, unit: "serving" },
            intakeIntent: "logged",
          },
        ],
      });
      const [batch] = (await batches()).filter(
        (row) => row.id === saved.mealRecipeId,
      );
      expect(batch!.scale).toBeCloseTo(servings / 3, 4);
    },
  );

  it("needs a serving count on the recipe before scaling by servings", async () => {
    const { first } = await setup();
    const plain = await insertFieldsFixture(ctx.db, "recipe", {
      name: "Synthetic sauce",
    });
    await expect(
      log({
        ...SLOT,
        mode: "newBatch",
        recipeId: parseShortcodeFor("recipe", plain.shortcode),
        servings: 2,
        portions: [{ ledgerPartyId: first, amount: grams(50) }],
      }),
    ).rejects.toThrow(/no serving count/);
    expect(await slotMeals()).toHaveLength(0);
  });

  it("uses the named meal and refuses one from another slot", async () => {
    const { first, batch, cooked } = await setup();
    const lunches = [];
    for (const name of ["Early lunch", "Late lunch"])
      lunches.push(
        await insertFieldsFixture(ctx.db, "meal", { ...SLOT, name }),
      );
    const serve = (targetMealId?: string) =>
      log({
        ...SLOT,
        mode: "existingPreparation",
        mealRecipeId: batch.id,
        ...(targetMealId
          ? { targetMealId: parseShortcodeFor("meal", targetMealId) }
          : {}),
        portions: [
          { ledgerPartyId: first, amount: grams(80), intakeIntent: "logged" },
        ],
      });
    await expect(serve()).rejects.toThrow(/choose a meal/);
    await expect(serve(cooked.shortcode)).rejects.toThrow(/is not lunch/);
    expect(await serve(lunches[1]!.shortcode)).toMatchObject({
      mealId: lunches[1]!.shortcode,
      createdMeal: false,
    });
    expect(await slotMeals()).toHaveLength(2);
  });

  it("enforces over-allocation on mixed-unit second helpings and yield-derived servings", async () => {
    const { first } = await setup();
    const yielded = await insertFieldsFixture(ctx.db, "recipe", {
      name: "Yield-only stew",
      yield: { value: 400, unit: "g", servings: { min: 4 } },
    });
    const recipeId = parseShortcodeFor("recipe", yielded.shortcode);
    // 5 servings on a 4-serving yield-only recipe must be refused.
    await expect(
      log({
        ...SLOT,
        mode: "newBatch",
        recipeId,
        portions: [
          {
            ledgerPartyId: first,
            amount: { value: 5, unit: "serving" },
            intakeIntent: "logged",
          },
        ],
      }),
    ).rejects.toThrow(/exceed/);

    // Log 4 servings (100% of batch, actualYieldGrams == null), then add 100 g:
    // mixed-unit accumulation must still enforce the over-allocation guard.
    const full = await log({
      ...SLOT,
      mode: "newBatch",
      recipeId,
      portions: [
        {
          ledgerPartyId: first,
          amount: { value: 4, unit: "serving" },
          intakeIntent: "logged",
        },
      ],
    });
    await expect(
      log({
        ...SLOT,
        mode: "existingPreparation",
        mealRecipeId: full.mealRecipeId,
        portions: [
          {
            ledgerPartyId: first,
            amount: grams(100),
            intakeIntent: "logged",
          },
        ],
      }),
    ).rejects.toThrow(/exceed/);

    // Mixed-unit accumulation without actual yield stays in non-weight units so
    // subsequent saves after reload still enforce the whole-batch share guard.
    const partial = await log({
      ...SLOT,
      date: "2026-08-18",
      mode: "newBatch",
      recipeId,
      portions: [
        {
          ledgerPartyId: first,
          amount: { value: 2, unit: "serving" },
          intakeIntent: "logged",
        },
      ],
    });
    const combined = await log({
      ...SLOT,
      date: "2026-08-18",
      mode: "existingPreparation",
      mealRecipeId: partial.mealRecipeId,
      portions: [
        {
          ledgerPartyId: first,
          amount: grams(50),
          intakeIntent: "logged",
        },
      ],
    });
    expect(combined.savedPortions[0]?.amount).toEqual({
      value: 2.5,
      unit: "serving",
    });
    await expect(
      log({
        ...SLOT,
        date: "2026-08-18",
        mode: "existingPreparation",
        mealRecipeId: partial.mealRecipeId,
        portions: [
          {
            ledgerPartyId: first,
            amount: { value: 3, unit: "serving" },
            intakeIntent: "logged",
          },
        ],
      }),
    ).rejects.toThrow(/exceed/);
  });

  it("refuses serving more leftovers from a finished batch and allows unslotted target meals", async () => {
    const { first, batch } = await setup();
    const unslotted = await insertFieldsFixture(ctx.db, "meal", {
      date: SLOT.date,
      mealType: null,
      name: "Unslotted supper",
    });
    const saved = await log({
      date: SLOT.date,
      mealType: null,
      targetMealId: parseShortcodeFor("meal", unslotted.shortcode),
      mode: "existingPreparation",
      mealRecipeId: batch.id,
      portions: [
        { ledgerPartyId: first, amount: grams(60), intakeIntent: "logged" },
      ],
    });
    expect(saved.mealId).toBe(unslotted.shortcode);
    expect(saved.createdMeal).toBe(false);

    await getDb(ctx.db)
      .update(mealRecipe)
      .set({ closedAt: new Date("2026-08-14T18:00:00Z") })
      .where(eq(mealRecipe.id, batch.id));

    await expect(
      log({
        ...SLOT,
        mode: "existingPreparation",
        mealRecipeId: batch.id,
        portions: [
          { ledgerPartyId: first, amount: grams(40), intakeIntent: "logged" },
        ],
      }),
    ).rejects.toThrow(/finished/);
  });
});
