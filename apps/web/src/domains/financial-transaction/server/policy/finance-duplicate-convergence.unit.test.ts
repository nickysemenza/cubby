import { describe, expect, it } from "vite-plus/test";

import {
  findDuplicatePurchaseCandidates,
  findTwinTransactionConvergenceActions,
  identityPairKey,
  identitySubjectPairKey,
  matchRefundToPurchase,
  twinSnapshotKey,
  vendorNamesMatch,
  type PurchaseDuplicateCandidate,
  type RefundPurchaseCandidate,
  type TwinSourceRecord,
  type TwinTransactionCandidate,
} from "./finance-duplicate-convergence";

const csv = (importId: string, source = "monarch"): TwinSourceRecord => ({
  source,
  physicalImportId: importId,
  providerTransactionId: null,
  importBatchId: `batch-${importId}`,
});

const live = (providerId: string, source = "monarch"): TwinSourceRecord => ({
  source,
  physicalImportId: null,
  providerTransactionId: providerId,
  importBatchId: "batch-live",
});

const charge = (
  id: string,
  overrides: Partial<TwinTransactionCandidate> = {},
): TwinTransactionCandidate => ({
  id,
  shortcode: `FT-${id}`,
  accountId: "account-1",
  amountMinor: 12_345n,
  date: "2026-05-01",
  merchant: "Blue Sky Cafe",
  rawDescription: null,
  status: "posted",
  proofTier: "proven",
  createdAt: new Date("2026-05-02T00:00:00Z"),
  allocations: [],
  sourceRecords: [],
  ...overrides,
});

const none = new Set<string>();

describe("identityPairKey", () => {
  it("is order-independent and matches a stored identity decision", () => {
    const key = identityPairKey("purchase", "b", "a");
    expect(key).toBe(identityPairKey("purchase", "a", "b"));
    expect(identitySubjectPairKey("purchase:a", "purchase:b")).toBe(key);
  });
});

describe("twinSnapshotKey", () => {
  it("keys an import, a live source, a batch, then a bare source", () => {
    expect(twinSnapshotKey(csv("i1"))).toBe("import:i1");
    expect(twinSnapshotKey(live("p1"))).toBe("live:monarch");
    expect(
      twinSnapshotKey({
        source: "bank-csv",
        physicalImportId: null,
        providerTransactionId: null,
        importBatchId: "b1",
      }),
    ).toBe("batch:b1");
    expect(
      twinSnapshotKey({
        source: "bank-csv",
        physicalImportId: null,
        providerTransactionId: null,
        importBatchId: null,
      }),
    ).toBe("source:bank-csv");
  });
});

describe("findTwinTransactionConvergenceActions", () => {
  it("merges a cross-snapshot copy with no allocation into the allocated keeper", () => {
    const keeper = charge("a", {
      sourceRecords: [live("p1")],
      allocations: [
        {
          purchaseId: "purchase-1",
          purchaseStatedTotalMinor: 12_345n,
          purchaseAllocationSum: 12_345n,
        },
      ],
    });
    const copy = charge("b", {
      date: "2026-05-02",
      sourceRecords: [csv("i1", "apple-card")],
    });
    expect(
      findTwinTransactionConvergenceActions({
        candidates: [copy, keeper],
        distinctPairs: none,
      }),
    ).toEqual([{ kind: "auto_merge", keeperId: "a", loserId: "b" }]);
  });

  it("leaves two live taps of one source alone: one snapshot explains both", () => {
    expect(
      findTwinTransactionConvergenceActions({
        candidates: [
          charge("a", { merchant: "Acme Air", sourceRecords: [live("p1")] }),
          charge("b", { merchant: "Acme Air", sourceRecords: [live("p2")] }),
        ],
        distinctPairs: none,
      }),
    ).toEqual([]);
  });

  it("merges only the excess beyond the largest snapshot", () => {
    const actions = findTwinTransactionConvergenceActions({
      candidates: [
        charge("a", { sourceRecords: [csv("i1")] }),
        charge("b", { sourceRecords: [csv("i1")] }),
        charge("c", { sourceRecords: [csv("i2", "apple-card")] }),
      ],
      distinctPairs: none,
    });
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ kind: "auto_merge" });
  });

  it("matches a ticket descriptor glued to its city with the clean merchant", () => {
    const actions = findTwinTransactionConvergenceActions({
      candidates: [
        charge("a", {
          merchant: null,
          rawDescription: "ACME AIR 0123456789012SEATTLE WA",
          sourceRecords: [csv("i1", "apple-card")],
        }),
        charge("b", { merchant: "Acme Air", sourceRecords: [live("p1")] }),
      ],
      distinctPairs: none,
    });
    expect(actions).toEqual([
      { kind: "auto_merge", keeperId: "a", loserId: "b" },
    ]);
  });

  it("skips a member's distinct pair and covered installments of one Purchase", () => {
    const installment = {
      purchaseId: "purchase-1",
      purchaseStatedTotalMinor: 24_690n,
      purchaseAllocationSum: 24_690n,
    };
    expect(
      findTwinTransactionConvergenceActions({
        candidates: [
          charge("a", {
            sourceRecords: [csv("i1")],
            allocations: [installment],
          }),
          charge("b", {
            sourceRecords: [csv("i2")],
            allocations: [installment],
          }),
        ],
        distinctPairs: none,
      }),
    ).toEqual([]);
    expect(
      findTwinTransactionConvergenceActions({
        candidates: [
          charge("a", { sourceRecords: [csv("i1")] }),
          charge("b", { sourceRecords: [csv("i2")] }),
        ],
        distinctPairs: new Set([
          identityPairKey("financialTransaction", "a", "b"),
        ]),
      }),
    ).toEqual([]);
  });

  it("asks when the copy holds an allocation, a pin, or shares the snapshot", () => {
    const allocation = {
      purchaseId: "purchase-2",
      purchaseStatedTotalMinor: null,
      purchaseAllocationSum: 60_000n,
    };
    const [question] = findTwinTransactionConvergenceActions({
      candidates: [
        charge("a", {
          amountMinor: 60_000n,
          sourceRecords: [csv("i1")],
          allocations: [{ ...allocation, purchaseId: "purchase-1" }],
        }),
        charge("b", {
          amountMinor: 60_000n,
          sourceRecords: [csv("i2")],
          allocations: [allocation],
        }),
      ],
      distinctPairs: none,
    });
    expect(question).toMatchObject({
      kind: "open_question",
      keeper: { id: "a" },
      loser: { id: "b" },
      urgency: "alert",
    });

    expect(
      findTwinTransactionConvergenceActions({
        candidates: [
          charge("a", { sourceRecords: [csv("i1")] }),
          charge("b", { proofTier: "member_pinned", sourceRecords: [] }),
        ],
        distinctPairs: none,
      }),
    ).toEqual([
      expect.objectContaining({
        kind: "open_question",
        keeper: expect.objectContaining({ id: "b" }),
        urgency: "missing_fact",
      }),
    ]);
  });

  it("ignores other days, accounts, merchants, and unnamed charges", () => {
    expect(
      findTwinTransactionConvergenceActions({
        candidates: [
          charge("a", { sourceRecords: [csv("i1")] }),
          charge("b", { date: "2026-05-03", sourceRecords: [csv("i2")] }),
          charge("c", { accountId: "account-2", sourceRecords: [csv("i2")] }),
          charge("d", { merchant: "Harbor Goods", sourceRecords: [csv("i2")] }),
          charge("e", {
            merchant: null,
            rawDescription: "12345",
            sourceRecords: [csv("i3")],
          }),
          charge("f", {
            merchant: null,
            rawDescription: "12345",
            sourceRecords: [csv("i4")],
          }),
        ],
        distinctPairs: none,
      }),
    ).toEqual([]);
  });
});

const order = (
  id: string,
  overrides: Partial<PurchaseDuplicateCandidate> = {},
): PurchaseDuplicateCandidate => {
  const statedTotalMinor = overrides.statedTotalMinor ?? 8_900n;
  return {
    id,
    shortcode: `PUR-${id}`,
    statedTotalMinor,
    date: "2026-06-10",
    orderId: null,
    vendorId: null,
    vendorName: "Northstar Supply",
    purchaserOverrideId: null,
    allocationCount: 0,
    expenseCount: 1,
    isReplaceableBankLump: false,
    hasItemizedLines: false,
    itemizedVendorSumMinor: statedTotalMinor,
    nothingDue: false,
    ...overrides,
  };
};

describe("vendorNamesMatch", () => {
  it("folds case, punctuation and generic suffixes", () => {
    expect(vendorNamesMatch("Northstar Supply, Inc.", "northstar supply")).toBe(
      true,
    );
    expect(vendorNamesMatch("Harbor Goods Market", "Harbor Goods")).toBe(true);
    expect(vendorNamesMatch("Northstar", "Northstar Supply LLC")).toBe(true);
    expect(vendorNamesMatch("Acme", "Acmeco")).toBe(false);
    expect(vendorNamesMatch("Sky", "Blue Sky Cafe")).toBe(false);
    expect(vendorNamesMatch("Blue Sky Cafe", "Harbor Goods")).toBe(false);
  });
});

describe("findDuplicatePurchaseCandidates", () => {
  it("pairs an unallocated Purchase with its settled twin from one vendor", () => {
    const settled = order("settled", {
      allocationCount: 1,
      vendorName: "Northstar Supply Inc",
    });
    const repeat = order("repeat", { date: "2026-06-12" });
    expect(
      findDuplicatePurchaseCandidates({
        purchases: [settled, repeat],
        distinctPairs: none,
      }),
    ).toEqual([
      {
        kind: "open_question",
        unallocated: repeat,
        settled,
        urgency: "missing_fact",
      },
    ]);
  });

  it("matches one order id across vendors and refuses two different ids", () => {
    const settled = order("settled", {
      allocationCount: 1,
      orderId: "ORD-77",
      vendorName: "Harbor Goods",
      statedTotalMinor: 75_000n,
    });
    const [question] = findDuplicatePurchaseCandidates({
      purchases: [
        settled,
        order("repeat", { orderId: " ord-77 ", statedTotalMinor: 75_000n }),
      ],
      distinctPairs: none,
    });
    expect(question).toMatchObject({
      settled: { id: "settled" },
      urgency: "alert",
    });
    expect(
      findDuplicatePurchaseCandidates({
        purchases: [
          { ...settled, vendorName: "Northstar Supply" },
          order("repeat", { orderId: "ORD-78", statedTotalMinor: 75_000n }),
        ],
        distinctPairs: none,
      }),
    ).toEqual([]);
  });

  it("skips small totals, other amounts, far dates, and distinct pairs", () => {
    const settled = order("settled", { allocationCount: 1 });
    const cases: PurchaseDuplicateCandidate[][] = [
      [
        { ...settled, statedTotalMinor: 4_999n },
        order("x", { statedTotalMinor: 4_999n }),
      ],
      [settled, order("x", { statedTotalMinor: 8_901n })],
      [settled, order("x", { date: "2026-06-13" })],
      [settled, order("x", { vendorName: "Blue Sky Cafe" })],
      [settled, order("x", { allocationCount: 2 })],
    ];
    for (const purchases of cases) {
      expect(
        findDuplicatePurchaseCandidates({ purchases, distinctPairs: none }),
      ).toEqual([]);
    }
    expect(
      findDuplicatePurchaseCandidates({
        purchases: [settled, order("x")],
        distinctPairs: new Set([identityPairKey("purchase", "x", "settled")]),
      }),
    ).toEqual([]);
  });

  it("auto-merges a unique same-vendor pair with the same normalized orderId", () => {
    const settled = order("settled", {
      allocationCount: 1,
      vendorId: "vendor-1",
      orderId: "ORD-99",
      statedTotalMinor: 75_000n,
    });
    const repeat = order("repeat", {
      vendorId: "vendor-1",
      orderId: " ord-99 ",
      statedTotalMinor: 75_000n,
      hasItemizedLines: true,
    });
    expect(
      findDuplicatePurchaseCandidates({
        purchases: [settled, repeat],
        distinctPairs: none,
      }),
    ).toEqual([
      {
        kind: "auto_merge",
        unallocated: repeat,
        settled,
        reason: "same_order_id",
        urgency: "alert",
      },
    ]);
  });

  it.each([
    { left: "#ORD-99", right: "ord-99", outcome: "auto_merge" },
    { left: "Order #ORD-99", right: "ORD-99", outcome: "auto_merge" },
    // A split shipment and a differently punctuated id are other orders.
    { left: "ORD-99", right: "ORD-99-2", outcome: undefined },
    { left: "ORD-99", right: "ORD99", outcome: undefined },
    // An unreadable id proves nothing, so the member decides.
    { left: "#", right: "#", outcome: "open_question" },
    { left: "Order #", right: "ORD-99", outcome: "open_question" },
  ])(
    "compares order ids $left and $right strictly: $outcome",
    ({ left, right, outcome }) => {
      const [action] = findDuplicatePurchaseCandidates({
        purchases: [
          order("settled", {
            allocationCount: 1,
            vendorId: "vendor-1",
            orderId: left,
          }),
          order("repeat", { vendorId: "vendor-1", orderId: right }),
        ],
        distinctPairs: none,
      });
      expect(action?.kind).toBe(outcome);
    },
  );

  it.each([
    { orderId: null, outcome: "auto_merge" },
    { orderId: "#", outcome: "open_question" },
    { orderId: "  ", outcome: "open_question" },
  ])(
    "replaces a bank placeholder only without any order id ($orderId)",
    ({ orderId, outcome }) => {
      const [action] = findDuplicatePurchaseCandidates({
        purchases: [
          order("lump", {
            allocationCount: 1,
            vendorId: "vendor-1",
            isReplaceableBankLump: true,
            orderId,
          }),
          order("itemized", {
            vendorId: "vendor-1",
            orderId: "ORD-123",
            hasItemizedLines: true,
          }),
        ],
        distinctPairs: none,
      });
      expect(action?.kind).toBe(outcome);
    },
  );

  it("auto-merges a unique id-less replaceable bank lump paired with an itemized order", () => {
    const settled = order("settled", {
      allocationCount: 1,
      vendorId: "vendor-1",
      isReplaceableBankLump: true,
    });
    const itemized = order("itemized", {
      vendorId: "vendor-1",
      orderId: "ORD-123",
      date: "2026-06-11",
      hasItemizedLines: true,
      expenseCount: 3,
    });
    expect(
      findDuplicatePurchaseCandidates({
        purchases: [settled, itemized],
        distinctPairs: none,
      }),
    ).toEqual([
      {
        kind: "auto_merge",
        unallocated: itemized,
        settled,
        reason: "unique_bank_lump",
        urgency: "missing_fact",
      },
    ]);
  });

  it("auto-merges provable bank-lump pairs even below the $50 question floor", () => {
    const settled = order("settled-small", {
      allocationCount: 1,
      vendorId: "vendor-1",
      statedTotalMinor: 950n,
      isReplaceableBankLump: true,
    });
    const itemized = order("itemized-small", {
      vendorId: "vendor-1",
      orderId: "ORD-SMALL",
      statedTotalMinor: 950n,
      hasItemizedLines: true,
      expenseCount: 2,
    });
    expect(
      findDuplicatePurchaseCandidates({
        purchases: [settled, itemized],
        distinctPairs: none,
      }),
    ).toEqual([
      {
        kind: "auto_merge",
        unallocated: itemized,
        settled,
        reason: "unique_bank_lump",
        urgency: "missing_fact",
      },
    ]);
  });

  it("asks instead of auto-merging hand-edited lumps or non-unique pairs", () => {
    const editedLump = order("edited", {
      allocationCount: 1,
      vendorId: "vendor-1",
      isReplaceableBankLump: false,
      hasItemizedLines: true,
    });
    const itemized = order("itemized", {
      vendorId: "vendor-1",
      orderId: "ORD-200",
      date: "2026-06-11",
      hasItemizedLines: true,
      expenseCount: 3,
    });
    expect(
      findDuplicatePurchaseCandidates({
        purchases: [editedLump, itemized],
        distinctPairs: none,
      }),
    ).toEqual([
      {
        kind: "open_question",
        unallocated: itemized,
        settled: editedLump,
        urgency: "missing_fact",
      },
    ]);

    // Two unallocated itemized orders competing for one bank lump stay manual.
    const bankLump = order("lump", {
      allocationCount: 1,
      vendorId: "vendor-1",
      isReplaceableBankLump: true,
    });
    const secondItemized = order("itemized-2", {
      vendorId: "vendor-1",
      orderId: "ORD-201",
      date: "2026-06-11",
      hasItemizedLines: true,
      expenseCount: 2,
    });
    const ambiguous = findDuplicatePurchaseCandidates({
      purchases: [bankLump, itemized, secondItemized],
      distinctPairs: none,
    });
    expect(ambiguous.every((action) => action.kind === "open_question")).toBe(
      true,
    );
  });

  it("does not auto-merge a bank lump when itemized lines do not sum to the total", () => {
    const settledBig = order("lump-big", {
      allocationCount: 1,
      vendorId: "vendor-1",
      statedTotalMinor: 8_400n,
      isReplaceableBankLump: true,
    });
    const partialBig = order("partial-big", {
      vendorId: "vendor-1",
      orderId: "ORD-PARTIAL-1",
      statedTotalMinor: 8_400n,
      itemizedVendorSumMinor: 8_100n,
      hasItemizedLines: true,
      expenseCount: 3,
    });
    expect(
      findDuplicatePurchaseCandidates({
        purchases: [settledBig, partialBig],
        distinctPairs: none,
      }),
    ).toEqual([
      {
        kind: "open_question",
        unallocated: partialBig,
        settled: settledBig,
        urgency: "missing_fact",
      },
    ]);

    const settledSmall = order("lump-small", {
      allocationCount: 1,
      vendorId: "vendor-2",
      statedTotalMinor: 2_500n,
      isReplaceableBankLump: true,
    });
    const partialSmall = order("partial-small", {
      vendorId: "vendor-2",
      orderId: "ORD-PARTIAL-2",
      statedTotalMinor: 2_500n,
      itemizedVendorSumMinor: 2_300n,
      hasItemizedLines: true,
      expenseCount: 2,
    });
    expect(
      findDuplicatePurchaseCandidates({
        purchases: [settledSmall, partialSmall],
        distinctPairs: none,
      }),
    ).toEqual([]);
  });

  it("skips pairs with distinct stored purchaser overrides while keeping same or unset overrides eligible", () => {
    const settled = order("settled", {
      allocationCount: 1,
      vendorId: "vendor-1",
      statedTotalMinor: 74_000n,
      purchaserOverrideId: "party-1",
    });
    const otherMember = order("other-member", {
      vendorId: "vendor-1",
      date: "2026-06-09",
      statedTotalMinor: 74_000n,
      purchaserOverrideId: "party-2",
    });
    const sameMember = order("same-member", {
      vendorId: "vendor-1",
      date: "2026-06-09",
      statedTotalMinor: 74_000n,
      purchaserOverrideId: "party-1",
    });
    const unpinned = order("unpinned", {
      vendorId: "vendor-1",
      date: "2026-06-09",
      statedTotalMinor: 74_000n,
      purchaserOverrideId: null,
    });

    // Different stored overrides never pair (even for alerts or provable auto-merges).
    expect(
      findDuplicatePurchaseCandidates({
        purchases: [
          { ...settled, orderId: "ORD-SPLIT" },
          { ...otherMember, orderId: "ORD-SPLIT" },
        ],
        distinctPairs: none,
      }),
    ).toEqual([]);

    // Same stored override still pairs.
    expect(
      findDuplicatePurchaseCandidates({
        purchases: [settled, sameMember],
        distinctPairs: none,
      }),
    ).toMatchObject([
      {
        kind: "open_question",
        settled: { id: "settled" },
        unallocated: { id: "same-member" },
        urgency: "alert",
      },
    ]);

    // One known override + one unset override still pairs.
    expect(
      findDuplicatePurchaseCandidates({
        purchases: [settled, unpinned],
        distinctPairs: none,
      }),
    ).toMatchObject([
      {
        kind: "open_question",
        settled: { id: "settled" },
        unallocated: { id: "unpinned" },
        urgency: "alert",
      },
    ]);
  });

  it("excludes distinct-purchaser candidates from uniqueness competition while keeping unset overrides competing", () => {
    const bankLump = order("lump", {
      allocationCount: 1,
      vendorId: "vendor-1",
      isReplaceableBankLump: true,
      purchaserOverrideId: "party-1",
    });
    const matchingItemized = order("itemized-same", {
      vendorId: "vendor-1",
      orderId: "ORD-SAME",
      hasItemizedLines: true,
      expenseCount: 2,
      purchaserOverrideId: "party-1",
    });
    const otherMemberItemized = order("itemized-other", {
      vendorId: "vendor-1",
      orderId: "ORD-OTHER",
      hasItemizedLines: true,
      expenseCount: 2,
      purchaserOverrideId: "party-2",
    });
    const unpinnedItemized = order("itemized-unpinned", {
      vendorId: "vendor-1",
      orderId: "ORD-UNPINNED",
      hasItemizedLines: true,
      expenseCount: 2,
      purchaserOverrideId: null,
    });

    // Excluding party-2 leaves a unique same-purchaser bank-lump auto-merge.
    expect(
      findDuplicatePurchaseCandidates({
        purchases: [bankLump, matchingItemized, otherMemberItemized],
        distinctPairs: none,
      }),
    ).toEqual([
      {
        kind: "auto_merge",
        unallocated: matchingItemized,
        settled: bankLump,
        reason: "unique_bank_lump",
        urgency: "missing_fact",
      },
    ]);

    // An unpinned candidate still competes with party-1, keeping both manual.
    const competingWithUnpinned = findDuplicatePurchaseCandidates({
      purchases: [bankLump, matchingItemized, unpinnedItemized],
      distinctPairs: none,
    });
    expect(competingWithUnpinned).toHaveLength(2);
    expect(
      competingWithUnpinned.every((action) => action.kind === "open_question"),
    ).toBe(true);
  });
});

describe("matchRefundToPurchase", () => {
  const paidPurchase = (
    id: string,
    overrides: Partial<RefundPurchaseCandidate> = {},
  ): RefundPurchaseCandidate => ({
    purchaseId: id,
    purchaseShortcode: `PUR-${id}`,
    accountIds: ["card-1"],
    chargeDates: ["2026-03-01"],
    chargeAmountMinor: 25_000n,
    remainingChargeMinor: 25_000n,
    vendorName: "Harbor Outfitters",
    chargeDescriptors: [
      {
        merchant: "Harbor Outfitters",
        rawDescription: "SP HARBOR OUTFITTERS NYC",
      },
    ],
    ...overrides,
  });

  it("holds ambiguous refunds when an exact-amount order competes with another plausible partial return (locked policy)", () => {
    // Locked attribution-ambiguity rule: an exact amount alone ($60 vs $60 order)
    // cannot pick one order while another plausible partial return ($80 order)
    // remains in the window. Both stay held as unallocated.
    const exact = paidPurchase("EXACT", {
      chargeDates: ["2026-03-02"],
      chargeAmountMinor: 6_000n,
      remainingChargeMinor: 6_000n,
    });
    const larger = paidPurchase("LARGER", {
      chargeDates: ["2026-03-05"],
      chargeAmountMinor: 8_000n,
      remainingChargeMinor: 8_000n,
    });
    expect(
      matchRefundToPurchase(
        {
          accountId: "card-1",
          amountMinor: -6_000n,
          date: "2026-03-14",
          merchant: "Harbor Outfitters",
          rawDescription: "SP HARBOR OUTFITTERS NYC",
        },
        [exact, larger],
      ),
    ).toBeNull();

    // When the other order cannot cover the refund ($40 < $60), only one
    // plausible candidate remains so the match is unique.
    const tooSmall = paidPurchase("SMALL", {
      chargeDates: ["2026-03-05"],
      chargeAmountMinor: 4_000n,
      remainingChargeMinor: 4_000n,
    });
    expect(
      matchRefundToPurchase(
        {
          accountId: "card-1",
          amountMinor: -6_000n,
          date: "2026-03-14",
          merchant: "Harbor Outfitters",
          rawDescription: "SP HARBOR OUTFITTERS NYC",
        },
        [exact, tooSmall],
      ),
    ).toEqual({ purchaseId: "EXACT", purchaseShortcode: "PUR-EXACT" });
  });

  it("matches split-payment and cross-account refunds identically to single-account orders", () => {
    // $100 order settled by two $50 charges across card-1 and gift-card-2.
    const splitOrder = paidPurchase("SPLIT", {
      accountIds: ["card-1", "gift-card-2"],
      chargeDates: ["2026-03-01", "2026-03-04"],
      chargeAmountMinor: 10_000n,
      remainingChargeMinor: 10_000n,
      vendorName: null,
      chargeDescriptors: [
        { merchant: null, rawDescription: "GIFT CARD REDEMPTION" },
        {
          merchant: "Harbor Outfitters",
          rawDescription: "SP HARBOR OUTFITTERS NYC",
        },
      ],
    });
    // Refund lands on a different card or gift-card account for $60 (exceeds either $50 leg, fits $100 Purchase).
    expect(
      matchRefundToPurchase(
        {
          accountId: "card-3",
          amountMinor: -6_000n,
          date: "2026-03-18",
          merchant: "Harbor Outfitters",
          rawDescription: "HARBOR OUTFITTERS RETURN",
        },
        [splitOrder],
      ),
    ).toEqual({ purchaseId: "SPLIT", purchaseShortcode: "PUR-SPLIT" });
  });

  it("requires an actual charge leg within the refund window rather than matching a gap between far-apart legs", () => {
    const gapOrder = paidPurchase("GAP", {
      chargeDates: ["2026-01-01", "2026-07-01"],
      chargeAmountMinor: 10_000n,
      remainingChargeMinor: 10_000n,
    });
    // May 1 is 120 days after Jan 1 (> 90) and 61 days before Jul 1 (< -3).
    expect(
      matchRefundToPurchase(
        {
          accountId: "card-1",
          amountMinor: -6_000n,
          date: "2026-05-01",
          merchant: "Harbor Outfitters",
          rawDescription: "HARBOR OUTFITTERS RETURN",
        },
        [gapOrder],
      ),
    ).toBeNull();
  });

  it.each([
    ["2024-05-29", "2024-02-28", false],
    ["2024-05-29", "2024-02-29", true],
    ["2024-05-29", "2024-06-01", true],
    ["2024-05-29", "2024-06-02", false],
    // Date.UTC interprets a year from 0 to 99 as 1900 to 1999.
    ["0100-01-01", "0099-12-31", false],
    ["1999-12-31", "0099-12-31", true],
    ["9999-12-31", "10000-01-03", true],
  ] as const)(
    "checks a refund on %s against a charge on %s (eligible %s)",
    (refundDate, chargeDate, matches) => {
      const candidate = paidPurchase("BOUNDARY", { chargeDates: [chargeDate] });
      expect(
        matchRefundToPurchase(
          {
            amountMinor: -6_000n,
            date: refundDate,
            merchant: "Harbor Outfitters",
            rawDescription: null,
          },
          [candidate],
        ),
      ).toEqual(
        matches
          ? { purchaseId: "BOUNDARY", purchaseShortcode: "PUR-BOUNDARY" }
          : null,
      );
    },
  );

  it("links a unique partial return and refuses ambiguous or over-capacity matches", () => {
    const only = paidPurchase("ONLY", {
      chargeAmountMinor: 40_000n,
      remainingChargeMinor: 40_000n,
    });
    expect(
      matchRefundToPurchase(
        {
          accountId: "card-1",
          amountMinor: -15_000n,
          date: "2026-03-18",
          merchant: "Harbor Outfitters",
          rawDescription: "HARBOR OUTFITTERS RETURN",
        },
        [only],
      ),
    ).toEqual({ purchaseId: "ONLY", purchaseShortcode: "PUR-ONLY" });

    // Two candidate orders for a partial refund stay manual.
    const second = paidPurchase("SECOND", {
      chargeDates: ["2026-03-10"],
      chargeAmountMinor: 35_000n,
      remainingChargeMinor: 35_000n,
    });
    expect(
      matchRefundToPurchase(
        {
          accountId: "card-1",
          amountMinor: -15_000n,
          date: "2026-03-18",
          merchant: "Harbor Outfitters",
          rawDescription: "HARBOR OUTFITTERS RETURN",
        },
        [only, second],
      ),
    ).toBeNull();

    // Insufficient remaining capacity never links.
    expect(
      matchRefundToPurchase(
        {
          accountId: "card-1",
          amountMinor: -15_000n,
          date: "2026-03-18",
          merchant: "Harbor Outfitters",
          rawDescription: "HARBOR OUTFITTERS RETURN",
        },
        [paidPurchase("EXHAUSTED", { remainingChargeMinor: 10_000n })],
      ),
    ).toBeNull();
  });
});
