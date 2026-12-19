import type { FinanceAnomalies } from "@cubby/schemas/observability";
import { testShortcode } from "@cubby/schemas/testing";
import { fromPartial } from "@total-typescript/shoehorn";
import { afterEach, expect, it, vi } from "vite-plus/test";

import * as expenseContributionStore from "~/domains/household-contribution/server/repo/expense-contribution-store";
import type { Database } from "~/server/db/database";
import * as repositoryAccess from "~/server/db/repository-access.boundary";

import { readFinanceAnomalies } from "./finance-anomalies";

function recurringBill(
  vendorName: string,
  cadenceDays: number,
  daysSinceLast: number,
): FinanceAnomalies["missingRecurringBills"][number] {
  return {
    vendorShortcode: testShortcode("vendor", vendorName),
    vendorName,
    cadenceDays,
    daysSinceLast,
    typicalCents: 2500,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

it("returns overdue weekly or slower bills through three missed cycles", async () => {
  const monthly = recurringBill("Synthetic monthly bill", 30, 32);
  const weekly = recurringBill("Synthetic weekly bill", 7, 21);
  const categorySpikes = [
    {
      categoryShortcode: testShortcode(
        "spendingCategory",
        "synthetic services",
      ),
      categoryName: "Synthetic services",
      current30dCents: 18000,
      trailingAvgCents: 6000,
      deltaPct: 200,
    },
  ];
  const execute = vi
    .fn()
    .mockResolvedValueOnce([
      monthly,
      recurringBill("Synthetic expired weekly bill", 7, 22),
      weekly,
      recurringBill("Synthetic six-day event", 6, 8),
    ])
    .mockResolvedValueOnce(categorySpikes)
    .mockResolvedValue([]);
  vi.spyOn(
    expenseContributionStore,
    "hasGuestExpenseAttribution",
  ).mockResolvedValue(false);
  vi.spyOn(repositoryAccess, "repositoryQueries").mockReturnValue(
    fromPartial({ execute }),
  );

  const result = await readFinanceAnomalies(fromPartial<Database>({}));

  expect(result).toEqual({
    missingRecurringBills: [monthly, weekly],
    categorySpikes,
    unsettledPurchases: [],
    unmatchedSettlements: [],
  });
});
