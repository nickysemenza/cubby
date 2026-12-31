import { describe, expect, it } from "vite-plus/test";

import {
  calculateFinancialReconciliation,
  type FinancialReconciliationInput,
} from "./financial-reconciliation";

const base: FinancialReconciliationInput = {
  settleableExpenseTotal: 10,
  settleableUnpricedExpenseCount: 0,
  transactionCount: 1,
  postedTransactionCount: 1,
  outstandingTransactionCount: 0,
  postedTotal: 10,
  projectedTotal: 10,
  postedRefundTotal: 0,
};

describe("calculateFinancialReconciliation", () => {
  it.each([
    {
      name: "pending with priced spend and no linked bank rows",
      input: {
        ...base,
        transactionCount: 0,
        postedTotal: 0,
        projectedTotal: 0,
      },
      status: "pending",
      delta: null,
    },
    {
      name: "unknown with an unpriced expense",
      input: { ...base, settleableUnpricedExpenseCount: 1 },
      status: "unknown",
      delta: null,
    },
    {
      name: "pending when projected settlement matches",
      input: {
        ...base,
        settleableExpenseTotal: 51.49,
        transactionCount: 2,
        outstandingTransactionCount: 1,
        postedTotal: 60.56,
        projectedTotal: 51.49,
      },
      status: "pending",
      delta: 0,
    },
    {
      name: "matched when posted settlement matches",
      input: base,
      status: "match",
      delta: 0,
    },
    {
      name: "mismatched against the projected total while outstanding",
      input: {
        ...base,
        outstandingTransactionCount: 1,
        projectedTotal: 12,
      },
      status: "mismatch",
      delta: 2,
    },
    {
      name: "compares in integer cents",
      input: { ...base, settleableExpenseTotal: 10.004, postedTotal: 10.001 },
      status: "match",
      delta: -0.0030000000000001137,
    },
    {
      name: "rounds negative half-cents toward positive infinity like JavaScript",
      input: {
        ...base,
        settleableExpenseTotal: -1.005,
        postedTotal: -1.004,
        projectedTotal: -1.004,
      },
      status: "match",
      delta: 0.0009999999999998899,
    },
    {
      // The shape that motivated `settleableExpenseTotal`: a payment schedule
      // part-way through. Three payments posted, eight still planned. Passing
      // the FULL expense total here reports a mismatch for a purchase that is
      // behaving exactly as intended, so callers must pass the incurred total.
      name: "match when only the incurred portion is compared",
      input: {
        ...base,
        settleableExpenseTotal: 34787,
        transactionCount: 3,
        postedTransactionCount: 3,
        postedTotal: 34787,
        projectedTotal: 34787,
      },
      status: "match",
      delta: 0,
    },
    {
      name: "mismatch if a caller passes the full total including planned spend",
      input: {
        ...base,
        settleableExpenseTotal: 142787,
        transactionCount: 3,
        postedTransactionCount: 3,
        postedTotal: 34787,
        projectedTotal: 34787,
      },
      status: "mismatch",
      delta: -108000,
    },
  ])("returns $status for $name", ({ input, status, delta }) => {
    const result = calculateFinancialReconciliation(input);
    expect(result.status).toBe(status);
    // oxlint-disable-next-line vitest/no-conditional-expect -- The data-dependent branch determines whether this optional case is applicable.
    if (delta === null) expect(result.delta).toBeNull();
    // oxlint-disable-next-line vitest/no-conditional-expect -- The data-dependent branch determines whether this optional case is applicable.
    else expect(result.delta).toBeCloseTo(delta);
  });
});

describe("expected settlement remainder", () => {
  const receipt = {
    ...base,
    settleableExpenseTotal: 60,
    postedTotal: 40,
    verifiedPostedTotal: 40,
    projectedTotal: 40,
    partialProofTotal: 60,
  };

  it("keeps linked pending bank evidence separate from the ledger remainder", () => {
    expect(
      calculateFinancialReconciliation({
        ...receipt,
        transactionCount: 2,
        outstandingTransactionCount: 1,
        projectedTotal: 60,
      }),
    ).toMatchObject({
      status: "partly_settled",
      expectedRemainder: 20,
      postedTotal: 40,
      projectedTotal: 60,
    });
  });

  it("retains overpayments and reopens an unexplained remainder after a ledger change", () => {
    expect(
      calculateFinancialReconciliation({
        ...receipt,
        postedTotal: 70,
        verifiedPostedTotal: 70,
        projectedTotal: 70,
      }),
    ).toMatchObject({ status: "mismatch", expectedRemainder: -10 });
    expect(
      calculateFinancialReconciliation({
        ...receipt,
        settleableExpenseTotal: 65,
      }),
    ).toMatchObject({ status: "mismatch", expectedRemainder: 25 });
  });

  it("deducts a refund only when its allocation posts", () => {
    const delayed = {
      ...receipt,
      settleableExpenseTotal: 50,
      postedTotal: 60,
      verifiedPostedTotal: 60,
      transactionCount: 2,
      outstandingTransactionCount: 1,
      projectedTotal: 50,
    };
    expect(calculateFinancialReconciliation(delayed)).toMatchObject({
      status: "pending",
      expectedRemainder: -10,
      postedRefundTotal: 0,
    });
    expect(
      calculateFinancialReconciliation({
        ...delayed,
        postedTotal: 50,
        verifiedPostedTotal: 50,
        postedRefundTotal: -10,
        outstandingTransactionCount: 0,
      }),
    ).toMatchObject({
      status: "match",
      expectedRemainder: 0,
      postedRefundTotal: -10,
    });
  });

  it("does not reduce the remainder with a broken allocation set", () => {
    expect(
      calculateFinancialReconciliation({
        ...receipt,
        verifiedPostedTotal: 0,
      }),
    ).toMatchObject({
      status: "mismatch",
      expectedRemainder: 60,
      unverifiedPostedTotal: 40,
    });
    expect(
      calculateFinancialReconciliation({ ...receipt, brokenAllocation: true }),
    ).toMatchObject({ status: "mismatch", unverifiedPostedTotal: 0 });
    expect(calculateFinancialReconciliation(receipt)).not.toHaveProperty(
      "unverifiedPostedTotal",
    );
  });
});
