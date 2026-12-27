import { mealRecipeId } from "@cubby/schemas/identifiers";
import type {
  MealRecipePreparationOut,
  MealRecipePreparationPortionOut,
} from "@cubby/schemas/meal";
import { testShortcode } from "@cubby/schemas/testing";

import { manualFoodTotals } from "~/lib/meal-food-nutrition";

import { computeDiaryPersonBudget } from "./diary-model";

export const DINERS = [
  { id: testShortcode("ledgerParty", "PTY-2AAA"), name: "Alex" },
  { id: testShortcode("ledgerParty", "PTY-2BBB"), name: "Sam" },
  { id: testShortcode("ledgerParty", "PTY-2CCC"), name: "Robin" },
] as const;
export const DINNER = testShortcode("meal", "MEL-2AAA");
export const LUNCH = testShortcode("meal", "MEL-2BBB");

/** A 600 g synthetic batch with 1,200 kcal. */
export const preparationFixture = (
  overrides: Partial<MealRecipePreparationOut> = {},
): MealRecipePreparationOut => ({
  mealRecipeId: mealRecipeId.parse("00000000-0000-4000-8000-000000000001"),
  preparedHere: true,
  sourceMeal: { id: DINNER, date: "2026-06-15", displayName: "Dinner" },
  recipe: { id: testShortcode("recipe", "RCP-2AAA"), name: "Synthetic stew" },
  scale: 1,
  recipeServings: 4,
  recipeYield: null,
  estimatedYieldGrams: null,
  actualYieldGrams: 600,
  sharedGrams: 0,
  closedAt: null,
  yieldBasis: { kind: "actual", lowerGrams: 600, upperGrams: null },
  totals: manualFoodTotals({ kcal: 1200, protein: 60 }),
  sourceSummary: null,
  portions: [],
  ...overrides,
});

export const portionFixture = (
  eater: (typeof DINERS)[number],
  mealId: typeof DINNER,
  grams: number | null,
): MealRecipePreparationPortionOut => ({
  targetMeal: { id: mealId, date: "2026-06-15", displayName: "Meal" },
  eater: { ...eater, kind: "member" },
  amount: { value: grams ?? 1, unit: grams == null ? "serving" : "g" },
  grams,
  weight:
    grams == null
      ? { status: "unavailable", reason: "no_data" }
      : {
          status: "complete",
          lower: grams,
          upper: null,
          coverage: { covered: 1, total: 1 },
        },
  batchShare: { status: "unavailable", reason: "no_data" },
  confirmedAt: null,
  intakeIntent: "planned",
  intakeState: "planned",
  intakeSource: "explicit",
  nextTransitionAt: null,
  servedHere: mealId === DINNER,
  totals: manualFoodTotals({ kcal: (grams ?? 0) * 2 }),
});

/** Diners with nothing eaten yet, so the target is what remains. */
export const budgetsFixture = (...kcal: (number | null)[]) =>
  kcal.map((target, index) =>
    computeDiaryPersonBudget(null, DINERS[index]!, {
      kcal: target,
      protein: 100,
      carbs: null,
      fat: null,
      fiber: null,
      source: "program",
    }),
  );
