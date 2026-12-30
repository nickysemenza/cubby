import type { diaryFoodHistoryOut } from "@cubby/schemas/diary";
import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";
import type { z } from "zod";

import { diary } from "~/integrations/tanstack-query/generated/domains/diary.gen";
import * as household from "~/lib/household-date";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { FoodHistory } from "./food-history";

describe("Food history", () => {
  it("shows recipe usage independently of direct servings", async ({
    onTestFinished,
  }) => {
    const subject = {
      kind: "ingredient",
      ingredientId: testShortcode("ingredient", "ING-2AAA"),
    } as const;
    const recipeId = testShortcode("recipe", "RCP-2AAA");
    const fixture: z.output<typeof diaryFoodHistoryOut> = {
      subject,
      name: "Squash",
      windowFrom: "2026-06-17",
      windowTo: "2026-12-14",
      people: [],
      usedInRecipeCount: 2,
      usedInRecipes: [
        {
          recipeId,
          name: "Roasted vegetable stew",
          sectionName: "Vegetables",
          role: "option",
          quantityText: "2 cups",
        },
        {
          recipeId,
          name: "Roasted vegetable stew",
          sectionName: "Vegetables",
          role: "option",
          quantityText: "2 cups",
        },
      ],
    };
    const harness = createBrowserTestHarness();
    onTestFinished(harness.dispose);
    harness.queryClient.setDefaultOptions({
      queries: { staleTime: Infinity, retry: false },
    });
    harness.queryClient.setQueryData(
      diary.foodHistory.queryOptions({ subject }).queryKey,
      fixture,
    );
    render(<FoodHistory subject={subject} />, { wrapper: harness.wrapper });
    fireEvent.click(screen.getByRole("button", { name: "Food history" }));

    const usages = await screen.findByRole("region", {
      name: "Used in recipes",
    });
    expect(
      screen.getByText("No servings recorded in this period."),
    ).toBeVisible();
    expect(
      within(usages).getByRole("link", { name: "Roasted vegetable stew" }),
    ).toHaveAttribute("href", `/recipes/${recipeId}`);
    expect(
      within(usages).getByText(
        "Vegetables · Alternative · 2 cups · 2 occurrences",
      ),
    ).toBeVisible();
    expect(
      within(usages).getByText("Showing uses from 1 of 2 recipes."),
    ).toBeVisible();
  });

  it("reopens a cancelled serving with the typical amount and the current household slot", async ({
    onTestFinished,
  }) => {
    const subject = {
      kind: "ingredient",
      ingredientId: testShortcode("ingredient", "ING-2AAA"),
    } as const;
    const clock = vi.spyOn(household, "householdHour").mockReturnValue(8);
    const harness = createBrowserTestHarness();
    onTestFinished(() => {
      clock.mockRestore();
      harness.dispose();
    });
    harness.queryClient.setDefaultOptions({
      queries: { staleTime: Infinity, retry: false },
    });
    harness.queryClient.setQueryData(
      diary.foodHistory.queryOptions({ subject }).queryKey,
      {
        subject,
        name: "Squash",
        windowFrom: "2026-06-17",
        windowTo: "2026-12-14",
        usedInRecipeCount: 0,
        usedInRecipes: [],
        people: [
          {
            eater: {
              id: testShortcode("ledgerParty", "LPY-2AAA"),
              name: "Sample eater",
            },
            timesEaten: 1,
            timesPlanned: 0,
            firstEatenOn: null,
            lastEatenOn: null,
            typicalAmount: { value: 2, unit: "g" },
            perWeek: 1,
            mealTypes: [],
            entries: [],
            truncated: false,
          },
        ],
      } satisfies z.output<typeof diaryFoodHistoryOut>,
    );

    render(<FoodHistory subject={subject} />, { wrapper: harness.wrapper });
    fireEvent.click(screen.getByRole("button", { name: "Food history" }));
    fireEvent.click(await screen.findByRole("button", { name: "Log again" }));
    expect(
      screen.getByRole("button", { name: "Breakfast", pressed: true }),
    ).toBeVisible();
    fireEvent.change(screen.getByRole("textbox", { name: "Amount" }), {
      target: { value: "7" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Dinner" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    clock.mockReturnValue(13);
    fireEvent.click(screen.getByRole("button", { name: "Log again" }));
    expect(screen.getByRole("textbox", { name: "Amount" })).toHaveValue("2");
    expect(
      screen.getByRole("button", { name: "Lunch", pressed: true }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Log serving" })).toBeEnabled();
  });
});
