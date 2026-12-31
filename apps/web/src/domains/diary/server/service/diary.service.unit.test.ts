import { mealFoodEntryId } from "@cubby/schemas/identifiers";
import type { MealNutritionFood } from "@cubby/schemas/meal";
import { testShortcode } from "@cubby/schemas/testing";
import { expect, it } from "vite-plus/test";

import { manualFoodTotals } from "~/lib/meal-food-nutrition";

import { diaryDay } from "./diary.service";

it("publishes the supported eaten amount on a day with rough and planned foods", () => {
  const date = "2026-06-18";
  const eater = {
    id: testShortcode("ledgerParty", "LPY-2D9F"),
    name: "Sample diner",
  };
  const nutrientTotals = (protein: number) => manualFoodTotals({ protein });
  const base: MealNutritionFood = {
    id: mealFoodEntryId.parse("00000000-0000-4000-8000-000000000001"),
    meal: {
      id: testShortcode("meal", "MEL-2AAA"),
      date,
      displayName: "Lunch",
      name: null,
      fields: {
        mealType: {
          current: {
            assignment: null,
            controls: { kind: "readonly", reason: "not_allowed" },
          },
          result: { kind: "missing" },
        },
      },
    },
    name: "Synthetic bowl",
    sourceKind: "manual",
    amount: null,
    grams: null,
    weight: { status: "unavailable", reason: "no_data" },
    batchShare: { status: "unavailable", reason: "no_data" },
    totals: nutrientTotals(35),
    nutrients: { protein: 35 },
    isEstimate: false,
    intakeState: "logged",
    intakeSource: "explicit",
    intakeIntent: null,
    nextTransitionAt: null,
  };

  const day = diaryDay({
    date,
    ledgerPartyId: eater.id,
    mealTypeByMealId: new Map(),
    coaching: { review: null, targets: null },
    summary: {
      asOf: new Date(`${date}T18:00:00Z`),
      nextTransitionAt: null,
      meals: [],
      people: [
        {
          eater,
          foods: [
            base,
            {
              ...base,
              isEstimate: true,
              totals: nutrientTotals(15),
              nutrients: { protein: 15 },
            },
            {
              ...base,
              intakeState: "planned",
              totals: nutrientTotals(20),
              nutrients: { protein: 20 },
            },
          ],
          totals: nutrientTotals(50),
          projectedTotals: nutrientTotals(70),
          hasEstimates: true,
          projectedHasEstimates: true,
          nextTransitionAt: null,
          meals: [],
        },
      ],
    },
  });

  expect(day).toMatchObject({
    certainNutrition: { protein: 35 },
    nutrition: { protein: 50 },
    projectedNutrition: { protein: 70 },
    hasEstimates: true,
  });
});
