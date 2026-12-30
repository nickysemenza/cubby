import type { FinanceAnomalies as Anomalies } from "@cubby/schemas/observability";
import { plotSparklinesInputSchema } from "@cubby/schemas/plot";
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

const sparkReads: Array<{
  dimension: string;
  ids: string[];
  categoryMode?: "exact";
}> = [];

function serve(data: Anomalies) {
  harness = createBrowserTestHarness();
  sparkReads.length = 0;
  restore = overrideOperationDispatch(async (operation, input) => {
    if (operation === "observability.financeAnomalies")
      return { ok: true, data };
    if (operation === "plot.sparklines") {
      const { dimension, ids, categoryMode } =
        plotSparklinesInputSchema.parse(input);
      sparkReads.push({ dimension, ids, categoryMode });
      return {
        ok: true,
        data: {
          asOfDate: "2030-03-15",
          buckets: [
            {
              key: "2030-02",
              label: "Feb",
              start: "2030-02-01",
              end: "2030-02-28",
              isPartial: false,
            },
            {
              key: "2030-03",
              label: "Mar",
              start: "2030-03-01",
              end: "2030-03-31",
              isPartial: true,
            },
          ],
          unit: "currency_cents",
          seriesById: Object.fromEntries(
            ids.map((id) => [
              id,
              {
                values: [100, 300],
                total: 400,
                min: 100,
                p50: 200,
                max: 300,
                latest: 300,
                priorPeriodDeltaPct: 200,
              },
            ]),
          ),
        },
      };
    }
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
        {
          categoryShortcode: "SPC-9P2Q",
          categoryName: "Supplies",
          current30dCents: 45000,
          trailingAvgCents: 30000,
          deltaPct: 55,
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
    // One batched trend read per dimension, never one per row.
    expect(
      sparkReads.toSorted((a, b) => a.dimension.localeCompare(b.dimension)),
    ).toEqual([
      {
        dimension: "spendingCategory",
        ids: ["SPC-7M4K", "SPC-9P2Q"],
        categoryMode: "exact",
      },
      { dimension: "vendor", ids: ["VEN-4K7M"], categoryMode: undefined },
    ]);
    expect(
      await screen.findByRole("button", {
        name: /Groceries net spend, last 12 months/,
      }),
    ).toBeInTheDocument();
  });
});
