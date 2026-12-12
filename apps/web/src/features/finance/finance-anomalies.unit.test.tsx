import type { FinanceAnomalies as Anomalies } from "@cubby/schemas/observability";
import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { FinanceAnomalies } from "./finance-anomalies";

const CLEAN: Anomalies = {
  missingRecurringBills: [],
  categorySpikes: [],
  unsettledPurchases: [],
  unmatchedSettlements: [],
};

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  harness?.dispose();
  harness = undefined;
  restore = undefined;
});

function serve(data: Anomalies) {
  harness = createBrowserTestHarness();
  restore = overrideOperationDispatch(async (operation) => {
    if (operation === "observability.financeAnomalies")
      return { ok: true, data };
    throw new Error(`Unexpected ${operation}`);
  });
  return harness;
}

// Failure modes: an empty group renders as a blank heading, a clean ledger
// shows nothing at all, or a row loses its record link or its money.
describe("Finance anomalies", () => {
  it("says so in one line when finance is clean", async () => {
    const h = serve(CLEAN);
    render(<FinanceAnomalies />, { wrapper: h.wrapper });
    expect(await screen.findByText("No anomalies detected")).toBeVisible();
    expect(screen.queryByRole("heading", { level: 3 })).toBeNull();
  });

  it("lists only the groups with findings, each row linking its record", async () => {
    const h = serve({
      ...CLEAN,
      missingRecurringBills: [
        {
          vendorShortcode: "VEN-4K7M",
          vendorName: "City Water",
          cadenceDays: 30,
          daysSinceLast: 41,
          typicalCents: 6420,
        },
      ],
      categorySpikes: [
        {
          categoryShortcode: "SPC-7M4K",
          categoryName: "Groceries",
          current30dCents: 90000,
          trailingAvgCents: 60000,
          deltaPct: 50,
        },
      ],
      unmatchedSettlements: [
        {
          transactionShortcode: "FTX-9P2Q",
          description: "SYNTHETIC HARDWARE",
          postedAt: "2026-11-10",
          amountCents: 12999,
          daysOpen: 20,
        },
      ],
    });
    render(<FinanceAnomalies />, { wrapper: h.wrapper });
    expect(
      await screen.findByRole("link", { name: "City Water" }),
    ).toHaveAttribute("href", "/vendors/VEN-4K7M");
    expect(screen.getByText("Every 30 days · 11 days overdue")).toBeVisible();
    expect(screen.getByText("$64.20")).toBeVisible();
    expect(screen.getByRole("link", { name: "Groceries" })).toHaveAttribute(
      "href",
      "/spending-categories/SPC-7M4K",
    );
    expect(screen.getByText("+50%")).toBeVisible();
    expect(
      screen.getByRole("link", { name: "SYNTHETIC HARDWARE" }),
    ).toHaveAttribute("href", "/financial-transactions/FTX-9P2Q");
    expect(
      screen.getByRole("heading", { name: "Missing recurring bills" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("heading", { name: "Unsettled purchases" }),
    ).toBeNull();
    expect(screen.queryByText("No anomalies detected")).toBeNull();
  });
});
