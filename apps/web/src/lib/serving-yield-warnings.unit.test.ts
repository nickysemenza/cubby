import { describe, expect, it } from "vite-plus/test";

import { servingYieldWarnings } from "./serving-yield-warnings";

const codes = (batch: Parameters<typeof servingYieldWarnings>[0]) =>
  servingYieldWarnings(batch).map((warning) => warning.code);

describe("servingYieldWarnings", () => {
  it.each([
    [9.9, ["serving_weight_low"]],
    [10, []],
    [400, []],
    [2000, []],
    [2001, ["serving_weight_high"]],
  ])("judges a %s g serving", (perServing, expected) => {
    expect(codes({ servings: 4, yieldGrams: perServing * 4 })).toEqual(
      expected,
    );
  });

  it.each([
    [499, ["actual_yield_low"]],
    [500, []],
    [2000, []],
    [2001, ["actual_yield_high"]],
  ])(
    "compares a weighed yield of %s g with an expected 1,000 g",
    (actual, expected) => {
      expect(
        codes({
          servings: 4,
          yieldGrams: actual,
          expectedYieldGrams: 1000,
          actualYieldGrams: actual,
        }),
      ).toEqual(expected);
    },
  );

  it("needs a batch weight only when someone is served by weight", () => {
    expect(codes({ servings: 4, yieldGrams: null })).toEqual([]);
    expect(
      codes({ servings: 4, yieldGrams: null, portionedByWeight: true }),
    ).toEqual(["yield_missing"]);
  });

  it("stays quiet when there is nothing to compare", () => {
    expect(codes({ servings: null, yieldGrams: 5 })).toEqual([]);
    expect(
      codes({
        servings: 2,
        yieldGrams: 600,
        expectedYieldGrams: null,
        actualYieldGrams: 600,
      }),
    ).toEqual([]);
  });
});
