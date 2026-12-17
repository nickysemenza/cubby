import { manualUnitMapping } from "@cubby/schemas/unitmapping";
import type { FoodSummary } from "@cubby/schemas/usda-food";
import { expect, it } from "vite-plus/test";

import { productConversionDifferences } from "./product-conversion-differences";

const food: FoodSummary = {
  fdc_id: 101,
  legacyFoodInfo: null,
  foodInfo: { data_type: "branded_food", description: "Frozen fruit" },
  nutritionInfo: { nutrientSummary: [], nutrientsPer100: {} },
  portionInfoRaw: [],
  brandedFoodInfo: {
    brand_owner: null,
    brand_name: null,
    branded_food_category: null,
    gtin_upc: "000000000000",
    ingredients: null,
    serving: {
      serving_size: 168,
      serving_size_unit: "g",
      household_serving_fulltext: "1 cup",
    },
  },
};

it("compares a reversed saved mapping to the USDA volume equivalent", () => {
  const saved = manualUnitMapping(
    { value: 132, unit: "g" },
    { value: 16, unit: "tbsp" },
  );
  expect(productConversionDifferences([saved], [saved], food)).toEqual([
    expect.objectContaining({ saved: "132 g", usda: "168 g" }),
  ]);
});

it("displays no difference when the conversions agree", () => {
  const saved = manualUnitMapping(
    { value: 1, unit: "cup" },
    { value: 168, unit: "g" },
  );
  expect(productConversionDifferences([saved], [saved], food)).toEqual([]);
});

it("does not claim a saved serving is in use when a label takes precedence", () => {
  const saved = manualUnitMapping(
    { value: 1, unit: "serving" },
    { value: 132, unit: "g" },
  );
  const label = manualUnitMapping(saved.a, { value: 164, unit: "g" });
  expect(productConversionDifferences([saved], [saved, label], food)).toEqual(
    [],
  );
});
