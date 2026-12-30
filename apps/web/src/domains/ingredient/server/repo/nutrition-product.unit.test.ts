import { rawProductWithMappingsAndFood } from "@cubby/schemas/product-raw-read";
import { testShortcode } from "@cubby/schemas/testing";
import { foodSummary } from "@cubby/schemas/usda-food";
import { describe, expect, it } from "vite-plus/test";

import { mock } from "~/lib/test/mock-schema";

import {
  buildIngredientNutritionProduct,
  selectNutritionProduct,
} from "./nutrition-product";

// `food.nutritionInfo` is required once `food` is non-null, so the selection is
// really gated on `food` being present at all.
const productWithFood = (shortcode: string, price: number | null) =>
  mock(rawProductWithMappingsAndFood, {
    seed: 1,
    overrides: {
      id: testShortcode("product", shortcode),
      price,
      externalIds: [],
      labelNutrition: null,
      food: mock(foodSummary, {
        seed: 3,
        overrides: {
          nutritionInfo: { nutrientSummary: [], nutrientsPer100: {} },
        },
      }),
    },
  });

const productWithoutFood = (shortcode: string, price: number | null) =>
  mock(rawProductWithMappingsAndFood, {
    seed: 2,
    overrides: {
      id: testShortcode("product", shortcode),
      price,
      externalIds: [],
      food: null,
      labelNutrition: null,
    },
  });

const productWithLabel = (shortcode: string, price: number | null) =>
  mock(rawProductWithMappingsAndFood, {
    seed: 4,
    overrides: {
      id: testShortcode("product", shortcode),
      price,
      externalIds: [],
      food: null,
      labelNutrition: {
        servingGrams: 44,
        nutrients: { kcal: 120 },
        source: null,
      },
    },
  });

describe("selectNutritionProduct", () => {
  it("requires exactly one linked product, even if only one carries nutrition", () => {
    const usda = productWithFood("PRD-AAAA", null);
    const label = productWithLabel("PRD-BBBB", 5);
    const other = productWithoutFood("PRD-CCCC", 9.99);
    expect(selectNutritionProduct([])).toBeUndefined();
    expect(selectNutritionProduct([usda, label])).toBeUndefined();
    expect(selectNutritionProduct([label, other])).toBeUndefined();
    expect(buildIngredientNutritionProduct([label, other])).toBeNull();
  });

  it("accepts a single labelled or USDA-mapped product regardless of price", () => {
    const usda = productWithFood("PRD-AAAA", null);
    const label = productWithLabel("PRD-BBBB", null);
    expect(selectNutritionProduct([usda])).toBe(usda);
    expect(selectNutritionProduct([label])).toBe(label);
  });

  it("refuses a single product without nutrition", () => {
    expect(
      selectNutritionProduct([productWithoutFood("PRD-CCCC", 5)]),
    ).toBeUndefined();
  });
});

describe("buildIngredientNutritionProduct", () => {
  it("is null when no product carries nutrition", () => {
    expect(
      buildIngredientNutritionProduct([productWithoutFood("PRD-LLLL", 1)]),
    ).toBeNull();
  });

  it("names the chosen product and carries its label display", () => {
    const labelled = productWithLabel("PRD-MMMM", 3.5);

    expect(buildIngredientNutritionProduct([labelled])).toMatchObject({
      productId: labelled.id,
      name: labelled.name,
      brandName: labelled.brandName,
      display: {
        source: "label",
        basis: "Per serving · 44 g",
        rows: [{ key: "kcal", amount: 120, inferred: false }],
      },
    });
  });
});
