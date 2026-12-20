import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { mealRecipeId } from "@cubby/schemas/identifiers";
import type {
  MealNutritionFood,
  MealNutritionPerson,
} from "@cubby/schemas/meal";
import {
  buildNutrition,
  withMacros,
  type MeasureEstimate,
} from "@cubby/schemas/nutrition";
import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { fieldValueFixture } from "~/entity/fields/field-envelope.fixtures";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { DiaryMealEntry } from "./diary-meal-entry";

const proxy = testShortcode("product", "PRD-2AAA");
const meal: MealNutritionFood["meal"] = {
  id: testShortcode("meal", "MEL-2AAA"),
  displayName: "Stew night",
  name: "Stew night",
  date: "2026-01-01",
  fields: {
    mealType: fieldValueFixture(
      entityFieldEnvelopeSchemas.meal.detail.shape.fields.shape.mealType,
      "dinner",
    ),
  },
};
const estimate = (lower: number, upper: number): MeasureEstimate => ({
  status: "complete",
  lower,
  upper,
  coverage: {
    covered: 1,
    total: 1,
    alternativesCovered: 1,
    alternativesTotal: 4,
    lowerProductId: proxy,
    upperProductId: proxy,
  },
});

function eating(
  id: "PTY-2AAA" | "PTY-2BBB",
  name: string,
  kcal: MeasureEstimate,
) {
  const totals = withMacros({
    cost: {
      status: "complete",
      lower: 1.2,
      upper: 1.4,
      coverage: { covered: 1, total: 1 },
    },
    nutrition: buildNutrition(() => kcal),
  });
  const member = { id: testShortcode("ledgerParty", id), name };
  const common = {
    hasEstimates: false,
    projectedHasEstimates: false,
    nextTransitionAt: null,
    totals,
    projectedTotals: totals,
  };
  const person: MealNutritionPerson = {
    ...common,
    eater: member,
    meals: [{ ...common, meal }],
    foods: [
      {
        sourceKind: "recipe",
        mealRecipeId: mealRecipeId.parse(
          "00000000-0000-4000-8000-000000000001",
        ),
        recipeId: testShortcode("recipe", "RCP-2AAA"),
        sourceMealId: testShortcode("meal", "MEL-2BBB"),
        name: "Lentil stew",
        amount: { value: 200, unit: "g" },
        grams: 200,
        weight: { status: "unavailable", reason: "no_data" },
        batchShare: { status: "unavailable", reason: "no_data" },
        intakeState: "logged",
        intakeIntent: null,
        intakeSource: "explicit",
        nextTransitionAt: null,
        isEstimate: false,
        meal,
        totals,
      },
    ],
  };
  return { member, person };
}

const harnesses: { dispose: () => void }[] = [];
afterEach(() => {
  for (const harness of harnesses.splice(0)) harness.dispose();
});

it("shows one dish for everyone, each person's range and cost, and links a proxy to its product", () => {
  const harness = createBrowserTestHarness();
  harnesses.push(harness);
  const eaters = [
    eating("PTY-2AAA", "Alex", estimate(300, 340)),
    eating("PTY-2BBB", "Sam", estimate(500, 560)),
  ];
  const onBalance = vi.fn();
  render(
    <DiaryMealEntry
      meal={meal}
      mealKind="leftovers"
      images={[
        {
          id: testShortcode("image", "IMG-2AAA"),
          url: "https://example.com/stew.jpg",
          caption: "Stew in a bowl",
          sourceClass: "own",
        },
      ]}
      recipes={[]}
      eaters={eaters}
      members={eaters.map(({ member }) => member)}
      onAdd={vi.fn()}
      actions={{
        onBalance,
        onEdit: vi.fn(),
        onTransfer: vi.fn(),
        onRemove: vi.fn(),
        onCopyToEater: vi.fn(),
      }}
    />,
    { wrapper: harness.routerWrapper },
  );

  expect(screen.getAllByText("Lentil stew")).toHaveLength(1);
  expect(screen.getByText("Leftovers")).toBeVisible();
  expect(screen.getByText("300–340 kcal")).toBeVisible();
  expect(screen.getByText("500–560 kcal")).toBeVisible();
  expect(screen.getAllByText("$1.20–$1.40")).toHaveLength(2);

  fireEvent.click(
    screen.getByRole("button", { name: /^Calories for Alex: .*Show sources$/ }),
  );
  const sources = screen.getByRole("region", {
    name: "Calories sources for Alex",
  });
  expect(within(sources).getAllByText(/Proxy source/).length).toBeGreaterThan(
    0,
  );
  expect(
    within(sources).getAllByRole("link", {
      name: "Review recipe ingredients",
    })[0],
  ).toHaveAttribute("href", expect.stringContaining("RCP-2AAA"));

  fireEvent.click(
    screen.getByRole("button", { name: "Balance Lentil stew portions" }),
  );
  expect(onBalance).toHaveBeenCalledOnce();

  fireEvent.click(screen.getByRole("button", { name: "Stew in a bowl" }));
  expect(screen.getByRole("dialog")).toBeVisible();
});
