import type {
  IngredientId,
  LedgerPartyId,
  MealFoodEntryId,
  MealId,
  MealRecipeId,
  ProductId,
  RecipeId,
} from "@cubby/schemas/identifiers";
import { nutritionMeal } from "@cubby/schemas/meal";
import {
  toStoredTotals,
  buildNutrition,
  withMacros,
} from "@cubby/schemas/nutrition";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it, vi } from "vite-plus/test";

import { diaryDay } from "~/domains/diary/server/service/diary.service";
import * as ingredientWithFood from "~/domains/ingredient/server/repo/ingredient-with-food";
import { dailyIntake } from "~/domains/meal/server/operations.server";
import * as foodRepo from "~/domains/meal/server/repo/food";
import { productScaffold } from "~/domains/product/server/repo/crud";
import * as productPricing from "~/domains/product/server/repo/pricing";
import type { UsdaFoodBatchPort } from "~/domains/usda-food/server/repo/usda-helpers";
import { createIntakeClock, mealTargetTime } from "~/lib/meal-intake";
import { mock } from "~/lib/test/mock-schema";
import * as publicRead from "~/server/generic/derived/repo/public-read";

import {
  assembleMealNutrition,
  getNutritionRange,
  hydrateMealNutritionRows,
} from "./meal-nutrition.service";

const complete = (lower: number) => ({
  status: "complete" as const,
  lower,
  upper: null,
  coverage: { covered: 1, total: 1 },
});

const batchTotals = (kcal: number, protein: number) =>
  withMacros({
    cost: complete(8),
    nutrition: buildNutrition((key) =>
      key === "kcal"
        ? complete(kcal)
        : key === "protein"
          ? complete(protein)
          : { status: "unavailable", reason: "no_data" },
    ),
  });

const makePublicMeal = (
  id: ReturnType<typeof testShortcode<"meal">>,
  date: string,
  mealType: "breakfast" | "lunch" | "dinner" | null,
  name: string,
) =>
  mock(nutritionMeal, {
    overrides: {
      id,
      date,
      name,
      fields: {
        mealType: {
          field: "mealType",
          value: mealType,
          result: {
            kind: "live",
            decision: mealType
              ? { outcome: { kind: "value", value: mealType } }
              : { outcome: { kind: "empty" } },
          },
        } as never,
      },
    },
  });

const noopUsdaClient: UsdaFoodBatchPort = {
  findFoodsBatch: async () => [],
};

describe("meal nutrition intake unification", () => {
  it("separates actual person.totals from projectedTotals across direct foods, recipe portions, skips, and transitions", () => {
    // 2026-08-15 14:00 PDT = 2026-08-15T21:00:00Z (after breakfast 09:00 & lunch 12:00, before dinner 19:00)
    const clock = createIntakeClock(new Date("2026-08-15T21:00:00Z"));
    const breakfastId = "00000000-0000-4000-8000-000000000010" as MealId;
    const lunchId = "00000000-0000-4000-8000-000000000011" as MealId;
    const dinnerId = "00000000-0000-4000-8000-000000000012" as MealId;
    const breakfastCode = testShortcode("meal", "MEL-BRKF");
    const lunchCode = testShortcode("meal", "MEL-LNCH");
    const dinnerCode = testShortcode("meal", "MEL-DNNR");
    const eaterCode = testShortcode("ledgerParty", "LPY-EATR");
    const recipeCode = testShortcode("recipe", "RCP-STIR");
    const mealRecipeId = "00000000-0000-4000-8000-000000000020" as MealRecipeId;

    const breakfastMeal = makePublicMeal(
      breakfastCode,
      "2026-08-15",
      "breakfast",
      "Breakfast",
    );
    const lunchMeal = makePublicMeal(lunchCode, "2026-08-15", "lunch", "Lunch");
    const dinnerMeal = makePublicMeal(
      dinnerCode,
      "2026-08-15",
      "dinner",
      "Dinner",
    );

    const out = assembleMealNutrition(
      {
        meals: [
          {
            id: breakfastId,
            shortcode: breakfastCode,
            date: "2026-08-15",
            displayName: "Breakfast",
            name: "Breakfast",
            mealType: "breakfast",
          },
          {
            id: lunchId,
            shortcode: lunchCode,
            date: "2026-08-15",
            displayName: "Lunch",
            name: "Lunch",
            mealType: "lunch",
          },
          {
            id: dinnerId,
            shortcode: dinnerCode,
            date: "2026-08-15",
            displayName: "Dinner",
            name: "Dinner",
            mealType: "dinner",
          },
        ],
        portions: [
          // Lunch planned recipe portion: lunch (12:00) has passed -> assumed_eaten (500 kcal)
          {
            mealId: lunchId,
            eaterId: eaterCode,
            eaterName: "Synthetic Member",
            amount: { value: 1, unit: "serving" },
            confirmedAt: null,
            intakeIntent: "planned",
            intakeUpdatedAt: null,
            mealRecipeId,
            sourceMealId: lunchCode,
            recipeInternalId:
              "00000000-0000-4000-8000-000000000030" as RecipeId,
            recipeId: recipeCode,
            name: "Stir fry",
            recipeTotals: toStoredTotals(batchTotals(1000, 80)),
            totalsComputedAt: new Date("2026-08-14T00:00:00Z"),
            recipeYield: null,
            recipeServings: 2,
            scale: 1,
            decisions: null,
            decisionTotals: null,
            decisionTotalsComputedAt: null,
            actualYieldGrams: null,
            estimatedYieldGrams: null,
          },
          // Dinner planned recipe portion: dinner (19:00) has NOT passed -> planned (500 kcal)
          {
            mealId: dinnerId,
            eaterId: eaterCode,
            eaterName: "Synthetic Member",
            amount: { value: 1, unit: "serving" },
            confirmedAt: null,
            intakeIntent: "planned",
            intakeUpdatedAt: null,
            mealRecipeId,
            sourceMealId: lunchCode,
            recipeInternalId:
              "00000000-0000-4000-8000-000000000030" as RecipeId,
            recipeId: recipeCode,
            name: "Stir fry",
            recipeTotals: toStoredTotals(batchTotals(1000, 80)),
            totalsComputedAt: null,
            recipeYield: null,
            recipeServings: 2,
            scale: 1,
            decisions: null,
            decisionTotals: null,
            decisionTotalsComputedAt: null,
            actualYieldGrams: null,
            estimatedYieldGrams: null,
          },
        ],
        foods: [
          // Explicit logged breakfast direct food (300 kcal, exact)
          {
            entry: {
              id: "00000000-0000-4000-8000-000000000041" as MealFoodEntryId,
              mealId: breakfastId,
              ledgerPartyId:
                "00000000-0000-4000-8000-000000000050" as LedgerPartyId,
              sourceKind: "manual",
              ingredientId: null,
              productId: null,
              amountValue: null,
              amountUnit: null,
              name: "Oatmeal",
              nutrients: { kcal: 300, protein: 12 },
              isEstimate: false,
              evidence: null,
              intakeIntent: "logged",
              intakeUpdatedAt: clock.asOf,
              createdAt: clock.asOf,
              updatedAt: clock.asOf,
              deletedAt: null,
            },
            eaterId: eaterCode,
            eaterName: "Synthetic Member",
            productId: null,
            productName: null,
            productDeletedAt: null,
            ingredientId: null,
            ingredientName: null,
            ingredientDeletedAt: null,
          },
          // Skipped breakfast coffee (200 kcal) -> excluded from actual AND projected
          {
            entry: {
              id: "00000000-0000-4000-8000-000000000042" as MealFoodEntryId,
              mealId: breakfastId,
              ledgerPartyId:
                "00000000-0000-4000-8000-000000000050" as LedgerPartyId,
              sourceKind: "manual",
              ingredientId: null,
              productId: null,
              amountValue: null,
              amountUnit: null,
              name: "Skipped pastry",
              nutrients: { kcal: 200, protein: 4 },
              isEstimate: true,
              evidence: null,
              intakeIntent: "skipped",
              intakeUpdatedAt: clock.asOf,
              createdAt: clock.asOf,
              updatedAt: clock.asOf,
              deletedAt: null,
            },
            eaterId: eaterCode,
            eaterName: "Synthetic Member",
            productId: null,
            productName: null,
            productDeletedAt: null,
            ingredientId: null,
            ingredientName: null,
            ingredientDeletedAt: null,
          },
          // Planned dinner dessert (250 kcal, rough estimate) -> projected only!
          {
            entry: {
              id: "00000000-0000-4000-8000-000000000043" as MealFoodEntryId,
              mealId: dinnerId,
              ledgerPartyId:
                "00000000-0000-4000-8000-000000000050" as LedgerPartyId,
              sourceKind: "manual",
              ingredientId: null,
              productId: null,
              amountValue: null,
              amountUnit: null,
              name: "Planned gelato",
              nutrients: { kcal: 250, protein: 5 },
              isEstimate: true,
              evidence: null,
              intakeIntent: "planned",
              intakeUpdatedAt: clock.asOf,
              createdAt: clock.asOf,
              updatedAt: clock.asOf,
              deletedAt: null,
            },
            eaterId: eaterCode,
            eaterName: "Synthetic Member",
            productId: null,
            productName: null,
            productDeletedAt: null,
            ingredientId: null,
            ingredientName: null,
            ingredientDeletedAt: null,
          },
        ],
      },
      {
        directById: new Map(),
        mealsByInternalId: new Map([
          [breakfastId, breakfastMeal],
          [lunchId, lunchMeal],
          [dinnerId, dinnerMeal],
        ]),
        productById: new Map(),
        ingredientById: new Map(),
        decisionTotalsByMealRecipeId: new Map(),
      },
      clock,
    );

    const dinnerTime = mealTargetTime("2026-08-15", "dinner");
    expect(out.asOf).toEqual(clock.asOf);
    expect(out.nextTransitionAt).toEqual(dinnerTime);
    expect(out.people).toHaveLength(1);

    const person = out.people[0]!;
    expect(person.totals.stale).toBeUndefined();
    expect(person.projectedTotals.stale).toBe(true);
    // Actual = Oatmeal (300) + elapsed lunch stir fry (500) = 800 kcal; 12 + 40 = 52 g protein
    expect(person.totals.nutrition.kcal).toMatchObject({
      status: "complete",
      lower: 800,
    });
    expect(person.totals.nutrition.protein).toMatchObject({
      status: "complete",
      lower: 52,
    });
    // Projected = Actual (800) + planned dinner stir fry (500) + planned gelato (250) = 1550 kcal
    expect(person.projectedTotals.nutrition.kcal).toMatchObject({
      status: "complete",
      lower: 1550,
    });
    expect(person.projectedTotals.nutrition.protein).toMatchObject({
      status: "complete",
      lower: 97,
    });
    // Rough estimate is on planned gelato + skipped pastry -> actual hasEstimates is false, projected is true
    expect(person.hasEstimates).toBe(false);
    expect(person.projectedHasEstimates).toBe(true);
    expect(person.nextTransitionAt).toEqual(dinnerTime);

    // Every food keeps its individual state & transition
    const byName = new Map(
      person.foods.map((f) => [`${f.meal.id}:${f.name}`, f]),
    );
    expect(byName.get(`${breakfastCode}:Oatmeal`)).toMatchObject({
      intakeState: "logged",
      intakeIntent: "logged",
      intakeSource: "explicit",
      nextTransitionAt: null,
    });
    expect(byName.get(`${breakfastCode}:Skipped pastry`)).toMatchObject({
      intakeState: "skipped",
      intakeIntent: "skipped",
      intakeSource: "explicit",
      nextTransitionAt: null,
    });
    expect(byName.get(`${lunchCode}:Stir fry`)).toMatchObject({
      intakeState: "assumed_eaten",
      intakeIntent: "planned",
      intakeSource: "planned_elapsed",
      nextTransitionAt: null,
    });
    expect(byName.get(`${dinnerCode}:Stir fry`)).toMatchObject({
      intakeState: "planned",
      intakeIntent: "planned",
      intakeSource: "explicit",
      nextTransitionAt: dinnerTime,
    });

    // Dinner meal actual subtotal is unavailable (empty), NOT zero, while projected is 750 kcal!
    const dinnerSubtotal = person.meals.find((m) => m.meal.id === dinnerCode)!;
    expect(dinnerSubtotal.totals.nutrition.kcal).toEqual({
      status: "unavailable",
      reason: "empty",
    });
    expect(dinnerSubtotal.projectedTotals.nutrition.kcal).toMatchObject({
      status: "complete",
      lower: 750,
    });
    expect(dinnerSubtotal.nextTransitionAt).toEqual(dinnerTime);

    // dailyIntake projects the same single asOf and reports status="partial"
    const projectedDaily = dailyIntake(out, {
      date: "2026-08-15",
      partyId: eaterCode,
      nutrition: "macros",
      includeFoods: true,
    });
    expect(projectedDaily.status).toBe("partial");
    expect(projectedDaily.asOf).toEqual(clock.asOf);
    expect(projectedDaily.nextTransitionAt).toEqual(dinnerTime);
    expect(projectedDaily.nutrition?.kcal).toBe(800);
    expect(projectedDaily.projectedNutrition?.kcal).toBe(1550);

    const day = diaryDay({
      date: "2026-08-15",
      summary: out,
      ledgerPartyId: eaterCode,
      mealTypeByMealId: new Map(),
      coaching: { review: null, targets: null },
    });
    expect(day.nutrients?.find((row) => row.key === "sodium")).toEqual({
      key: "sodium",
      actual: null,
      projected: null,
    });
    expect(day.contributors).toEqual({
      actual: {
        largest: [
          {
            mealId: lunchCode,
            name: "Stir fry",
            intakeState: "assumed_eaten",
            kcal: 500,
            gapReasons: [],
            gapReasonLabels: [],
          },
          {
            mealId: breakfastCode,
            name: "Oatmeal",
            intakeState: "logged",
            kcal: 300,
            gapReasons: [],
            gapReasonLabels: [],
          },
        ],
        gaps: [],
        gapCount: 0,
      },
      projected: {
        largest: [
          {
            mealId: lunchCode,
            name: "Stir fry",
            intakeState: "assumed_eaten",
            kcal: 500,
            gapReasons: [],
            gapReasonLabels: [],
          },
          {
            mealId: dinnerCode,
            name: "Stir fry",
            intakeState: "planned",
            kcal: 500,
            gapReasons: [],
            gapReasonLabels: [],
          },
          {
            mealId: breakfastCode,
            name: "Oatmeal",
            intakeState: "logged",
            kcal: 300,
            gapReasons: [],
            gapReasonLabels: [],
          },
        ],
        gaps: [
          {
            mealId: dinnerCode,
            name: "Planned gelato",
            intakeState: "planned",
            kcal: 250,
            gapReasons: ["estimated"],
            gapReasonLabels: ["Rough estimate"],
          },
        ],
        gapCount: 1,
      },
    });
  });

  it("batches range queries once across dates and includes empty days in chronological order", async () => {
    const clock = createIntakeClock(new Date("2026-08-16T01:00:00Z")); // 2026-08-15 18:00 PDT
    const day1MealId = "00000000-0000-4000-8000-000000000061" as MealId;
    const day3MealId = "00000000-0000-4000-8000-000000000063" as MealId;
    const day1Code = testShortcode("meal", "MEL-DAY1");
    const day3Code = testShortcode("meal", "MEL-DAY3");
    const eaterCode = testShortcode("ledgerParty", "LPY-RNG1");

    const rowsSpy = vi
      .spyOn(foodRepo, "getMealNutritionRows")
      .mockResolvedValue({
        meals: [
          {
            id: day1MealId,
            shortcode: day1Code,
            date: "2026-08-14",
            displayName: "Day 1",
            name: "Day 1",
            mealType: "dinner",
          },
          {
            id: day3MealId,
            shortcode: day3Code,
            date: "2026-08-16",
            displayName: "Day 3",
            name: "Day 3",
            mealType: "lunch",
          },
        ],
        portions: [],
        foods: [
          {
            entry: {
              id: "00000000-0000-4000-8000-000000000071" as MealFoodEntryId,
              mealId: day1MealId,
              ledgerPartyId:
                "00000000-0000-4000-8000-000000000070" as LedgerPartyId,
              sourceKind: "manual",
              ingredientId: null,
              productId: null,
              amountValue: null,
              amountUnit: null,
              name: "Past legacy food",
              nutrients: { kcal: 420 },
              isEstimate: false,
              evidence: null,
              intakeIntent: null,
              intakeUpdatedAt: null,
              createdAt: clock.asOf,
              updatedAt: clock.asOf,
              deletedAt: null,
            },
            eaterId: eaterCode,
            eaterName: "Synthetic Member",
            productId: null,
            productName: null,
            productDeletedAt: null,
            ingredientId: null,
            ingredientName: null,
            ingredientDeletedAt: null,
          },
          {
            entry: {
              id: "00000000-0000-4000-8000-000000000073" as MealFoodEntryId,
              mealId: day3MealId,
              ledgerPartyId:
                "00000000-0000-4000-8000-000000000070" as LedgerPartyId,
              sourceKind: "manual",
              ingredientId: null,
              productId: null,
              amountValue: null,
              amountUnit: null,
              name: "Future planned food",
              nutrients: { kcal: 550 },
              isEstimate: false,
              evidence: null,
              intakeIntent: "planned",
              intakeUpdatedAt: clock.asOf,
              createdAt: clock.asOf,
              updatedAt: clock.asOf,
              deletedAt: null,
            },
            eaterId: eaterCode,
            eaterName: "Synthetic Member",
            productId: null,
            productName: null,
            productDeletedAt: null,
            ingredientId: null,
            ingredientName: null,
            ingredientDeletedAt: null,
          },
        ],
      });

    const envelopeSpy = vi
      .spyOn(publicRead, "publicFieldEnvelopeRows")
      .mockResolvedValue([
        makePublicMeal(day1Code, "2026-08-14", "dinner", "Day 1"),
        makePublicMeal(day3Code, "2026-08-16", "lunch", "Day 3"),
      ] as never);

    try {
      const range = await getNutritionRange(
        {} as never,
        noopUsdaClient,
        "2026-08-14",
        "2026-08-16",
        { asOf: clock.asOf },
      );

      // Single batched DB read + single batched field envelope hydration across all 3 dates!
      expect(rowsSpy).toHaveBeenCalledTimes(1);
      expect(rowsSpy).toHaveBeenCalledWith(
        expect.anything(),
        {
          from: "2026-08-14",
          to: "2026-08-16",
        },
        { membersOnly: true },
      );
      expect(envelopeSpy).toHaveBeenCalledTimes(1);
      expect([...range.keys()]).toEqual([
        "2026-08-14",
        "2026-08-15",
        "2026-08-16",
      ]);

      // Day 1 (past legacy null): assumed_eaten -> counts in actual totals
      const day1 = range.get("2026-08-14")!;
      expect(day1.asOf).toEqual(clock.asOf);
      expect(day1.nextTransitionAt).toBeNull();
      expect(day1.people[0]?.totals.nutrition.kcal).toMatchObject({
        status: "complete",
        lower: 420,
      });
      expect(day1.people[0]?.foods[0]).toMatchObject({
        intakeState: "assumed_eaten",
        intakeIntent: null,
        intakeSource: "legacy_inferred",
      });

      // Day 2 (empty): present in Map with empty meals/people, no invented zero
      const day2 = range.get("2026-08-15")!;
      expect(day2).toEqual({
        asOf: clock.asOf,
        nextTransitionAt: null,
        meals: [],
        people: [],
      });

      // Day 3 (future planned): actual is unavailable/empty, projected is 550, nextTransitionAt is lunch time
      const day3 = range.get("2026-08-16")!;
      expect(day3.nextTransitionAt).toEqual(
        mealTargetTime("2026-08-16", "lunch"),
      );
      expect(day3.people[0]?.totals.nutrition.kcal).toEqual({
        status: "unavailable",
        reason: "empty",
      });
      expect(day3.people[0]?.projectedTotals.nutrition.kcal).toMatchObject({
        status: "complete",
        lower: 550,
      });

      // Inverted range returns empty Map without querying DB
      const inverted = await getNutritionRange(
        {} as never,
        noopUsdaClient,
        "2026-08-16",
        "2026-08-14",
        { asOf: clock.asOf },
      );
      expect(inverted.size).toBe(0);
      expect(rowsSpy).toHaveBeenCalledTimes(1);
    } finally {
      rowsSpy.mockRestore();
      envelopeSpy.mockRestore();
    }
  });

  it("overlaps envelope, product, ingredient, recipe decision, and USDA stages concurrently", async () => {
    const mealId = "00000000-0000-4000-8000-000000000101" as MealId;
    const mealCode = testShortcode("meal", "MEL-PAR1");
    const productId = "00000000-0000-4000-8000-000000000102" as ProductId;
    const productCode = testShortcode("product", "PRD-PAR1");
    const ingredientId = "00000000-0000-4000-8000-000000000103" as IngredientId;
    const ingredientCode = testShortcode("ingredient", "ING-PAR1");
    const eaterCode = testShortcode("ledgerParty", "LPY-PAR1");
    const recipeId = "00000000-0000-4000-8000-000000000104" as RecipeId;
    const recipeCode = testShortcode("recipe", "RCP-PAR1");
    const mealRecipeId = "00000000-0000-4000-8000-000000000105" as MealRecipeId;

    const started: string[] = [];
    const envelopeGate =
      Promise.withResolvers<Array<ReturnType<typeof makePublicMeal>>>();
    const productGate = Promise.withResolvers<{ data: unknown[] }>();
    const ingredientGate = Promise.withResolvers<unknown[]>();
    const decisionGate = Promise.withResolvers<Map<number, unknown>>();
    const usdaGate = Promise.withResolvers<unknown[]>();

    const envelopeSpy = vi
      .spyOn(publicRead, "publicFieldEnvelopeRows")
      .mockImplementation(() => {
        started.push("envelope");
        return envelopeGate.promise;
      });
    const productSpy = vi
      .spyOn(productScaffold, "get")
      .mockImplementation(() => {
        started.push("products");
        return productGate.promise as never;
      });
    const priceSpy = vi
      .spyOn(productPricing, "loadStoredCostingPrices")
      .mockResolvedValue(new Map());
    const ingredientSpy = vi
      .spyOn(ingredientWithFood, "getCostingIngredientsByIDs")
      .mockImplementation(() => {
        started.push("ingredients");
        return ingredientGate.promise as never;
      });
    const computeTotalsWithDecisions = vi.fn(() => {
      started.push("decisions");
      return decisionGate.promise as never;
    });
    const findFoodsBatch = vi.fn(() => {
      started.push("usda");
      return usdaGate.promise as never;
    });

    const now = new Date("2026-08-15T12:00:00Z");
    try {
      const pending = hydrateMealNutritionRows(
        {} as never,
        {
          meals: [
            {
              id: mealId,
              shortcode: mealCode,
              date: "2026-08-15",
              displayName: "Parallel meal",
              name: "Parallel meal",
              mealType: "lunch",
            },
          ],
          portions: [
            {
              mealId,
              eaterId: eaterCode,
              eaterName: "Synthetic Member",
              amount: { value: 1, unit: "serving" },
              confirmedAt: null,
              intakeIntent: "logged",
              intakeUpdatedAt: now,
              mealRecipeId,
              sourceMealId: mealCode,
              recipeInternalId: recipeId,
              recipeId: recipeCode,
              name: "Parallel soup",
              recipeTotals: null,
              totalsComputedAt: null,
              recipeYield: null,
              recipeServings: 2,
              scale: 1,
              decisions: { "row-garnish": { excluded: true } },
              decisionTotals: null,
              decisionTotalsComputedAt: null,
              actualYieldGrams: null,
              estimatedYieldGrams: null,
            },
          ],
          foods: [
            {
              entry: {
                id: "00000000-0000-4000-8000-000000000111" as MealFoodEntryId,
                mealId,
                ledgerPartyId:
                  "00000000-0000-4000-8000-000000000120" as LedgerPartyId,
                sourceKind: "product",
                ingredientId: null,
                productId,
                amountValue: 1,
                amountUnit: "each",
                name: "Product food",
                nutrients: null,
                isEstimate: false,
                evidence: null,
                intakeIntent: "logged",
                intakeUpdatedAt: now,
                createdAt: now,
                updatedAt: now,
                deletedAt: null,
              },
              eaterId: eaterCode,
              eaterName: "Synthetic Member",
              productId: productCode,
              productName: "Product food",
              productDeletedAt: null,
              ingredientId: null,
              ingredientName: null,
              ingredientDeletedAt: null,
            },
            {
              entry: {
                id: "00000000-0000-4000-8000-000000000112" as MealFoodEntryId,
                mealId,
                ledgerPartyId:
                  "00000000-0000-4000-8000-000000000120" as LedgerPartyId,
                sourceKind: "ingredient",
                ingredientId,
                productId: null,
                amountValue: 100,
                amountUnit: "g",
                name: "Ingredient food",
                nutrients: null,
                isEstimate: false,
                evidence: null,
                intakeIntent: "logged",
                intakeUpdatedAt: now,
                createdAt: now,
                updatedAt: now,
                deletedAt: null,
              },
              eaterId: eaterCode,
              eaterName: "Synthetic Member",
              productId: null,
              productName: null,
              productDeletedAt: null,
              ingredientId: ingredientCode,
              ingredientName: "Ingredient food",
              ingredientDeletedAt: null,
            },
            {
              entry: {
                id: "00000000-0000-4000-8000-000000000113" as MealFoodEntryId,
                mealId,
                ledgerPartyId:
                  "00000000-0000-4000-8000-000000000120" as LedgerPartyId,
                sourceKind: "manual",
                ingredientId: null,
                productId: null,
                amountValue: 100,
                amountUnit: "g",
                name: "Manual USDA food",
                nutrients: {
                  kcal: 200,
                  usda: {
                    food: { fdcId: 12345, dataTypeLabel: "Foundation" },
                    basis: { unit: "g", grams: 100 },
                  },
                } as never,
                isEstimate: false,
                evidence: null,
                intakeIntent: "logged",
                intakeUpdatedAt: now,
                createdAt: now,
                updatedAt: now,
                deletedAt: null,
              },
              eaterId: eaterCode,
              eaterName: "Synthetic Member",
              productId: null,
              productName: null,
              productDeletedAt: null,
              ingredientId: null,
              ingredientName: null,
              ingredientDeletedAt: null,
            },
          ],
        },
        { findFoodsBatch },
        { computeTotalsWithDecisions },
      );

      // Flush microtasks without resolving any gate: all 5 independent loaders must already be in flight.
      await Promise.resolve();
      expect(started).toEqual(
        expect.arrayContaining([
          "envelope",
          "products",
          "ingredients",
          "decisions",
          "usda",
        ]),
      );

      envelopeGate.resolve([
        makePublicMeal(mealCode, "2026-08-15", "lunch", "Parallel meal"),
      ]);
      productGate.resolve({ data: [] });
      ingredientGate.resolve([]);
      decisionGate.resolve(new Map([[0, batchTotals(600, 30)]]));
      usdaGate.resolve([]);

      const hydrated = await pending;
      expect(hydrated.mealsByInternalId.has(mealId)).toBe(true);
      expect(hydrated.decisionTotalsByMealRecipeId.has(mealRecipeId)).toBe(
        true,
      );
    } finally {
      envelopeSpy.mockRestore();
      productSpy.mockRestore();
      priceSpy.mockRestore();
      ingredientSpy.mockRestore();
    }
  });
});
