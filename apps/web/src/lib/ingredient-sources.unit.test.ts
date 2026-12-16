import { testShortcode } from "@cubby/schemas/testing";
import { expect, it } from "vite-plus/test";

import { ingredientSources } from "./ingredient-sources";
import { calculateFoodAmount } from "./meal-food-nutrition";
import { makeProduct } from "./recipe-costing.fixtures";

const amount = { value: 20, unit: "g" };
function summarize(products: ReturnType<typeof makeProduct>[]) {
  const { nutrition } = calculateFoodAmount(amount, {
    kind: "ingredient",
    ingredient: { product: products, naKinds: [] },
  }).totals;
  const sources = ingredientSources(products, amount, nutrition);
  return {
    kcal: nutrition.kcal,
    lows: sources
      .filter((s) => s.lowerFor.includes("kcal"))
      .map((s) => s.formulationKey)
      .sort(),
    highs: sources
      .filter((s) => s.upperFor.includes("kcal"))
      .map((s) => s.formulationKey)
      .sort(),
  };
}

it("preserves exact ties and excludes missing products regardless of order", () => {
  const products = [100, 100, 140, null].map((kcal, index) => ({
    ...makeProduct("Grain", {
      labelNutrition:
        kcal == null
          ? null
          : {
              servingGrams: 100,
              nutrients: { kcal },
              source: null,
            },
    }),
    id: testShortcode("product", `PRD-GRAIN${index}`),
  }));
  const result = summarize(products);
  expect(result).toMatchObject({
    kcal: {
      lower: 20,
      upper: 28,
      coverage: { alternativesCovered: 3, alternativesTotal: 4 },
    },
    lows: [products[0]!.id, products[1]!.id].sort(),
    highs: [products[2]!.id],
  });
  expect(summarize(products.reverse())).toEqual(result);
});

it("counts a linked generic reference once while leaving unlinked packages unknown", () => {
  const products = [1, 1, 2, null].map((id, index) => ({
    ...makeProduct("Fruit", {
      food:
        id == null
          ? null
          : {
              fdc_id: id,
              legacyFoodInfo: null,
              brandedFoodInfo: null,
              portionInfoRaw: [],
              foodInfo: { data_type: "foundation_food", description: "Fruit" },
              nutritionInfo: {
                nutrientSummary: [],
                nutrientsPer100: { "208": id === 1 ? 100 : 140 },
              },
            },
    }),
    id: testShortcode("product", `PRD-FRUIT${index}`),
  }));
  expect(summarize(products)).toMatchObject({
    kcal: {
      lower: 20,
      upper: 28,
      coverage: { alternativesCovered: 2, alternativesTotal: 3, mean: 24 },
    },
    lows: [[products[0]!.id, products[1]!.id].sort()[0]],
    highs: [products[2]!.id],
  });
});

it("keeps package suppliers separate within a single verified formulation", () => {
  const products = [100, 110].map((kcal, index) => ({
    ...makeProduct("Grain", {
      labelNutrition: {
        servingGrams: 100,
        nutrients: { kcal },
        source: null,
        formulation: {
          manufacturerReference: "grain",
          evidence: "Manufacturer",
        },
      },
    }),
    id: testShortcode("product", `PRD-GRAIN${index}`),
  }));
  const { nutrition } = calculateFoodAmount(amount, {
    kind: "ingredient",
    ingredient: { product: products, naKinds: [] },
  }).totals;
  const sources = ingredientSources(products, amount, nutrition);
  expect(sources).toHaveLength(1);
  expect(
    sources[0]!.supplies.map((s) => [
      s.lowerFor.includes("kcal"),
      s.upperFor.includes("kcal"),
    ]),
  ).toEqual([
    [true, false],
    [false, true],
  ]);
});
