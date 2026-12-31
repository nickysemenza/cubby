import { describe, expect, it } from "vite-plus/test";

import { identityPairKey } from "~/domains/financial-transaction/server/policy/finance-duplicate-convergence";
import type { PurchaseDuplicateEvidence } from "~/domains/purchase/server/policy/duplicates";
import type { VendorDuplicateEvidence } from "~/domains/vendor/server/policy/duplicates";
import type { Database } from "~/server/db/database";
import {
  applySingleMatchRule,
  canonicalCandidateKey,
  canonicalPairKey,
  defineDuplicateDetector,
  dropSubsumedGroupMemberPairs,
  evidenceDigest,
  rankEvidence,
  type DuplicateCandidateBase,
  type DuplicateCause,
  type DuplicateEvidenceItem,
} from "~/server/generic/duplicates/core";
import {
  formatDuplicateEvidence,
  type KnownDuplicateEvidenceItem,
} from "~/server/generic/duplicates/wording";

type MockCandidate = DuplicateCandidateBase<string> & {
  readonly evidence: readonly DuplicateEvidenceItem[];
  readonly upstream?: DuplicateCause | null;
};

describe("duplicate detector core", () => {
  it("builds canonical unordered pair keys matching identityPairKey and multi-donor group keys", () => {
    expect(canonicalPairKey("purchase", "b", "a")).toBe(
      identityPairKey("purchase", "a", "b"),
    );
    expect(
      canonicalCandidateKey("purchase", {
        kind: "pair",
        leftId: "z",
        rightId: "a",
      }),
    ).toBe("purchase:a|purchase:z");
    expect(
      canonicalCandidateKey("purchase", {
        kind: "group",
        targetId: "c",
        donorIds: ["z", "a"],
      }),
    ).toBe("purchase:a|purchase:c|purchase:z");
    expect(
      canonicalCandidateKey("purchase", {
        kind: "group",
        targetId: "a",
        donorIds: ["c", "z"],
      }),
    ).toBe("purchase:a|purchase:c|purchase:z");
  });

  it("computes deterministic, order-independent evidence digests including bigint facts", () => {
    const a: DuplicateEvidenceItem = {
      code: "same_store_near_total",
      weight: "strong",
      facts: {
        orderTotalMinor: 8_001n,
        chargeTotalMinor: 8_000n,
        differenceMinor: 1n,
        daysApart: 1,
      },
    };
    const b: DuplicateEvidenceItem = {
      code: "shared_tracking_number",
      weight: "weak",
      facts: { trackingNumber: "1Z999", bothNumbered: false },
    };
    expect(evidenceDigest([a, b])).toBe(evidenceDigest([b, a]));
    expect(evidenceDigest([a, b])).toMatch(/^[a-f0-9]{64}$/u);
    expect(
      evidenceDigest([
        {
          ...a,
          facts: { ...a.facts, differenceMinor: 2n },
        },
        b,
      ]),
    ).not.toBe(evidenceDigest([a, b]));
  });

  it("ranks evidence weights, lowers one level per against, and lets veto always win", () => {
    const item = (
      weight: DuplicateEvidenceItem["weight"],
      code: string = weight,
    ): DuplicateEvidenceItem => ({ code, weight, facts: {} });

    expect(rankEvidence([])).toBe("none");
    expect(rankEvidence([item("against")])).toBe("none");
    expect(rankEvidence([item("weak")])).toBe("possible");
    expect(rankEvidence([item("weak", "w1"), item("weak", "w2")])).toBe(
      "possible",
    );
    expect(rankEvidence([item("strong")])).toBe("likely");
    expect(rankEvidence([item("strong"), item("weak")])).toBe("likely");
    expect(rankEvidence([item("proof")])).toBe("proof");

    // `against` lowers one level each, clamped at `none`.
    expect(rankEvidence([item("proof"), item("against")])).toBe("likely");
    expect(rankEvidence([item("strong"), item("against")])).toBe("possible");
    expect(rankEvidence([item("weak"), item("against")])).toBe("none");
    expect(
      rankEvidence([
        item("proof"),
        item("against", "a1"),
        item("against", "a2"),
      ]),
    ).toBe("possible");

    // `veto` always wins over every positive weight.
    expect(rankEvidence([item("proof"), item("veto")])).toBe("none");
    expect(rankEvidence([item("strong"), item("veto")])).toBe("none");
    expect(rankEvidence([item("weak"), item("veto")])).toBe("none");
  });

  it("requires a single possible match for both records to stay at proof", () => {
    const make = (
      left: string,
      right: string,
      rank: "proof" | "likely" | "possible" | "none",
    ) => ({
      key: canonicalPairKey("purchase", left, right),
      memberIds: [left, right].sort(),
      rank,
    });

    // Unique proof stays proof even when another pair touching left is `none` (vetoed).
    const clean = applySingleMatchRule([
      make("a", "b", "proof"),
      make("a", "c", "none"),
    ]);
    expect(clean[0]?.rank).toBe("proof");

    // Left record also has a possible match -> proof demotes to likely.
    const leftContested = applySingleMatchRule([
      make("a", "b", "proof"),
      make("a", "c", "possible"),
    ]);
    expect(leftContested[0]?.rank).toBe("likely");
    expect(leftContested[1]?.rank).toBe("possible");

    // Right record also has a likely match -> proof demotes to likely.
    const rightContested = applySingleMatchRule([
      make("a", "b", "proof"),
      make("b", "d", "likely"),
    ]);
    expect(rightContested[0]?.rank).toBe("likely");

    // Two proof matches sharing one record -> both demote to likely.
    const dualProof = applySingleMatchRule([
      make("a", "b", "proof"),
      make("a", "c", "proof"),
    ]);
    expect(dualProof.map((row) => row.rank)).toEqual(["likely", "likely"]);
  });

  it("verifies proof single-match across page boundaries in detect() without emitting out-of-page pairs", async () => {
    const pairAB: MockCandidate = {
      kind: "pair",
      leftId: "a",
      rightId: "b",
      evidence: [{ code: "id_match", weight: "proof", facts: {} }],
      upstream: {
        entity: "vendor",
        pairKey: "vendor:v1|vendor:v2",
        memberIds: ["v1", "v2"],
      },
    };
    const pairBC: MockCandidate = {
      kind: "pair",
      leftId: "b",
      rightId: "c",
      evidence: [{ code: "amount_match", weight: "weak", facts: {} }],
    };

    const detector = defineDuplicateDetector<"purchase", MockCandidate>({
      entity: "purchase",
      candidates: async (_db, scope) => {
        if (scope.kind === "sweep") {
          return { candidates: [pairAB], nextCursor: { afterId: "a" } };
        }
        // Peer lookup for `a` and `b` reveals `b` also has a weak match with `c`.
        return { candidates: [pairAB, pairBC], nextCursor: null };
      },
      evidence: (candidate) => candidate.evidence,
      cause: (candidate) => candidate.upstream ?? null,
    });

    const res = await detector.detect({} as Database, { kind: "sweep" });
    expect(res.results).toHaveLength(1);
    expect(res.results[0]).toMatchObject({
      entity: "purchase",
      key: "purchase:a|purchase:b",
      rank: "likely",
      cause: {
        entity: "vendor",
        pairKey: "vendor:v1|vendor:v2",
        memberIds: ["v1", "v2"],
      },
    });
    expect(res.nextCursor).toEqual({ afterId: "a" });
  });

  it("drops lower-ranked member pairs subsumed by a likely/proof group in pure helper, evaluate(), ids detect(), and cross-page sweep detect()", async () => {
    const groupABC: MockCandidate = {
      kind: "group",
      targetId: "a",
      donorIds: ["b", "c"],
      evidence: [{ code: "split_sum", weight: "strong", facts: {} }],
    };
    const weakPairAB: MockCandidate = {
      kind: "pair",
      leftId: "a",
      rightId: "b",
      evidence: [{ code: "undercharge", weight: "weak", facts: {} }],
    };
    const weakPairAC: MockCandidate = {
      kind: "pair",
      leftId: "a",
      rightId: "c",
      evidence: [{ code: "undercharge", weight: "weak", facts: {} }],
    };
    const strongPairAB: MockCandidate = {
      kind: "pair",
      leftId: "a",
      rightId: "b",
      evidence: [{ code: "exact_total", weight: "strong", facts: {} }],
    };
    const unrelatedPairAD: MockCandidate = {
      kind: "pair",
      leftId: "a",
      rightId: "d",
      evidence: [{ code: "undercharge", weight: "weak", facts: {} }],
    };

    // Pure helper: likely group drops possible member pairs, keeps >= likely member pairs and unrelated pairs.
    const pureFiltered = dropSubsumedGroupMemberPairs([
      { candidate: groupABC, memberIds: ["a", "b", "c"], rank: "likely" },
      { candidate: weakPairAC, memberIds: ["a", "c"], rank: "possible" },
      { candidate: strongPairAB, memberIds: ["a", "b"], rank: "likely" },
      {
        candidate: unrelatedPairAD,
        memberIds: ["a", "d"],
        rank: "possible",
      },
    ]);
    expect(pureFiltered.map((row) => row.candidate)).toEqual([
      groupABC,
      strongPairAB,
      unrelatedPairAD,
    ]);

    // A `possible` group never drops member pairs.
    const possibleGroup = dropSubsumedGroupMemberPairs([
      { candidate: groupABC, memberIds: ["a", "b", "c"], rank: "possible" },
      { candidate: weakPairAB, memberIds: ["a", "b"], rank: "possible" },
    ]);
    expect(possibleGroup).toHaveLength(2);

    // `evaluate()` drops subsumed member pairs automatically.
    const detector = defineDuplicateDetector<"purchase", MockCandidate>({
      entity: "purchase",
      supportsGroups: true,
      candidates: async (_db, scope) => {
        if (scope.kind === "sweep") {
          // Simulate a sweep page anchored on `b` that sees `pair(a, b)` but not `group(a, [b, c])`.
          return {
            candidates: [weakPairAB, unrelatedPairAD],
            nextCursor: { afterId: "b" },
          };
        }
        // `ids` lookup returns both the group and any touching pairs.
        return {
          candidates: [weakPairAB, weakPairAC, groupABC, unrelatedPairAD],
          nextCursor: null,
        };
      },
      evidence: (candidate) => candidate.evidence,
    });

    const evalResults = detector.evaluate([
      weakPairAB,
      weakPairAC,
      groupABC,
      unrelatedPairAD,
    ]);
    expect(evalResults.map((row) => row.key)).toEqual([
      canonicalCandidateKey("purchase", groupABC),
      canonicalPairKey("purchase", "a", "d"),
    ]);

    // `detect()` with `ids` scope drops member pairs subsumed by the group.
    const idsResults = await detector.detect({} as Database, {
      kind: "ids",
      ids: ["b"],
    });
    expect(idsResults.results.map((row) => row.key)).toEqual([
      canonicalCandidateKey("purchase", groupABC),
      canonicalPairKey("purchase", "a", "d"),
    ]);

    // `detect()` with `sweep` scope drops a member pair even when the covering group lives on another page.
    const sweepResults = await detector.detect({} as Database, {
      kind: "sweep",
    });
    expect(sweepResults.results.map((row) => row.key)).toEqual([
      canonicalPairKey("purchase", "a", "d"),
    ]);
    expect(sweepResults.nextCursor).toEqual({ afterId: "b" });
  });

  it("formats every declared Purchase and Store evidence code from the single wording catalog", () => {
    const purchaseSamples: PurchaseDuplicateEvidence[] = [
      {
        code: "marked_distinct",
        weight: "veto",
        facts: { entity: "purchase" },
      },
      {
        code: "different_purchaser",
        weight: "veto",
        facts: { leftPurchaserId: "p1", rightPurchaserId: "p2" },
      },
      {
        code: "cancelled_purchase",
        weight: "veto",
        facts: { cancelledShortcodes: ["PUR-1"] },
      },
      {
        code: "replacement_order",
        weight: "veto",
        facts: { shortcodes: ["PUR-2"] },
      },
      {
        code: "same_order_number_same_store",
        weight: "proof",
        facts: { orderNumber: "ORD-100" },
      },
      {
        code: "same_order_number_cross_store_equal_total",
        weight: "strong",
        facts: { orderNumber: "ORD-100", amountMinor: 3_500n },
      },
      {
        code: "own_order_number_in_other_linked_mail",
        weight: "proof",
        facts: { orderNumber: "A-100" },
      },
      {
        code: "shared_order_number_both_numbered",
        weight: "weak",
        facts: { orderNumber: "A-100", sameStore: false, bothItemized: false },
      },
      {
        code: "shared_linked_mail_order_number",
        weight: "weak",
        facts: { orderNumber: "M-50" },
      },
      {
        code: "shared_tracking_number",
        weight: "weak",
        facts: { trackingNumber: "1Z999AA", bothNumbered: true },
      },
      {
        code: "different_own_order_numbers_same_store",
        weight: "against",
        facts: { leftOrderNumber: "ORD-1", rightOrderNumber: "ORD-2" },
      },
      {
        code: "same_store_exact_total_bank_match",
        weight: "strong",
        facts: { amountMinor: 3_500n, daysApart: 2 },
      },
      {
        code: "cross_store_exact_total_close_date",
        weight: "strong",
        facts: { amountMinor: 3_500n, daysApart: 1 },
      },
      {
        code: "cross_store_exact_total_near_date",
        weight: "weak",
        facts: { amountMinor: 3_500n, daysApart: 4 },
      },
      {
        code: "cross_store_foreign_near_total",
        weight: "weak",
        facts: {
          orderTotalMinor: 10_000n,
          chargeTotalMinor: 10_080n,
          differenceMinor: 80n,
          daysApart: 1,
        },
      },
      {
        code: "same_store_near_total",
        weight: "strong",
        facts: {
          orderTotalMinor: 8_001n,
          chargeTotalMinor: 8_000n,
          differenceMinor: 1n,
          daysApart: 1,
        },
      },
      {
        code: "same_store_stored_value_gap",
        weight: "strong",
        facts: {
          orderTotalMinor: 10_000n,
          chargeTotalMinor: 7_500n,
          storedValueMinor: 2_500n,
          daysApart: 0,
        },
      },
      {
        code: "same_store_smaller_charge_unexplained",
        weight: "weak",
        facts: {
          orderTotalMinor: 10_000n,
          chargeTotalMinor: 6_000n,
          differenceMinor: 4_000n,
          dayOffset: 2,
        },
      },
      {
        code: "same_store_split_charges",
        weight: "strong",
        facts: {
          orderTotalMinor: 10_000n,
          donorTotalsMinor: [4_000n, 6_000n],
          differenceMinor: 0n,
          dayOffsets: [1, 5],
        },
      },
      {
        code: "same_item_same_total_same_day",
        weight: "strong",
        facts: {
          amountMinor: 3_500n,
          date: "2026-03-01",
          itemTitle: "Ceramic Mug",
          productId: null,
        },
      },
      {
        code: "empty_order_near_full_order",
        weight: "weak",
        facts: { orderNumber: "SHP-1", daysApart: 1 },
      },
    ];

    const vendorSamples: VendorDuplicateEvidence[] = [
      { code: "marked_distinct", weight: "veto", facts: { entity: "vendor" } },
      {
        code: "two_system_stores",
        weight: "veto",
        facts: { leftSystemKey: "a", rightSystemKey: "b" },
      },
      {
        code: "store_same_normalized_name",
        weight: "strong",
        facts: {
          normalizedName: "northstar supply",
          leftLabel: "Northstar Supply, Inc.",
          rightLabel: "northstar supply",
        },
      },
      {
        code: "store_name_contains",
        weight: "weak",
        facts: {
          leftLabel: "Example Store",
          rightLabel: "EXAMPLE STORE ONLINE",
        },
      },
      {
        code: "store_small_spelling_difference",
        weight: "weak",
        facts: {
          leftLabel: "Harbor Goods",
          rightLabel: "HarborGoods",
          editDistance: 0,
        },
      },
      {
        code: "store_shared_email_sender",
        weight: "strong",
        facts: { senders: ["orders@example.com"] },
      },
      {
        code: "store_shared_site_domain",
        weight: "strong",
        facts: { domains: ["example.com"] },
      },
      {
        code: "store_likely_purchase_pair",
        weight: "weak",
        facts: { count: 1 },
      },
      {
        code: "store_likely_purchase_pairs",
        weight: "strong",
        facts: { count: 2 },
      },
    ];

    for (const sample of [
      ...purchaseSamples,
      ...vendorSamples,
    ] as KnownDuplicateEvidenceItem[]) {
      const text = formatDuplicateEvidence(sample);
      expect(text.length).toBeGreaterThan(5);
    }
    const nearTotalSample = purchaseSamples.find(
      (sample) => sample.code === "same_store_near_total",
    )!;
    const splitSample = purchaseSamples.find(
      (sample) => sample.code === "same_store_split_charges",
    )!;
    expect(formatDuplicateEvidence(nearTotalSample)).toContain("$0.01");
    expect(formatDuplicateEvidence(splitSample)).toContain("$40 + $60");
  });
});
