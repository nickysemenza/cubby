import type { MeasureEstimate } from "@cubby/schemas/nutrition";
import { describe, expect, it } from "vite-plus/test";

import {
  amountRange,
  assessMealGoal,
  headroomText,
  mealEstimateText,
  mealMeasureNotes,
  mealMeasureText,
  preparationYieldText,
  supportedNutritionBounds,
} from "./meal-measurement";

const range = (lower: number, upper: number | null): MeasureEstimate => ({
  status: "complete",
  lower,
  upper,
  coverage: { covered: 1, total: 1 },
});
const supported = { fullySupported: true, supportedLower: null };

describe("meal measurements", () => {
  it("shows both sides of a goal boundary before rounding", () => {
    const estimate = range(99.98, 100.02);
    expect(mealEstimateText(estimate, "macro", "g", { target: 100 })).toEqual({
      text: "99.98–100.02 g",
      spoken: "99.98 to 100.02 grams",
    });
    const goal = assessMealGoal(estimate, 100, supported);
    expect(goal.status).toBe("May have reached goal");
    expect(headroomText(goal.headroom!, "macro", "g")).toBe(
      "0.02 g over to 0.02 g left",
    );
    expect(assessMealGoal(range(100, 101), 100, supported).status).toBe(
      "Goal reached",
    );
    expect(assessMealGoal(range(95, 100), 100, supported).status).toBe(
      "May have reached goal",
    );
    expect(assessMealGoal(range(95, 99), 100, supported).status).toBe(
      "Below goal",
    );
  });

  it("subtracts both endpoints and keeps overage signed", () => {
    const normal = assessMealGoal(range(550, 700), 2000, supported);
    expect(normal.headroom).toEqual({ lower: 1300, upper: 1450 });
    expect(headroomText(normal.headroom!, "kcal", "kcal")).toBe(
      "1,300–1,450 kcal left",
    );
    const over = assessMealGoal(range(2100, 2200), 2000, supported);
    expect(over.headroom).toEqual({ lower: -200, upper: -100 });
    expect(headroomText(over.headroom!, "kcal", "kcal")).toBe(
      "100–200 kcal over",
    );
  });

  it("distinguishes collapsed ranges, true zero, and pending or unavailable data", () => {
    expect(amountRange(82.8, 83.2, 0)).toEqual({
      text: "≈83",
      spoken: "approximately 83",
    });
    expect(amountRange(0, 0, 1).text).toBe("0");
    expect(amountRange(0.01, 0.01, 1).text).toBe("<0.1");
    expect(
      mealEstimateText(
        { status: "pending", reason: "totals_stale" },
        "macro",
        "g",
      ).text,
    ).toBe("Stale");
    expect(
      mealEstimateText(
        { status: "unavailable", reason: "no_data" },
        "macro",
        "g",
      ).text,
    ).toBe("No data");
  });

  it("keeps the USDA estimate in the subtotal without treating it as an exact point", () => {
    const estimate: MeasureEstimate = {
      status: "complete",
      lower: 4,
      upper: null,
      coverage: { covered: 1, total: 1, supplementFdcIds: [1234] },
    };
    expect(mealEstimateText(estimate, "macro", "g").text).toBe(
      "4 g · Includes USDA estimate · FDC 1234",
    );
    expect(supportedNutritionBounds(estimate)).toBeNull();
  });

  it("flags a proxy point with complete contributor coverage and withholds automatic decisions", () => {
    const coverage = {
      covered: 1,
      total: 1,
      alternativesCovered: 1,
      alternativesTotal: 4,
      mean: 120,
    };
    const proxy: MeasureEstimate = {
      status: "complete",
      lower: 120,
      upper: null,
      coverage,
    };
    expect(mealEstimateText(proxy, "macro", "g").text).toBe(
      "120 g · Proxy 1/4",
    );
    expect(assessMealGoal(proxy, 100, supported)).toEqual({
      status: "Goal status uncertain",
      headroom: null,
    });
    expect(supportedNutritionBounds(proxy)).toBeNull();
    expect(supportedNutritionBounds(range(80, 120))).toEqual({
      lower: 80,
      upper: 120,
    });
    expect(supportedNutritionBounds(range(0, null))).toEqual({
      lower: 0,
      upper: null,
    });
  });

  it("keeps ranges in the figures and says shared qualifiers once", () => {
    const covered = (covered: number, total: number): MeasureEstimate => ({
      status: "complete",
      lower: 20,
      upper: 24,
      coverage: {
        covered: 1,
        total: 1,
        alternativesCovered: covered,
        alternativesTotal: total,
      },
    });
    const protein = covered(4, 7);
    expect(mealMeasureText(protein, "protein").text).toBe("20–24 g");
    expect(
      mealMeasureNotes([
        { measure: "protein", estimate: protein },
        { measure: "fat", estimate: covered(4, 7) },
      ]),
    ).toEqual(["Coverage 4/7"]);
    expect(
      mealMeasureNotes(
        [
          { measure: "protein", estimate: protein },
          { measure: "fat", estimate: covered(3, 7) },
          { measure: "carbs", estimate: covered(1, 4) },
          { measure: "kcal", estimate: range(100, null) },
        ],
        true,
      ),
    ).toEqual([
      "Proxy 1/4 (carbs)",
      "Coverage 3/7 to 4/7 (protein, fat)",
      "Rough estimate",
    ]);
  });

  it("marks known subtotals on the figure and keeps cost and yield ranges", () => {
    const subtotal: MeasureEstimate = {
      status: "partial",
      lower: 1.2,
      upper: 1.4,
      coverage: { covered: 1, total: 2 },
    };
    expect(mealMeasureText(subtotal, "cost")).toEqual({
      text: "$1.20–$1.40+",
      spoken: "$1.20 to $1.40, known subtotal",
    });
    expect(
      mealMeasureText({ ...subtotal, lower: 300, upper: 340 }, "kcal").text,
    ).toBe("300–340+ kcal");
    expect(
      preparationYieldText({
        kind: "recipe",
        lowerGrams: 1150,
        upperGrams: 1250,
      }),
    ).toBe("Made 1,150–1,250 g, from the recipe");
  });
});
