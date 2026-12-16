import { diarySavePreparationInput } from "@cubby/schemas/diary";
import { testShortcode } from "@cubby/schemas/testing";
import { and, eq } from "drizzle-orm";
import { raceUniqueInsert, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import {
  databaseForTransaction,
  getDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { insertAndReturn } from "~/server/db/helpers/crud";
import { meal, mealRecipe, mealRecipePortion } from "~/server/db/schema";

import { saveDiaryPreparationTx } from "./move";

describe("serving leftovers in a diary slot", () => {
  const ctx = withTestDb();

  it("waits for a meal-slot writer, reuses its meal, and avoids empty meals", async () => {
    const db = getDb(ctx.db);
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic eater",
      kind: "member",
    });
    const source = await insertFieldsFixture(ctx.db, "meal", {
      date: "2024-03-04",
      mealType: "dinner",
    });
    const recipe = await insertFieldsFixture(ctx.db, "recipe", {
      name: "Synthetic soup",
    });
    const occurrence = await insertAndReturn(ctx.db, mealRecipe, {
      mealId: source.id,
      recipeId: recipe.id,
      actualYieldGrams: 500,
    });
    const slot = { date: "2024-03-05", mealType: "lunch" } as const;
    const portion = {
      ledgerPartyId: party.shortcode,
      amount: { value: 100, unit: "g" },
      intakeIntent: "planned",
    };
    const save = (portions: unknown[]) =>
      withTransaction(ctx.db, (tx) =>
        saveDiaryPreparationTx(
          tx,
          diarySavePreparationInput.parse({
            ...slot,
            mealRecipeId: occurrence.id,
            portions,
          }),
          ctx.actor,
        ),
      );
    const slotMeals = () =>
      db
        .select()
        .from(meal)
        .where(and(eq(meal.date, slot.date), eq(meal.mealType, slot.mealType)));

    await save([]);
    expect(await slotMeals()).toHaveLength(0);
    await expect(
      save([
        { ...portion, ledgerPartyId: testShortcode("ledgerParty", "PTY-8XXX") },
      ]),
    ).rejects.toThrow(/not found|not exist|unknown|invalid|resolve/i);
    expect(await slotMeals()).toHaveLength(0);

    const { winner: target, loser: result } = await raceUniqueInsert(ctx, {
      winner: ({ markWinnerReady, releaseSignal }) =>
        withTransaction(ctx.db, async (tx) => {
          await advisoryXactLock(
            tx,
            "meal-slot",
            `${slot.date}:${slot.mealType}`,
          );
          markWinnerReady();
          await releaseSignal;
          return insertFieldsFixture(databaseForTransaction(tx), "meal", slot);
        }),
      loser: () => save([portion]),
    });
    expect(result.affectedMealIds).toContain(target.shortcode);
    expect((await slotMeals()).map((row) => row.id)).toEqual([target.id]);
    await expect(
      save([{ ...portion, amount: { value: 50, unit: "g" } }]),
    ).rejects.toThrow("already exists");
    const [saved] = await db
      .select()
      .from(mealRecipePortion)
      .where(eq(mealRecipePortion.mealRecipeId, occurrence.id));
    expect(saved).toMatchObject({
      mealId: target.id,
      amountValue: 100,
      intakeIntent: "planned",
    });
  });
});
