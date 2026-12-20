import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { mealFoodEntryId, mealRecipeId } from "@cubby/schemas/identifiers";
import type {
  MealNutritionFood,
  MealNutritionPerson,
} from "@cubby/schemas/meal";
import { buildNutrition, withMacros } from "@cubby/schemas/nutrition";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { fieldValueFixture } from "~/entity/fields/field-envelope.fixtures";

import {
  computeBudgetImpact,
  deltaFromTotals,
  pointDelta,
  computeDiaryPersonBudget,
  extractRecentAndFrequentFoods,
  impliedMacroKcal,
  parseVoiceOrTextFoodEstimate,
  suggestBalancedPortionGrams,
  type DiaryTargets,
} from "./diary-model";

const mealTypeSchema =
  entityFieldEnvelopeSchemas.meal.detail.shape.fields.shape.mealType;

const ALEX = { id: testShortcode("ledgerParty", "PTY-2AAA"), name: "Alex" };
const SAM = { id: testShortcode("ledgerParty", "PTY-2BBB"), name: "Sam" };
const MEAL_LUNCH = testShortcode("meal", "MEL-2AAA");
const MEAL_DINNER = testShortcode("meal", "MEL-2BBB");
const PROD_YOGURT = testShortcode("product", "PRD-2AAA");
const RECIPE_CHILI = testShortcode("recipe", "RCP-2AAA");

function completeTotals(macros: {
  kcal: number;
  protein: number;
  carbs: number;
  fat: number;
  fiber?: number;
}) {
  return withMacros({
    cost: { status: "unavailable", reason: "empty" },
    nutrition: buildNutrition((key) => {
      if (key === "kcal")
        return {
          status: "complete",
          lower: macros.kcal,
          upper: null,
          coverage: { covered: 1, total: 1 },
        };
      if (key === "protein")
        return {
          status: "complete",
          lower: macros.protein,
          upper: null,
          coverage: { covered: 1, total: 1 },
        };
      if (key === "carbs")
        return {
          status: "complete",
          lower: macros.carbs,
          upper: null,
          coverage: { covered: 1, total: 1 },
        };
      if (key === "fat")
        return {
          status: "complete",
          lower: macros.fat,
          upper: null,
          coverage: { covered: 1, total: 1 },
        };
      if (key === "fiber" && macros.fiber != null)
        return {
          status: "complete",
          lower: macros.fiber,
          upper: null,
          coverage: { covered: 1, total: 1 },
        };
      return { status: "unavailable", reason: "no_data" };
    }),
  });
}

function unavailableTotals() {
  return withMacros({
    cost: { status: "unavailable", reason: "empty" },
    nutrition: buildNutrition(() => ({
      status: "unavailable",
      reason: "no_data",
    })),
  });
}

function makeMealRef(
  id: typeof MEAL_LUNCH,
  date: string,
  mealType: "breakfast" | "lunch" | "dinner" | "snack" | null,
  name: string | null = null,
) {
  return {
    id,
    date,
    displayName: name ?? mealType ?? date,
    name,
    fields: {
      mealType: fieldValueFixture(mealTypeSchema, mealType),
    },
  };
}

const MFE_2 = mealFoodEntryId.parse("00000000-0000-4000-8000-000000000002");
const MFE_3 = mealFoodEntryId.parse("00000000-0000-4000-8000-000000000003");
const MFE_4 = mealFoodEntryId.parse("00000000-0000-4000-8000-000000000004");
const MFE_5 = mealFoodEntryId.parse("00000000-0000-4000-8000-000000000005");
const MR_2 = mealRecipeId.parse("00000000-0000-4000-8000-000000000102");

describe("diary-model", () => {
  it("separates logged vs projected budgets and never equates missing nutrients with zero", () => {
    const targets: DiaryTargets = {
      kcal: 2000,
      protein: 150,
      carbs: 200,
      fat: 65,
      fiber: 30,
      source: "program",
    };

    const loggedLunch: MealNutritionFood = {
      intakeState: "logged",
      intakeIntent: null,
      intakeSource: "explicit",
      nextTransitionAt: null,
      sourceKind: "manual",
      id: MFE_2,
      meal: makeMealRef(MEAL_LUNCH, "2026-06-15", "lunch"),
      name: "Chicken bowl",
      amount: null,
      grams: null,
      weight: { status: "unavailable", reason: "no_data" },
      batchShare: { status: "unavailable", reason: "no_data" },
      totals: completeTotals({ kcal: 600, protein: 50, carbs: 60, fat: 18 }),
      isEstimate: true,
      nutrients: { kcal: 600, protein: 50, carbs: 60, fat: 18 },
    };

    const plannedDinner: MealNutritionFood = {
      intakeState: "planned",
      intakeIntent: null,
      intakeSource: "explicit",
      nextTransitionAt: null,
      sourceKind: "recipe",
      mealRecipeId: MR_2,
      recipeId: RECIPE_CHILI,
      sourceMealId: MEAL_DINNER,
      meal: makeMealRef(MEAL_DINNER, "2026-06-15", "dinner"),
      name: "Chili",
      amount: { value: 350, unit: "g" },
      grams: 350,
      weight: {
        status: "complete",
        lower: 350,
        upper: null,
        coverage: { covered: 1, total: 1 },
      },
      batchShare: { status: "unavailable", reason: "no_data" },
      totals: completeTotals({ kcal: 500, protein: 40, carbs: 45, fat: 15 }),
      isEstimate: false,
    };

    const person: MealNutritionPerson = {
      eater: ALEX,
      totals: loggedLunch.totals,
      projectedTotals: loggedLunch.totals,
      projectedHasEstimates: true,
      nextTransitionAt: null,
      hasEstimates: true,
      meals: [],
      foods: [loggedLunch, plannedDinner],
    };

    const budget = computeDiaryPersonBudget(person, ALEX, targets);

    expect(budget.macros.kcal.actual).toMatchObject({
      status: "complete",
      lower: 600,
    });
    expect(budget.macros.kcal.projected).toMatchObject({
      status: "complete",
      lower: 1100,
    });
    expect(budget.macros.kcal.actualGoal).toEqual({
      status: "Goal status uncertain",
      headroom: null,
    });
    expect(budget.macros.kcal.projectedGoal?.headroom).toEqual({
      lower: null,
      upper: 1500,
    });
    expect(budget.macros.fiber.actual).toMatchObject({ status: "unavailable" });
    expect(suggestBalancedPortionGrams(400, [budget]).size).toBe(0);
    expect(budget.counts.logged).toBe(1);
    expect(budget.counts.planned).toBe(1);
    expect(budget.hasEstimates).toBe(true);
    expect(budget.completeness).toBe("in_progress");

    // Missing nutrition on a logged food must remain null (never 0) and mark partial/missing.
    const missingFood: MealNutritionFood = {
      intakeState: "logged",
      intakeIntent: null,
      intakeSource: "explicit",
      nextTransitionAt: null,
      sourceKind: "product",
      id: MFE_3,
      productId: PROD_YOGURT,
      meal: makeMealRef(MEAL_LUNCH, "2026-06-15", "lunch"),
      name: "Unmapped snack",
      amount: { value: 1, unit: "serving" },
      grams: null,
      weight: { status: "unavailable", reason: "no_data" },
      batchShare: { status: "unavailable", reason: "no_data" },
      totals: unavailableTotals(),
      isEstimate: false,
    };
    const missingBudget = computeDiaryPersonBudget(
      { foods: [missingFood] },
      ALEX,
      targets,
    );
    expect(missingBudget.macros.kcal.actual).toMatchObject({
      status: "unavailable",
    });
    expect(missingBudget.macros.kcal.actualGoal?.headroom).toBeNull();

    const partialBudget = computeDiaryPersonBudget(
      { foods: [missingFood, { ...loggedLunch, isEstimate: false }] },
      ALEX,
      { ...targets, kcal: 500 },
    );
    expect(partialBudget.macros.kcal.actual).toMatchObject({
      status: "partial",
      lower: 600,
    });
    expect(partialBudget.macros.kcal.actualGoal).toEqual({
      status: "Goal reached",
      headroom: { lower: null, upper: -100 },
    });
    expect(missingBudget.completeness).toBe("partial_nutrients");
  });

  it("parses spoken/natural food notes without inventing unstated macros", () => {
    const parsed = parseVoiceOrTextFoodEstimate(
      "200g Greek yogurt 180 kcal 18p 10c 5f and 1 banana",
    );
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      name: "Greek yogurt",
      amount: { value: 200, unit: "g" },
      kcal: "180",
      protein: "18",
      carbs: "10",
      fat: "5",
      hasParsedMacros: true,
      isEstimate: true,
    });
    expect(parsed[1]).toMatchObject({
      name: "Banana",
      amount: { value: 1, unit: "each" },
      kcal: "",
      protein: "",
      hasParsedMacros: false,
      isEstimate: true,
    });
  });

  it("balances shared portion grams proportionally to both members' remaining calorie budgets", () => {
    const alexBudget = computeDiaryPersonBudget(null, ALEX, {
      kcal: 2400,
      protein: 160,
      carbs: null,
      fat: null,
      fiber: null,
      source: "program",
    });
    const samBudget = computeDiaryPersonBudget(null, SAM, {
      kcal: 1200,
      protein: 100,
      carbs: null,
      fat: null,
      fiber: null,
      source: "program",
    });

    const split = suggestBalancedPortionGrams(600, [alexBudget, samBudget]);
    expect(split.get(ALEX.id)).toBe(400);
    expect(split.get(SAM.id)).toBe(200);

    const impact = computeBudgetImpact(alexBudget, pointDelta(550, 42));
    expect(impact.kcal.estimate).toMatchObject({
      status: "complete",
      lower: 550,
    });
    expect(impact.kcal.goal?.headroom).toEqual({ lower: 1850, upper: 1850 });
    expect(impact.protein.goal?.headroom).toEqual({ lower: 118, upper: 118 });
  });

  it("keeps last-good numbers while excluding stale intake from supported headroom", () => {
    const totals = {
      ...completeTotals({ kcal: 500, protein: 20, carbs: 30, fat: 15 }),
      stale: true,
    };
    const food: MealNutritionFood = {
      intakeState: "logged",
      intakeIntent: null,
      intakeSource: "explicit",
      nextTransitionAt: null,
      sourceKind: "manual",
      id: MFE_2,
      meal: makeMealRef(MEAL_LUNCH, "2026-06-15", "lunch"),
      name: "Synthetic meal",
      amount: null,
      grams: null,
      weight: { status: "unavailable", reason: "no_data" },
      batchShare: { status: "unavailable", reason: "no_data" },
      totals,
      isEstimate: false,
      nutrients: { kcal: 500, protein: 20 },
    };
    const prior = computeDiaryPersonBudget({ foods: [food] }, ALEX, undefined);
    const impact = computeBudgetImpact(prior, pointDelta(100, 10));
    expect(impact.kcal.estimate).toMatchObject({ lower: 600 });
    expect(impact.kcal.evidence).toMatchObject({
      fullySupported: false,
      supportedLower: 100,
    });
    const added = computeBudgetImpact(
      computeDiaryPersonBudget(null, ALEX, undefined),
      deltaFromTotals(totals),
      2,
    );
    expect(added.kcal.estimate).toMatchObject({ lower: 1000 });
    expect(added.kcal.evidence).toMatchObject({
      fullySupported: false,
      supportedLower: null,
    });
  });

  it("extracts recent and frequent foods deduplicated across meals", () => {
    const { recent, frequent } = extractRecentAndFrequentFoods(
      [
        {
          id: MEAL_LUNCH,
          date: "2026-06-14",
          recipes: [],
          foodEntries: [
            {
              id: MFE_4,
              mealId: MEAL_LUNCH,
              intakeIntent: null,
              intakeUpdatedAt: null,
              sourceKind: "product",
              ledgerPartyId: ALEX.id,
              eater: ALEX,
              productId: PROD_YOGURT,
              ingredientId: null,
              name: "Plain Greek Yogurt",
              amount: { value: 170, unit: "g" },
              nutrients: null,
              isEstimate: false,
              createdAt: new Date("2026-06-14T12:00:00Z"),
              updatedAt: new Date("2026-06-14T12:00:00Z"),
            },
          ],
        },
        {
          id: MEAL_DINNER,
          date: "2026-06-15",
          recipes: [],
          foodEntries: [
            {
              id: MFE_5,
              mealId: MEAL_DINNER,
              intakeIntent: null,
              intakeUpdatedAt: null,
              sourceKind: "product",
              ledgerPartyId: ALEX.id,
              eater: ALEX,
              productId: PROD_YOGURT,
              ingredientId: null,
              name: "Plain Greek Yogurt",
              amount: { value: 200, unit: "g" },
              nutrients: null,
              isEstimate: false,
              createdAt: new Date("2026-06-15T12:00:00Z"),
              updatedAt: new Date("2026-06-15T12:00:00Z"),
            },
          ],
        },
      ],
      ALEX.id,
    );

    expect(frequent).toHaveLength(1);
    expect(frequent[0]).toMatchObject({
      sourceKind: "product",
      name: "Plain Greek Yogurt",
      count: 2,
      lastDate: "2026-06-15",
      amount: { value: 200, unit: "g" },
    });
    expect(recent[0]?.key).toBe(frequent[0]?.key);
  });

  it("computes macro-implied calories accurately", () => {
    expect(impliedMacroKcal({ protein: 30, carbs: 50, fat: 15 })).toBe(455);
    expect(
      impliedMacroKcal({ protein: null, carbs: null, fat: null }),
    ).toBeNull();
  });
});
