import type { diaryFoodHistoryOut } from "@cubby/schemas/diary";
import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";
import type { z } from "zod";

import { diary } from "~/integrations/tanstack-query/generated/domains/diary.gen";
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
      usedInRecipeCount: 1,
      usedInRecipes: [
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
      within(usages).getByText("Vegetables · Alternative · 2 cups"),
    ).toBeVisible();
  });
});
