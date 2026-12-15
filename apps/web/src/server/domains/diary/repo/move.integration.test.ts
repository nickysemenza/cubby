import { diaryMoveInput } from "@cubby/schemas/diary";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { insertAndReturn } from "~/server/db/helpers/crud";
import { amountToColumns } from "~/server/db/helpers/transform";
import {
  meal,
  mealFoodEntry,
  mealRecipe,
  mealRecipePortion,
} from "~/server/db/schema";

import { moveDiaryEntryTx } from "./move";

describe("moving a diary entry", () => {
  const ctx = withTestDb();

  it("keeps amount and intent, reuses or creates the slot meal, and rejects collisions", async () => {
    const db = getDb(ctx.db);
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Mover",
      kind: "member",
    });
    const partyCode = parseShortcodeFor("ledgerParty", party.shortcode);
    const breakfast = await insertFieldsFixture(ctx.db, "meal", {
      date: "2024-03-04",
      mealType: "breakfast",
    });
    const breakfastCode = parseShortcodeFor("meal", breakfast.shortcode);
    const dinner = await insertFieldsFixture(ctx.db, "meal", {
      date: "2024-03-04",
      mealType: "dinner",
    });
    const dinnerCode = parseShortcodeFor("meal", dinner.shortcode);
    const recipe = await insertFieldsFixture(ctx.db, "recipe", {
      name: "Synthetic soup",
    });
    const occurrence = await insertAndReturn(ctx.db, mealRecipe, {
      mealId: dinner.id,
      recipeId: recipe.id,
    });
    const food = await insertAndReturn(ctx.db, mealFoodEntry, {
      mealId: breakfast.id,
      ledgerPartyId: party.id,
      sourceKind: "manual",
      name: "Oats",
      nutrients: { kcal: 150 },
      ...amountToColumns({ value: 40, unit: "g" }),
      intakeIntent: "planned",
    });
    // Legacy portion: no stored intent, confirmed on a past day.
    await insertAndReturn(ctx.db, mealRecipePortion, {
      mealRecipeId: occurrence.id,
      mealId: dinner.id,
      ledgerPartyId: party.id,
      ...amountToColumns({ value: 300, unit: "g" }),
      confirmedAt: new Date("2024-03-04T20:00:00Z"),
    });
    const move = (input: unknown) =>
      withTransaction(ctx.db, (tx) =>
        moveDiaryEntryTx(tx, diaryMoveInput.parse(input), ctx.actor),
      );
    const foodRef = { entryKind: "food", id: food.id };
    const portionRef = {
      entryKind: "recipePortion",
      mealRecipeId: occurrence.id,
      ledgerPartyId: partyCode,
    };

    await expect(
      move({
        entry: { ...foodRef, mealId: breakfastCode },
        date: "2024-03-04",
        mealType: "breakfast",
      }),
    ).rejects.toThrow(/already on that meal/);

    const moved = await move({
      entry: { ...foodRef, mealId: breakfastCode },
      date: "2024-03-05",
      mealType: "lunch",
    });
    expect(moved).toMatchObject({
      createdMeal: true,
      date: "2024-03-05",
      intakeIntent: "planned",
      fromMealId: breakfastCode,
    });
    const [stored] = await db
      .select()
      .from(mealFoodEntry)
      .where(eq(mealFoodEntry.id, food.id));
    expect(stored).toMatchObject({
      amountValue: 40,
      amountUnit: "g",
      intakeIntent: "planned",
    });

    // Moving into the now-existing slot reuses its meal.
    const lunchPortion = await move({
      entry: { ...portionRef, mealId: dinnerCode },
      date: "2024-03-05",
      mealType: "lunch",
    });
    expect(lunchPortion).toMatchObject({
      createdMeal: false,
      toMealId: moved.toMealId,
      intakeIntent: "logged",
    });

    // A second portion of the same occurrence left on dinner collides on the way back.
    await insertAndReturn(ctx.db, mealRecipePortion, {
      mealRecipeId: occurrence.id,
      mealId: dinner.id,
      ledgerPartyId: party.id,
      ...amountToColumns({ value: 100, unit: "g" }),
      intakeIntent: "logged",
    });
    await expect(
      move({
        entry: { ...portionRef, mealId: lunchPortion.toMealId },
        date: "2024-03-04",
        mealType: "dinner",
      }),
    ).rejects.toThrow(/already has this person's portion/);

    // Two dinners make the slot ambiguous until one is named.
    const secondDinner = await insertFieldsFixture(ctx.db, "meal", {
      date: "2024-03-06",
      mealType: "dinner",
    });
    await insertFieldsFixture(ctx.db, "meal", {
      date: "2024-03-06",
      mealType: "dinner",
    });
    const ambiguous = {
      entry: { ...foodRef, mealId: moved.toMealId },
      date: "2024-03-06",
      mealType: "dinner",
    };
    await expect(move(ambiguous)).rejects.toThrow(/choose/);
    const named = await move({
      ...ambiguous,
      targetMealId: parseShortcodeFor("meal", secondDinner.shortcode),
    });
    expect(named.toMealId).toBe(secondDinner.shortcode);
    expect(
      await db
        .select()
        .from(meal)
        .where(and(eq(meal.date, "2024-03-05"), eq(meal.mealType, "lunch"))),
    ).toHaveLength(1);
  });
});
