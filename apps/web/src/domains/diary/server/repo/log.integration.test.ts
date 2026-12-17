import { diaryLogInput } from "@cubby/schemas/diary";
import { testShortcode } from "@cubby/schemas/testing";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { saveMealFood } from "~/domains/meal/server/repo/food";
import { getMealNutrition } from "~/domains/meal/server/service/meal-nutrition.service";
import type { UsdaFoodBatchPort } from "~/domains/usda-food/server/repo/usda-helpers";
import { createIntakeClock } from "~/lib/meal-intake";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { meal, mealFoodEntry } from "~/server/db/schema";

import { rankFoodSuggestions } from "../service/diary.service";
import { logDiaryFoodsTx } from "./move";
import { readPersonFoodRows } from "./reads";

describe("logging in a meal slot", () => {
  const ctx = withTestDb();
  it.each(["g", "ml"] as const)(
    "stores a complete USDA snapshot per 100 %s and scales each eater's portion",
    async (unit) => {
      const first = await insertFieldsFixture(ctx.db, "ledgerParty", {
        name: "First USDA fixture eater",
        kind: "member",
      });
      const second = await insertFieldsFixture(ctx.db, "ledgerParty", {
        name: "Second USDA fixture eater",
        kind: "member",
      });
      const fdcId = 123456;
      const nutritionInfo = {
        nutrientsPer100: { "208": 150, "291": 2.5, "303": 0 },
        nutrientSummary: [
          { name: "Tryptophan", unit: "G" as const, amount: 0.015 },
        ],
      };
      const findFoodsBatch = vi
        .fn<UsdaFoodBatchPort["findFoodsBatch"]>()
        .mockResolvedValue([
          {
            fdc_id: fdcId,
            foodInfo: {
              description: "Synthetic USDA food",
              data_type: unit === "ml" ? "branded_food" : "foundation_food",
            },
            brandedFoodInfo:
              unit === "ml"
                ? {
                    brand_owner: null,
                    brand_name: null,
                    branded_food_category: null,
                    gtin_upc: "012345678905",
                    ingredients: null,
                    serving: {
                      serving_size: 250,
                      serving_size_unit: "MLT",
                      household_serving_fulltext: null,
                    },
                  }
                : null,
            legacyFoodInfo: null,
            portionInfoRaw: [],
            nutritionInfo,
          },
        ]);
      const slot = {
        date: unit === "g" ? "2024-07-23" : "2024-07-24",
        mealType: "lunch",
      };
      const entries = [first, second].map((party, index) => ({
        ledgerPartyId: party.shortcode,
        sourceKind: "usda",
        portionDescription: "One scoop",
        fdcId,
        amount: { value: index === 0 ? 25 : 50, unit },
        isEstimate: false,
      }));
      expect(
        diaryLogInput.safeParse({
          ...slot,
          entries: [{ ...entries[0], amount: { value: 25, unit: "serving" } }],
        }).success,
      ).toBe(false);
      const input = diaryLogInput.parse({ ...slot, entries });
      const { mealId } = await withTransaction(ctx.db, (tx) =>
        logDiaryFoodsTx(tx, input, ctx.actor, { findFoodsBatch }),
      );
      expect(findFoodsBatch).toHaveBeenCalledExactlyOnceWith([
        { kind: "fdc", fdc_id: fdcId },
      ]);
      const rows = await getDb(ctx.db)
        .select({ entry: mealFoodEntry })
        .from(mealFoodEntry)
        .innerJoin(meal, eq(mealFoodEntry.mealId, meal.id))
        .where(eq(meal.date, input.date))
        .orderBy(mealFoodEntry.amountValue);
      expect(rows.map(({ entry }) => entry.nutrients)).toEqual(
        [
          [37.5, 0.625],
          [75, 1.25],
        ].map(([kcal, fiber]) => ({
          kcal,
          fiber,
          ...(unit === "g" ? { iron: 0 } : {}),
          usda: {
            portionDescription: "One scoop",
            basis: { value: 100, unit },
            food: {
              description: "Synthetic USDA food",
              fdcId,
              dataType: unit === "ml" ? "branded_food" : "foundation_food",
              dataTypeLabel: unit === "ml" ? "Branded" : "Foundation",
            },
            nutritionInfo,
          },
        })),
      );
      const diary = await getMealNutrition(
        ctx.db,
        { mealId },
        { findFoodsBatch },
      );
      expect(diary.people.flatMap(({ foods }) => foods)).toEqual([
        expect.objectContaining({
          sourceKind: "manual",
          nutritionProvenance: expect.objectContaining({
            source: "usda",
            usda: expect.objectContaining({ fdcId }),
          }),
        }),
        expect.objectContaining({ sourceKind: "manual" }),
      ]);
      // Revisions change nutrient density, never the portions that were logged.
      const calories = async () => {
        const updated = await getMealNutrition(
          ctx.db,
          { mealId },
          { findFoodsBatch },
        );
        return updated.people
          .flatMap(({ foods }) =>
            foods.flatMap((food) =>
              food.sourceKind === "manual" ? [food.nutrients.kcal] : [],
            ),
          )
          .sort((a, b) => (a ?? 0) - (b ?? 0));
      };
      nutritionInfo.nutrientsPer100["208"] = 200;
      expect(await calories()).toEqual([50, 100]);
      findFoodsBatch.mockRejectedValueOnce(new Error("USDA offline"));
      expect(await calories()).toEqual([37.5, 75]);
      nutritionInfo.nutrientsPer100["208"] = 150;
      const existing = rows[0]!.entry;
      const { usda: snapshot, ...portion } = existing.nutrients!;
      await saveMealFood(
        ctx.db,
        {
          id: existing.id,
          isEstimate: false,
          mealId,
          ledgerPartyId: first.shortcode,
          sourceKind: "manual",
          name: "Same food renamed",
          nutrients: { kcal: portion.kcal! },
        },
        ctx.actor,
      );
      const [saved] = await getDb(ctx.db)
        .select()
        .from(mealFoodEntry)
        .where(eq(mealFoodEntry.id, existing.id));
      expect(saved!.nutrients).toEqual(existing.nutrients);
      expect(saved!.amountValue).toBe(existing.amountValue);
      const history = await readPersonFoodRows(ctx.db, {
        ledgerPartyId: first.id,
        from: input.date,
        to: input.date,
        clock: createIntakeClock(new Date("2024-07-25T12:00:00Z")),
      });
      const suggestions = rankFoodSuggestions({
        rows: history,
        ledgerPartyId: first.shortcode,
        mealType: "lunch",
        date: "2024-07-25",
        limit: 5,
        stock: () => null,
      });
      expect(suggestions[0]?.draft).toMatchObject({
        portionDescription: "One scoop",
        sourceKind: "manual",
        fdcId,
      });
      const replay = diaryLogInput.parse({
        ...slot,
        date: "2024-07-26",
        entries: [suggestions[0]!.draft],
      });
      const repeated = await withTransaction(ctx.db, (tx) =>
        logDiaryFoodsTx(tx, replay, ctx.actor, { findFoodsBatch }),
      );
      const repeatedRows = await getMealNutrition(
        ctx.db,
        { mealId: repeated.mealId },
        { findFoodsBatch },
      );
      expect(
        repeatedRows.people.flatMap((person) => person.foods)[0],
      ).toMatchObject({ sourceKind: "manual", usda: { food: { fdcId } } });
      // A revision identifies an edit to this portion. Keep the evidence
      // and ensure a newer USDA read cannot replace the explicit override.
      await saveMealFood(
        ctx.db,
        {
          id: existing.id,
          expectedRevision: saved!.updatedAt.toISOString(),
          isEstimate: false,
          mealId,
          ledgerPartyId: first.shortcode,
          sourceKind: "manual",
          name: "Same food corrected",
          nutrients: { ...portion, kcal: 888 },
        },
        ctx.actor,
      );
      const [corrected] = await getDb(ctx.db)
        .select()
        .from(mealFoodEntry)
        .where(eq(mealFoodEntry.id, existing.id));
      expect(corrected!.nutrients?.usda).toEqual(snapshot);
      expect(await calories()).toContain(888);
      await saveMealFood(
        ctx.db,
        {
          id: existing.id,
          isEstimate: false,
          mealId,
          ledgerPartyId: first.shortcode,
          sourceKind: "manual",
          name: "Edited food",
          nutrients: { ...portion, kcal: 999 },
        },
        ctx.actor,
      );
      const [edited] = await getDb(ctx.db)
        .select()
        .from(mealFoodEntry)
        .where(eq(mealFoodEntry.id, existing.id));
      expect(edited!.nutrients?.usda).toBeUndefined();
      const wrongUnit = diaryLogInput.parse({
        ...slot,
        entries: [
          {
            ...entries[0],
            amount: { value: 25, unit: unit === "g" ? "ml" : "g" },
          },
        ],
      });
      await expect(
        withTransaction(ctx.db, (tx) =>
          logDiaryFoodsTx(tx, wrongUnit, ctx.actor, { findFoodsBatch }),
        ),
      ).rejects.toThrow(/Enter an amount/);
    },
  );

  it("rolls back an invalid batch, reuses one meal and refuses ambiguous destinations", async () => {
    const db = getDb(ctx.db);
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Diary tester",
      kind: "member",
    });
    const slot = { date: "2024-07-22", mealType: "lunch" } as const;
    const serving = {
      ledgerPartyId: party.shortcode,
      sourceKind: "manual",
      name: "Toast",
      nutrients: { kcal: 90 },
      amount: null,
      isEstimate: false,
    };
    const log = (entries: unknown[], intakeIntent?: "planned" | "logged") => {
      const input = diaryLogInput.parse({ ...slot, entries, intakeIntent });
      return withTransaction(ctx.db, (tx) =>
        logDiaryFoodsTx(tx, input, ctx.actor),
      );
    };
    const meals = () =>
      db
        .select()
        .from(meal)
        .where(and(eq(meal.date, slot.date), eq(meal.mealType, slot.mealType)));
    await expect(
      log([
        serving,
        { ...serving, ledgerPartyId: testShortcode("ledgerParty", "PTY-8XXX") },
      ]),
    ).rejects.toThrow(/not found|not exist|unknown|invalid|resolve/i);
    expect(await meals()).toHaveLength(0);
    const first = await log([serving], "planned");
    expect(await log([serving], "logged")).toEqual(first);
    const rows = await meals();
    expect(rows).toHaveLength(1);
    const foods = await db
      .select({ intent: mealFoodEntry.intakeIntent })
      .from(mealFoodEntry)
      .where(eq(mealFoodEntry.mealId, rows[0]!.id));
    expect(
      foods
        .map((row) => row.intent)
        .toSorted((a, b) => String(a).localeCompare(String(b))),
    ).toEqual(["logged", "planned"]);
    await insertFieldsFixture(ctx.db, "meal", slot);
    await expect(log([serving])).rejects.toThrow(/choose a meal/i);
  });
});
