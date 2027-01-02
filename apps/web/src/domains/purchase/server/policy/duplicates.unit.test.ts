import type { PurchaseId, VendorId } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import {
  effectivePurchaseTotalMinor,
  evaluatePurchaseDuplicateEvidence,
  purchaseDuplicateCause,
  type PurchaseDuplicateCandidate,
  type PurchaseDuplicateRecord,
  type PurchasePairCandidate,
  type PurchaseSplitGroupCandidate,
} from "~/domains/purchase/server/policy/duplicates";
import {
  applySingleMatchRule,
  canonicalCandidateKey,
  canonicalPairKey,
  candidateMemberIds,
  rankEvidence,
} from "~/server/generic/duplicates/core";

const VENDOR_A = "00000000-0000-4000-8000-00000000000a" as VendorId;
const VENDOR_B = "00000000-0000-4000-8000-00000000000b" as VendorId;
const PUR_1 = "10000000-0000-4000-8000-000000000001" as PurchaseId;
const PUR_2 = "10000000-0000-4000-8000-000000000002" as PurchaseId;
const PUR_3 = "10000000-0000-4000-8000-000000000003" as PurchaseId;
const PARTY_A = "20000000-0000-4000-8000-00000000000a";
const PARTY_B = "20000000-0000-4000-8000-00000000000b";
const PROD_1 = "30000000-0000-4000-8000-000000000001";

function makeRecord(
  overrides: Partial<PurchaseDuplicateRecord> = {},
): PurchaseDuplicateRecord {
  return {
    id: PUR_1,
    shortcode: "PUR-SYN1",
    vendorId: VENDOR_A,
    vendorName: "Example Store",
    date: "2026-03-10",
    orderId: null,
    isForeignPriced: false,
    effectivePurchaserId: null,
    lifecycleDisposition: "active",
    isReplacementOrder: false,
    statedTotalMinor: 5_000n,
    expenseTotalMinor: 5_000n,
    bankOriginalChargeMinor: null,
    firstRefundDate: null,
    allocationCount: 0,
    hasItemizedLines: false,
    isBankOnly: false,
    storedValueMinor: 0n,
    linkedMailOrderKeys: [],
    trackingNumbers: [],
    items: [],
    ...overrides,
  };
}

function makeBankRecord(
  overrides: Partial<PurchaseDuplicateRecord> = {},
): PurchaseDuplicateRecord {
  const total =
    "bankOriginalChargeMinor" in overrides
      ? overrides.bankOriginalChargeMinor
      : (overrides.statedTotalMinor ?? 5_000n);
  return makeRecord({
    id: PUR_2,
    shortcode: "PUR-SYN2",
    orderId: null,
    statedTotalMinor: null,
    expenseTotalMinor: total,
    bankOriginalChargeMinor: total,
    firstRefundDate: null,
    allocationCount: 1,
    hasItemizedLines: false,
    isBankOnly: true,
    ...overrides,
  });
}

function pair(
  left: PurchaseDuplicateRecord,
  right: PurchaseDuplicateRecord,
  extra: Partial<
    Pick<
      PurchasePairCandidate,
      "markedDistinct" | "replacementLinked" | "vendorPairCause"
    >
  > = {},
): PurchasePairCandidate {
  return {
    kind: "pair",
    leftId: left.id,
    rightId: right.id,
    left,
    right,
    markedDistinct: extra.markedDistinct ?? false,
    replacementLinked: extra.replacementLinked ?? false,
    vendorPairCause: extra.vendorPairCause ?? null,
  };
}

function evalRank(candidate: PurchaseDuplicateCandidate) {
  const evidence = evaluatePurchaseDuplicateEvidence(candidate);
  return {
    evidence,
    codes: evidence.map((item) => item.code),
    rank: rankEvidence(evidence),
  };
}

describe("Purchase duplicate policy — vetoes", () => {
  const baseLeft = makeRecord({ id: PUR_1, orderId: "ORD-100" });
  const baseRight = makeRecord({ id: PUR_2, orderId: "ORD-100" });

  it("vetoes pairs marked different by a member even when order numbers prove a match", () => {
    const res = evalRank(pair(baseLeft, baseRight, { markedDistinct: true }));
    expect(res.rank).toBe("none");
    expect(res.codes).toContain("marked_distinct");
  });

  it("does not veto when one side is foreign-priced (stored amounts are always USD)", () => {
    const res = evalRank(
      pair(baseLeft, makeRecord({ ...baseRight, isForeignPriced: true })),
    );
    expect(res.rank).toBe("proof");
    expect(res.codes).toContain("same_order_number_same_store");
  });

  it("vetoes different known purchasers while allowing unknown purchaser on either side", () => {
    const conflict = evalRank(
      pair(
        makeRecord({ ...baseLeft, effectivePurchaserId: PARTY_A }),
        makeRecord({ ...baseRight, effectivePurchaserId: PARTY_B }),
      ),
    );
    expect(conflict.rank).toBe("none");
    expect(conflict.codes).toContain("different_purchaser");

    const unknownOneSide = evalRank(
      pair(
        makeRecord({ ...baseLeft, effectivePurchaserId: PARTY_A }),
        makeRecord({ ...baseRight, effectivePurchaserId: null }),
      ),
    );
    expect(unknownOneSide.rank).toBe("proof");
  });

  it("vetoes when either Purchase is cancelled", () => {
    const res = evalRank(
      pair(
        baseLeft,
        makeRecord({ ...baseRight, lifecycleDisposition: "cancelled" }),
      ),
    );
    expect(res.rank).toBe("none");
    expect(res.codes).toContain("cancelled_purchase");
  });

  it("vetoes replacement orders (flag or explicit replacement link)", () => {
    const flagged = evalRank(
      pair(baseLeft, makeRecord({ ...baseRight, isReplacementOrder: true })),
    );
    expect(flagged.rank).toBe("none");
    expect(flagged.codes).toContain("replacement_order");

    const linked = evalRank(
      pair(baseLeft, baseRight, { replacementLinked: true }),
    );
    expect(linked.rank).toBe("none");
    expect(linked.codes).toContain("replacement_order");
  });
});

describe("Purchase duplicate policy — order numbers and tracking numbers", () => {
  it("proves same normalized order number at same store when not both itemized", () => {
    const res = evalRank(
      pair(
        makeRecord({
          id: PUR_1,
          orderId: "Order #ord-100",
          hasItemizedLines: true,
        }),
        makeRecord({
          id: PUR_2,
          orderId: "ORD-100",
          hasItemizedLines: false,
        }),
      ),
    );
    expect(res.rank).toBe("proof");
    expect(res.codes).toContain("same_order_number_same_store");
  });

  it("caps same order number at weak when both Purchases are separately itemized", () => {
    const res = evalRank(
      pair(
        makeRecord({
          id: PUR_1,
          orderId: "ORD-100",
          hasItemizedLines: true,
          statedTotalMinor: 4_000n,
          expenseTotalMinor: 4_000n,
        }),
        makeRecord({
          id: PUR_2,
          orderId: "ORD-100",
          hasItemizedLines: true,
          statedTotalMinor: 6_000n,
          expenseTotalMinor: 6_000n,
        }),
      ),
    );
    expect(res.rank).toBe("possible");
    expect(res.codes).toContain("shared_order_number_both_numbered");
  });

  it("proves when one Purchase's own order number appears in the other's linked mail and the other has no number", () => {
    const res = evalRank(
      pair(
        makeRecord({ id: PUR_1, vendorId: VENDOR_A, orderId: "A-100" }),
        makeRecord({
          id: PUR_2,
          vendorId: VENDOR_B,
          orderId: null,
          linkedMailOrderKeys: ["Order #a-100"],
        }),
      ),
    );
    expect(res.rank).toBe("proof");
    expect(res.codes).toContain("own_order_number_in_other_linked_mail");
  });

  it("ranks same own order number across different stores strong when totals match and weak when totals differ", () => {
    const equalTotals = evalRank(
      pair(
        makeRecord({
          id: PUR_1,
          vendorId: VENDOR_A,
          orderId: "Order #CROSS-1",
          statedTotalMinor: 4_500n,
          expenseTotalMinor: 4_500n,
        }),
        makeRecord({
          id: PUR_2,
          vendorId: VENDOR_B,
          orderId: "cross-1",
          statedTotalMinor: 4_500n,
          expenseTotalMinor: 4_500n,
        }),
      ),
    );
    expect(equalTotals.rank).toBe("likely");
    expect(equalTotals.codes).toContain(
      "same_order_number_cross_store_equal_total",
    );

    const diffTotals = evalRank(
      pair(
        makeRecord({
          id: PUR_1,
          vendorId: VENDOR_A,
          orderId: "CROSS-1",
          statedTotalMinor: 4_500n,
          expenseTotalMinor: 4_500n,
        }),
        makeRecord({
          id: PUR_2,
          vendorId: VENDOR_B,
          orderId: "CROSS-1",
          statedTotalMinor: 5_000n,
          expenseTotalMinor: 5_000n,
        }),
      ),
    );
    expect(diffTotals.rank).toBe("possible");
    expect(diffTotals.codes).toContain("shared_order_number_both_numbered");
  });

  it("caps shared tracking number at weak when both Purchases have their own numbers", () => {
    const sharedTrackingCrossStore = evalRank(
      pair(
        makeRecord({
          id: PUR_1,
          vendorId: VENDOR_A,
          orderId: "A-100",
          trackingNumbers: ["1Z999AA101"],
        }),
        makeRecord({
          id: PUR_2,
          vendorId: VENDOR_B,
          orderId: "B-200",
          trackingNumbers: ["1z999aa101"],
        }),
      ),
    );
    expect(sharedTrackingCrossStore.rank).toBe("possible");
    expect(sharedTrackingCrossStore.codes).toContain("shared_tracking_number");
  });

  it("emits no positive email evidence when two Purchases have different own order numbers (any email, any store; keeps against at same store)", () => {
    const sameStore = evalRank(
      pair(
        makeRecord({
          id: PUR_1,
          vendorId: VENDOR_A,
          orderId: "ORD-1",
          statedTotalMinor: 3_000n,
          linkedMailOrderKeys: ["ORD-1", "ORD-2"],
        }),
        makeRecord({
          id: PUR_2,
          vendorId: VENDOR_A,
          orderId: "ORD-2",
          statedTotalMinor: 4_000n,
          linkedMailOrderKeys: ["ORD-1"],
        }),
      ),
    );
    expect(sameStore.codes).toEqual(["different_own_order_numbers_same_store"]);
    expect(sameStore.rank).toBe("none");

    const diffStore = evalRank(
      pair(
        makeRecord({
          id: PUR_1,
          vendorId: VENDOR_A,
          orderId: "ORD-1",
          statedTotalMinor: 3_000n,
          linkedMailOrderKeys: ["ORD-1"],
        }),
        makeRecord({
          id: PUR_2,
          vendorId: VENDOR_B,
          orderId: "ORD-2",
          statedTotalMinor: 4_000n,
          linkedMailOrderKeys: ["ORD-1"],
        }),
      ),
    );
    expect(diffStore.codes).toEqual([]);
    expect(diffStore.rank).toBe("none");
  });

  it("treats two different own numbers as against at the same store and neutral across different stores", () => {
    const sameStore = evalRank(
      pair(
        makeRecord({
          id: PUR_1,
          vendorId: VENDOR_A,
          orderId: "ORD-1",
          trackingNumbers: ["1Z999"],
        }),
        makeRecord({
          id: PUR_2,
          vendorId: VENDOR_A,
          orderId: "ORD-2",
          trackingNumbers: ["1Z999"],
        }),
      ),
    );
    expect(sameStore.codes).toContain("different_own_order_numbers_same_store");
    expect(sameStore.rank).toBe("none");

    const diffStore = evalRank(
      pair(
        makeRecord({
          id: PUR_1,
          vendorId: VENDOR_A,
          orderId: "ORD-1",
          trackingNumbers: ["1Z999"],
        }),
        makeRecord({
          id: PUR_2,
          vendorId: VENDOR_B,
          orderId: "ORD-2",
          trackingNumbers: ["1Z999"],
        }),
      ),
    );
    expect(diffStore.codes).not.toContain(
      "different_own_order_numbers_same_store",
    );
    expect(diffStore.rank).toBe("possible");
  });
});

describe("Purchase duplicate policy — amount and date windows (both boundaries)", () => {
  it("same-store exact total unpaid vs bank-only: 5 days strong, 6 days nothing", () => {
    const order = makeRecord({
      id: PUR_1,
      date: "2026-03-10",
      statedTotalMinor: 4_200n,
    });
    expect(
      evalRank(
        pair(
          order,
          makeBankRecord({
            date: "2026-03-15",
            bankOriginalChargeMinor: 4_200n,
          }),
        ),
      ).rank,
    ).toBe("likely");
    expect(
      evalRank(
        pair(
          order,
          makeBankRecord({
            date: "2026-03-05",
            bankOriginalChargeMinor: 4_200n,
          }),
        ),
      ).rank,
    ).toBe("likely");
    expect(
      evalRank(
        pair(
          order,
          makeBankRecord({
            date: "2026-03-16",
            bankOriginalChargeMinor: 4_200n,
          }),
        ),
      ).rank,
    ).toBe("none");
    expect(
      evalRank(
        pair(
          order,
          makeBankRecord({
            date: "2026-03-04",
            bankOriginalChargeMinor: 4_200n,
          }),
        ),
      ).rank,
    ).toBe("none");
  });

  it("different-store exact total unpaid vs bank-only: 0-1d strong, 2-5d weak, 6d+ nothing; near amount nothing", () => {
    const order = makeRecord({
      id: PUR_1,
      vendorId: VENDOR_A,
      date: "2026-03-10",
      statedTotalMinor: 4_200n,
    });
    const bankAt = (date: string, amountMinor = 4_200n) =>
      makeBankRecord({
        vendorId: VENDOR_B,
        date,
        bankOriginalChargeMinor: amountMinor,
      });

    expect(evalRank(pair(order, bankAt("2026-03-10"))).rank).toBe("likely");
    expect(evalRank(pair(order, bankAt("2026-03-11"))).rank).toBe("likely");
    expect(evalRank(pair(order, bankAt("2026-03-09"))).rank).toBe("likely");
    expect(evalRank(pair(order, bankAt("2026-03-12"))).rank).toBe("possible");
    expect(evalRank(pair(order, bankAt("2026-03-15"))).rank).toBe("possible");
    expect(evalRank(pair(order, bankAt("2026-03-05"))).rank).toBe("possible");
    expect(evalRank(pair(order, bankAt("2026-03-16"))).rank).toBe("none");
    expect(evalRank(pair(order, bankAt("2026-03-04"))).rank).toBe("none");
    // Cross-store near amount (1 cent off) is nothing even on the same day.
    expect(evalRank(pair(order, bankAt("2026-03-10", 4_199n))).rank).toBe(
      "none",
    );
  });

  it("same-store near total (1 cent, within 2 days) strong; 2 cents or 3 days outside strong", () => {
    const order = makeRecord({
      id: PUR_1,
      date: "2026-03-10",
      statedTotalMinor: 8_000n,
    });
    expect(
      evalRank(
        pair(
          order,
          makeBankRecord({
            date: "2026-03-12",
            bankOriginalChargeMinor: 8_001n,
          }),
        ),
      ).rank,
    ).toBe("likely");
    expect(
      evalRank(
        pair(
          order,
          makeBankRecord({
            date: "2026-03-08",
            bankOriginalChargeMinor: 7_999n,
          }),
        ),
      ).rank,
    ).toBe("likely");
    // 2 cents higher: nothing.
    expect(
      evalRank(
        pair(
          order,
          makeBankRecord({
            date: "2026-03-10",
            bankOriginalChargeMinor: 8_002n,
          }),
        ),
      ).rank,
    ).toBe("none");
    // 1 cent higher, 3 days apart: nothing.
    expect(
      evalRank(
        pair(
          order,
          makeBankRecord({
            date: "2026-03-13",
            bankOriginalChargeMinor: 8_001n,
          }),
        ),
      ).rank,
    ).toBe("none");
  });

  it("foreign-priced unpaid order vs bank charge uses the merge FX tolerance at the same store (2d strong) and 1% across stores (1d weak)", () => {
    const fxOrder = makeRecord({
      id: PUR_1,
      vendorId: VENDOR_A,
      date: "2026-03-10",
      isForeignPriced: true,
      statedTotalMinor: 10_000n, // $100 -> $2.00 merge FX tolerance, 1% = $1.00
    });

    // Same store: $1.00 higher/lower within 2 days -> strong (likely).
    expect(
      evalRank(
        pair(
          fxOrder,
          makeBankRecord({
            vendorId: VENDOR_A,
            date: "2026-03-12",
            bankOriginalChargeMinor: 10_100n,
          }),
        ),
      ),
    ).toMatchObject({ rank: "likely", codes: ["same_store_near_total"] });
    expect(
      evalRank(
        pair(
          fxOrder,
          makeBankRecord({
            vendorId: VENDOR_A,
            date: "2026-03-08",
            bankOriginalChargeMinor: 9_900n,
          }),
        ),
      ),
    ).toMatchObject({ rank: "likely", codes: ["same_store_near_total"] });
    // Same store: over $2.00 higher -> none; 3 days apart -> none.
    expect(
      evalRank(
        pair(
          fxOrder,
          makeBankRecord({
            vendorId: VENDOR_A,
            date: "2026-03-10",
            bankOriginalChargeMinor: 10_201n,
          }),
        ),
      ).rank,
    ).toBe("none");
    expect(
      evalRank(
        pair(
          fxOrder,
          makeBankRecord({
            vendorId: VENDOR_A,
            date: "2026-03-13",
            bankOriginalChargeMinor: 10_100n,
          }),
        ),
      ).rank,
    ).toBe("none");

    // Cross store: <= 1% within 1 day -> weak (possible); 2 days or > 1% -> none.
    expect(
      evalRank(
        pair(
          fxOrder,
          makeBankRecord({
            vendorId: VENDOR_B,
            date: "2026-03-11",
            bankOriginalChargeMinor: 10_100n,
          }),
        ),
      ),
    ).toMatchObject({
      rank: "possible",
      codes: ["cross_store_foreign_near_total"],
    });
    expect(
      evalRank(
        pair(
          fxOrder,
          makeBankRecord({
            vendorId: VENDOR_B,
            date: "2026-03-12",
            bankOriginalChargeMinor: 10_100n,
          }),
        ),
      ).rank,
    ).toBe("none");
    expect(
      evalRank(
        pair(
          fxOrder,
          makeBankRecord({
            vendorId: VENDOR_B,
            date: "2026-03-10",
            bankOriginalChargeMinor: 10_101n,
          }),
        ),
      ).rank,
    ).toBe("none");
  });

  it("suppresses unpaid-vs-bank amount rules and split-charge groups when storedValueMinor covers the whole order", () => {
    const fullCreditOrder = makeRecord({
      id: PUR_1,
      vendorId: VENDOR_A,
      date: "2026-03-10",
      isForeignPriced: true,
      statedTotalMinor: 10_000n,
      storedValueMinor: 10_000n,
    });
    // Exact, near/FX, smaller charge, cross-store exact -> all suppressed.
    expect(
      evalRank(
        pair(
          fullCreditOrder,
          makeBankRecord({
            vendorId: VENDOR_A,
            date: "2026-03-10",
            bankOriginalChargeMinor: 10_000n,
          }),
        ),
      ).rank,
    ).toBe("none");
    expect(
      evalRank(
        pair(
          fullCreditOrder,
          makeBankRecord({
            vendorId: VENDOR_A,
            date: "2026-03-10",
            bankOriginalChargeMinor: 9_950n,
          }),
        ),
      ).rank,
    ).toBe("none");
    expect(
      evalRank(
        pair(
          fullCreditOrder,
          makeBankRecord({
            vendorId: VENDOR_A,
            date: "2026-03-11",
            bankOriginalChargeMinor: 6_000n,
          }),
        ),
      ).rank,
    ).toBe("none");
    expect(
      evalRank(
        pair(
          fullCreditOrder,
          makeBankRecord({
            vendorId: VENDOR_B,
            date: "2026-03-10",
            bankOriginalChargeMinor: 10_000n,
          }),
        ),
      ).rank,
    ).toBe("none");

    // Split-charge group is also suppressed when fully covered by store credit.
    const donorA = makeBankRecord({
      id: PUR_2,
      date: "2026-03-11",
      bankOriginalChargeMinor: 4_000n,
    });
    const donorB = makeBankRecord({
      id: PUR_3,
      shortcode: "PUR-SYN3",
      date: "2026-03-12",
      bankOriginalChargeMinor: 6_000n,
    });
    expect(
      evalRank({
        kind: "group",
        targetId: fullCreditOrder.id,
        donorIds: [donorA.id, donorB.id],
        target: fullCreditOrder,
        donors: [donorA, donorB],
        markedDistinct: false,
      }).rank,
    ).toBe("none");
  });

  it("matches unpaid order vs already paid itemized Purchase (same or different store, exact or foreign-priced <=1%) within 1 day as weak unless both have own order numbers", () => {
    const unpaid = makeRecord({
      id: PUR_1,
      vendorId: VENDOR_A,
      date: "2026-03-10",
      orderId: "ORD-1",
      statedTotalMinor: 10_000n,
      expenseTotalMinor: 10_000n,
    });
    const paidItemized = makeRecord({
      id: PUR_2,
      vendorId: VENDOR_B,
      date: "2026-03-11",
      orderId: null,
      statedTotalMinor: 10_000n,
      expenseTotalMinor: 10_000n,
      bankOriginalChargeMinor: 10_000n,
      allocationCount: 1,
      hasItemizedLines: true,
      isBankOnly: false,
    });

    // Cross-store exact within 1 day -> weak.
    expect(evalRank(pair(unpaid, paidItemized))).toMatchObject({
      rank: "possible",
      codes: ["unpaid_vs_paid_itemized_match"],
    });
    // Same-store exact within 1 day -> weak.
    expect(
      evalRank(pair(unpaid, { ...paidItemized, vendorId: VENDOR_A })),
    ).toMatchObject({
      rank: "possible",
      codes: ["unpaid_vs_paid_itemized_match"],
    });
    // Same-store foreign-priced unpaid order vs typed-in paid itemized Purchase 0.2% apart, same day -> weak.
    expect(
      evalRank(
        pair(
          { ...unpaid, isForeignPriced: true },
          {
            ...paidItemized,
            vendorId: VENDOR_A,
            date: "2026-03-10",
            statedTotalMinor: 10_020n,
            expenseTotalMinor: 10_020n,
            bankOriginalChargeMinor: 10_020n,
          },
        ),
      ),
    ).toMatchObject({
      rank: "possible",
      codes: ["unpaid_vs_paid_itemized_match"],
    });
    // Cross-store foreign-priced unpaid order within 1% and 1 day -> weak.
    expect(
      evalRank(
        pair(
          { ...unpaid, isForeignPriced: true },
          {
            ...paidItemized,
            statedTotalMinor: 10_100n,
            expenseTotalMinor: 10_100n,
            bankOriginalChargeMinor: 10_100n,
          },
        ),
      ),
    ).toMatchObject({
      rank: "possible",
      codes: ["unpaid_vs_paid_itemized_match"],
    });
    // Foreign-priced > 1% -> none; non-foreign 0.2% -> none.
    expect(
      evalRank(
        pair(
          { ...unpaid, isForeignPriced: true },
          {
            ...paidItemized,
            vendorId: VENDOR_A,
            date: "2026-03-10",
            statedTotalMinor: 10_101n,
            expenseTotalMinor: 10_101n,
            bankOriginalChargeMinor: 10_101n,
          },
        ),
      ).rank,
    ).toBe("none");
    expect(
      evalRank(
        pair(unpaid, {
          ...paidItemized,
          vendorId: VENDOR_A,
          date: "2026-03-10",
          statedTotalMinor: 10_020n,
          expenseTotalMinor: 10_020n,
          bankOriginalChargeMinor: 10_020n,
        }),
      ).rank,
    ).toBe("none");
    // 2 days apart -> none.
    expect(
      evalRank(pair(unpaid, { ...paidItemized, date: "2026-03-12" })).rank,
    ).toBe("none");
    // Both have own order numbers -> none.
    expect(
      evalRank(pair(unpaid, { ...paidItemized, orderId: "ORD-2" })).rank,
    ).toBe("none");
    // Order fully covered by store credit -> none.
    expect(
      evalRank(pair({ ...unpaid, storedValueMinor: 10_000n }, paidItemized))
        .rank,
    ).toBe("none");
  });

  it("same-store larger gap explained by gift card / store credit strong (<=5d), else unexplained undercharge (-1..+4d weak)", () => {
    const orderWithGiftCard = makeRecord({
      id: PUR_1,
      date: "2026-03-10",
      statedTotalMinor: 10_000n,
      storedValueMinor: 2_500n,
    });
    expect(
      evalRank(
        pair(
          orderWithGiftCard,
          makeBankRecord({
            date: "2026-03-15",
            bankOriginalChargeMinor: 7_500n,
          }),
        ),
      ),
    ).toMatchObject({ rank: "likely", codes: ["same_store_stored_value_gap"] });
    expect(
      evalRank(
        pair(
          orderWithGiftCard,
          makeBankRecord({
            date: "2026-03-16",
            bankOriginalChargeMinor: 7_500n,
          }),
        ),
      ).rank,
    ).toBe("none");

    // Unexplained smaller charge: -1 to +4 days weak, -2 and +5 nothing.
    const order = makeRecord({
      id: PUR_1,
      date: "2026-03-10",
      statedTotalMinor: 10_000n,
    });
    expect(
      evalRank(
        pair(
          order,
          makeBankRecord({
            date: "2026-03-09",
            bankOriginalChargeMinor: 6_000n,
          }),
        ),
      ),
    ).toMatchObject({
      rank: "possible",
      codes: ["same_store_smaller_charge_unexplained"],
    });
    expect(
      evalRank(
        pair(
          order,
          makeBankRecord({
            date: "2026-03-14",
            bankOriginalChargeMinor: 6_000n,
          }),
        ),
      ).rank,
    ).toBe("possible");
    expect(
      evalRank(
        pair(
          order,
          makeBankRecord({
            date: "2026-03-08",
            bankOriginalChargeMinor: 6_000n,
          }),
        ),
      ).rank,
    ).toBe("none");
    expect(
      evalRank(
        pair(
          order,
          makeBankRecord({
            date: "2026-03-15",
            bankOriginalChargeMinor: 6_000n,
          }),
        ),
      ).rank,
    ).toBe("none");
  });

  it("same-store two split charges summing within a cent (-3..+14d) as one donor group", () => {
    const target = makeRecord({
      id: PUR_1,
      date: "2026-03-10",
      statedTotalMinor: 10_000n,
    });
    const makeGroup = (
      dateA: string,
      amountA: bigint,
      dateB: string,
      amountB: bigint,
    ): PurchaseSplitGroupCandidate => {
      const donorA = makeBankRecord({
        id: PUR_2,
        date: dateA,
        bankOriginalChargeMinor: amountA,
      });
      const donorB = makeBankRecord({
        id: PUR_3,
        shortcode: "PUR-SYN3",
        date: dateB,
        bankOriginalChargeMinor: amountB,
      });
      return {
        kind: "group",
        targetId: target.id,
        donorIds: [donorA.id, donorB.id],
        target,
        donors: [donorA, donorB],
        markedDistinct: false,
      };
    };

    // Exact inside both date boundaries (-3 and +14) and 1-cent diff -> strong (likely).
    expect(
      evalRank(makeGroup("2026-03-07", 4_000n, "2026-03-24", 5_999n)),
    ).toMatchObject({ rank: "likely", codes: ["same_store_split_charges"] });
    // 2-cent diff -> none.
    expect(
      evalRank(makeGroup("2026-03-10", 4_000n, "2026-03-12", 5_998n)).rank,
    ).toBe("none");
    // -4 days -> none.
    expect(
      evalRank(makeGroup("2026-03-06", 4_000n, "2026-03-12", 6_000n)).rank,
    ).toBe("none");
    // +15 days -> none.
    expect(
      evalRank(makeGroup("2026-03-10", 4_000n, "2026-03-25", 6_000n)).rank,
    ).toBe("none");

    // Partial store credit ($25 on $100 order): accepts donors summing to $75 OR $100 (within a cent).
    const partialCreditTarget = makeRecord({
      ...target,
      storedValueMinor: 2_500n,
    });
    const makePartialCreditGroup = (
      amountA: bigint,
      amountB: bigint,
    ): PurchaseSplitGroupCandidate => {
      const donorA = makeBankRecord({
        id: PUR_2,
        date: "2026-03-11",
        bankOriginalChargeMinor: amountA,
      });
      const donorB = makeBankRecord({
        id: PUR_3,
        shortcode: "PUR-SYN3",
        date: "2026-03-12",
        bankOriginalChargeMinor: amountB,
      });
      return {
        kind: "group",
        targetId: partialCreditTarget.id,
        donorIds: [donorA.id, donorB.id],
        target: partialCreditTarget,
        donors: [donorA, donorB],
        markedDistinct: false,
      };
    };
    expect(evalRank(makePartialCreditGroup(3_500n, 4_000n))).toMatchObject({
      rank: "likely",
      codes: ["same_store_split_charges"],
    });
    expect(evalRank(makePartialCreditGroup(4_000n, 6_000n))).toMatchObject({
      rank: "likely",
      codes: ["same_store_split_charges"],
    });
    expect(evalRank(makePartialCreditGroup(3_000n, 4_000n)).rank).toBe("none");
  });

  it("neither paid + same item + same total + same day is strong; shared Product alone is nothing", () => {
    const left = makeRecord({
      id: PUR_1,
      vendorId: VENDOR_A,
      date: "2026-03-10",
      statedTotalMinor: 3_500n,
      items: [{ productId: PROD_1, title: "Ceramic Mug" }],
    });
    const rightSameDay = makeRecord({
      id: PUR_2,
      vendorId: VENDOR_B,
      date: "2026-03-10",
      statedTotalMinor: 3_500n,
      items: [{ productId: PROD_1, title: "Ceramic Mug" }],
    });
    expect(evalRank(pair(left, rightSameDay))).toMatchObject({
      rank: "likely",
      codes: ["same_item_same_total_same_day"],
    });

    // One shared item, but each Purchase has another the other lacks -> nothing.
    expect(
      evalRank(
        pair(
          {
            ...left,
            items: [...left.items, { productId: null, title: "Green Tea" }],
          },
          {
            ...rightSameDay,
            items: [
              ...rightSameDay.items,
              { productId: null, title: "Dark Chocolate" },
            ],
          },
        ),
      ).rank,
    ).toBe("none");

    // Shared Product on a different day -> nothing.
    expect(
      evalRank(pair(left, { ...rightSameDay, date: "2026-03-11" })).rank,
    ).toBe("none");
    // Shared Product with a different total -> nothing.
    expect(
      evalRank(
        pair(left, {
          ...rightSameDay,
          statedTotalMinor: 3_600n,
          expenseTotalMinor: 3_600n,
        }),
      ).rank,
    ).toBe("none");
  });

  it("empty numbered order near full order at same store: 3 days weak, 4 days nothing", () => {
    const fullOrder = makeRecord({
      id: PUR_1,
      vendorId: VENDOR_A,
      date: "2026-03-10",
      orderId: null,
      statedTotalMinor: 5_000n,
    });
    const emptyAt = (date: string, vendorId = VENDOR_A) =>
      makeRecord({
        id: PUR_2,
        vendorId,
        date,
        orderId: "SHP-555",
        statedTotalMinor: null,
        expenseTotalMinor: null,
      });

    expect(evalRank(pair(fullOrder, emptyAt("2026-03-13")))).toMatchObject({
      rank: "possible",
      codes: ["empty_order_near_full_order"],
    });
    expect(evalRank(pair(fullOrder, emptyAt("2026-03-07"))).rank).toBe(
      "possible",
    );
    expect(evalRank(pair(fullOrder, emptyAt("2026-03-14"))).rank).toBe("none");
    expect(
      evalRank(pair(fullOrder, emptyAt("2026-03-11", VENDOR_B))).rank,
    ).toBe("none");
  });
});

describe("Issue #6325 examples and acceptance criteria", () => {
  it("Example 1: marketplace A-100 $35 and seller payment receipt P-900 same item/total/day, neither paid -> likely", () => {
    const marketplace = makeRecord({
      id: PUR_1,
      vendorId: VENDOR_A,
      vendorName: "Example Marketplace",
      orderId: "A-100",
      date: "2026-03-10",
      statedTotalMinor: 3_500n,
      expenseTotalMinor: 3_500n,
      hasItemizedLines: true,
      items: [{ productId: PROD_1, title: "Linen Napkin Set" }],
    });
    const receipt = makeRecord({
      id: PUR_2,
      vendorId: VENDOR_B,
      vendorName: "Example Maker",
      orderId: "P-900",
      date: "2026-03-10",
      statedTotalMinor: 3_500n,
      expenseTotalMinor: 3_500n,
      hasItemizedLines: true,
      items: [{ productId: PROD_1, title: "Linen Napkin Set" }],
    });
    const res = evalRank(pair(marketplace, receipt));
    expect(res.rank).toBe("likely");
    expect(res.codes).toEqual(["same_item_same_total_same_day"]);
  });

  it("Example 2: older Purchase P-900 also has linked shipping mail carrying A-100 -> likely (not proof because both numbered); without own number -> proof", () => {
    const marketplace = makeRecord({
      id: PUR_1,
      vendorId: VENDOR_A,
      orderId: "A-100",
      date: "2026-03-10",
      statedTotalMinor: 3_500n,
      items: [{ productId: PROD_1, title: "Linen Napkin Set" }],
    });
    const numberedOlder = makeRecord({
      id: PUR_2,
      vendorId: VENDOR_B,
      orderId: "P-900",
      date: "2026-03-10",
      statedTotalMinor: 3_500n,
      linkedMailOrderKeys: ["A-100"],
      items: [{ productId: PROD_1, title: "Linen Napkin Set" }],
    });
    const bothNumbered = evalRank(pair(marketplace, numberedOlder));
    expect(bothNumbered.rank).toBe("likely");
    expect(bothNumbered.codes).toEqual(["same_item_same_total_same_day"]);

    const unnumberedOlder = makeRecord({
      ...numberedOlder,
      orderId: null,
    });
    const oneNumbered = evalRank(pair(marketplace, unnumberedOlder));
    expect(oneNumbered.rank).toBe("proof");
    expect(oneNumbered.codes).toContain(
      "own_order_number_in_other_linked_mail",
    );
  });

  it("Example 3: order email $80.01 estimated tax vs $80.00 card charge at same store -> likely", () => {
    const order = makeRecord({
      id: PUR_1,
      vendorId: VENDOR_A,
      date: "2026-03-10",
      orderId: "ORD-8001",
      statedTotalMinor: 8_001n,
      expenseTotalMinor: 8_001n,
    });
    const charge = makeBankRecord({
      id: PUR_2,
      vendorId: VENDOR_A,
      date: "2026-03-11",
      bankOriginalChargeMinor: 8_000n,
    });
    const res = evalRank(pair(order, charge));
    expect(res.rank).toBe("likely");
    expect(res.codes).toContain("same_store_near_total");
  });

  it("Example 4: order under Example Store, bank line under EXAMPLE STORE ONLINE -> likely with vendor pair cause", () => {
    const order = makeRecord({
      id: PUR_1,
      vendorId: VENDOR_A,
      vendorName: "Example Store",
      date: "2026-03-10",
      orderId: "EX-44",
      statedTotalMinor: 6_400n,
    });
    const charge = makeBankRecord({
      id: PUR_2,
      vendorId: VENDOR_B,
      vendorName: "EXAMPLE STORE ONLINE",
      date: "2026-03-11",
      bankOriginalChargeMinor: 6_400n,
    });
    const vendorCause = {
      entity: "vendor" as const,
      pairKey: canonicalPairKey("vendor", VENDOR_A, VENDOR_B),
      memberIds: [VENDOR_A, VENDOR_B] as const,
    };
    const cand = pair(order, charge, { vendorPairCause: vendorCause });
    const res = evalRank(cand);
    expect(res.rank).toBe("likely");
    expect(res.codes).toContain("cross_store_exact_total_close_date");
    expect(purchaseDuplicateCause(cand)).toEqual(vendorCause);
  });

  it("Example 5: shipping email creates empty order with a number a day after a full order at same store -> possible", () => {
    const fullOrder = makeRecord({
      id: PUR_1,
      vendorId: VENDOR_A,
      date: "2026-03-10",
      orderId: null,
      statedTotalMinor: 4_900n,
      hasItemizedLines: true,
    });
    const shippingStub = makeRecord({
      id: PUR_2,
      vendorId: VENDOR_A,
      date: "2026-03-11",
      orderId: "SHIP-901",
      statedTotalMinor: null,
      expenseTotalMinor: null,
    });
    const res = evalRank(pair(fullOrder, shippingStub));
    expect(res.rank).toBe("possible");
    expect(res.codes).toContain("empty_order_near_full_order");
  });

  it("Example 6: coffee order and unrelated cafe charge, both $25, 18 days apart -> none (stays off the list)", () => {
    const coffee = makeRecord({
      id: PUR_1,
      vendorId: VENDOR_A,
      vendorName: "Roaster Co",
      date: "2026-03-01",
      statedTotalMinor: 2_500n,
    });
    const cafe = makeBankRecord({
      id: PUR_2,
      vendorId: VENDOR_B,
      vendorName: "Corner Cafe",
      date: "2026-03-19",
      bankOriginalChargeMinor: 2_500n,
    });
    const res = evalRank(pair(coffee, cafe));
    expect(res.rank).toBe("none");
    expect(res.codes).toEqual([]);
  });

  it("Acceptance: two real orders for the same item on the same day from the same store, each with its own number, stay off the Likely list", () => {
    const first = makeRecord({
      id: PUR_1,
      vendorId: VENDOR_A,
      orderId: "ORD-101",
      date: "2026-03-10",
      statedTotalMinor: 3_500n,
      items: [{ productId: PROD_1, title: "Espresso Beans" }],
    });
    const second = makeRecord({
      id: PUR_2,
      vendorId: VENDOR_A,
      orderId: "ORD-102",
      date: "2026-03-10",
      statedTotalMinor: 3_500n,
      items: [{ productId: PROD_1, title: "Espresso Beans" }],
    });
    const res = evalRank(pair(first, second));
    expect(res.codes).toContain("same_item_same_total_same_day");
    expect(res.codes).toContain("different_own_order_numbers_same_store");
    // `against` lowers `strong` (`likely`) down to `possible`, never `likely` or `proof`.
    expect(res.rank).toBe("possible");
  });

  it("Single-match rule demotes a Purchase proof pair to likely when a second candidate matches either record", () => {
    const order = makeRecord({
      id: PUR_1,
      vendorId: VENDOR_A,
      orderId: "ORD-77",
      date: "2026-03-10",
      statedTotalMinor: 5_000n,
    });
    const twinOrder = makeRecord({
      id: PUR_2,
      vendorId: VENDOR_A,
      orderId: "ORD-77",
      date: "2026-03-10",
      statedTotalMinor: 5_000n,
    });
    const bankTwin = makeBankRecord({
      id: PUR_3,
      shortcode: "PUR-SYN3",
      vendorId: VENDOR_A,
      date: "2026-03-11",
      bankOriginalChargeMinor: 5_000n,
    });
    const candidates = [pair(order, twinOrder), pair(order, bankTwin)];
    const ranked = applySingleMatchRule(
      candidates.map((cand) => ({
        key: canonicalCandidateKey("purchase", cand),
        memberIds: candidateMemberIds(cand),
        rank: rankEvidence(evaluatePurchaseDuplicateEvidence(cand)),
      })),
    );
    expect(ranked[0]?.rank).toBe("likely");
    expect(ranked[1]?.rank).toBe("likely");
  });
});

describe("Purchase duplicate policy — refunded bank-only charges and timing", () => {
  it("computes effectivePurchaseTotalMinor from original positive charge only, never falling back to expense or stated totals", () => {
    // Non-bank-only: uses statedTotalMinor ?? expenseTotalMinor.
    expect(
      effectivePurchaseTotalMinor(
        makeRecord({
          statedTotalMinor: 5_000n,
          expenseTotalMinor: 4_000n,
          isBankOnly: false,
        }),
      ),
    ).toBe(5_000n);
    expect(
      effectivePurchaseTotalMinor(
        makeRecord({
          statedTotalMinor: null,
          expenseTotalMinor: 5_000n,
          isBankOnly: false,
        }),
      ),
    ).toBe(5_000n);
    expect(
      effectivePurchaseTotalMinor(
        makeRecord({
          statedTotalMinor: null,
          expenseTotalMinor: null,
          isBankOnly: false,
        }),
      ),
    ).toBeNull();

    // Bank-only with positive charge (whether unrefunded, partly refunded, or fully refunded).
    expect(
      effectivePurchaseTotalMinor(
        makeBankRecord({
          bankOriginalChargeMinor: 5_000n,
          firstRefundDate: "2026-03-14",
          expenseTotalMinor: 3_000n,
          allocationCount: 2,
        }),
      ),
    ).toBe(5_000n);

    // Credit-only bank purchase (no positive allocation): must return null, never fall back.
    expect(
      effectivePurchaseTotalMinor(
        makeBankRecord({
          bankOriginalChargeMinor: null,
          firstRefundDate: "2026-03-14",
          expenseTotalMinor: 5_000n,
          statedTotalMinor: 5_000n,
          allocationCount: 1,
        }),
      ),
    ).toBeNull();
    expect(
      effectivePurchaseTotalMinor(
        makeBankRecord({
          bankOriginalChargeMinor: 0n,
          firstRefundDate: "2026-03-14",
          expenseTotalMinor: 5_000n,
          statedTotalMinor: 5_000n,
          allocationCount: 1,
        }),
      ),
    ).toBeNull();
  });

  it("compares original charge and gates rank by order date vs first refund date (same-store and cross-store)", () => {
    const refundedBank = makeBankRecord({
      id: PUR_2,
      vendorId: VENDOR_A,
      date: "2026-03-11",
      bankOriginalChargeMinor: 5_000n,
      firstRefundDate: "2026-03-12",
      expenseTotalMinor: 3_000n,
      allocationCount: 2,
    });

    // Order BEFORE first refund -> normal strength (likely).
    const orderBefore = makeRecord({
      id: PUR_1,
      vendorId: VENDOR_A,
      date: "2026-03-11",
      orderId: "ORD-BEFORE",
      statedTotalMinor: 5_000n,
    });
    expect(evalRank(pair(orderBefore, refundedBank))).toMatchObject({
      rank: "likely",
      codes: ["same_store_exact_total_bank_match"],
    });

    // Order ON SAME DAY as first refund -> possible at most.
    const orderSameDay = makeRecord({
      id: PUR_1,
      vendorId: VENDOR_A,
      date: "2026-03-12",
      orderId: "ORD-SAME",
      statedTotalMinor: 5_000n,
    });
    const sameDayRes = evalRank(pair(orderSameDay, refundedBank));
    expect(sameDayRes).toMatchObject({
      rank: "possible",
      codes: ["same_store_exact_total_bank_match"],
    });
    expect(sameDayRes.evidence[0]?.weight).toBe("weak");

    // Order AFTER first refund -> nothing (none).
    const orderAfter = makeRecord({
      id: PUR_1,
      vendorId: VENDOR_A,
      date: "2026-03-13",
      orderId: "ORD-AFTER",
      statedTotalMinor: 5_000n,
    });
    expect(evalRank(pair(orderAfter, refundedBank))).toMatchObject({
      rank: "none",
      codes: [],
    });

    // Leftover $30 order after $20 back ($50 charge, -$20 refund) -> nothing regardless of date.
    for (const date of ["2026-03-11", "2026-03-12", "2026-03-13"]) {
      const leftoverOrder30 = makeRecord({
        id: PUR_1,
        vendorId: VENDOR_A,
        date,
        orderId: `ORD-30-${date}`,
        statedTotalMinor: 3_000n,
      });
      expect(evalRank(pair(leftoverOrder30, refundedBank))).toMatchObject({
        rank: "none",
        codes: [],
      });
    }

    // Cross-store exact close date (<=1d): before -> likely, same day -> possible, after -> none.
    const crossBefore = makeRecord({
      ...orderBefore,
      vendorId: VENDOR_B,
      date: "2026-03-11",
    });
    const crossSameDay = makeRecord({
      ...orderSameDay,
      vendorId: VENDOR_B,
      date: "2026-03-12",
    });
    const crossAfter = makeRecord({
      ...orderAfter,
      vendorId: VENDOR_B,
      date: "2026-03-12",
    });
    const crossBankRefunded11 = makeBankRecord({
      ...refundedBank,
      date: "2026-03-11",
      firstRefundDate: "2026-03-11",
    });
    expect(evalRank(pair(crossBefore, refundedBank))).toMatchObject({
      rank: "likely",
      codes: ["cross_store_exact_total_close_date"],
    });
    expect(evalRank(pair(crossSameDay, refundedBank))).toMatchObject({
      rank: "possible",
      codes: ["cross_store_exact_total_close_date"],
    });
    expect(evalRank(pair(crossAfter, crossBankRefunded11))).toMatchObject({
      rank: "none",
      codes: [],
    });

    // Cross-store near date (2-5d): before -> possible, same day -> possible, after -> none.
    const crossNearBank = makeBankRecord({
      id: PUR_2,
      vendorId: VENDOR_A,
      date: "2026-03-10",
      bankOriginalChargeMinor: 5_000n,
      firstRefundDate: "2026-03-13",
      allocationCount: 2,
    });
    expect(
      evalRank(
        pair(
          makeRecord({
            id: PUR_1,
            vendorId: VENDOR_B,
            date: "2026-03-12",
            statedTotalMinor: 5_000n,
          }),
          crossNearBank,
        ),
      ),
    ).toMatchObject({
      rank: "possible",
      codes: ["cross_store_exact_total_near_date"],
    });
    expect(
      evalRank(
        pair(
          makeRecord({
            id: PUR_1,
            vendorId: VENDOR_B,
            date: "2026-03-13",
            statedTotalMinor: 5_000n,
          }),
          crossNearBank,
        ),
      ),
    ).toMatchObject({
      rank: "possible",
      codes: ["cross_store_exact_total_near_date"],
    });
    expect(
      evalRank(
        pair(
          makeRecord({
            id: PUR_1,
            vendorId: VENDOR_B,
            date: "2026-03-14",
            statedTotalMinor: 5_000n,
          }),
          crossNearBank,
        ),
      ),
    ).toMatchObject({
      rank: "none",
      codes: [],
    });

    // Credit-only bank purchase never matches by amount (same-store, cross-store, or empty stub).
    const creditOnlyBank = makeBankRecord({
      id: PUR_2,
      vendorId: VENDOR_A,
      date: "2026-03-11",
      bankOriginalChargeMinor: null,
      firstRefundDate: "2026-03-11",
      expenseTotalMinor: 5_000n,
      allocationCount: 1,
    });
    expect(evalRank(pair(orderBefore, creditOnlyBank))).toMatchObject({
      rank: "none",
      codes: [],
    });
    expect(evalRank(pair(crossBefore, creditOnlyBank))).toMatchObject({
      rank: "none",
      codes: [],
    });
  });

  it("applies original-charge and refund-date timing to near-total, stored-value, smaller-charge, empty-order, and split-charge matches", () => {
    const refundedBank = makeBankRecord({
      id: PUR_2,
      vendorId: VENDOR_A,
      date: "2026-03-11",
      bankOriginalChargeMinor: 5_000n,
      firstRefundDate: "2026-03-12",
      allocationCount: 2,
    });

    // Near total ($50.01 vs $50.00): before -> likely, same day -> possible, after -> none.
    expect(
      evalRank(
        pair(
          makeRecord({
            id: PUR_1,
            vendorId: VENDOR_A,
            date: "2026-03-11",
            statedTotalMinor: 5_001n,
          }),
          refundedBank,
        ),
      ),
    ).toMatchObject({ rank: "likely", codes: ["same_store_near_total"] });
    expect(
      evalRank(
        pair(
          makeRecord({
            id: PUR_1,
            vendorId: VENDOR_A,
            date: "2026-03-12",
            statedTotalMinor: 5_001n,
          }),
          refundedBank,
        ),
      ),
    ).toMatchObject({ rank: "possible", codes: ["same_store_near_total"] });
    expect(
      evalRank(
        pair(
          makeRecord({
            id: PUR_1,
            vendorId: VENDOR_A,
            date: "2026-03-13",
            statedTotalMinor: 5_001n,
          }),
          refundedBank,
        ),
      ),
    ).toMatchObject({ rank: "none", codes: [] });

    // Stored-value gap ($75 order with $25 gift card vs $50 original charge): before -> likely, same day -> possible, after -> none.
    expect(
      evalRank(
        pair(
          makeRecord({
            id: PUR_1,
            vendorId: VENDOR_A,
            date: "2026-03-11",
            statedTotalMinor: 7_500n,
            storedValueMinor: 2_500n,
          }),
          refundedBank,
        ),
      ),
    ).toMatchObject({
      rank: "likely",
      codes: ["same_store_stored_value_gap"],
    });
    expect(
      evalRank(
        pair(
          makeRecord({
            id: PUR_1,
            vendorId: VENDOR_A,
            date: "2026-03-12",
            statedTotalMinor: 7_500n,
            storedValueMinor: 2_500n,
          }),
          refundedBank,
        ),
      ),
    ).toMatchObject({
      rank: "possible",
      codes: ["same_store_stored_value_gap"],
    });
    expect(
      evalRank(
        pair(
          makeRecord({
            id: PUR_1,
            vendorId: VENDOR_A,
            date: "2026-03-13",
            statedTotalMinor: 7_500n,
            storedValueMinor: 2_500n,
          }),
          refundedBank,
        ),
      ),
    ).toMatchObject({ rank: "none", codes: [] });

    // Smaller-charge unexplained ($60 order vs $50 original charge): before/same day -> possible, after -> none.
    expect(
      evalRank(
        pair(
          makeRecord({
            id: PUR_1,
            vendorId: VENDOR_A,
            date: "2026-03-11",
            statedTotalMinor: 6_000n,
          }),
          refundedBank,
        ),
      ),
    ).toMatchObject({
      rank: "possible",
      codes: ["same_store_smaller_charge_unexplained"],
    });
    expect(
      evalRank(
        pair(
          makeRecord({
            id: PUR_1,
            vendorId: VENDOR_A,
            date: "2026-03-12",
            statedTotalMinor: 6_000n,
          }),
          refundedBank,
        ),
      ),
    ).toMatchObject({
      rank: "possible",
      codes: ["same_store_smaller_charge_unexplained"],
    });
    expect(
      evalRank(
        pair(
          makeRecord({
            id: PUR_1,
            vendorId: VENDOR_A,
            date: "2026-03-13",
            statedTotalMinor: 6_000n,
          }),
          refundedBank,
        ),
      ),
    ).toMatchObject({ rank: "none", codes: [] });

    // Empty numbered order near refunded bank charge: before/same day -> possible, after -> none.
    for (const [date, expectedRank] of [
      ["2026-03-11", "possible"],
      ["2026-03-12", "possible"],
      ["2026-03-13", "none"],
    ] as const) {
      expect(
        evalRank(
          pair(
            makeRecord({
              id: PUR_1,
              vendorId: VENDOR_A,
              date,
              orderId: "EMPTY-1",
              statedTotalMinor: null,
              expenseTotalMinor: null,
            }),
            refundedBank,
          ),
        ),
      ).toMatchObject({ rank: expectedRank });
    }

    // Split charges: uses original positive charges; before -> likely, same day -> possible, after -> none.
    const donorA = makeBankRecord({
      id: PUR_2,
      vendorId: VENDOR_A,
      date: "2026-03-11",
      bankOriginalChargeMinor: 4_000n,
      firstRefundDate: "2026-03-12",
      allocationCount: 2,
    });
    const donorB = makeBankRecord({
      id: PUR_3,
      shortcode: "PUR-SYN3",
      vendorId: VENDOR_A,
      date: "2026-03-11",
      bankOriginalChargeMinor: 6_000n,
      firstRefundDate: null,
      allocationCount: 1,
    });
    for (const [date, expectedRank] of [
      ["2026-03-11", "likely"],
      ["2026-03-12", "possible"],
      ["2026-03-13", "none"],
    ] as const) {
      const group: PurchaseSplitGroupCandidate = {
        kind: "group",
        targetId: PUR_1,
        donorIds: [donorA.id, donorB.id],
        target: makeRecord({
          id: PUR_1,
          vendorId: VENDOR_A,
          date,
          orderId: "SPLIT-100",
          statedTotalMinor: 10_000n,
        }),
        donors: [donorA, donorB],
        markedDistinct: false,
      };
      expect(evalRank(group)).toMatchObject({ rank: expectedRank });
    }

    // One-cent boundary: a full-amount donor ($50.00) plus a $0.01 donor must NOT form a split for a $50.00 order.
    const fullDonor = makeBankRecord({
      id: PUR_2,
      vendorId: VENDOR_A,
      date: "2026-03-11",
      bankOriginalChargeMinor: 5_000n,
      allocationCount: 1,
    });
    const pennyDonor = makeBankRecord({
      id: PUR_3,
      shortcode: "PUR-SYN3",
      vendorId: VENDOR_A,
      date: "2026-03-11",
      bankOriginalChargeMinor: 1n,
      allocationCount: 1,
    });
    expect(
      evalRank({
        kind: "group",
        targetId: PUR_1,
        donorIds: [fullDonor.id, pennyDonor.id],
        target: makeRecord({
          id: PUR_1,
          vendorId: VENDOR_A,
          date: "2026-03-10",
          orderId: "SPLIT-50-BOUNDARY",
          statedTotalMinor: 5_000n,
        }),
        donors: [fullDonor, pennyDonor],
        markedDistinct: false,
      }),
    ).toMatchObject({ rank: "none", codes: [] });
  });

  it("preserves order number, linked mail, and tracking evidence strength even after a refund", () => {
    const orderAfterRefund = makeRecord({
      id: PUR_1,
      vendorId: VENDOR_A,
      date: "2026-03-20",
      orderId: "ORD-REF-1",
      statedTotalMinor: 5_000n,
      trackingNumbers: ["1Z999AA10123456784"],
    });
    const refundedNumbered = makeRecord({
      id: PUR_2,
      vendorId: VENDOR_A,
      date: "2026-03-10",
      orderId: "ORD-REF-1",
      statedTotalMinor: 5_000n,
      bankOriginalChargeMinor: 5_000n,
      firstRefundDate: "2026-03-12",
      allocationCount: 2,
      isBankOnly: false,
    });
    expect(evalRank(pair(orderAfterRefund, refundedNumbered))).toMatchObject({
      rank: "proof",
      codes: ["same_order_number_same_store"],
    });

    const refundedWithMailKey = makeRecord({
      id: PUR_2,
      vendorId: VENDOR_B,
      date: "2026-03-10",
      orderId: null,
      statedTotalMinor: null,
      expenseTotalMinor: 5_000n,
      bankOriginalChargeMinor: 5_000n,
      firstRefundDate: "2026-03-12",
      allocationCount: 2,
      isBankOnly: false,
      linkedMailOrderKeys: ["ORD-REF-1"],
    });
    expect(evalRank(pair(orderAfterRefund, refundedWithMailKey))).toMatchObject(
      {
        rank: "proof",
        codes: ["own_order_number_in_other_linked_mail"],
      },
    );

    const refundedBankWithTracking = makeBankRecord({
      id: PUR_2,
      vendorId: VENDOR_A,
      date: "2026-03-10",
      bankOriginalChargeMinor: 5_000n,
      firstRefundDate: "2026-03-12",
      allocationCount: 2,
      trackingNumbers: ["1Z999AA10123456784"],
    });
    expect(
      evalRank(pair(orderAfterRefund, refundedBankWithTracking)),
    ).toMatchObject({
      rank: "possible",
      codes: ["shared_tracking_number"],
    });
  });
});
