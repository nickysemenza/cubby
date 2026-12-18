import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { householdLocalDate } from "~/lib/household-date";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { RecipeCoverage } from "./recipe-coverage";

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  harness?.dispose();
  harness = undefined;
  restore = undefined;
});

// Failure modes: coverage divides by the wrong denominator, or the overall
// median is replaced by a median of monthly medians.
describe("Recipe coverage", () => {
  it("states coverage over the whole collection and the server's median", async () => {
    const month = householdLocalDate().slice(0, 7);
    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async (operation) => {
      if (operation === "recipe.insights")
        return {
          ok: true,
          data: {
            months: [
              {
                month,
                recipes: 4,
                withCalories: 3,
                withServingCost: 1,
                medianServingCost: 2,
              },
            ],
            medianServingCost: 2.5,
          },
        };
      throw new Error(`Unexpected ${operation}`);
    });
    render(<RecipeCoverage />, { wrapper: harness.wrapper });
    expect(await screen.findByText("75%")).toBeVisible();
    expect(screen.getByText("3 of 4")).toBeVisible();
    expect(screen.getByText("25%")).toBeVisible();
    expect(screen.getAllByText("$2.50")[0]).toBeVisible();
    expect(screen.getByText("Across 1 costed recipe")).toBeVisible();
  });
});
