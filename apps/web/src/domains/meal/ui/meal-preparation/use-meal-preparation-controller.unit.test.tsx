import { mealOut } from "@cubby/schemas/entities/meal";
import { getMealPreparationsOut, mealRecipeOut } from "@cubby/schemas/meal";
import {
  buildNutrition,
  type NutritionTotals,
  withMacros,
} from "@cubby/schemas/nutrition";
import { testShortcode } from "@cubby/schemas/testing";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { expect, it } from "vite-plus/test";
import { z } from "zod";

import {
  entityReadFixture,
  fieldValueFixture,
} from "~/entity/fields/field-envelope.fixtures";
import { entityFilterOptions } from "~/integrations/tanstack-query/generated/domains/entityFilterOptions.gen";
import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { mock } from "~/lib/test/mock-schema";

import { useMealPreparationController } from "./use-meal-preparation-controller";

it("loads allocation choices only after an editor opens", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const mealId = testShortcode("meal", "MEA-2222");
  const totals: NutritionTotals = withMacros({
    cost: { status: "unavailable", reason: "empty" },
    nutrition: buildNutrition(() => ({
      status: "unavailable",
      reason: "empty",
    })),
  });
  const preparation = mock(getMealPreparationsOut, {
    overrides: {
      mealId,
      preparations: [],
      totals: {
        confirmed: { portionCount: 0, totals },
        projected: { portionCount: 0, totals },
      },
    },
  });
  client.setQueryData(meal.getPreparations.queryKey({ mealId }), preparation);
  client.setQueryData(
    entityFilterOptions.filterOptions.queryKey({
      source: "entity",
      entity: "ledgerParty",
      search: "",
      selectedIds: [],
      include: ["kind"],
      limit: 1000,
    }),
    { items: [], nextCursor: null },
  );
  const target = mock(mealOut, {
    overrides: { id: mealId, date: "2026-03-15", recipes: [], totals },
  });
  client.setQueryData(
    meal.getByDateRange.queryKey({ from: "2026-02-13", to: "2026-04-14" }),
    [target],
  );
  client.setQueryData(
    meal.getByDateRange.queryKey({ from: "2026-02-13", to: "2026-03-15" }),
    [],
  );
  const requests: unknown[] = [];
  const unsubscribe = client.getQueryCache().subscribe((event) => {
    if (
      event.query.queryKey[1] === meal.getByDateRange.id &&
      event.query.state.fetchStatus === "fetching"
    )
      requests.push(event.query.queryKey);
  });
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
  }
  const hook = renderHook<
    ReturnType<typeof useMealPreparationController>,
    { date: string | undefined }
  >(
    ({ date }) =>
      useMealPreparationController({
        mealId,
        mealDate: date,
        invalidate: () => {},
      }),
    { initialProps: { date: undefined }, wrapper: Wrapper },
  );
  try {
    await act(async () => {});
    expect(hook.result.current.view).toEqual(preparation);
    expect(hook.result.current.targetMeals).toEqual([]);
    expect(requests).toEqual([]);
    hook.rerender({ date: "2026-03-15" });
    expect(requests).toEqual([]);
    act(() => {
      hook.result.current.openCurrentPreparation(
        "00000000-0000-4000-8000-000000000001",
      );
    });
    expect(hook.result.current.targetMeals.map((row) => row.id)).toEqual([
      mealId,
    ]);
    expect(requests).toEqual([]);
  } finally {
    hook.unmount();
    unsubscribe();
    client.clear();
  }
});

it("numbers open leftovers from another meal on the same day", () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const mealId = testShortcode("meal", "MEA-2222");
  const otherMealId = testShortcode("meal", "MEA-3333");
  const totals: NutritionTotals = withMacros({
    cost: { status: "unavailable", reason: "empty" },
    nutrition: buildNutrition(() => ({
      status: "unavailable",
      reason: "empty",
    })),
  });
  client.setQueryData(
    meal.getPreparations.queryKey({ mealId }),
    mock(getMealPreparationsOut, {
      overrides: {
        mealId,
        preparations: [],
        totals: {
          confirmed: { portionCount: 0, totals },
          projected: { portionCount: 0, totals },
        },
      },
    }),
  );
  const currentMeal = mock(mealOut, {
    overrides: { id: mealId, date: "2026-03-15", recipes: [], totals },
  });
  if (
    !(mealRecipeOut instanceof z.ZodObject) ||
    !(mealRecipeOut.shape.recipe instanceof z.ZodObject) ||
    !(mealRecipeOut.shape.recipe.shape.fields instanceof z.ZodObject)
  )
    throw new Error("Expected mealRecipeOut.shape.recipe ZodObject");
  const mealRecipeSchema = mealRecipeOut.shape.recipe;
  const mealRecipeFields = mealRecipeSchema.shape.fields.shape;
  const sourceRecipe = mealRecipeOut.parse({
    id: "00000000-0000-4000-8000-000000000003",
    mealId: otherMealId,
    recipeId: testShortcode("recipe", "RCP-3333"),
    recipe: entityReadFixture(mealRecipeSchema, {
      id: testShortcode("recipe", "RCP-3333"),
      name: "Soup",
      yield: null,
      fields: {
        servings: fieldValueFixture(mealRecipeFields.servings, null),
        totals: fieldValueFixture(mealRecipeFields.totals, null),
      },
    }),
    scale: 1,
    sortOrder: null,
    estimatedYieldGrams: null,
    actualYieldGrams: null,
    scaledTotals: totals,
    createdAt: new Date("2026-03-15T12:00:00Z"),
    updatedAt: new Date("2026-03-15T12:00:00Z"),
  });
  const secondOpenBatch = mealRecipeOut.parse({
    ...sourceRecipe,
    id: "00000000-0000-4000-8000-000000000004",
  });
  const closedRecipeId = testShortcode("recipe", "RCP-4444");
  const closedBatch = mealRecipeOut.parse({
    ...sourceRecipe,
    id: "00000000-0000-4000-8000-000000000005",
    recipeId: closedRecipeId,
    recipe: { ...sourceRecipe.recipe, id: closedRecipeId, name: "Bread" },
    closedAt: new Date("2026-03-15T12:00:00Z"),
  });
  const sameDayMeal = mock(mealOut, {
    overrides: {
      id: otherMealId,
      date: "2026-03-15",
      name: "Lunch",
      recipes: [closedBatch, sourceRecipe, secondOpenBatch],
      totals,
    },
  });
  client.setQueryData(
    meal.getByDateRange.queryKey({ from: "2026-02-13", to: "2026-03-15" }),
    [currentMeal, sameDayMeal],
  );
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
  }

  const hook = renderHook(
    () =>
      useMealPreparationController({
        mealId,
        mealDate: "2026-03-15",
        invalidate: () => {},
      }),
    { wrapper: Wrapper },
  );
  try {
    expect(hook.result.current.sourcePickerOpen).toBe(false);
    act(() => hook.result.current.beginAddPreparedPortion());
    expect(hook.result.current.sourcePickerOpen).toBe(true);
    expect(hook.result.current.sourceChoices).toEqual([
      expect.objectContaining({
        mealId: otherMealId,
        mealRecipeId: sourceRecipe.id,
        label: "Soup · 1 · Lunch",
      }),
      expect.objectContaining({
        mealId: otherMealId,
        mealRecipeId: secondOpenBatch.id,
        label: "Soup · 2 · Lunch",
      }),
    ]);
  } finally {
    hook.unmount();
    client.clear();
  }
});
