import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { householdLocalDate } from "~/lib/household-date";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { StockCohorts } from "./stock-cohorts";

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  harness?.dispose();
  harness = undefined;
  restore = undefined;
});

// Failure modes: unvalued entries silently count as $0 in the stock value,
// or single units read as a low-stock alert the data cannot support.
describe("Stock cohorts", () => {
  it("totals current stock and names what the value excludes", async () => {
    const month = householdLocalDate().slice(0, 7);
    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async (operation) => {
      if (operation === "inventory.insights")
        return {
          ok: true,
          data: [
            {
              month,
              entries: 3,
              valuation: 40,
              unvalued: 1,
              lastUnit: 2,
            },
          ],
        };
      throw new Error(`Unexpected ${operation}`);
    });
    render(<StockCohorts />, { wrapper: harness.wrapper });
    expect((await screen.findAllByText("$40"))[0]).toBeVisible();
    expect(screen.getByText("Excludes 1 unvalued")).toBeVisible();
    expect(screen.getByText("33.3% of entries")).toBeVisible();
    expect(
      screen.getByText("Counted as 1 each · no reorder levels"),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", { name: "Stock value by month added" }),
    ).toBeVisible();
  });
});
