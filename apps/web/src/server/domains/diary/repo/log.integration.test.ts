import { diaryLogInput } from "@cubby/schemas/diary";
import { testShortcode } from "@cubby/schemas/testing";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { meal, mealFoodEntry } from "~/server/db/schema";
import { getMealNutrition } from "~/server/domains/meal/service/meal-nutrition.service";
import type { UsdaFoodBatchPort } from "~/server/domains/usda-food/repo/usda-helpers";

import { logDiaryFoodsTx } from "./move";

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
          iron: 0,
          usda: {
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
