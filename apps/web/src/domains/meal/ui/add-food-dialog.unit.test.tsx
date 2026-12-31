import { mealFoodEntryId } from "@cubby/schemas/identifiers";
import type { MealNutritionFood } from "@cubby/schemas/meal";
import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { entityDetailFor } from "~/entity/entity-detail";
import { cursorQueryOptions } from "~/integrations/tanstack-query/cursor-query-options";
import { diary } from "~/integrations/tanstack-query/generated/domains/diary.gen";
import { entityFilterOptions } from "~/integrations/tanstack-query/generated/domains/entityFilterOptions.gen";
import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { manualFoodTotals } from "~/lib/meal-food-nutrition";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { AddFoodDialog } from "./add-food-dialog";

const EATER = testShortcode("ledgerParty", "PTY-2AAA");
const MEAL = testShortcode("meal", "MEL-2AAA");

afterEach(() => vi.restoreAllMocks());

it("updates the selected meal entry with its revision and scaled nutrients", async () => {
  const id = mealFoodEntryId.parse("00000000-0000-4000-8000-000000000001");
  const missingAmount = { status: "unavailable", reason: "no_data" } as const;
  const food = {
    id,
    sourceKind: "manual",
    meal: {
      id: MEAL,
      date: "2026-06-15",
      displayName: "Lunch",
      name: null,
      fields: {
        mealType: {
          current: {
            assignment: null,
            controls: { kind: "readonly", reason: "not_allowed" },
          },
          result: { kind: "missing" },
        },
      },
    },
    name: "Synthetic bowl",
    nutrients: { kcal: 200, protein: 10, fiber: 3 },
    totals: manualFoodTotals({ kcal: 200, protein: 10, fiber: 3 }),
    amount: { value: 100, unit: "g" },
    grams: 100,
    isEstimate: false,
    revision: "revision-1",
    weight: missingAmount,
    batchShare: missingAmount,
    intakeState: "logged",
    intakeIntent: null,
    intakeSource: "explicit",
    nextTransitionAt: null,
  } satisfies MealNutritionFood;
  const mutationFn = vi.fn().mockResolvedValue({ id, mealId: MEAL });
  const slotWrite = vi.spyOn(diary.log, "mutationOptions");
  vi.spyOn(meal.saveFood, "mutationOptions").mockImplementation((options) => ({
    ...options,
    mutationFn,
  }));
  const onOpenChange = vi.fn();
  const harness = createBrowserTestHarness();
  const eaterOptions = cursorQueryOptions(entityFilterOptions.filterOptions, {
    source: "entity",
    entity: "ledgerParty",
    search: "",
    selectedIds: [],
    include: ["kind"],
    limit: 1000,
  });
  harness.queryClient.setQueryData(eaterOptions.queryKey, {
    pages: [
      {
        items: [{ id: EATER, label: "Sample diner", kind: "person" }],
        nextCursor: null,
      },
    ],
    pageParams: [null],
  });
  harness.queryClient.setQueryDefaults(
    entityDetailFor("ledgerParty").queryKey(EATER),
    {
      enabled: false,
    },
  );
  try {
    render(
      <AddFoodDialog
        open
        mealId={MEAL}
        date="2026-06-15"
        editing={{ food, eaterId: EATER }}
        onOpenChange={onOpenChange}
      />,
      { wrapper: harness.wrapper },
    );

    fireEvent.change(
      screen.getByRole("textbox", { name: "Serving amount (optional)" }),
      {
        target: { value: "150" },
      },
    );
    fireEvent.change(screen.getByLabelText("Protein (g)"), {
      target: { value: "18" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(slotWrite).not.toHaveBeenCalled();
    expect(mutationFn.mock.calls.map(([input]) => input)).toEqual([
      {
        id,
        mealId: MEAL,
        ledgerPartyId: EATER,
        sourceKind: "manual",
        expectedRevision: "revision-1",
        name: "Synthetic bowl",
        amount: { value: 150, unit: "g" },
        nutrients: { kcal: 300, protein: 18, fiber: 4.5 },
        isEstimate: false,
      },
    ]);
  } finally {
    harness.dispose();
  }
});
