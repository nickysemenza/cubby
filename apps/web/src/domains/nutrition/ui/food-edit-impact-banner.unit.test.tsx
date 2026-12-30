import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { FoodEditImpactBanner } from "./food-edit-impact-banner";

it("offers a retry on a failed impact calculation and reports recipe truncation", async ({
  onTestFinished,
}) => {
  const harness = createBrowserTestHarness();
  const subject = {
    kind: "ingredient",
    ingredientId: testShortcode("ingredient", "ING-2AAA"),
  } as const;
  let attempts = 0;
  const restore = overrideOperationDispatch(async (operation) => {
    if (operation !== "diary.foodEditImpact") throw new Error(operation);
    if (++attempts === 1) throw new Error("Synthetic impact failure");
    return {
      ok: true,
      data: {
        subject,
        totalDirectServings: 0,
        affectedMembers: [],
        dateSpan: null,
        usedInRecipeCount: 2,
        usedInRecipes: [
          { recipeId: "RCP-2AAA", name: "Stew", role: "primary" },
        ],
        estimatedKcalDelta: null,
        coachingTargetsPreserved: true,
      },
    };
  });
  onTestFinished(() => {
    restore();
    harness.dispose();
  });
  render(<FoodEditImpactBanner subject={subject} />, {
    wrapper: harness.wrapper,
  });
  expect(await screen.findByText("Synthetic impact failure")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(
    await screen.findByText("1 of 2 affected parent recipes shown"),
  ).toBeVisible();
});
