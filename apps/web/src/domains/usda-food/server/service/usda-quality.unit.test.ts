import { describe, expect, it } from "vite-plus/test";

import {
  buildUsdaFoodQualityBreakdown,
  evaluateUsdaFoodChecks,
  evaluateUsdaFoodQuality,
} from "./usda-quality";

const baseFoundationFood = {
  fdc_id: 100001,
  foodInfo: {
    data_type: "foundation_food" as const,
    description: "Synthetic rolled oats",
  },
  brandedFoodInfo: null,
  nutritionInfo: {
    nutrientsPer100: { "208": 389, "203": 16.9 },
  },
};

const baseBrandedFood = {
  fdc_id: 200002,
  foodInfo: {
    data_type: "branded_food" as const,
    description: "Synthetic sparkling water",
  },
  brandedFoodInfo: {
    brand_owner: "Synthetic Co",
    brand_name: "Synthetic",
    branded_food_category: "Water",
    gtin_upc: "012345678905",
    ingredients: "Carbonated water",
    serving: {
      serving_size: 355,
      serving_size_unit: "MLT",
      household_serving_fulltext: "1 can",
    },
  },
  nutritionInfo: {
    nutrientsPer100: { "208": 0 },
  },
};

describe("USDA food quality checks", () => {
  it("scores 100 when release, food revision, and nutrient basis are all known", () => {
    const quality = evaluateUsdaFoodQuality({
      food: baseFoundationFood,
      release: "2026-04",
      requestedFdcId: 100001,
    });
    expect(quality).toMatchObject({
      status: "complete",
      score: 100,
      passed: 3,
      missing: 0,
      exempt: 0,
      gaps: [],
    });

    const breakdown = buildUsdaFoodQualityBreakdown({
      food: baseFoundationFood,
      release: "2026-04",
      requestedFdcId: 100001,
    });
    expect(breakdown.score).toBe(100);
    expect(breakdown.checks.map((c) => [c.check, c.state, c.label])).toEqual([
      ["usda_food_release", "satisfied", "USDA release found"],
      ["usda_food_revision", "satisfied", "Food revision found"],
      ["usda_food_nutrient_basis", "satisfied", "Nutrient basis known"],
    ]);
  });

  it("recognizes mL and g serving units on branded foods and flags missing or unknown basis", () => {
    expect(
      evaluateUsdaFoodChecks({
        food: baseBrandedFood,
        release: "2026-04",
      }),
    ).toEqual({
      usda_food_release: "pass",
      usda_food_revision: "pass",
      usda_food_nutrient_basis: "pass",
    });

    const missingUnitQuality = evaluateUsdaFoodQuality({
      food: {
        ...baseBrandedFood,
        brandedFoodInfo: {
          ...baseBrandedFood.brandedFoodInfo,
          serving: {
            serving_size: 1,
            serving_size_unit: null,
            household_serving_fulltext: "1 bottle",
          },
        },
      },
      release: "2026-04",
    });
    expect(missingUnitQuality.status).toBe("needs_data");
    expect(missingUnitQuality.score).toBeLessThan(100);
    expect(missingUnitQuality.gaps.map((g) => g.check)).toEqual([
      "usda_food_nutrient_basis",
    ]);

    const emptyNutrientsQuality = evaluateUsdaFoodQuality({
      food: {
        ...baseFoundationFood,
        nutritionInfo: { nutrientsPer100: {} },
      },
      release: "2026-04",
    });
    expect(emptyNutrientsQuality.gaps.map((g) => g.check)).toEqual([
      "usda_food_nutrient_basis",
    ]);
  });

  it("flags missing release and mismatched/superseded food revisions", () => {
    const missingRelease = evaluateUsdaFoodQuality({
      food: baseFoundationFood,
      release: null,
      requestedFdcId: 100001,
    });
    expect(missingRelease.gaps.map((g) => g.check)).toEqual([
      "usda_food_release",
    ]);
    expect(missingRelease.halved).toBe(true);
    expect(missingRelease.score).toBeLessThan(50);

    const supersededRevision = evaluateUsdaFoodQuality({
      food: baseFoundationFood,
      release: "2026-04",
      requestedFdcId: 999999,
    });
    expect(supersededRevision.gaps.map((g) => g.check)).toEqual([
      "usda_food_revision",
    ]);
    expect(supersededRevision.halved).toBe(true);
  });
});
