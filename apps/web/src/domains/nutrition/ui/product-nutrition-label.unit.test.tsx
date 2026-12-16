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
        portions={[{ amount: 1, modifier: "cup", gram_weight: 120 }]}
        servingGrams={25}
      />,
    );
    fireEvent.click(screen.getByText("Per 1 serving"));
    expect(screen.getByText("per 1 serving (25 g)")).toBeVisible();
    expect(screen.getByText("50")).toBeVisible();
  });
});
