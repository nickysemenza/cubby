import { describe, expect, it } from "vite-plus/test";

import {
  buildGroupedDuplicateSettlementCandidates,
  purchasePairKey,
  txPurchasePairKey,
  vendorPairKey,
  type DuplicateSettlementBankLumpInput,
  type DuplicateSettlementOrderInput,
} from "./unsettled-order-duplicates";

const LUMP_CODES = [
  "PUR-BB22",
  "PUR-BB23",
  "PUR-BB24",
  "PUR-BB25",
  "PUR-BB26",
  "PUR-BB27",
  "PUR-BB28",
  "PUR-BB29",
] as const;

const makeOrder = (
  overrides: Partial<DuplicateSettlementOrderInput> = {},
): DuplicateSettlementOrderInput => ({
  id: "00000000-0000-4000-8000-000000000001",
  shortcode: "PUR-AA22",
  vendorId: "10000000-0000-4000-8000-000000000001",
  vendorShortcode: "VEN-AA22",
  vendorName: "Acme of Widgets",
  vendorAliases: [],
  date: "2026-08-10",
  effectivePurchaserId: "20000000-0000-4000-8000-000000000001",
  orderTotalMinor: 4000,
  settledMinor: 0,
  ...overrides,
});

const makeLump = (
  index: number,
  overrides: Partial<DuplicateSettlementBankLumpInput> = {},
): DuplicateSettlementBankLumpInput => ({
  id: `00000000-0000-4000-8000-0000000001${String(index).padStart(2, "0")}`,
  shortcode: LUMP_CODES[index - 1] ?? `PUR-BB2${index}`,
  vendorId: "10000000-0000-4000-8000-000000000001",
  vendorShortcode: "VEN-AA22",
  vendorName: "Acme of Widgets",
  vendorAliases: [],
  merchantLabels: ["Acme of Widgets"],
  date: "2026-08-11",
  effectivePurchaserId: "20000000-0000-4000-8000-000000000001",
  bankTotalMinor: 4000,
  transactionIds: [
    `30000000-0000-4000-8000-0000000001${String(index).padStart(2, "0")}`,
  ],
  ...overrides,
});

describe("buildGroupedDuplicateSettlementCandidates", () => {
  it("keeps both date boundaries and the inclusive single-charge ceiling", () => {
    const [group] = buildGroupedDuplicateSettlementCandidates(
      {
        orders: [
          makeOrder({
            date: "2028-03-01",
            orderTotalMinor: 6000,
            settledMinor: 2000,
          }),
        ],
        bankLumps: [
          makeLump(1, { date: "2028-02-29", bankTotalMinor: 4600 }),
          makeLump(2, { date: "2028-03-03", bankTotalMinor: 4600 }),
          makeLump(3, { date: "2028-02-28" }),
          makeLump(4, { date: "2028-03-04" }),
          makeLump(5, { date: "2028-03-01", bankTotalMinor: 4601 }),
        ],
        distinctPurchasePairs: new Set(),
      },
      { standardWindowDays: 1, delayedForwardWindowDays: 2 },
    );
    expect(
      group?.item.candidates.flatMap((c) => c.bankPurchaseIds).toSorted(),
    ).toEqual(["PUR-BB22", "PUR-BB23"]);
  });

  it("groups both positive and negative 1-cent USD deltas without treating candidate 0 as proof", () => {
    const order = makeOrder({ orderTotalMinor: 4000 });
    const plusOne = makeLump(1, { bankTotalMinor: 4001 });
    const minusOne = makeLump(2, { bankTotalMinor: 3999 });

    const [group] = buildGroupedDuplicateSettlementCandidates({
      orders: [order],
      bankLumps: [plusOne, minusOne],
      distinctPurchasePairs: new Set(),
    });

    expect(group).toBeDefined();
    expect(group!.item.remainingCapacityMinor).toBe(4000);
    expect(group!.item.competingCandidateCount).toBe(2);
    expect(group!.item.candidates).toEqual([
      expect.objectContaining({
        bankPurchaseIds: ["PUR-BB22"],
        bankTotalMinor: 4001,
        signedDeltaMinor: 1,
        evidenceReasons: ["same_vendor", "amount_delta"],
      }),
      expect.objectContaining({
        bankPurchaseIds: ["PUR-BB23"],
        bankTotalMinor: 3999,
        signedDeltaMinor: -1,
        evidenceReasons: ["same_vendor", "amount_delta"],
      }),
    ]);
    expect(group!.item.ambiguityReasons).toEqual(
      expect.arrayContaining(["multiple_candidates", "amount_delta"]),
    );
    expect(group!.item.recommendedActions).toEqual([
      "retrieve_final_receipt",
      "keep_distinct",
    ]);
  });

  it("matches partially settled orders against remaining unallocated capacity and detects delayed forward-window charges", () => {
    const order = makeOrder({
      orderTotalMinor: 10000,
      settledMinor: 4000,
      date: "2026-08-01",
    });
    const delayedMatch = makeLump(1, {
      bankTotalMinor: 6000,
      date: "2026-08-20",
    });
    const tooEarly = makeLump(2, {
      bankTotalMinor: 6000,
      date: "2026-07-10",
    });
    const tooLate = makeLump(3, {
      bankTotalMinor: 6000,
      date: "2026-09-05",
    });

    const [group] = buildGroupedDuplicateSettlementCandidates({
      orders: [order],
      bankLumps: [delayedMatch, tooEarly, tooLate],
      distinctPurchasePairs: new Set(),
    });

    expect(group).toBeDefined();
    expect(group!.item).toMatchObject({
      orderTotalMinor: 10000,
      settledMinor: 4000,
      remainingCapacityMinor: 6000,
      isPartiallySettled: true,
      competingCandidateCount: 1,
      ambiguityReasons: ["delayed_settlement"],
    });
    expect(group!.item.candidates).toEqual([
      expect.objectContaining({
        bankPurchaseIds: ["PUR-BB22"],
        signedDeltaMinor: 0,
        isDelayed: true,
        evidenceReasons: [
          "same_vendor",
          "exact_amount",
          "partially_settled_order",
          "delayed_settlement",
        ],
      }),
    ]);
  });

  it("finds bounded multi-lump subsets and reports subset-search overflow explicitly as ambiguity", () => {
    const order = makeOrder({ orderTotalMinor: 10000 });
    const legA = makeLump(1, { bankTotalMinor: 4000 });
    const legB = makeLump(2, { bankTotalMinor: 6000 });
    const legC = makeLump(3, { bankTotalMinor: 6001 });

    const [group] = buildGroupedDuplicateSettlementCandidates({
      orders: [order],
      bankLumps: [legA, legB, legC],
      distinctPurchasePairs: new Set(),
    });

    expect(group).toBeDefined();
    expect(group!.item.subsetSearchOverflow).toBe(false);
    expect(group!.item.candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          bankPurchaseIds: ["PUR-BB22", "PUR-BB23"],
          bankTotalMinor: 10000,
          signedDeltaMinor: 0,
          isMultiLump: true,
          evidenceReasons: ["same_vendor", "exact_amount", "multi_lump_subset"],
        }),
        expect.objectContaining({
          bankPurchaseIds: ["PUR-BB22", "PUR-BB24"],
          bankTotalMinor: 10001,
          signedDeltaMinor: 1,
          isMultiLump: true,
          evidenceReasons: ["same_vendor", "amount_delta", "multi_lump_subset"],
        }),
      ]),
    );

    // Overflowing the bounded pool or state limit must explicitly report ambiguity.
    const manyLumps = Array.from({ length: 6 }, (_, i) =>
      makeLump(i + 1, { bankTotalMinor: 1500 + i * 100 }),
    );
    const [overflowGroup] = buildGroupedDuplicateSettlementCandidates(
      {
        orders: [makeOrder({ orderTotalMinor: 50000 })],
        bankLumps: manyLumps,
        distinctPurchasePairs: new Set(),
      },
      { maxSubsetPoolSize: 4, maxSubsetStates: 10 },
    );

    expect(overflowGroup).toBeDefined();
    expect(overflowGroup!.item.subsetSearchOverflow).toBe(true);
    expect(overflowGroup!.item.ambiguityReasons).toContain(
      "subset_search_overflow",
    );
    expect(overflowGroup!.item.recommendedActions).toContain(
      "retrieve_final_receipt",
    );
  });

  it("classifies compact-name and credible cross-Vendor candidates as non-confirming and respects distinct decisions", () => {
    const carrierOrder = makeOrder({
      vendorId: "10000000-0000-4000-8000-000000000001",
      vendorShortcode: "VEN-AA22",
      vendorName: "Acme of Widgets",
      orderTotalMinor: 42000,
    });
    const compactLump = makeLump(1, {
      vendorId: "10000000-0000-4000-8000-000000000002",
      vendorShortcode: "VEN-CC22",
      vendorName: "Acme Ofwidgets",
      merchantLabels: ["Acme Ofwidgets"],
      bankTotalMinor: 42000,
    });
    const portalLump = makeLump(2, {
      vendorId: "10000000-0000-4000-8000-000000000003",
      vendorShortcode: "VEN-DD33",
      vendorName: "Orbit Travel Portal",
      merchantLabels: ["Orbit Travel Portal"],
      bankTotalMinor: 42000,
    });
    const unrelatedLargeDelta = makeLump(3, {
      vendorId: "10000000-0000-4000-8000-000000000004",
      vendorShortcode: "VEN-EE44",
      vendorName: "Unrelated Shop",
      merchantLabels: ["Unrelated Shop"],
      bankTotalMinor: 46000,
    });

    const [group] = buildGroupedDuplicateSettlementCandidates({
      orders: [carrierOrder],
      bankLumps: [compactLump, portalLump, unrelatedLargeDelta],
      distinctPurchasePairs: new Set(),
    });

    expect(group).toBeDefined();
    expect(group!.item.candidates).toEqual([
      expect.objectContaining({
        bankPurchaseIds: ["PUR-BB22"],
        vendorRelation: "compact_name_collision",
        requiresNonConfirmingMerchant: true,
      }),
      expect.objectContaining({
        bankPurchaseIds: ["PUR-BB23"],
        vendorRelation: "cross_vendor",
        requiresNonConfirmingMerchant: true,
      }),
    ]);

    // Marking the compact Vendor pair distinct downgrades it from spelling collision to cross_vendor.
    const [afterDistinctVendor] = buildGroupedDuplicateSettlementCandidates({
      orders: [carrierOrder],
      bankLumps: [compactLump],
      distinctPurchasePairs: new Set(),
      distinctVendorPairs: new Set([
        vendorPairKey(carrierOrder.vendorId, compactLump.vendorId),
      ]),
    });
    expect(afterDistinctVendor!.item.candidates[0]?.vendorRelation).toBe(
      "cross_vendor",
    );

    // Explicit distinct decisions on purchase pairs or tx-purchase pairs suppress candidates on replay.
    expect(
      buildGroupedDuplicateSettlementCandidates({
        orders: [carrierOrder],
        bankLumps: [compactLump, portalLump],
        distinctPurchasePairs: new Set([
          purchasePairKey(carrierOrder.id, compactLump.id),
        ]),
        distinctTxPurchasePairs: new Set([
          txPurchasePairKey(portalLump.transactionIds[0]!, carrierOrder.id),
        ]),
      }),
    ).toEqual([]);
  });

  it("offers another Vendor's charge only when one charge pays the whole amount", () => {
    const service = {
      vendorId: "10000000-0000-4000-8000-000000000005",
      vendorShortcode: "VEN-FF55",
      vendorName: "Example Pay",
      merchantLabels: ["Robin Example"],
    };
    const candidates = (
      order: Partial<DuplicateSettlementOrderInput>,
      ...amounts: number[]
    ) =>
      buildGroupedDuplicateSettlementCandidates({
        orders: [makeOrder(order)],
        bankLumps: amounts.map((bankTotalMinor, index) =>
          makeLump(index + 1, { ...service, bankTotalMinor }),
        ),
        distinctPurchasePairs: new Set(),
      }).flatMap(({ item }) => item.candidates.map((c) => c.bankPurchaseIds));

    expect(candidates({}, 4000)).toEqual([["PUR-BB22"]]);
    // A gift card can pay a part; the service then bills exactly the rest.
    expect(candidates({ settledMinor: 1000 }, 3000)).toEqual([["PUR-BB22"]]);
    // Near the amount, and two charges that add up near it or exactly to it.
    expect(candidates({}, 3999)).toEqual([]);
    expect(candidates({}, 2500, 1600)).toEqual([]);
    expect(candidates({}, 2500, 1500)).toEqual([]);
    // Many small charges raise no question about an unfinished search either.
    expect(candidates({}, 500, 501, 502, 503, 504, 505, 506, 507)).toEqual([]);
  });

  it("offers a charge without a bank status only for an exact sum at the same Vendor", () => {
    const candidates = (...lumps: DuplicateSettlementBankLumpInput[]) =>
      buildGroupedDuplicateSettlementCandidates({
        orders: [makeOrder()],
        bankLumps: lumps,
        distinctPurchasePairs: new Set(),
      }).flatMap(({ item }) => item.candidates.map((c) => c.bankPurchaseIds));
    const elsewhere = {
      vendorId: "10000000-0000-4000-8000-000000000003",
      vendorShortcode: "VEN-DD33",
      vendorName: "Unrelated Shop",
      merchantLabels: ["Unrelated Shop"],
    };
    const old = { exactOnly: true };

    expect(candidates(makeLump(1, old))).toEqual([["PUR-BB22"]]);
    expect(candidates(makeLump(1, { bankTotalMinor: 3999 }))).toHaveLength(1);
    expect(candidates(makeLump(1, { ...old, bankTotalMinor: 3999 }))).toEqual(
      [],
    );
    expect(candidates(makeLump(1, elsewhere))).toHaveLength(1);
    expect(candidates(makeLump(1, { ...old, ...elsewhere }))).toEqual([]);
    const alternateVendor = { ...elsewhere, vendorName: "Acme of Widgets" };
    expect(candidates(makeLump(1, alternateVendor))).toHaveLength(1);
    expect(candidates(makeLump(1, { ...old, ...alternateVendor }))).toEqual([]);

    const part = makeLump(1, { bankTotalMinor: 1500 });
    expect(
      candidates(part, makeLump(2, { ...old, bankTotalMinor: 2500 })),
    ).toEqual([["PUR-BB22", "PUR-BB23"]]);
    expect(
      candidates(part, makeLump(2, { ...old, bankTotalMinor: 2499 })),
    ).toEqual([]);
  });

  it("excludes a 2-transaction donor if ANY of its transactions is marked distinct from the order", () => {
    const order = makeOrder({ orderTotalMinor: 10000 });
    const twoTxLump = makeLump(1, {
      bankTotalMinor: 10000,
      transactionIds: [
        "30000000-0000-4000-8000-000000000201",
        "30000000-0000-4000-8000-000000000202",
      ],
    });

    // Without any distinct decision, the donor is eligible in the pure planner.
    expect(
      buildGroupedDuplicateSettlementCandidates({
        orders: [order],
        bankLumps: [twoTxLump],
        distinctPurchasePairs: new Set(),
      }),
    ).toHaveLength(1);

    // Marking just ONE of the two transactions distinct excludes the entire donor.
    expect(
      buildGroupedDuplicateSettlementCandidates({
        orders: [order],
        bankLumps: [twoTxLump],
        distinctPurchasePairs: new Set(),
        distinctTxPurchasePairs: new Set([
          txPurchasePairKey(twoTxLump.transactionIds[1]!, order.id),
        ]),
      }),
    ).toEqual([]);
  });

  it("invalidates reviewDigest when a 2-lump subset shifts from $40+$60 to $45+$55 or swaps a transaction/date with the same total", () => {
    const order = makeOrder({ orderTotalMinor: 10000 });
    const [baseline] = buildGroupedDuplicateSettlementCandidates({
      orders: [order],
      bankLumps: [
        makeLump(1, { bankTotalMinor: 4000, date: "2026-08-11" }),
        makeLump(2, { bankTotalMinor: 6000, date: "2026-08-12" }),
      ],
      distinctPurchasePairs: new Set(),
    });
    const [shiftedAmounts] = buildGroupedDuplicateSettlementCandidates({
      orders: [order],
      bankLumps: [
        makeLump(1, { bankTotalMinor: 4500, date: "2026-08-11" }),
        makeLump(2, { bankTotalMinor: 5500, date: "2026-08-12" }),
      ],
      distinctPurchasePairs: new Set(),
    });
    const [swappedDateAndTx] = buildGroupedDuplicateSettlementCandidates({
      orders: [order],
      bankLumps: [
        makeLump(1, {
          bankTotalMinor: 4000,
          date: "2026-08-13",
          transactionIds: ["30000000-0000-4000-8000-000000000999"],
        }),
        makeLump(2, { bankTotalMinor: 6000, date: "2026-08-12" }),
      ],
      distinctPurchasePairs: new Set(),
    });

    expect(baseline!.item.reviewDigest).not.toBe(
      shiftedAmounts!.item.reviewDigest,
    );
    expect(baseline!.item.reviewDigest).not.toBe(
      swappedDateAndTx!.item.reviewDigest,
    );
  });

  it("flags subsetSearchOverflow when 5 x $20 legs against a $100 order hit maxSubsetSize depth", () => {
    const order = makeOrder({ orderTotalMinor: 10000 });
    const fiveTwenties = Array.from({ length: 5 }, (_, i) =>
      makeLump(i + 1, { bankTotalMinor: 2000 }),
    );

    const [group] = buildGroupedDuplicateSettlementCandidates(
      {
        orders: [order],
        bankLumps: fiveTwenties,
        distinctPurchasePairs: new Set(),
      },
      { maxSubsetSize: 4 },
    );

    expect(group).toBeDefined();
    expect(group!.item.subsetSearchOverflow).toBe(true);
    expect(group!.item.ambiguityReasons).toContain("subset_search_overflow");
    expect(group!.item.recommendedActions).toContain("retrieve_final_receipt");
    expect(group!.overflowLumps).toHaveLength(5);
  });

  it("excludes an unrelated cross-Vendor exact charge at day 30 with unknown purchaser and no corroboration", () => {
    const order = makeOrder({
      vendorId: "10000000-0000-4000-8000-000000000001",
      vendorShortcode: "VEN-AA22",
      vendorName: "Aurora Regional Air",
      date: "2026-08-01",
      effectivePurchaserId: null,
      orderTotalMinor: 15000,
    });
    const unrelatedDay30 = makeLump(1, {
      vendorId: "10000000-0000-4000-8000-000000000099",
      vendorShortcode: "VEN-ZZ99",
      vendorName: "Unrelated Hardware Co",
      merchantLabels: ["Unrelated Hardware Co"],
      date: "2026-08-31",
      effectivePurchaserId: null,
      bankTotalMinor: 15000,
    });

    expect(
      buildGroupedDuplicateSettlementCandidates({
        orders: [order],
        bankLumps: [unrelatedDay30],
        distinctPurchasePairs: new Set(),
      }),
    ).toEqual([]);

    // Adding card last-4 corroboration admits the cross-Vendor candidate as non-confirming.
    const [corroborated] = buildGroupedDuplicateSettlementCandidates({
      orders: [{ ...order, paymentCardLastFours: ["4242"] }],
      bankLumps: [{ ...unrelatedDay30, accountCardLastFours: ["4242"] }],
      distinctPurchasePairs: new Set(),
    });
    expect(corroborated).toBeDefined();
    expect(corroborated!.item.candidates[0]).toMatchObject({
      vendorRelation: "cross_vendor",
      requiresNonConfirmingMerchant: true,
    });
  });

  it("invalidates reviewDigest when primary updatedAt/vendorAccountId or allocation transaction updatedAt/amountMinor changes", () => {
    const orderAlloc = {
      id: "40000000-0000-4000-8000-000000000001",
      transactionId: "30000000-0000-4000-8000-000000000001",
      amountMinor: "2000",
      transactionAmountMinor: "2000",
      confirmsMerchant: true,
      transactionDate: "2026-08-10",
      postedDate: "2026-08-10",
      merchant: "Acme of Widgets",
      status: "posted",
      kind: "purchase",
      accountId: "50000000-0000-4000-8000-000000000001",
      updatedAt: "2026-08-10T12:00:00.000Z",
      transactionUpdatedAt: "2026-08-10T12:00:00.000Z",
    };
    const lumpAlloc = {
      id: "40000000-0000-4000-8000-000000000002",
      transactionId: "30000000-0000-4000-8000-000000000101",
      amountMinor: "4000",
      transactionAmountMinor: "4000",
      confirmsMerchant: true,
      transactionDate: "2026-08-11",
      postedDate: "2026-08-11",
      merchant: "Acme of Widgets",
      status: "posted",
      kind: "purchase",
      accountId: "50000000-0000-4000-8000-000000000001",
      updatedAt: "2026-08-11T12:00:00.000Z",
      transactionUpdatedAt: "2026-08-11T12:00:00.000Z",
    };
    const baseOrder = makeOrder({
      orderTotalMinor: 6000,
      settledMinor: 2000,
      vendorAccountId: "60000000-0000-4000-8000-000000000001",
      updatedAt: "2026-08-10T12:00:00.000Z",
      allocations: [orderAlloc],
    });
    const baseLump = makeLump(1, {
      bankTotalMinor: 4000,
      allocations: [lumpAlloc],
    });

    const digestFor = (
      order: DuplicateSettlementOrderInput,
      lump: DuplicateSettlementBankLumpInput,
    ) =>
      buildGroupedDuplicateSettlementCandidates({
        orders: [order],
        bankLumps: [lump],
        distinctPurchasePairs: new Set(),
      })[0]!.item.reviewDigest;

    const baseline = digestFor(baseOrder, baseLump);
    expect(
      digestFor(
        { ...baseOrder, updatedAt: "2026-08-10T13:00:00.000Z" },
        baseLump,
      ),
    ).not.toBe(baseline);
    expect(
      digestFor(
        {
          ...baseOrder,
          vendorAccountId: "60000000-0000-4000-8000-000000000002",
        },
        baseLump,
      ),
    ).not.toBe(baseline);
    expect(
      digestFor(
        {
          ...baseOrder,
          allocations: [
            { ...orderAlloc, transactionUpdatedAt: "2026-08-10T14:00:00.000Z" },
          ],
        },
        baseLump,
      ),
    ).not.toBe(baseline);
    expect(
      digestFor(
        {
          ...baseOrder,
          allocations: [{ ...orderAlloc, transactionAmountMinor: "2500" }],
        },
        baseLump,
      ),
    ).not.toBe(baseline);
    expect(
      digestFor(baseOrder, {
        ...baseLump,
        allocations: [
          { ...lumpAlloc, transactionUpdatedAt: "2026-08-11T15:00:00.000Z" },
        ],
      }),
    ).not.toBe(baseline);
    expect(
      digestFor(baseOrder, {
        ...baseLump,
        allocations: [{ ...lumpAlloc, transactionAmountMinor: "4500" }],
      }),
    ).not.toBe(baseline);
  });

  it("binary-searches the date window accurately on unsorted multi-year lumps with duplicate boundary dates", () => {
    const order = makeOrder({
      date: "2026-08-10",
      orderTotalMinor: 5000,
    });
    const config = { standardWindowDays: 2, delayedForwardWindowDays: 3 };
    // Window is [2026-08-08, 2026-08-13].
    const lumps = [
      makeLump(1, { date: "2027-01-15", bankTotalMinor: 5000 }), // after window
      makeLump(2, { date: "2026-08-13", bankTotalMinor: 5000 }), // latest boundary
      makeLump(3, { date: "2025-12-01", bankTotalMinor: 5000 }), // before window
      makeLump(4, { date: "2026-08-08", bankTotalMinor: 5000 }), // earliest boundary (dup)
      makeLump(5, { date: "2026-08-14", bankTotalMinor: 5000 }), // latest + 1 day
      makeLump(6, { date: "2026-08-08", bankTotalMinor: 5000 }), // earliest boundary (dup)
      makeLump(7, { date: "2026-08-07", bankTotalMinor: 5000 }), // earliest - 1 day
      makeLump(8, { date: "2026-08-13", bankTotalMinor: 5000 }), // latest boundary (dup)
    ];

    const [group] = buildGroupedDuplicateSettlementCandidates(
      {
        orders: [order],
        bankLumps: lumps,
        distinctPurchasePairs: new Set(),
      },
      config,
    );

    expect(
      group?.item.candidates.flatMap((c) => c.bankPurchaseIds).toSorted(),
    ).toEqual(["PUR-BB23", "PUR-BB25", "PUR-BB27", "PUR-BB29"]);
  });

  it("handles hasCompactNameOverlap edge cases for empty/short order keys and empty lump labels", () => {
    const emptyOrder = makeOrder({
      vendorId: "10000000-0000-4000-8000-000000000001",
      vendorName: "   ",
      vendorAliases: [],
      orderTotalMinor: 4000,
    });
    const shortOrder = makeOrder({
      vendorId: "10000000-0000-4000-8000-000000000001",
      vendorName: "A!",
      vendorAliases: [],
      orderTotalMinor: 4000,
    });
    const namedOrder = makeOrder({
      vendorId: "10000000-0000-4000-8000-000000000001",
      vendorName: "Acme of Widgets",
      vendorAliases: [],
      orderTotalMinor: 4000,
    });
    const aliasOnlyOrder = makeOrder({
      vendorId: "10000000-0000-4000-8000-000000000001",
      vendorName: "Zeta Corp",
      vendorAliases: ["Acme-Of-Widgets"],
      orderTotalMinor: 4000,
    });

    const blankVendorMatchingLabelLump = makeLump(1, {
      vendorId: "10000000-0000-4000-8000-000000000002",
      vendorShortcode: "VEN-CC22",
      vendorName: "   ",
      vendorAliases: [],
      merchantLabels: ["Acme Ofwidgets"],
      bankTotalMinor: 4000,
    });
    const shortMatchingLump = makeLump(2, {
      vendorId: "10000000-0000-4000-8000-000000000003",
      vendorShortcode: "VEN-DD33",
      vendorName: "A!",
      vendorAliases: [],
      merchantLabels: ["   ", "A!"],
      bankTotalMinor: 4000,
    });
    const blankLump = makeLump(3, {
      vendorId: "10000000-0000-4000-8000-000000000004",
      vendorShortcode: "VEN-EE44",
      vendorName: "---",
      vendorAliases: ["   "],
      merchantLabels: ["---"],
      bankTotalMinor: 4000,
    });

    // Empty order exact/compact keys never classify a distinct vendor as a compact collision.
    const [emptyGroup] = buildGroupedDuplicateSettlementCandidates({
      orders: [emptyOrder],
      bankLumps: [blankVendorMatchingLabelLump, blankLump],
      distinctPurchasePairs: new Set(),
    });
    expect(
      emptyGroup?.item.candidates.every(
        (c) => c.vendorRelation === "cross_vendor",
      ),
    ).toBe(true);

    // Non-empty order exact key whose compact key is below MIN_COMPACT_MERCHANT_KEY_LENGTH never collides.
    const [shortGroup] = buildGroupedDuplicateSettlementCandidates({
      orders: [shortOrder],
      bankLumps: [shortMatchingLump],
      distinctPurchasePairs: new Set(),
    });
    expect(shortGroup?.item.candidates[0]?.vendorRelation).toBe("cross_vendor");

    // Lump with empty vendorName still collides via a non-empty matching merchantLabel.
    const [namedGroup] = buildGroupedDuplicateSettlementCandidates({
      orders: [namedOrder],
      bankLumps: [blankVendorMatchingLabelLump, blankLump],
      distinctPurchasePairs: new Set(),
    });
    expect(namedGroup?.item.candidates).toEqual([
      expect.objectContaining({
        bankPurchaseIds: ["PUR-BB22"],
        vendorRelation: "compact_name_collision",
      }),
      expect.objectContaining({
        bankPurchaseIds: ["PUR-BB24"],
        vendorRelation: "cross_vendor",
      }),
    ]);

    // Order alias alone collides with a lump merchantLabel when the lump vendorName is blank.
    const [aliasGroup] = buildGroupedDuplicateSettlementCandidates({
      orders: [aliasOnlyOrder],
      bankLumps: [blankVendorMatchingLabelLump],
      distinctPurchasePairs: new Set(),
    });
    expect(aliasGroup?.item.candidates[0]?.vendorRelation).toBe(
      "compact_name_collision",
    );
  });

  it("produces identical output regardless of input bankLumps order, including subset overflow", () => {
    const order = makeOrder({
      vendorId: "10000000-0000-4000-8000-000000000001",
      vendorName: "Primary Retailer",
      date: "2026-08-10",
      orderTotalMinor: 10000,
    });
    const lumps = [
      makeLump(1, {
        date: "2026-08-11",
        bankTotalMinor: 4000,
      }),
      makeLump(2, {
        date: "2026-08-12",
        bankTotalMinor: 6000,
      }),
      makeLump(3, {
        date: "2026-08-10",
        bankTotalMinor: 5000,
      }),
      makeLump(4, {
        date: "2026-08-13",
        bankTotalMinor: 5000,
      }),
      makeLump(5, {
        date: "2026-08-09",
        bankTotalMinor: 2500,
      }),
      makeLump(6, {
        date: "2026-08-14",
        bankTotalMinor: 7500,
      }),
    ];
    const config = { maxSubsetStates: 5 };
    const run = (ordered: readonly DuplicateSettlementBankLumpInput[]) =>
      buildGroupedDuplicateSettlementCandidates(
        {
          orders: [order],
          bankLumps: ordered,
          distinctPurchasePairs: new Set(),
        },
        config,
      ).map((r) => ({
        orderUuid: r.orderUuid,
        item: r.item,
        lumpUuidsByShortcode: [...r.lumpUuidsByShortcode.entries()].toSorted(
          ([a], [b]) => a.localeCompare(b),
        ),
        overflowLumps: r.overflowLumps,
      }));

    const baseline = run(lumps);
    expect(baseline[0]?.item.subsetSearchOverflow).toBe(true);
    const reversed = run([...lumps].reverse());
    const rotated = run([
      lumps[4]!,
      lumps[2]!,
      lumps[0]!,
      lumps[5]!,
      lumps[1]!,
      lumps[3]!,
    ]);

    expect(reversed).toEqual(baseline);
    expect(rotated).toEqual(baseline);
  });

  it("requires a credible signal for empty orders and ranks corroborated charges first", () => {
    const emptyOrderBase = {
      id: "00000000-0000-4000-8000-000000000101",
      shortcode: "PUR-AA22",
      vendorId: "10000000-0000-4000-8000-000000000001",
      vendorShortcode: "VEN-AA22",
      vendorName: "Synthetic Store",
      vendorAliases: [],
      date: "2026-05-10",
      effectivePurchaserId: "20000000-0000-4000-8000-000000000001",
      orderTotalMinor: 0,
      settledMinor: 0,
      orderId: "SYNTH-9001",
    };
    const lumpA = makeLump(1, {
      id: "00000000-0000-4000-8000-000000000201",
      shortcode: "PUR-BB23",
      date: "2026-05-12",
      bankTotalMinor: 3140,
    });
    const lumpB = makeLump(2, {
      id: "00000000-0000-4000-8000-000000000202",
      shortcode: "PUR-BB24",
      date: "2026-05-19",
      bankTotalMinor: 1950,
    });

    // No mail total and no corroboration -> stay silent.
    const silent = buildGroupedDuplicateSettlementCandidates({
      orders: [
        {
          ...emptyOrderBase,
          empty: {
            mailedTotalMinor: null,
            mayTake: () => true,
            orderOn: () => null,
            isCorroborated: () => false,
            corroboratedPurchaseIds: [],
          },
        },
      ],
      bankLumps: [lumpA, lumpB],
      distinctPurchasePairs: new Set(),
    });
    expect(silent).toEqual([]);

    // Corroborated lumpA ($31.40) is offered even when mail total differs ($31.75); uncorroborated lumpB ($19.50) is excluded.
    const [withCorroboration] = buildGroupedDuplicateSettlementCandidates({
      orders: [
        {
          ...emptyOrderBase,
          empty: {
            mailedTotalMinor: 3175,
            mayTake: () => true,
            orderOn: () => null,
            isCorroborated: (lump) => lump.id === lumpA.id,
            corroboratedPurchaseIds: [lumpA.id],
          },
        },
      ],
      bankLumps: [lumpA, lumpB],
      distinctPurchasePairs: new Set(),
    });
    expect(withCorroboration?.item.candidates).toHaveLength(1);
    expect(withCorroboration?.item.candidates[0]).toMatchObject({
      candidateKey: "PUR-BB23",
      bankTotalMinor: 3140,
      signedDeltaMinor: 0,
      evidenceReasons: ["same_vendor", "order_corroborated"],
    });
  });
});
