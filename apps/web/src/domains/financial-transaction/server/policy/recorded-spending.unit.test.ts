import { describe, expect, it } from "vite-plus/test";

import { buildPurchaseSpendingEvents } from "~/domains/purchase/server/repo/purchase-spending-events";

import { bookingAction } from "./booking-action";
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

  it("recognizes a later-claimed negative adjustment as refund-side in availableSpendingMinor and bookingAction", () => {
    const graphWithLaterClaimedAdj = {
      purchaseDate: "2026-01-15",
      statedTotalMinor: null,
      lines: [
        vendorLine(10_000n, { date: "2026-01-15" }),
        vendorLine(-2_000n, {
          date: "2026-01-15",
          lineKind: "other_adjustment",
          claimDates: ["2026-02-10"],
        }),
      ],
      settlements: [],
    };

    const noClaim = {
      ...graphWithLaterClaimedAdj,
      lines: graphWithLaterClaimedAdj.lines.map((line) => ({
        ...line,
        claimDates: [],
      })),
    };
    expect(availableSpendingMinor(noClaim, 10_000n)).toBe(8_000n);
    expect(availableSpendingMinor(noClaim, -2_000n)).toBe(0n);

    // Charge capacity sees full $100 gross; refund capacity sees existing -$20 adjustment.
    expect(availableSpendingMinor(graphWithLaterClaimedAdj, 10_000n)).toBe(
      10_000n,
    );
    expect(availableSpendingMinor(graphWithLaterClaimedAdj, -2_000n)).toBe(
      -2_000n,
    );

    const expensesForBooking = graphWithLaterClaimedAdj.lines.map((line) => ({
      ...line,
      carriedElsewhere: false,
      refundPaired: false,
    }));
    // Charge links against full $100 gross; refund links against existing -$20 credit
    // instead of triggering create_aggregate and duplicating the Expense.
    expect(
      bookingAction({
        economicRole: "vendor",
        transactionAmountMinor: 10_000n,
        purchase: { date: "2026-01-15", statedTotalMinor: null },
        expenses: expensesForBooking,
        previouslySettledMinor: 0n,
      }),
    ).toMatchObject({
      kind: "ready",
      action: "link_existing",
      existingBookedMinor: 10_000n,
      remainingBookedMinor: 10_000n,
    });
    expect(
      bookingAction({
        economicRole: "vendor",
        transactionAmountMinor: -2_000n,
        purchase: { date: "2026-01-15", statedTotalMinor: null },
        expenses: expensesForBooking,
        previouslySettledMinor: 0n,
      }),
    ).toMatchObject({
      kind: "ready",
      action: "link_existing",
      existingBookedMinor: -2_000n,
      remainingBookedMinor: -2_000n,
    });
  });

  it("agrees on $80 across availableSpendingMinor, computeAuthoritativeOrderCapacity, bookingAction, and Calendar gross for a same-day $100 + -$20 principal order with $80 statedTotal", () => {
    const sameDayNetOrder = {
      purchaseDate: "2026-01-15",
      statedTotalMinor: 8_000n,
      lines: [
        vendorLine(10_000n, { date: "2026-01-15", lineKind: "principal" }),
        vendorLine(-2_000n, { date: "2026-01-15", lineKind: "principal" }),
      ],
      settlements: [],
    };

    expect(availableSpendingMinor(sameDayNetOrder, 8_000n)).toBe(8_000n);
    expect(computeAuthoritativeOrderCapacity(sameDayNetOrder)).toEqual({
      orderTotalMinor: 8_000,
      settledMinor: 0,
      remainingCapacityMinor: 8_000,
    });
    expect(
      bookingAction({
        economicRole: "vendor",
        transactionAmountMinor: 8_000n,
        purchase: { date: "2026-01-15", statedTotalMinor: 8_000n },
        expenses: sameDayNetOrder.lines.map((line) => ({
          ...line,
          carriedElsewhere: false,
          refundPaired: false,
        })),
        previouslySettledMinor: 0n,
      }),
    ).toMatchObject({
      kind: "ready",
      action: "link_existing",
      existingBookedMinor: 8_000n,
      remainingBookedMinor: 8_000n,
    });

    const calendarEvents = buildPurchaseSpendingEvents(
      { date: "2026-01-15", statedTotal: 80 },
      [
        {
          id: "item",
          cost: 100,
          date: "2026-01-15",
          lineKind: "principal",
          future: false,
          claimDates: [],
        },
        {
          id: "credit",
          cost: -20,
          date: "2026-01-15",
          lineKind: "principal",
          future: false,
          claimDates: [],
        },
      ],
      [],
    );
    expect(calendarEvents).toHaveLength(1);
    expect(calendarEvents[0]).toMatchObject({
      occurrence: "original",
      amount: 80,
      ledgerAmount: 80,
    });
  });

  it("refuses grouped duplicate reconciliation on a Jan $100 item with a Feb -$20 principal while retaining $100 gross", () => {
    const janOrderWithFebReturn: AuthoritativeCapacityGraph = {
      purchaseDate: "2026-01-15",
      statedTotalMinor: 10_000n,
      lines: [
        vendorLine(10_000n, { date: "2026-01-15", lineKind: "principal" }),
        vendorLine(-2_000n, { date: "2026-02-10", lineKind: "principal" }),
      ],
      settlements: [],
    };

    // Refund-side Feb line must NOT reduce charge capacity to $80; authoritative
    // charge-only duplicate reconciliation refuses the unsupported refund graph.
    expect(availableSpendingMinor(janOrderWithFebReturn, 10_000n)).toBe(
      10_000n,
    );
    expect(computeAuthoritativeOrderCapacity(janOrderWithFebReturn)).toBeNull();
  });
});
