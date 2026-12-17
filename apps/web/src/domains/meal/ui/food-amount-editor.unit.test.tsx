import type { MealFoodAmount } from "@cubby/schemas/meal";
import { brandedFoodInfo } from "@cubby/schemas/usda-food";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { FoodAmountEditor, productFoodDefault } from "./food-amount-editor";

function EditorHarness({
  sourceKind = "ingredient",
  initial = null,
}: {
  sourceKind?: "ingredient" | "recipe";
  initial?: MealFoodAmount | null;
}) {
  const [amount, setAmount] = useState(initial);
  return (
    <>
      <FoodAmountEditor
        amount={amount}
        onChange={setAmount}
        sourceKind={sourceKind}
        suggestedUnits={sourceKind === "recipe" ? ["bowl"] : undefined}
      />
      <output data-testid="amount">
        {amount ? `${amount.value}:${amount.unit}` : "empty"}
      </output>
    </>
  );
}

describe("FoodAmountEditor", () => {
  it("keeps an entered amount when its calories are unavailable", () => {
    const change = vi.fn();
    render(
      <FoodAmountEditor
        sourceKind="recipe"
        amount={{ value: 200, unit: "g" }}
        onChange={change}
        nutritionProvenance={{ source: "recipe", detail: null, usda: null }}
        nutritionUnavailable
      />,
    );
    expect(screen.getByText("Nutrition source · Recipe")).toBeVisible();
    expect(screen.getByText(/Calories unavailable.*still log/)).toBeVisible();
    expect(screen.queryByText("0 kcal")).toBeNull();
    fireEvent.change(screen.getByLabelText("Amount"), {
      target: { value: "125" },
    });
    expect(change).toHaveBeenCalledWith({ value: 125, unit: "g" });
  });

  it("preserves mass when choosing named portions and logs an edited count", async () => {
    function PortionHarness() {
      const [amount, setAmount] = useState<MealFoodAmount | null>({
        value: 100,
        unit: "g",
      });
      return (
        <>
          <FoodAmountEditor
            sourceKind="product"
            amount={amount}
            onChange={setAmount}
            food={{
              fdc_id: 123456,
              foodInfo: {
                description: "Synthetic fruit",
                data_type: "foundation_food",
              },
              brandedFoodInfo: null,
              legacyFoodInfo: null,
              nutritionInfo: { nutrientsPer100: {} },
              portionInfoRaw: [
                { amount: 1, modifier: "slice (large)", gram_weight: 166 },
                { amount: 1, modifier: "slice (small)", gram_weight: 42.25 },
              ],
            }}
          />
          <output data-testid="amount">
            {amount ? `${amount.value}:${amount.unit}` : "empty"}
          </output>
        </>
      );
    }

    render(<PortionHarness />);
    const amount = screen.getByLabelText("Amount");
    const unit = screen.getByRole("combobox", { name: "Unit" });
    const chooseUnit = async (name: string) => {
      unit.focus();
      fireEvent.keyDown(unit, { key: "ArrowDown" });
      const option = await screen.findByRole("option", { name });
      fireEvent.pointerDown(option, { pointerType: "mouse" });
      fireEvent.click(option);
      await waitFor(() => expect(unit).toHaveTextContent(name));
    };
    await chooseUnit("slice (large) · 166 g");
    expect(Number((amount as HTMLInputElement).value)).toBeCloseTo(100 / 166);
    expect(screen.getByTestId("amount")).toHaveTextContent("100:g");

    fireEvent.focus(amount);
    fireEvent.change(amount, { target: { value: "1 1/2" } });
    fireEvent.blur(amount);
    expect(screen.getByTestId("amount")).toHaveTextContent("249:g");

    await chooseUnit("slice (small) · 42.25 g");
    expect(Number((amount as HTMLInputElement).value)).toBeCloseTo(249 / 42.25);
    expect(screen.getByTestId("amount")).toHaveTextContent("249:g");
    await chooseUnit("g");
    expect(amount).toHaveValue("249");
  });

  it("shows the coverage of a calorie range across packages", () => {
    render(
      <FoodAmountEditor
        sourceKind="ingredient"
        amount={{ value: 100, unit: "g" }}
        onChange={vi.fn()}
        calories={{
          status: "complete",
          lower: 100,
          upper: 120,
          coverage: {
            covered: 1,
            total: 1,
            alternativesCovered: 2,
            alternativesTotal: 3,
          },
        }}
      />,
    );
    expect(screen.getByText("100–120 kcal · Coverage 2/3")).toBeVisible();
  });

  it("defaults to grams and parses typed fractions", () => {
    render(<EditorHarness />);

    expect(screen.getByRole("combobox", { name: "Unit" })).toHaveTextContent(
      "g",
    );
    fireEvent.change(screen.getByLabelText("Amount"), {
      target: { value: "1 1/2" },
    });

    expect(screen.getByTestId("amount")).toHaveTextContent("1.5:g");
  });

  it("keeps a source-specific unit outside the built-in suggestions", () => {
    render(<EditorHarness sourceKind="recipe" />);

    fireEvent.change(screen.getByLabelText("Amount"), {
      target: { value: "2" },
    });
    fireEvent.change(screen.getByLabelText("Unit"), {
      target: { value: "bowl" },
    });

    expect(screen.getByTestId("amount")).toHaveTextContent("2:bowl");
    expect(
      screen.getByText(/Suggested: bowl, g, serving, batch/),
    ).toBeVisible();
    expect(screen.getByText(/this amount can still be saved/i)).toBeVisible();
  });
});

describe("productFoodDefault", () => {
  const serving = {
    a: { value: 1, unit: "serving" },
    b: { value: 30, unit: "g" },
    source: null,
    sourceMetadata: { type: "manual" as const },
  };

  it("prefers each member's confirmed amount, then a supported serving", () => {
    const previous = { value: 45, unit: "g" };
    expect(productFoodDefault(previous, [serving], null)).toEqual(previous);
    expect(productFoodDefault(undefined, [serving], null)).toEqual({
      value: 1,
      unit: "serving",
    });
  });

  it("falls back to 100 in the product's nutrition basis", () => {
    expect(productFoodDefault(undefined, [], null)).toEqual({
      value: 100,
      unit: "g",
    });
    const liquid = brandedFoodInfo.parse({
      brand_owner: null,
      brand_name: null,
      branded_food_category: null,
      gtin_upc: "0012345678905",
      ingredients: null,
      serving: {
        serving_size: null,
        serving_size_unit: "MLT",
        household_serving_fulltext: null,
      },
    });
    expect(
      productFoodDefault(undefined, [], { brandedFoodInfo: liquid }),
    ).toEqual({
      value: 100,
      unit: "ml",
    });
  });
});
