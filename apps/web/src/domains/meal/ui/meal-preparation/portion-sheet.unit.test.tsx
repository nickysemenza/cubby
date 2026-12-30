import {
  getMealPreparationsOut,
  saveMealRecipePreparationOut,
} from "@cubby/schemas/meal";
import { buildNutrition, withMacros } from "@cubby/schemas/nutrition";
import { testShortcode } from "@cubby/schemas/testing";
import { useMutation } from "@tanstack/react-query";
import {
  fireEvent,
  render as renderUi,
  screen,
  waitFor,
} from "@testing-library/react";
import { type ReactElement, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createEditorBrowserTestHarness as createBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { recipe } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import { mock } from "~/lib/test/mock-schema";

import { PreparationDecisionImpact } from "./decision-impact";
import { PortionSheet } from "./portion-sheet";
import type { PreparationTargetOption } from "./types";
import type { PreparationDecisionReview } from "./use-meal-preparation-controller";

const complete = (lower: number) => ({
  status: "complete" as const,
  lower,
  upper: null,
  coverage: { covered: 1, total: 1 },
});
const nutritionTotals = (cost: number, kcal: number, protein: number) =>
  withMacros({
    cost: complete(cost),
    nutrition: buildNutrition((key) =>
      key === "kcal"
        ? complete(kcal)
        : key === "protein"
          ? complete(protein)
          : { status: "unavailable", reason: "no_data" },
    ),
  });

const view = getMealPreparationsOut.parse({
  mealId: testShortcode("meal", "MEL-4K7M"),
  preparations: [
    {
      mealRecipeId: "00000000-0000-4000-8000-000000000001",
      preparedHere: true,
      sourceMeal: {
        id: testShortcode("meal", "MEL-4K7M"),
        date: "2026-08-31",
        displayName: "Dinner",
      },
      recipe: { id: testShortcode("recipe", "RCP-4K7M"), name: "Pasta" },
      scale: 1,
      recipeServings: 4,
      recipeYield: { value: 500, unit: "g" },
      estimatedYieldGrams: 600,
      actualYieldGrams: 500,
      yieldBasis: { kind: "actual", lowerGrams: 500, upperGrams: 500 },
      totals: nutritionTotals(10, 1000, 80),
      sourceSummary: {
        assignedGrams: 350,
        confirmedGrams: 200,
        assignedShare: complete(0.7),
        unassignedGrams: 150,
      },
      portions: [
        {
          targetMeal: {
            id: testShortcode("meal", "MEL-4K7M"),
            date: "2026-08-31",
            displayName: "Dinner",
          },
          eater: {
            id: testShortcode("ledgerParty", "LPY-4K7M"),
            name: "Member A",
            kind: "member",
          },
          amount: { value: 200, unit: "g" },
          grams: 200,
          weight: complete(200),
          batchShare: complete(0.4),
          confirmedAt: new Date("2026-08-31T19:00:00Z"),
          servedHere: true,
          totals: nutritionTotals(4, 400, 32),
        },
      ],
    },
  ],
  totals: {
    confirmed: {
      portionCount: 1,
      totals: nutritionTotals(4, 400, 32),
    },
    projected: {
      portionCount: 1,
      totals: nutritionTotals(4, 400, 32),
    },
  },
});

const source = view.preparations[0]!;
const targetMeals: PreparationTargetOption[] = [
  {
    ...source.portions[0]!.targetMeal,
    mealKind: "cooked",
    mealKindEmptyLabel: null,
  },
];
const eaters = [source.portions[0]!.eater];

// The eater and meal pickers are record pickers, which read the query cache.
let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
afterEach(() => {
  harness?.dispose();
  harness = undefined;
  vi.restoreAllMocks();
});
function render(ui: ReactElement) {
  harness ??= createBrowserTestHarness();
  return renderUi(ui, { wrapper: harness.wrapper });
}

describe("PortionSheet", () => {
  it("shows declared serving endpoints and retained shares for active choices", () => {
    render(
      <PortionSheet
        source={{
          ...source,
          recipeServingsUpper: 6,
          decisions: {
            sauce: { retainedFraction: 0.25 },
            filling: {
              retainedFraction: 0.5,
              amountsOverride: [{ value: 50, unit: "g" }],
            },
          },
        }}
        currentMealId={source.sourceMeal.id}
        targetMeals={targetMeals}
        eaters={eaters}
        open
        onOpenChange={() => {}}
        onSave={() => {}}
      />,
    );

    expect(screen.getByText(/Recipe declares 4–6 servings/)).toBeVisible();
    expect(screen.getByText("25% retained")).toBeVisible();
    expect(screen.getByText(/50 g · 50% retained/)).toBeVisible();
  });

  it("reviews leftovers and saves choices only after confirming the exact batch", async () => {
    const request: PreparationDecisionReview = {
      mealId: source.sourceMeal.id,
      mealRecipeId: source.mealRecipeId,
      previous: undefined,
      decisions: {
        filling: { productId: testShortcode("product", "PRD-4K7M") },
      },
    };
    const mutation = vi.fn(async (_request: PreparationDecisionReview) => {});
    const batchView = {
      ...view,
      preparations: [
        {
          ...source,
          portions: [
            ...source.portions,
            {
              ...source.portions[0]!,
              servedHere: false,
              targetMeal: {
                id: testShortcode("meal", "MEL-5K7M"),
                displayName: "Lunch",
                date: "2026-09-01",
              },
            },
            {
              ...source.portions[0]!,
              intakeState: "skipped" as const,
              servedHere: false,
              targetMeal: {
                id: testShortcode("meal", "MEL-6K7M"),
                displayName: "Skipped lunch",
                date: "2026-09-02",
              },
            },
          ],
        },
      ],
    };
    const refresh = vi
      .spyOn(meal.getPreparations, "call")
      .mockResolvedValue(batchView);
    const getPreparation = meal.getPreparations.queryOptions;
    vi.spyOn(meal.getPreparations, "queryOptions").mockImplementation(
      (input) => ({
        ...getPreparation(input),
        queryFn: async () => batchView,
      }),
    );
    const explainCosting = recipe.explainCosting.queryOptions;
    vi.spyOn(recipe.explainCosting, "queryOptions").mockImplementation(
      (input) => ({
        ...explainCosting(input),
        queryFn: async () =>
          mock(recipe.explainCosting.definition.output, {
            overrides: {
              computed: {
                totals: nutritionTotals(10, 1500, 80),
                complete: true,
                diagnostics: [],
                usdaMisses: [],
              },
            },
          }),
      }),
    );
    function ReviewFixture() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Review choices
          </button>
          {open && (
            <PreparationDecisionImpact
              request={request}
              onDismiss={() => setOpen(false)}
              onSave={mutation}
            />
          )}
        </>
      );
    }

    render(<ReviewFixture />);
    fireEvent.click(screen.getByRole("button", { name: "Review choices" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Batch and portion details" }),
    );
    expect(
      await screen.findByText("Member A · Lunch · Sep 1 · Leftovers"),
    ).toBeVisible();
    expect(screen.getAllByText("600 kcal")).toHaveLength(2);
    expect(screen.queryByText(/Skipped lunch/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Per 100 g" }));
    expect(screen.getByLabelText("Per 100 g cooked")).toBeVisible();
    expect(mutation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(mutation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Review choices" }));
    const save = await screen.findByRole("button", {
      name: "Save to this batch",
    });
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);
    await waitFor(() =>
      expect(mutation).toHaveBeenCalledExactlyOnceWith(request, 1),
    );
    expect(refresh).toHaveBeenCalledExactlyOnceWith(
      { mealId: request.mealId },
      { consistency: "strong" },
    );
  });

  it("sends its rendered save through the meal preparation operation contract", async () => {
    const requests: unknown[] = [];
    const saveOperation = meal.savePreparation.withTransport(
      async ({ input }) => {
        requests.push(input);
        return saveMealRecipePreparationOut.parse({
          mealRecipeId: source.mealRecipeId,
          estimatedYieldGrams: source.estimatedYieldGrams,
          actualYieldGrams: source.actualYieldGrams,
          affectedMealIds: [source.sourceMeal.id],
        });
      },
    );
    const operationHarness = createBrowserTestHarness();

    function OperationBackedSheet() {
      const save = useMutation(saveOperation.mutationOptions());
      return (
        <PortionSheet
          source={source}
          currentMealId={source.sourceMeal.id}
          targetMeals={targetMeals}
          eaters={eaters}
          open
          onOpenChange={vi.fn()}
          onSave={(request) => save.mutate(request)}
        />
      );
    }

    try {
      renderUi(<OperationBackedSheet />, {
        wrapper: operationHarness.wrapper,
      });
      fireEvent.click(screen.getByRole("button", { name: "Save portions" }));
      await waitFor(() => expect(requests).toHaveLength(1));
      expect(requests[0]).toEqual({
        mealRecipeId: source.mealRecipeId,
        changes: [],
      });
    } finally {
      operationHarness.dispose();
    }
  });

  it("emits a remove command when the last persisted portion is removed", () => {
    const onSave = vi.fn();
    render(
      <PortionSheet
        source={source}
        currentMealId={source.sourceMeal.id}
        targetMeals={targetMeals}
        eaters={eaters}
        open
        onOpenChange={vi.fn()}
        onSave={onSave}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Remove person 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Save portions" }));

    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        mealRecipeId: source.mealRecipeId,
        changes: [
          {
            action: "remove",
            mealId: source.portions[0]!.targetMeal.id,
            ledgerPartyId: source.portions[0]!.eater.id,
          },
        ],
      }),
    );
  });

  it("keeps portions and yield added while the editor was open", () => {
    const onSave = vi.fn();
    const makeSheet = (batch: typeof source) => (
      <PortionSheet
        source={batch}
        currentMealId={source.sourceMeal.id}
        targetMeals={targetMeals}
        eaters={eaters}
        open
        onOpenChange={vi.fn()}
        onSave={onSave}
      />
    );
    const view = render(makeSheet(source));
    const existing = source.portions[0]!;
    view.rerender(
      makeSheet({
        ...source,
        estimatedYieldGrams: 800,
        actualYieldGrams: 700,
        portions: [
          ...source.portions,
          {
            ...existing,
            eater: {
              ...existing.eater,
              id: testShortcode("ledgerParty", "LPY-9Z6M"),
            },
          },
        ],
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Remove person 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Save portions" }));
    expect(onSave).toHaveBeenCalledWith({
      mealRecipeId: source.mealRecipeId,
      changes: [
        {
          action: "remove",
          mealId: existing.targetMeal.id,
          ledgerPartyId: existing.eater.id,
        },
      ],
    });
  });

  it("saves only an edited portion and records it directly", () => {
    const onSave = vi.fn();
    render(
      <PortionSheet
        source={{
          ...source,
          portions: [{ ...source.portions[0]!, confirmedAt: null }],
        }}
        currentMealId={source.sourceMeal.id}
        targetMeals={targetMeals}
        eaters={eaters}
        open
        onOpenChange={vi.fn()}
        onSave={onSave}
      />,
    );

    expect(
      screen.queryByRole("checkbox", { name: /confirmed/i }),
    ).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Amount"), {
      target: { value: "225" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save portions" }));

    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        changes: [
          {
            action: "set",
            mealId: source.sourceMeal.id,
            ledgerPartyId: source.portions[0]!.eater.id,
            amount: { value: 225, unit: "g" },
          },
        ],
      }),
    );
  });

  it("saves a fractional serving amount without replacing it with grams", () => {
    const onSave = vi.fn();
    render(
      <PortionSheet
        source={{ ...source, portions: [] }}
        currentMealId={source.sourceMeal.id}
        targetMeals={targetMeals}
        eaters={eaters}
        open
        onOpenChange={vi.fn()}
        onSave={onSave}
      />,
    );

    fireEvent.change(screen.getByLabelText("Amount"), {
      target: { value: "1 1/2" },
    });
    fireEvent.change(screen.getByLabelText("Unit"), {
      target: { value: "serving" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save portions" }));

    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        changes: [
          expect.objectContaining({ amount: { value: 1.5, unit: "serving" } }),
        ],
      }),
    );
  });

  it("keeps an amount with an unknown unit saveable", () => {
    const onSave = vi.fn();
    render(
      <PortionSheet
        source={{ ...source, portions: [] }}
        currentMealId={source.sourceMeal.id}
        targetMeals={targetMeals}
        eaters={eaters}
        open
        onOpenChange={vi.fn()}
        onSave={onSave}
      />,
    );

    fireEvent.change(screen.getByLabelText("Amount"), {
      target: { value: "1/2" },
    });
    fireEvent.change(screen.getByLabelText("Unit"), {
      target: { value: "wedge" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save portions" }));
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        changes: [
          expect.objectContaining({ amount: { value: 0.5, unit: "wedge" } }),
        ],
      }),
    );
  });

  it("adopts default meal and eater options that finish loading after the sheet", async () => {
    const onSave = vi.fn();
    const emptySource = { ...source, portions: [] };
    const { rerender } = render(
      <PortionSheet
        source={emptySource}
        currentMealId={source.sourceMeal.id}
        targetMeals={[]}
        eaters={[]}
        open
        onOpenChange={vi.fn()}
        onSave={onSave}
      />,
    );

    rerender(
      <PortionSheet
        source={emptySource}
        currentMealId={source.sourceMeal.id}
        targetMeals={targetMeals}
        eaters={eaters}
        open
        onOpenChange={vi.fn()}
        onSave={onSave}
      />,
    );
    fireEvent.change(screen.getByLabelText("Amount"), {
      target: { value: "200" },
    });

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Save portions" }),
      ).toBeEnabled(),
    );
  });
});
