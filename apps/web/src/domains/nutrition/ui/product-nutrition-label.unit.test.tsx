import { manualUnitMapping } from "@cubby/schemas/unitmapping";
import { buildNutrients } from "@cubby/schemas/usda-food";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";

import { ProductNutritionLabel } from "./product-nutrition-label";

describe("Product nutrition serving basis", () => {
  it("uses package serving grams ahead of a serving mapping", () => {
    render(
      <ProductNutritionLabel
        nutrients={buildNutrients({ kcal: 200 })}
        mappings={[
          manualUnitMapping(
            { value: 1, unit: "serving" },
            { value: 80, unit: "g" },
          ),
        ]}
        servingGrams={25}
      />,
    );
    fireEvent.click(screen.getByText("Per 1 serving"));
    expect(screen.getByText("per 1 serving (25 g)")).toBeVisible();
    expect(screen.getByText("50")).toBeVisible();
  });
});

it("ignores conflicting cups and converts a multi-piece observation to one piece", () => {
  render(
    <ProductNutritionLabel
      nutrients={buildNutrients({ kcal: 200 })}
      mappings={[]}
      food={{
        fdc_id: 123,
        legacyFoodInfo: null,
        brandedFoodInfo: null,
        foodInfo: { data_type: "sr_legacy_food", description: "Sample food" },
        nutritionInfo: { nutrientsPer100: { "208": 200 } },
        portionInfoRaw: [
          { amount: 1, modifier: "cup", gram_weight: 80 },
          { amount: 1, modifier: "Cup", gram_weight: 120 },
          { amount: 2, modifier: "thin slice", gram_weight: 30 },
        ],
      }}
    />,
  );
  expect(screen.queryByText(/cup/i)).toBeNull();
  fireEvent.click(screen.getByText("Per 1 thin slice · 15 g"));
  expect(screen.getByText("30")).toBeVisible();
});
