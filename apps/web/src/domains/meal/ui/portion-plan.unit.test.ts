import { describe, expect, it } from "vite-plus/test";

import { manualFoodTotals } from "~/lib/meal-food-nutrition";

import {
  planPortions,
  portionDrafts,
  portionLeftover,
  portionRequest,
  portionSupply,
} from "./portion-plan";
import {
  budgetsFixture,
  DINERS,
  DINNER,
  LUNCH,
  portionFixture,
  preparationFixture,
} from "./portion-plan.fixtures";

const request = (
  overrides: Parameters<typeof preparationFixture>[0] = {},
  budgets = budgetsFixture(300, 300),
  sharedGrams = 0,
) => {
  const preparation = preparationFixture(overrides);
  return portionRequest(
    preparation,
    portionSupply(preparation, {
      targetMealId: DINNER,
      eaterIds: new Set(budgets.map(({ eater }) => eater.id)),
      sharedGrams,
    }),
    budgets,
  );
};

describe("portion plans", () => {
  it("fits budgets with leftovers and divides everything only when asked", () => {
    expect(planPortions(request(), "fit_budgets")).toEqual({
      status: "planned",
      amounts: [150, 150],
      leftover: 300,
    });
    expect(planPortions(request(), "divide_by_budget")).toEqual({
      status: "planned",
      amounts: [300, 300],
      leftover: 0,
    });
  });

  it("holds back guests, other meals and other eaters, but not the portions being replaced", () => {
    const [alex, , robin] = DINERS;
    const input = request(
      {
        portions: [
          portionFixture(alex, DINNER, 250),
          portionFixture(robin, DINNER, 100),
          portionFixture(alex, LUNCH, 200),
          {
            ...portionFixture(robin, LUNCH, 150),
            intakeState: "skipped",
          },
        ],
      },
      undefined,
      50,
    );
    expect(input.committed).toEqual({ lower: 350, upper: 350 });
    expect(portionLeftover(input, 100)).toMatchObject({ lower: 150 });
  });

  it("blocks plans on an unweighed earlier portion and says leftovers are unknown", () => {
    const input = request({
      portions: [portionFixture(DINERS[0], LUNCH, null)],
    });
    for (const intent of ["fit_budgets", "divide_by_budget"] as const)
      expect(planPortions(input, intent)).toMatchObject({
        status: "unsupported",
        reason: "amount_unknown",
      });
    expect(portionLeftover(input, 0)).toBeUndefined();
  });

  it("does not fit against missing or stale calories, but still divides", () => {
    for (const totals of [
      manualFoodTotals({ protein: 60 }),
      { ...manualFoodTotals({ kcal: 1200 }), stale: true },
    ]) {
      const input = request({ totals });
      expect(planPortions(input, "fit_budgets")).toMatchObject({
        reason: "calories_unknown",
      });
      expect(planPortions(input, "divide_by_budget").status).toBe("planned");
    }
    expect(
      planPortions(request({}, budgetsFixture(300, null)), "fit_budgets"),
    ).toMatchObject({ reason: "budgets_unknown" });
  });

  it("plans in servings without a gram yield, for three diners", () => {
    const budgets = budgetsFixture(300, 150, 0);
    const input = request(
      {
        scale: 2,
        recipeServings: 2,
        actualYieldGrams: null,
        yieldBasis: { kind: "missing", lowerGrams: null, upperGrams: null },
      },
      budgets,
    );
    const plan = planPortions(input, "fit_budgets");
    expect(plan).toEqual({
      status: "planned",
      amounts: [1, 0.5, 0],
      leftover: 2.5,
    });
    if (plan.status !== "planned") return;
    expect(portionDrafts(plan, budgets)).toEqual({
      [DINERS[0].id]: "1",
      [DINERS[1].id]: "0.5",
      [DINERS[2].id]: "",
    });
  });

  it("counts an earlier share in servings when the batch has no weight", () => {
    const input = request({
      scale: 1,
      recipeServings: 4,
      actualYieldGrams: null,
      yieldBasis: { kind: "missing", lowerGrams: null, upperGrams: null },
      portions: [
        {
          ...portionFixture(DINERS[0], LUNCH, null),
          amount: { value: 1, unit: "slice" },
          batchShare: {
            status: "complete",
            lower: 0.25,
            upper: null,
            coverage: { covered: 1, total: 1 },
          },
        },
      ],
    });
    expect(input.unit).toBe("serving");
    expect(portionLeftover(input, 2)?.lower).toBe(1);
  });

  it("takes a promised serving from the same end of a ranged yield", () => {
    const threeServings = {
      ...portionFixture(DINERS[0], LUNCH, null),
      amount: { value: 3, unit: "serving" },
      weight: {
        status: "complete" as const,
        lower: 375,
        upper: 525,
        coverage: { covered: 1, total: 1 },
      },
      batchShare: {
        status: "complete" as const,
        lower: 0.75,
        upper: null,
        coverage: { covered: 1, total: 1 },
      },
    };
    const input = request({
      actualYieldGrams: null,
      yieldBasis: { kind: "estimated", lowerGrams: 500, upperGrams: 700 },
      portions: [threeServings, portionFixture(DINERS[2], LUNCH, 25)],
    });
    // One serving stays whatever the batch weighed, less the weighed portion.
    expect(portionLeftover(input, 0)).toEqual({ lower: 100, upper: 150 });
    expect(planPortions(input, "fit_budgets")).toMatchObject({
      status: "planned",
      amounts: [50, 50],
    });
  });

  it("reports a ranged yield by its least leftover", () => {
    const input = request({
      actualYieldGrams: null,
      yieldBasis: { kind: "estimated", lowerGrams: 500, upperGrams: 700 },
    });
    expect(portionLeftover(input, 200)).toEqual({ lower: 300, upper: 500 });
    expect(planPortions(input, "divide_by_budget")).toMatchObject({
      reason: "amount_ranged",
    });
  });
});
