import { foodSummaryCompact } from "@cubby/schemas/usda-food";
import { describe, expect, it } from "vite-plus/test";

import {
  losesReportedNutrients,
  matchesBrandedLabel,
  matchesBrandedVariant,
  matchesFood,
  servingText,
  standaloneServing,
} from "./nutrition-usda";

const flakes = foodSummaryCompact.parse({
  fdc_id: 123456,
  foodInfo: { data_type: "branded_food", description: "Cinnamon Flakes" },
  legacyFoodInfo: null,
  brandedFoodInfo: {
    gtin_upc: "012345678905",
    brand_name: "Example Foods",
    brand_owner: null,
    branded_food_category: null,
    ingredients: null,
    serving: {
      serving_size: 40,
      serving_size_unit: "g",
      household_serving_fulltext: "1 cup",
    },
  },
  nutritionInfo: { nutrientsPer100: { "208": 400, "203": 10, "307": 125 } },
  portionInfoRaw: [],
});

describe("nutrition repair USDA evidence", () => {
  it("formats USDA float noise without changing the serving used for calculations", () => {
    const serving = {
      serving_size: Math.fround(0.6),
      serving_size_unit: "g",
      household_serving_fulltext: "1/8 tsp",
    };
    const food = foodSummaryCompact.parse({
      ...flakes,
      brandedFoodInfo: { ...flakes.brandedFoodInfo, serving },
    });
    expect(servingText(food)).toBe("1/8 tsp · 0.6 g");
    expect(food.brandedFoodInfo?.serving.serving_size).toBe(Math.fround(0.6));
    const label = {
      servingGrams: 0.6,
      nutrients: { kcal: 2.4, protein: 0.06, sodium: 0.75 },
      source: "Example package",
    };
    expect(matchesBrandedLabel(food, label)).toBe(true);
    expect(matchesBrandedLabel(food, { ...label, servingGrams: 0.61 })).toBe(
      false,
    );
  });

  it("requires the same brand and complete variant", () => {
    expect(
      matchesBrandedVariant(
        flakes,
        "Example Foods Cinnamon Flakes",
        "Example Foods",
      ),
    ).toBe(true);
    expect(
      matchesBrandedVariant(flakes, "Cinnamon Flakes", "Example Market"),
    ).toBe(false);
    expect(
      matchesBrandedVariant(
        flakes,
        "Cinnamon Flakes Gluten Free",
        "Example Foods",
      ),
    ).toBe(false);
    expect(matchesFood(flakes, [], "Cinnamon Flakes", "Cereal")).toBe(false);
  });

  it("checks the label's gram serving and nutrient values", () => {
    const label = {
      servingGrams: 40,
      nutrients: { kcal: 160, protein: 4, sodium: 50 },
      source: "Example package",
    };
    expect(matchesBrandedLabel(flakes, label)).toBe(true);
    expect(matchesBrandedLabel(flakes, { ...label, servingGrams: 30 })).toBe(
      false,
    );
    expect(
      matchesBrandedLabel(flakes, {
        ...label,
        nutrients: { kcal: 160, protein: 4, sodium: 75 },
      }),
    ).toBe(false);
    expect(
      matchesBrandedLabel(flakes, { ...label, nutrients: { kcal: 160 } }),
    ).toBe(false);
  });

  it("limits Foundation references to the exact compatible raw form", () => {
    const bananas = {
      ...flakes,
      brandedFoodInfo: null,
      foodInfo: {
        data_type: "foundation_food",
        description: "Bananas, raw",
      } as const,
    };
    expect(matchesFood(bananas, [], "Fresh bananas", "Banana")).toBe(true);
    expect(matchesFood(bananas, [], "Dried bananas", "Banana")).toBe(false);
  });
});

it("holds a barcode replacement when a reported value becomes an unverified branded zero or disappears", () => {
  const reference = {
    ...flakes,
    brandedFoodInfo: null,
    foodInfo: {
      data_type: "foundation_food" as const,
      description: "Sample grain",
    },
  };
  expect(losesReportedNutrients(reference, flakes)).toBe(false);
  const cases: Record<string, number>[] = [
    { "208": 400, "203": 10 },
    { "208": 400, "203": 10, "307": 0 },
  ];
  for (const nutrientsPer100 of cases) {
    expect(
      losesReportedNutrients(reference, {
        ...flakes,
        nutritionInfo: { nutrientsPer100 },
      }),
    ).toBe(true);
  }
});

it("can propose the serving independently only when the package variant agrees", () => {
  expect(standaloneServing("Cinnamon Flakes", flakes)).toEqual({
    servingGrams: 40,
    source: expect.stringContaining("FDC 123456"),
  });
  expect(
    standaloneServing("Cinnamon Flakes, sugar free", flakes),
  ).toBeUndefined();
});
