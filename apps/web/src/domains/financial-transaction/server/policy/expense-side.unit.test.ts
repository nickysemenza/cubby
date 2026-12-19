import { describe, expect, it } from "vite-plus/test";

import {
  classifyPurchaseExpenseSides,
  type PurchaseExpenseSideAllocationInput,
  type PurchaseExpenseSideLineInput,
  type PurchaseExpenseSidePurchaseInput,
} from "./expense-side";

const purchase = (
  overrides: Partial<PurchaseExpenseSidePurchaseInput> = {},
): PurchaseExpenseSidePurchaseInput => ({
  date: "2026-01-15",
  statedTotalMinor: 10_000n,
  sourceCurrency: null,
  sourceStatedTotalMinor: null,
  ...overrides,
});

const line = (
  overrides: Partial<PurchaseExpenseSideLineInput> = {},
): PurchaseExpenseSideLineInput => ({
  economicRole: "vendor",
  lineKind: "principal",
  date: "2026-01-15",
  costMinor: 10_000n,
  sourceCurrency: null,
  sourceCostMinor: null,
  bookingTransactionCode: null,
  bookingTransactionKind: null,
  ...overrides,
});

describe("classifyPurchaseExpenseSides", () => {
  it("marks non-vendor economic roles and non-charge/non-refund booking kinds out of scope", () => {
    const item = line({ costMinor: 10_000n });
    const reimbursement = line({
      economicRole: "reimbursement",
      costMinor: -4_000n,
    });
    const incomeBooked = line({
      costMinor: -2_000n,
      bookingTransactionKind: "income",
    });
    const sides = classifyPurchaseExpenseSides({
      purchase: purchase(),
      expenses: [item, reimbursement, incomeBooked],
      allocations: [],
    });

    expect(sides.get(item)).toBe("charge");
    expect(sides.get(reimbursement)).toBe("out_of_scope");
    expect(sides.get(incomeBooked)).toBe("out_of_scope");
  });

  it("classifies refund-booked and refund-paired lines as refund regardless of lineKind", () => {
    const item = line({ costMinor: 10_000n });
    const receiptFirstAdjustment = line({
      lineKind: "other_adjustment",
      costMinor: -2_000n,
      bookingTransactionCode: "FTX-REF-1",
      bookingTransactionKind: "refund",
    });
    const statementFirstPrincipal = line({
      lineKind: "principal",
      costMinor: -1_500n,
      bookingTransactionCode: "FTX-REF-2",
      bookingTransactionKind: "refund",
    });
    const pairedWithoutKind = line({
      lineKind: "other_adjustment",
      costMinor: -1_000n,
      bookingTransactionCode: "FTX-PAIR",
      bookingTransactionKind: null,
    });
    const purchaseBooked = line({
      lineKind: "other_adjustment",
      costMinor: -500n,
      bookingTransactionCode: "FTX-CHG",
      bookingTransactionKind: "purchase",
    });
    const allocations: PurchaseExpenseSideAllocationInput[] = [
      {
        transactionCode: "FTX-PAIR",
        transactionKind: "adjustment",
        amountMinor: -1_000n,
        live: true,
      },
      {
        transactionCode: "FTX-CHG",
        transactionKind: "purchase",
        amountMinor: 9_500n,
        live: true,
      },
    ];

    const sides = classifyPurchaseExpenseSides({
      purchase: purchase(),
      expenses: [
        item,
        receiptFirstAdjustment,
        statementFirstPrincipal,
        pairedWithoutKind,
        purchaseBooked,
      ],
      allocations,
    });

    expect(sides.get(item)).toBe("charge");
    expect(sides.get(receiptFirstAdjustment)).toBe("refund");
    expect(sides.get(statementFirstPrincipal)).toBe("refund");
    expect(sides.get(pairedWithoutKind)).toBe("refund");
    expect(sides.get(purchaseBooked)).toBe("charge");
  });

  it("does not treat a voided refund allocation as live refund-pair evidence", () => {
    const item = line({ costMinor: 10_000n });
    const deposit = line({
      lineKind: "other_adjustment",
      costMinor: -1_000n,
      bookingTransactionCode: "FTX-VOID",
      bookingTransactionKind: null,
    });

    const sides = classifyPurchaseExpenseSides({
      purchase: purchase({ statedTotalMinor: 9_000n }),
      expenses: [item, deposit],
      allocations: [
        {
          transactionCode: "FTX-VOID",
          transactionKind: "refund",
          amountMinor: -1_000n,
          live: false,
        },
      ],
    });

    expect(sides.get(item)).toBe("charge");
    expect(sides.get(deposit)).toBe("charge");
  });

  it("preserves unbooked discount, deposit, return, clawback, and refund-fee semantics", () => {
    const item = line({ costMinor: 10_000n });
    const promo = line({ lineKind: "discount", costMinor: -1_000n });
    const returnedItem = line({
      lineKind: "principal",
      costMinor: -3_000n,
      date: "2026-01-20",
    });
    const clawback = line({
      lineKind: "discount",
      costMinor: 300n,
      date: "2026-01-20",
    });
    const earlyChargeFee = line({
      lineKind: "fee",
      costMinor: 200n,
      date: "2026-01-16",
    });
    const returnFee = line({
      lineKind: "fee",
      costMinor: 500n,
      date: "2026-01-20",
    });

    const sides = classifyPurchaseExpenseSides({
      purchase: purchase({ statedTotalMinor: 9_200n }),
      expenses: [
        item,
        promo,
        returnedItem,
        clawback,
        earlyChargeFee,
        returnFee,
      ],
      allocations: [{ transactionKind: "refund", amountMinor: -2_200n }],
    });

    expect(sides.get(item)).toBe("charge");
    expect(sides.get(promo)).toBe("charge");
    expect(sides.get(earlyChargeFee)).toBe("charge");
    expect(sides.get(returnedItem)).toBe("refund");
    expect(sides.get(clawback)).toBe("refund");
    expect(sides.get(returnFee)).toBe("refund");
  });

  it("classifies unbooked negative lines as refund when stated total is covered, a claim is later, or the order is return-only", () => {
    const item = line({ costMinor: 10_000n });
    const sameDayRefund = line({
      lineKind: "other_adjustment",
      costMinor: -2_000n,
      date: "2026-01-15",
    });
    const byStatedTotal = classifyPurchaseExpenseSides({
      purchase: purchase({ statedTotalMinor: 10_000n }),
      expenses: [item, sameDayRefund],
      allocations: [],
    });
    expect(byStatedTotal.get(sameDayRefund)).toBe("refund");

    const claimedLater = line({
      lineKind: "other_adjustment",
      costMinor: -2_000n,
      date: "2026-01-15",
      claimDates: ["2026-01-22"],
    });
    const byClaimDate = classifyPurchaseExpenseSides({
      purchase: purchase({ statedTotalMinor: null }),
      expenses: [item, claimedLater],
      allocations: [],
    });
    expect(byClaimDate.get(claimedLater)).toBe("refund");

    const returnOnly = line({
      lineKind: "principal",
      costMinor: -800n,
      date: "2026-01-15",
    });
    const byReturnOnly = classifyPurchaseExpenseSides({
      purchase: purchase({ statedTotalMinor: null }),
      expenses: [returnOnly],
      allocations: [],
    });
    expect(byReturnOnly.get(returnOnly)).toBe("refund");
  });

  it("uses foreign sourceCostMinor when an unpriced foreign refund line has no USD costMinor yet", () => {
    const item = line({
      costMinor: null,
      sourceCurrency: "EUR",
      sourceCostMinor: 10_000,
    });
    const vatRefund = line({
      lineKind: "tax",
      costMinor: null,
      sourceCurrency: "EUR",
      sourceCostMinor: -1_200,
      date: "2026-01-25",
    });
    const sides = classifyPurchaseExpenseSides({
      purchase: purchase({
        statedTotalMinor: null,
        sourceCurrency: "EUR",
        sourceStatedTotalMinor: null,
      }),
      expenses: [item, vatRefund],
      allocations: [],
    });

    expect(sides.get(item)).toBe("charge");
    expect(sides.get(vatRefund)).toBe("refund");
  });
});
