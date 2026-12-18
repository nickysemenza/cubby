import { describe, expect, it } from "vite-plus/test";

import { buildGroupedDuplicateSettlementCandidates } from "~/server/generic/problems/repo/unsettled-order-duplicates";

import { buildGroupedDuplicateReviewActions } from "./reconcile-purchase-order";

describe("buildGroupedDuplicateReviewActions", () => {
  it("offers per-group Keep distinct alongside Keep all distinct when 1 enumerated candidate coexists with overflow lumps", () => {
    const order = {
      id: "00000000-0000-4000-8000-000000000010",
      shortcode: "PUR-AA22",
      vendorId: "10000000-0000-4000-8000-000000000010",
      vendorShortcode: "VEN-AA22",
      vendorName: "Synthetic Hardware Co",
      vendorAliases: [],
      date: "2026-08-10",
      effectivePurchaserId: "20000000-0000-4000-8000-000000000010",
      orderTotalMinor: 10_000,
      settledMinor: 0,
    };
    const exactLump = {
      id: "00000000-0000-4000-8000-000000000101",
      shortcode: "PUR-BB22",
      vendorId: order.vendorId,
      vendorShortcode: order.vendorShortcode,
      vendorName: order.vendorName,
      vendorAliases: [],
      merchantLabels: [order.vendorName],
      date: "2026-08-11",
      effectivePurchaserId: order.effectivePurchaserId,
      bankTotalMinor: 10_000,
      transactionIds: ["30000000-0000-4000-8000-000000000101"],
    };
    const overflowLegs = Array.from({ length: 5 }, (_, index) => ({
      id: `00000000-0000-4000-8000-00000000020${index + 1}`,
      shortcode: `PUR-CC2${index + 2}`,
      vendorId: order.vendorId,
      vendorShortcode: order.vendorShortcode,
      vendorName: order.vendorName,
      vendorAliases: [],
      merchantLabels: [order.vendorName],
      date: "2026-08-12",
      effectivePurchaserId: order.effectivePurchaserId,
      bankTotalMinor: 2_000,
      transactionIds: [`30000000-0000-4000-8000-00000000020${index + 1}`],
    }));

    const [group] = buildGroupedDuplicateSettlementCandidates(
      {
        orders: [order],
        bankLumps: [exactLump, ...overflowLegs],
        distinctPurchasePairs: new Set(),
      },
      { maxSubsetSize: 4, maxCandidatesPerOrder: 1 },
    );

    expect(group).toBeDefined();
    expect(group!.item.candidates).toHaveLength(1);
    expect(group!.overflowLumps.length).toBeGreaterThan(0);

    const { actions } = buildGroupedDuplicateReviewActions(group!);
    const distinctActions = actions.filter(
      (action) => action.kind === "keep_distinct",
    );

    expect(distinctActions).toEqual([
      expect.objectContaining({
        label: "Keep PUR-BB22 distinct",
        payload: expect.objectContaining({
          candidateIds: [exactLump.id],
          candidateKey: group!.item.candidates[0]!.candidateKey,
        }),
      }),
      expect.objectContaining({
        label: "Keep all distinct",
        payload: expect.objectContaining({
          candidateIds: expect.arrayContaining([
            exactLump.id,
            ...overflowLegs.map((leg) => leg.id),
          ]),
        }),
      }),
    ]);
  });

  it("omits per-group Keep distinct when only 1 candidate and no overflow lumps exist", () => {
    const order = {
      id: "00000000-0000-4000-8000-000000000020",
      shortcode: "PUR-AA23",
      vendorId: "10000000-0000-4000-8000-000000000020",
      vendorShortcode: "VEN-AA23",
      vendorName: "Synthetic Hardware Co",
      vendorAliases: [],
      date: "2026-08-10",
      effectivePurchaserId: "20000000-0000-4000-8000-000000000020",
      orderTotalMinor: 5_000,
      settledMinor: 0,
    };
    const singleLump = {
      id: "00000000-0000-4000-8000-000000000301",
      shortcode: "PUR-DD22",
      vendorId: order.vendorId,
      vendorShortcode: order.vendorShortcode,
      vendorName: order.vendorName,
      vendorAliases: [],
      merchantLabels: [order.vendorName],
      date: "2026-08-11",
      effectivePurchaserId: order.effectivePurchaserId,
      bankTotalMinor: 5_000,
      transactionIds: ["30000000-0000-4000-8000-000000000301"],
    };

    const [group] = buildGroupedDuplicateSettlementCandidates({
      orders: [order],
      bankLumps: [singleLump],
      distinctPurchasePairs: new Set(),
    });
    expect(group).toBeDefined();
    expect(group!.overflowLumps).toHaveLength(0);

    const { actions } = buildGroupedDuplicateReviewActions(group!);
    const distinctActions = actions.filter(
      (action) => action.kind === "keep_distinct",
    );
    expect(distinctActions).toEqual([
      expect.objectContaining({
        label: "Keep distinct",
        payload: expect.objectContaining({
          candidateIds: [singleLump.id],
        }),
      }),
    ]);
  });
});
