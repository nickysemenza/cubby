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
});
