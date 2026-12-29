import { expect, it } from "vite-plus/test";

import { planForeignPurchaseFxSnap, type FxSnapInput } from "./fx-snap-policy";

const partialOrder: FxSnapInput = {
  purchase: {
    date: "2026-01-01",
    sourceCurrency: "EUR",
    sourceStatedTotalMinor: 10_000,
    statedTotalMinor: null,
    fxStatus: null,
    fxRate: null,
    fxRateDate: null,
  },
  expenses: [
    {
      id: "item",
      sourceCurrency: "EUR",
      sourceCostMinor: 2_000,
      costMinor: null,
      lineKind: "principal",
      lineBasis: "item_line",
      economicRole: "vendor",
      date: "2026-01-01",
      bookingTransactionKind: null,
      productId: null,
      canRetireLump: false,
    },
  ],
  allocations: [
    {
      amountMinor: 100n,
      transactionStatus: "posted",
      transactionKind: "purchase",
    },
  ],
  ecbReference: null,
};

it("defers settlement when there is no rate to validate the installment", () => {
  expect(planForeignPurchaseFxSnap(partialOrder)).toBeNull();
});

it("reserves the unitemized share of a fully paid foreign order", () => {
  const plan = planForeignPurchaseFxSnap({
    ...partialOrder,
    allocations: [{ ...partialOrder.allocations[0]!, amountMinor: 11_003n }],
    ecbReference: { rate: 1.1, rateDate: "2025-12-31" },
  });
  expect(plan).toMatchObject({
    fxStatus: "settled",
    statedTotalMinor: 11_003n,
    expenseUpdates: [{ id: "item", costMinor: 2_201n }],
    retireExpenseIds: [],
  });
});
