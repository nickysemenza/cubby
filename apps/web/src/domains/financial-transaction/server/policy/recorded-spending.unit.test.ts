import { describe, expect, it } from "vite-plus/test";

import {
  availableSpendingMinor,
  computeAuthoritativeOrderCapacity,
  type AuthoritativeCapacityGraph,
} from "./recorded-spending";

const vendorLine = (
  costMinor: bigint | null,
  overrides: Partial<AuthoritativeCapacityGraph["lines"][number]> = {},
): AuthoritativeCapacityGraph["lines"][number] => ({
  costMinor,
  lineKind: "principal",
  future: false,
  economicRole: "vendor",
  bookingTransactionCode: null,
  offsetsExpenseId: null,
  ...overrides,
});

const settlement = (
  transactionCode: string,
  amountMinor: bigint,
  overrides: Partial<AuthoritativeCapacityGraph["settlements"][number]> = {},
): AuthoritativeCapacityGraph["settlements"][number] => ({
  transactionId: `tx-${transactionCode}`,
  transactionCode,
  amountMinor,
  transactionAmountMinor: amountMinor,
  allocatedMinor: amountMinor,
  deleted: false,
  accountDeleted: false,
  status: "posted",
  ledgerTransferId: null,
  kind: amountMinor < 0n ? "refund" : "purchase",
  ...overrides,
});

describe("recorded-spending capacity validation", () => {
  it("returns null when a Purchase carries a void or expected income split", () => {
    for (const status of ["void", "expected"] as const) {
      const positiveIncomeGraph: AuthoritativeCapacityGraph = {
        lines: [vendorLine(10_000n)],
        settlements: [
          settlement("FTX-INC1", 4_000n, { kind: "income", status }),
        ],
      };
      expect(availableSpendingMinor(positiveIncomeGraph, 10_000n)).toBeNull();
      expect(computeAuthoritativeOrderCapacity(positiveIncomeGraph)).toBeNull();

      const negativeIncomeGraph: AuthoritativeCapacityGraph = {
        lines: [vendorLine(10_000n)],
        settlements: [
          settlement("FTX-INC2", -4_000n, { kind: "income", status }),
        ],
      };
      expect(availableSpendingMinor(negativeIncomeGraph, 10_000n)).toBeNull();
      expect(computeAuthoritativeOrderCapacity(negativeIncomeGraph)).toBeNull();
    }
  });

  it("validates every linked reimbursement or income settlement before filtering", () => {
    const brokenReimbursementCases: AuthoritativeCapacityGraph["settlements"][number][] =
      [
        settlement("FTX-REIMB1", -2_500n, { status: "void", kind: "refund" }),
        settlement("FTX-REIMB2", -2_500n, {
          status: "expected",
          kind: "refund",
        }),
        settlement("FTX-REIMB3", -2_500n, { deleted: true, kind: "income" }),
        settlement("FTX-REIMB4", -2_500n, {
          accountDeleted: true,
          kind: "income",
        }),
        settlement("FTX-REIMB5", -2_500n, {
          allocatedMinor: -2_000n,
          kind: "income",
        }),
        settlement("FTX-REIMB6", 2_500n, {
          transactionAmountMinor: -2_500n,
          allocatedMinor: -2_500n,
          kind: "income",
        }),
      ];

    for (const entry of brokenReimbursementCases) {
      const graph: AuthoritativeCapacityGraph = {
        lines: [
          vendorLine(10_000n),
          vendorLine(-2_500n, {
            economicRole: "reimbursement",
            bookingTransactionCode: entry.transactionCode,
          }),
        ],
        settlements: [entry],
      };
      expect(availableSpendingMinor(graph, 10_000n)).toBeNull();
      expect(computeAuthoritativeOrderCapacity(graph)).toBeNull();
    }
  });

  it("refuses positive income slices in computeAuthoritativeOrderCapacity even when posted", () => {
    const graph: AuthoritativeCapacityGraph = {
      lines: [vendorLine(10_000n)],
      settlements: [
        settlement("FTX-INC3", 4_000n, { kind: "income", status: "posted" }),
      ],
    };
    expect(computeAuthoritativeOrderCapacity(graph)).toBeNull();
  });

  it("computes remaining capacity for valid posted partial settlements and ignores valid posted reimbursements in availableSpendingMinor", () => {
    const partialGraph: AuthoritativeCapacityGraph = {
      lines: [vendorLine(10_000n)],
      settlements: [settlement("FTX-PART1", 4_000n)],
    };
    expect(computeAuthoritativeOrderCapacity(partialGraph)).toEqual({
      orderTotalMinor: 10_000,
      settledMinor: 4_000,
      remainingCapacityMinor: 6_000,
    });

    const validReimbursementGraph: AuthoritativeCapacityGraph = {
      lines: [
        vendorLine(10_000n),
        vendorLine(-2_000n, {
          economicRole: "reimbursement",
          bookingTransactionCode: "FTX-REIMB-OK",
        }),
      ],
      settlements: [
        settlement("FTX-PART2", 4_000n),
        settlement("FTX-REIMB-OK", -2_000n, { kind: "income" }),
      ],
    };
    expect(availableSpendingMinor(validReimbursementGraph, 6_000n)).toBe(
      6_000n,
    );
  });

  it("delegates charge/refund side classification to classifyPurchaseExpenseSides for refund-booked adjustments, clawbacks, and unpaired reimbursements", () => {
    const graphWithUnpairedReimbursement: AuthoritativeCapacityGraph = {
      lines: [
        vendorLine(10_000n),
        vendorLine(-3_000n, {
          economicRole: "reimbursement",
          bookingTransactionCode: null,
        }),
      ],
      settlements: [settlement("FTX-CHG", 4_000n)],
    };
    expect(
      computeAuthoritativeOrderCapacity(graphWithUnpairedReimbursement),
    ).toEqual({
      orderTotalMinor: 10_000,
      settledMinor: 4_000,
      remainingCapacityMinor: 6_000,
    });

    const graphWithClawback: AuthoritativeCapacityGraph = {
      lines: [vendorLine(10_000n), vendorLine(500n, { lineKind: "discount" })],
      settlements: [],
    };
    expect(computeAuthoritativeOrderCapacity(graphWithClawback)).toBeNull();
    expect(availableSpendingMinor(graphWithClawback, 10_000n)).toBe(10_000n);
  });
});
