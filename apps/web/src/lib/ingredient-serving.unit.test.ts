import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { ingredientServingComparison } from "./ingredient-serving";
import { makeProduct } from "./recipe-costing.fixtures";

describe("ingredient package servings", () => {
  it("combines each label's own serving without mixing grams and nutrients", () => {
    const first = makeProduct("Example cereal A", {
      labelNutrition: {
        servingGrams: 30,
        nutrients: { kcal: 120, protein: 4 },
        source: null,
      },
      mappings: [
        { a: { value: 1, unit: "each" }, b: { value: 300, unit: "g" } },
      ],
    });
    const second = {
      ...makeProduct("Example cereal B", {
        labelNutrition: {
          servingGrams: 60,
          nutrients: { kcal: 250, protein: 9 },
          source: null,
        },
        mappings: [
          { a: { value: 1, unit: "each" }, b: { value: 600, unit: "g" } },
        ],
      }),
      id: testShortcode("product", "PRD-SECND"),
    };
    const serving = ingredientServingComparison({
      product: [first, second],
      naKinds: [],
    });
    expect(serving?.weight).toMatchObject({ lower: 30, upper: 60 });
    expect(serving?.nutrition.kcal).toMatchObject({
      lower: 120,
      upper: 250,
      coverage: { alternativesCovered: 2, alternativesTotal: 2 },
    });
    expect(serving?.nutrition.protein).toMatchObject({ lower: 4, upper: 9 });
    expect(serving?.products[0]?.weight).toMatchObject({
      lower: 30,
      upper: null,
    });
    expect(serving?.products[1]?.lowerFor).not.toContain("kcal");
    expect(serving?.products[1]?.upperFor).toContain("kcal");
  });

  it("keeps a package with no serving size uncovered", () => {
    const known = makeProduct("Example labeled cereal", {
      labelNutrition: {
        servingGrams: 30,
        nutrients: { kcal: 120 },
        source: null,
      },
    });
    const unknown = {
      ...makeProduct("Example unmeasured package", {
        mappings: [
          { a: { value: 1, unit: "each" }, b: { value: 300, unit: "g" } },
        ],
        nutrientsPer100: { "208": 400 },
      }),
      id: testShortcode("product", "PRD-UNKWN"),
    };
    const serving = ingredientServingComparison({
      product: [known, unknown],
      naKinds: [],
    });
    expect(serving?.nutrition.kcal).toMatchObject({
      lower: 120,
      coverage: { alternativesCovered: 1, alternativesTotal: 2 },
    });
    expect(serving?.products[1]?.nutrition.kcal.status).toBe("unavailable");
    expect(
      ingredientServingComparison({ product: [unknown], naKinds: [] }),
    ).toBeUndefined();
  });
});
