import { expect, it } from "vite-plus/test";

import {
  purchaseExpensePricing,
  purchaseExpensePricingNote,
} from "./purchase-receipt";

it.each([
  {
    name: "a planned price and an unpriced incurred line",
    counts: { incurredExpenseCount: 1, unpricedIncurredExpenseCount: 1 },
    expectedPricing: "unpriced",
    note: "All incurred expenses unpriced",
  },
  {
    name: "only planned expenses",
    counts: { incurredExpenseCount: 0, unpricedIncurredExpenseCount: 0 },
    expectedPricing: "no-incurred",
    note: "No incurred expenses",
  },
  {
    name: "a genuine zero with an unpriced planned line",
    counts: { incurredExpenseCount: 1, unpricedIncurredExpenseCount: 0 },
    expectedPricing: "priced",
    note: null,
  },
  {
    name: "an older response without incurred counts",
    counts: {},
    expectedPricing: "partial",
    note: null,
  },
])("interprets a zero total for $name", ({ counts, expectedPricing, note }) => {
  const pricing = purchaseExpensePricing({
    expenseCount: 2,
    unpricedExpenseCount: 1,
    expenseTotal: 0,
    ...counts,
  });

  expect(pricing).toBe(expectedPricing);
  expect(purchaseExpensePricingNote(pricing)).toBe(note);
});
