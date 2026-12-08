/** Synthetic settlements: refund legs booked by their own bank scopes and
 * member corrections never deadlock an order scope. */
import { describe, expect, it } from "vitest";

import {
  memberCorrectsRecordedSpending,
  refundLegElsewhere,
  unexplainedSettlements,
} from "~/server/domains/purchase-money/policy/order-settlement-evidence";

const allocation = (
  id: string,
  transactionId: string,
  amountMinor: bigint,
  purchaseId = "purchase-1",
) => ({ id, transactionId, purchaseId, amountMinor, deletedAt: null });

const transactions = [
  { id: "charge-1", kind: "purchase" },
  { id: "charge-2", kind: "purchase" },
  { id: "refund-1", kind: "refund" },
  { id: "refund-2", kind: "refund" },
  { id: "payout-1", kind: "income" },
];

describe("refundLegElsewhere", () => {
  it("answers for a refund another scope booked", () => {
    expect(
      refundLegElsewhere(
        allocation("a", "refund-1", -25341n),
        transactions,
        false,
      ),
    ).toBe(true);
  });

  it("leaves a refund this scope owns to its own evidence", () => {
    expect(
      refundLegElsewhere(
        allocation("a", "refund-1", -25341n),
        transactions,
        true,
      ),
    ).toBe(false);
  });

  it("never excuses a negative non-refund movement", () => {
    expect(
      refundLegElsewhere(
        allocation("a", "payout-1", -25341n),
        transactions,
        false,
      ),
    ).toBe(false);
  });
});

describe("unexplainedSettlements", () => {
  const allocations = [
    allocation("alloc-1", "charge-1", 141681n),
    allocation("alloc-2", "charge-2", 141681n),
    allocation("alloc-r1", "refund-1", -25341n),
    allocation("alloc-r2", "refund-2", -25341n),
    allocation("alloc-other", "charge-1", 500n, "purchase-2"),
  ];

  it("accepts both split-ticket charges beside separately scoped refunds", () => {
    expect(
      unexplainedSettlements({
        purchaseId: "purchase-1",
        allocations,
        transactions,
        explained: new Set(["charge-1", "charge-2"]),
        ownedHere: () => false,
      }),
    ).toEqual([]);
  });

  it("still flags a charge no evidence explains", () => {
    expect(
      unexplainedSettlements({
        purchaseId: "purchase-1",
        allocations,
        transactions,
        explained: new Set(["charge-1"]),
        ownedHere: () => false,
      }).map((row) => row.id),
    ).toEqual(["alloc-2"]);
  });

  it("still flags a stale refund this scope owns", () => {
    expect(
      unexplainedSettlements({
        purchaseId: "purchase-1",
        allocations,
        transactions,
        explained: new Set(["charge-1", "charge-2"]),
        ownedHere: (id) => id === "alloc-r1",
      }).map((row) => row.id),
    ).toEqual(["alloc-r1"]);
  });

  it("excuses the adopted statement charge", () => {
    expect(
      unexplainedSettlements({
        purchaseId: "purchase-1",
        allocations: allocations.slice(0, 1),
        transactions,
        explained: new Set(),
        adoptedId: "alloc-1",
        ownedHere: () => true,
      }),
    ).toEqual([]);
  });
});

describe("unexplainedSettlements for split settlement legs", () => {
  const split = [
    allocation("own", "charge-1", 4979n),
    allocation("sibling", "charge-2", 403n),
  ];
  const owns = (id: string) => id === "own";

  it("leaves a second charge to the scope that booked it when the charges settle the order", () => {
    expect(
      unexplainedSettlements({
        purchaseId: "purchase-1",
        allocations: split,
        transactions,
        explained: new Set(["charge-1"]),
        ownedHere: owns,
        orderTotalMinor: 5382n,
      }),
    ).toEqual([]);
  });

  it("leaves friends' reimbursements to their own scopes beside the conserved charge", () => {
    expect(
      unexplainedSettlements({
        purchaseId: "purchase-1",
        allocations: [
          allocation("charge", "charge-1", 481200n),
          allocation("own", "payout-1", -120300n),
          allocation("friend", "payout-2", -120300n),
        ],
        transactions: [...transactions, { id: "payout-2", kind: "income" }],
        explained: new Set(["payout-1"]),
        ownedHere: owns,
        orderTotalMinor: 481200n,
      }),
    ).toEqual([]);
  });

  it("leaves a legacy-owned friend's reimbursement beside the explained charge", () => {
    expect(
      unexplainedSettlements({
        purchaseId: "purchase-1",
        allocations: [
          allocation("charge", "charge-1", 481200n),
          allocation("legacy-guest", "payout-1", -120300n),
        ],
        transactions,
        explained: new Set(["charge-1"]),
        ownedHere: (id) => id === "legacy-guest",
        orderTotalMinor: 481200n,
      }),
    ).toEqual([]);
  });

  it("flags sibling charges that do not settle the order total", () => {
    expect(
      unexplainedSettlements({
        purchaseId: "purchase-1",
        allocations: split,
        transactions,
        explained: new Set(["charge-1"]),
        ownedHere: owns,
        orderTotalMinor: 4979n,
      }).map((row) => row.id),
    ).toEqual(["sibling"]);
  });

  it("flags a sibling leg this scope owns", () => {
    expect(
      unexplainedSettlements({
        purchaseId: "purchase-1",
        allocations: split,
        transactions,
        explained: new Set(["charge-1"]),
        ownedHere: () => true,
        orderTotalMinor: 5382n,
      }).map((row) => row.id),
    ).toEqual(["sibling"]);
  });

  it("flags charges when no leg is this scope's own", () => {
    expect(
      unexplainedSettlements({
        purchaseId: "purchase-1",
        allocations: split,
        transactions,
        explained: new Set(),
        ownedHere: () => false,
        orderTotalMinor: 5382n,
      }).map((row) => row.id),
    ).toEqual(["own", "sibling"]);
  });

  it("flags a negative sibling leg that is not a reimbursement", () => {
    expect(
      unexplainedSettlements({
        purchaseId: "purchase-1",
        allocations: [...split, allocation("reversal", "charge-3", -100n)],
        transactions: [...transactions, { id: "charge-3", kind: "purchase" }],
        explained: new Set(["charge-1"]),
        ownedHere: owns,
        orderTotalMinor: 5382n,
      }).map((row) => row.id),
    ).toEqual(["sibling", "reversal"]);
  });
});

describe("memberCorrectsRecordedSpending", () => {
  it("lets a member-entered Expense correct a contradicted Purchase", () => {
    expect(
      memberCorrectsRecordedSpending(
        [{ table: "Expense", fact: "manual-tax-line" }],
        false,
      ),
    ).toBe(true);
  });

  it("lets a member field decision restate a stale Expense", () => {
    expect(memberCorrectsRecordedSpending([], true)).toBe(true);
  });

  it.each([
    ["no member input", []],
    [
      "an accepted baseline entry",
      [{ table: "Expense", fact: "f", baseline: true }],
    ],
    ["a reviewed record decision", [{ table: "Expense" }]],
    [
      "a manual allocation",
      [{ table: "FinancialTransactionAllocation", fact: "f" }],
    ],
  ] as const)("keeps the disagreement for %s", (_, entries) => {
    expect(memberCorrectsRecordedSpending(entries, false)).toBe(false);
  });
});
