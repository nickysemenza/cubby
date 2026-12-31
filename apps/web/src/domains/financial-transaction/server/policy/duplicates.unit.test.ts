import type { FinancialTransactionId } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import {
  identityPairKey,
  type TwinSourceRecord,
  type TwinTransactionCandidate,
} from "~/domains/financial-transaction/server/policy/finance-duplicate-convergence";
import {
  applySingleMatchRule,
  canonicalPairKey,
  rankEvidence,
} from "~/server/generic/duplicates/core";
import { formatDuplicateEvidence } from "~/server/generic/duplicates/wording";

import {
  buildFinancialTransactionDuplicateCandidates,
  evaluateFinancialTransactionDuplicateEvidence,
} from "./duplicates";

const txId = (suffix: string) =>
  `00000000-0000-4000-8000-${suffix.padStart(12, "0")}` as FinancialTransactionId;

const csv = (importId: string, source = "apple-card"): TwinSourceRecord => ({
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
  suffix: string,
  overrides: Partial<Omit<TwinTransactionCandidate, "id">> = {},
): TwinTransactionCandidate & { readonly id: FinancialTransactionId } => ({
  id: txId(suffix),
  shortcode: `FT-${suffix}`,
  accountId: "account-1",
  amountMinor: 1_250n,
  date: "2026-05-01",
  merchant: "Synthetic Harbor Cafe",
  rawDescription: null,
  status: "posted",
  proofTier: "proven",
  createdAt: new Date("2026-05-02T00:00:00Z"),
  allocations: [],
  sourceRecords: [],
  ...overrides,
});

function evaluateGroup(
  group: readonly (TwinTransactionCandidate & {
    readonly id: FinancialTransactionId;
  })[],
  distinctPairs: ReadonlySet<string> = new Set(),
) {
  const candidates = buildFinancialTransactionDuplicateCandidates({
    group,
    anchorIds: new Set(group.map((tx) => tx.id)),
    enforceOrdered: true,
    distinctPairs,
  });
  const raw = candidates.map((candidate) => {
    const evidence = evaluateFinancialTransactionDuplicateEvidence(candidate);
    return {
      key: canonicalPairKey(
        "financialTransaction",
        candidate.leftId,
        candidate.rightId,
      ),
      memberIds: [candidate.leftId, candidate.rightId] as const,
      candidate,
      evidence,
      rank: rankEvidence(evidence),
    };
  });
  return applySingleMatchRule(raw);
}

describe("financialTransaction duplicate policy", () => {
  it("ranks a 1:1 cross-snapshot unallocated twin as proof", () => {
    const a = charge("1", { sourceRecords: [live("p1")] });
    const b = charge("2", {
      date: "2026-05-02",
      merchant: null,
      rawDescription: "APLPAY SYNTHETIC HARBOR CAFE 0042 SEATTLE WA",
      sourceRecords: [csv("i1")],
    });

    const [result] = evaluateGroup([a, b]);
    expect(result?.rank).toBe("proof");
    expect(result?.evidence.map((e) => e.code)).toEqual([
      "bank_cross_snapshot_twin",
    ]);
    expect(formatDuplicateEvidence(result!.evidence[0]!)).toBe(
      "Same account, merchant, and amount ($12.50) from two bank sources, 1 day apart",
    );
  });

  it("ranks an allocated cross-snapshot twin or unowned copy as likely", () => {
    const alloc = {
      purchaseId: "purchase-1",
      purchaseStatedTotalMinor: null,
      purchaseAllocationSum: 1_250n,
    };
    const a = charge("1", {
      sourceRecords: [live("p1")],
      allocations: [alloc],
    });
    const b = charge("2", {
      sourceRecords: [csv("i1")],
      allocations: [{ ...alloc, purchaseId: "purchase-2" }],
    });
    const [crossAllocated] = evaluateGroup([a, b]);
    expect(crossAllocated?.rank).toBe("likely");
    expect(crossAllocated?.evidence.map((e) => e.code)).toEqual([
      "bank_twin_charge",
    ]);

    const manualA = charge("3", { sourceRecords: [] });
    const manualB = charge("4", { sourceRecords: [] });
    const [manualPair] = evaluateGroup([manualA, manualB]);
    expect(manualPair?.rank).toBe("likely");
    expect(formatDuplicateEvidence(manualPair!.evidence[0]!)).toBe(
      "Same account, merchant, and amount ($12.50), on the same day",
    );
  });

  it("never ranks two genuine same-day equal charges from one snapshot as likely or possible", () => {
    const liveA = charge("1", { sourceRecords: [live("p1")] });
    const liveB = charge("2", { sourceRecords: [live("p2")] });
    expect(evaluateGroup([liveA, liveB])).toEqual([]);

    const csvA = charge("3", { sourceRecords: [csv("i1")] });
    const csvB = charge("4", { sourceRecords: [csv("i1")] });
    expect(evaluateGroup([csvA, csvB])).toEqual([]);

    // Two equal charges 2 days apart from the same live source are also separate.
    const repeatA = charge("5", {
      date: "2026-05-01",
      sourceRecords: [live("p3")],
    });
    const repeatB = charge("6", {
      date: "2026-05-03",
      sourceRecords: [live("p4")],
    });
    expect(evaluateGroup([repeatA, repeatB])).toEqual([]);
  });

  it("keeps covered installments of one Purchase and marked-distinct pairs at rank none", () => {
    const covered = {
      purchaseId: "purchase-1",
      purchaseStatedTotalMinor: 2_500n,
      purchaseAllocationSum: 2_500n,
    };
    const instA = charge("1", {
      sourceRecords: [live("p1")],
      allocations: [covered],
    });
    const instB = charge("2", {
      sourceRecords: [csv("i1")],
      allocations: [covered],
    });
    expect(evaluateGroup([instA, instB])).toEqual([]);

    const pairA = charge("3", { sourceRecords: [live("p1")] });
    const pairB = charge("4", { sourceRecords: [csv("i1")] });
    const distinctPairs = new Set([
      identityPairKey("financialTransaction", pairA.id, pairB.id),
    ]);
    const [vetoed] = evaluateGroup([pairA, pairB], distinctPairs);
    expect(vetoed?.rank).toBe("none");
    expect(vetoed?.evidence.map((e) => e.code)).toEqual(["marked_distinct"]);
  });

  it("ranks weaker cross-snapshot posting-lag and different-description same-day pairs as possible only", () => {
    const lagA = charge("1", {
      date: "2026-05-01",
      sourceRecords: [live("p1")],
    });
    const lagB = charge("2", {
      date: "2026-05-03",
      sourceRecords: [csv("i1")],
    });
    const [lagResult] = evaluateGroup([lagA, lagB]);
    expect(lagResult?.rank).toBe("possible");
    expect(lagResult?.evidence.map((e) => e.code)).toEqual([
      "bank_posting_lag_twin",
    ]);
    expect(formatDuplicateEvidence(lagResult!.evidence[0]!)).toBe(
      "Same account, merchant, and amount ($12.50), 2 days apart",
    );

    const diffDescA = charge("3", {
      merchant: "Synthetic Harbor Cafe",
      sourceRecords: [live("p1")],
    });
    const diffDescB = charge("4", {
      merchant: "Synthetic Corner Roasters",
      sourceRecords: [csv("i1")],
    });
    const [diffResult] = evaluateGroup([diffDescA, diffDescB]);
    expect(diffResult?.rank).toBe("possible");
    expect(diffResult?.evidence.map((e) => e.code)).toEqual([
      "bank_same_day_cross_snapshot_amount",
    ]);
    expect(formatDuplicateEvidence(diffResult!.evidence[0]!)).toBe(
      "Same account and amount ($12.50) on the same day from two bank sources, with different descriptions",
    );
  });

  it("downgrades overlapping-snapshot open_question clusters to possible", () => {
    const a = charge("1", { sourceRecords: [csv("i1")] });
    const b = charge("2", { sourceRecords: [csv("i2")] });
    const c = charge("3", { sourceRecords: [csv("i1"), csv("i2")] });
    const results = evaluateGroup([a, b, c]);
    expect(results).toHaveLength(1);
    expect(results[0]?.rank).toBe("possible");
    expect(results[0]?.evidence.map((e) => e.code)).toEqual([
      "bank_twin_overlapping_snapshot",
    ]);
  });
});
