import { usdaFoodListRow, type UsdaFoodListRow } from "@cubby/schemas/usda";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import { UsdaQuickLog } from "./usda-quick-log";

const foods = vi.hoisted(() => ({ rows: [] as UsdaFoodListRow[] }));

vi.mock("~/entity/picker/with-usda-food-search", () => ({
  UsdaFoodSearchField: ({
    onSelect,
  }: {
    onSelect: (food: UsdaFoodListRow) => void;
  }) =>
    foods.rows.map((food) => (
      <button key={food.fdc_id} type="button" onClick={() => onSelect(food)}>
        {food.foodInfo.description}
      </button>
    )),
}));

const common = {
  legacyFoodInfo: null,
  nutritionInfo: { nutrientsPer100: { "208": 42 } },
  linkedProducts: [],
  inferredUnitMappings: [],
};

const fruit = usdaFoodListRow.parse({
  ...common,
  fdc_id: 123456,
  description: "Synthetic fruit",
  foodInfo: { description: "Synthetic fruit", data_type: "foundation_food" },
  brandedFoodInfo: null,
  portionInfoRaw: [{ amount: 1, modifier: "large slice", gram_weight: 42.25 }],
});

const drink = usdaFoodListRow.parse({
  ...common,
  fdc_id: 123457,
  description: "Synthetic drink",
  foodInfo: { description: "Synthetic drink", data_type: "branded_food" },
  brandedFoodInfo: {
    brand_owner: null,
    brand_name: null,
    branded_food_category: null,
    gtin_upc: "123456789012",
    ingredients: null,
    serving: {
      serving_size: 240,
      serving_size_unit: "MLT",
      household_serving_fulltext: null,
    },
  },
  portionInfoRaw: [],
});

async function chooseUnit(name: string) {
  const trigger = screen.getByRole("combobox", { name: "Unit" });
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  const option = await screen.findByRole("option", { name });
  fireEvent.pointerDown(option, { pointerType: "mouse" });
  fireEvent.click(option);
  await waitFor(() => expect(trigger).toHaveTextContent(name));
}

describe("USDA Quick Log", () => {
  it("submits a named portion as grams and keeps its label and count", async () => {
    foods.rows = [fruit];
    const log = vi.fn().mockResolvedValue(false);
    render(<UsdaQuickLog isSubmitting={false} onLog={log} />);
    fireEvent.click(screen.getByRole("button", { name: "Synthetic fruit" }));
    await chooseUnit("large slice · 42.25 g");
    fireEvent.change(screen.getByLabelText("Amount"), {
      target: { value: "1 1/2" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Log USDA food" }));
    expect(log).toHaveBeenCalledWith(
      {
        sourceKind: "usda",
        fdcId: 123456,
        amount: { value: 63.375, unit: "g" },
        portionDescription: "large slice",
        evidence: { serving: { value: 1.5, unit: "large slice" } },
        isEstimate: false,
      },
      "Synthetic fruit",
    );
  });

  it("resolves a supported branded serving in milliliters", async () => {
    foods.rows = [drink];
    const log = vi.fn().mockResolvedValue(false);
    render(<UsdaQuickLog isSubmitting={false} onLog={log} />);
    fireEvent.click(screen.getByRole("button", { name: "Synthetic drink" }));
    await chooseUnit("serving · 240 ml");
    fireEvent.change(screen.getByLabelText("Amount"), {
      target: { value: "2" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Log USDA food" }));
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceKind: "usda",
        fdcId: 123457,
        amount: { value: 480, unit: "ml" },
        portionDescription: "serving",
      }),
      "Synthetic drink",
    );
  });
});
