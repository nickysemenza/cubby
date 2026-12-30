import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { mealFoodEntryId } from "@cubby/schemas/identifiers";
import type { MealNutritionFood } from "@cubby/schemas/meal";
import {
  buildNutrition,
  withMacros,
  type MeasureEstimate,
} from "@cubby/schemas/nutrition";
import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";

import { fieldValueFixture } from "~/entity/fields/field-envelope.fixtures";

import { MealContributions } from "./meal-contributions";

const unknown = { status: "unavailable", reason: "no_data" } as const;
const estimate = (lower: number, upper: number | null): MeasureEstimate => ({
  status: "complete",
  lower,
  upper,
  coverage: { covered: 1, total: 1 },
});

function food(
  index: number,
  name: string,
  kcal: MeasureEstimate,
): MealNutritionFood {
  return {
    id: mealFoodEntryId.parse(
      `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    ),
    name,
    amount: null,
    grams: null,
    weight: unknown,
    batchShare: unknown,
    intakeState: "logged",
    intakeIntent: null,
    intakeSource: "explicit",
    nextTransitionAt: null,
    isEstimate: false,
    meal: {
      id: testShortcode("meal", "MEL-2AAA"),
      displayName: "Breakfast",
      name: null,
      date: "2026-01-01",
      fields: {
        mealType: fieldValueFixture(
          entityFieldEnvelopeSchemas.meal.detail.shape.fields.shape.mealType,
          "breakfast",
        ),
      },
    },
    sourceKind: "manual",
    nutrients: {},
    totals: withMacros({
      cost: unknown,
      nutrition: buildNutrition((key) => (key === "kcal" ? kcal : unknown)),
    }),
  };
}

describe("meal contributions", () => {
  it("opens on demand, ranks all inputs, and keeps missing values out of the rankings", () => {
    const foods = [
      ...Array.from({ length: 6 }, (_, index) =>
        food(index + 1, `Input ${index + 1}`, estimate(1, null)),
      ),
      food(7, "Oats", estimate(220, null)),
      food(8, "Milk", estimate(80, 120)),
      food(9, "Granola", estimate(83, 87)),
      food(10, "Unknown addition", unknown),
    ];
    render(
      <MealContributions
        foods={foods}
        estimate={{
          status: "partial",
          lower: 389,
          upper: 433,
          coverage: { covered: 9, total: 10 },
        }}
        nutrient="kcal"
        label="Calories"
      />,
    );
    const trigger = screen.getByRole("button", { name: "Explain calories" });
    expect(screen.queryByText("Oats")).toBeNull();
    trigger.focus();
    fireEvent.click(trigger);
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    const listFor = (heading: string) =>
      within(
        screen.getByRole("heading", { name: heading }).parentElement!,
      ).getByRole("list");
    const largest = listFor("Largest contributions by lower value");
    const widest = listFor("Widest individual ranges");
    const gaps = listFor("Gaps and estimates");
    expect(within(largest).getByText(/^Oats/)).toBeVisible();
    expect(within(largest).getByText("220 kilocalories")).toBeInTheDocument();
    expect(within(largest).queryByText(/Unknown addition/)).toBeNull();
    expect(within(widest).getByText(/^Milk/)).toBeVisible();
    expect(within(widest).getByText(/40 kcal spread/)).toBeVisible();
    expect(within(widest).queryByText(/Unknown addition/)).toBeNull();
    expect(within(gaps).getByText(/^Unknown addition/)).toBeVisible();
    expect(screen.queryByText("Input 1")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "Inputs and calculation" }),
    );
    expect(screen.getByText("Input 1")).toBeVisible();
  });
});
