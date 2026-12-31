import type { FinancialTransactionId } from "@cubby/schemas/identifiers";

import {
  findTwinTransactionConvergenceActions,
  identityPairKey,
  twinSnapshotKey,
  type TwinTransactionCandidate,
} from "~/domains/financial-transaction/server/policy/finance-duplicate-convergence";
import { fungibleMerchantKey } from "~/domains/financial-transaction/server/policy/fungible-dedup";
import { POSTING_WINDOW_DAYS } from "~/domains/financial-transaction/server/policy/settlement-window";
import { plainDateDaysBetween } from "~/lib/household-date";
import type { DuplicateCandidateBase } from "~/server/generic/duplicates/core";
import type { KnownDuplicateEvidenceItem } from "~/server/generic/duplicates/wording";

type FinancialTransactionDuplicateSignal =
  | { readonly kind: "auto_merge" }
  | { readonly kind: "twin_charge"; readonly disjointSnapshots: boolean }
  | { readonly kind: "overlapping_snapshot" }
  | { readonly kind: "posting_lag" }
  | { readonly kind: "same_day_cross_snapshot" };

export type FinancialTransactionDuplicateCandidate = Extract<
  DuplicateCandidateBase<FinancialTransactionId>,
  { kind: "pair" }
> & {
  readonly amountMinor: bigint;
  readonly daysApart: number;
  readonly markedDistinct: boolean;
  readonly shareCoveredPurchase: boolean;
  readonly sameSnapshotExplainsBoth: boolean;
  readonly signal: FinancialTransactionDuplicateSignal | null;
};

export type FinancialTransactionDuplicateEvidence = KnownDuplicateEvidenceItem<
  | "marked_distinct"
  | "bank_shared_covered_purchase"
  | "bank_same_statement_snapshot"
  | "bank_cross_snapshot_twin"
  | "bank_twin_charge"
  | "bank_twin_overlapping_snapshot"
  | "bank_posting_lag_twin"
  | "bank_same_day_cross_snapshot_amount"
>;

const sharesCoveredPurchase = (
  left: TwinTransactionCandidate,
  right: TwinTransactionCandidate,
): boolean =>
  left.allocations.some((a) =>
    right.allocations.some(
      (b) =>
        b.purchaseId === a.purchaseId &&
        a.purchaseStatedTotalMinor !== null &&
        a.purchaseAllocationSum <= a.purchaseStatedTotalMinor,
    ),
  );

/**
 * Build candidate pairs for one `(accountId, amountMinor)` group by delegating
 * twin matching to `findTwinTransactionConvergenceActions`, then adding weaker
 * cross-snapshot posting-lag and same-day amount pairs without resurrecting
 * same-snapshot equal charges.
 */
export function buildFinancialTransactionDuplicateCandidates(input: {
  readonly group: readonly (TwinTransactionCandidate & {
    readonly id: FinancialTransactionId;
  })[];
  readonly anchorIds: ReadonlySet<FinancialTransactionId>;
  readonly enforceOrdered: boolean;
  readonly distinctPairs: ReadonlySet<string>;
}): FinancialTransactionDuplicateCandidate[] {
  const { group, anchorIds, enforceOrdered, distinctPairs } = input;
  if (group.length < 2) return [];

  const convergenceByPairKey = new Map<
    string,
    "auto_merge" | "open_question"
  >();
  const matchedByConvergence = new Set<string>();
  for (const action of findTwinTransactionConvergenceActions({
    candidates: group,
    distinctPairs,
  })) {
    const [a, b] =
      action.kind === "auto_merge"
        ? [action.keeperId, action.loserId]
        : [action.keeper.id, action.loser.id];
    convergenceByPairKey.set(
      identityPairKey("financialTransaction", a, b),
      action.kind,
    );
    matchedByConvergence.add(a);
    matchedByConvergence.add(b);
  }

  const snapsById = new Map<string, ReadonlySet<string>>();
  const merchantById = new Map<string, string>();
  const sameDaySnapCount = new Map<string, number>();
  for (const tx of group) {
    const snaps = new Set(tx.sourceRecords.map(twinSnapshotKey));
    snapsById.set(tx.id, snaps);
    merchantById.set(
      tx.id,
      fungibleMerchantKey(tx.merchant, tx.rawDescription),
    );
    for (const s of snaps) {
      const k = `${tx.date}\0${s}`;
      sameDaySnapCount.set(k, (sameDaySnapCount.get(k) ?? 0) + 1);
    }
  }

  const uniqueOnDay = (date: string, snaps: ReadonlySet<string>) =>
    [...snaps].every((s) => (sameDaySnapCount.get(`${date}\0${s}`) ?? 0) === 1);

  const candidates: FinancialTransactionDuplicateCandidate[] = [];
  for (let i = 0; i < group.length; i += 1) {
    for (let j = i + 1; j < group.length; j += 1) {
      const [left, right] =
        group[i]!.id < group[j]!.id
          ? [group[i]!, group[j]!]
          : [group[j]!, group[i]!];
      if (
        enforceOrdered
          ? !anchorIds.has(left.id)
          : !anchorIds.has(left.id) && !anchorIds.has(right.id)
      ) {
        continue;
      }

      const daysApart = Math.abs(plainDateDaysBetween(left.date, right.date));
      if (daysApart > POSTING_WINDOW_DAYS) continue;

      const pairKey = identityPairKey(
        "financialTransaction",
        left.id,
        right.id,
      );
      const markedDistinct = distinctPairs.has(pairKey);
      const conv = convergenceByPairKey.get(pairKey) ?? null;
      const leftSnaps = snapsById.get(left.id)!;
      const rightSnaps = snapsById.get(right.id)!;
      const overlap = [...leftSnaps].some((s) => rightSnaps.has(s));
      const disjoint = leftSnaps.size > 0 && rightSnaps.size > 0 && !overlap;
      const sameMerchant =
        merchantById.get(left.id)! !== "" &&
        merchantById.get(left.id) === merchantById.get(right.id);
      const free =
        !matchedByConvergence.has(left.id) &&
        !matchedByConvergence.has(right.id);

      let signal: FinancialTransactionDuplicateSignal | null = null;
      if (conv === "auto_merge") {
        signal = { kind: "auto_merge" };
      } else if (conv === "open_question") {
        signal = overlap
          ? { kind: "overlapping_snapshot" }
          : { kind: "twin_charge", disjointSnapshots: disjoint };
      } else if (free && sameMerchant && !overlap && daysApart >= 2) {
        signal = { kind: "posting_lag" };
      } else if (
        free &&
        !sameMerchant &&
        daysApart === 0 &&
        disjoint &&
        uniqueOnDay(left.date, leftSnaps) &&
        uniqueOnDay(right.date, rightSnaps)
      ) {
        signal = { kind: "same_day_cross_snapshot" };
      }

      if (!markedDistinct && !signal) continue;

      candidates.push({
        kind: "pair",
        leftId: left.id,
        rightId: right.id,
        amountMinor: left.amountMinor,
        daysApart,
        markedDistinct,
        shareCoveredPurchase: sharesCoveredPurchase(left, right),
        sameSnapshotExplainsBoth: conv === null && overlap,
        signal,
      });
    }
  }
  return candidates;
}

/** Pure evidence evaluator for a bank transaction duplicate pair. */
export function evaluateFinancialTransactionDuplicateEvidence(
  candidate: FinancialTransactionDuplicateCandidate,
): readonly FinancialTransactionDuplicateEvidence[] {
  const { amountMinor, daysApart, signal } = candidate;
  const items: FinancialTransactionDuplicateEvidence[] = [];

  if (candidate.markedDistinct) {
    items.push({
      code: "marked_distinct",
      weight: "veto",
      facts: { entity: "financialTransaction" },
    });
  }
  if (candidate.shareCoveredPurchase) {
    items.push({
      code: "bank_shared_covered_purchase",
      weight: "veto",
      facts: { count: 1 },
    });
  }
  if (candidate.sameSnapshotExplainsBoth) {
    items.push({
      code: "bank_same_statement_snapshot",
      weight: "veto",
      facts: { snapshotCount: 1 },
    });
  }

  switch (signal?.kind) {
    case "auto_merge":
      items.push({
        code: "bank_cross_snapshot_twin",
        weight: "proof",
        facts: { amountMinor, daysApart },
      });
      break;
    case "twin_charge":
      items.push({
        code: "bank_twin_charge",
        weight: "strong",
        facts: {
          amountMinor,
          daysApart,
          disjointSnapshots: signal.disjointSnapshots,
        },
      });
      break;
    case "overlapping_snapshot":
      items.push({
        code: "bank_twin_overlapping_snapshot",
        weight: "weak",
        facts: { amountMinor, daysApart },
      });
      break;
    case "posting_lag":
      items.push({
        code: "bank_posting_lag_twin",
        weight: "weak",
        facts: { amountMinor, daysApart },
      });
      break;
    case "same_day_cross_snapshot":
      items.push({
        code: "bank_same_day_cross_snapshot_amount",
        weight: "weak",
        facts: { amountMinor },
      });
      break;
    default:
      break;
  }

  return items;
}
