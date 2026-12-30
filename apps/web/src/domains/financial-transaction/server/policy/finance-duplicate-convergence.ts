import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import { arePurchasersCompatible } from "~/domains/purchase-money/server/policy/order-match";
import { plainDateDaysBetween, shiftPlainDate } from "~/lib/household-date";

import {
  fungibleMerchantKey,
  sourceAuthorityTier,
  type ProofTier,
} from "./fungible-dedup";

/** Money at or above `$500` raises a duplicate card to an `alert`. */
const ALERT_MINOR = 50_000n;
/** Twin charges sit at most this many days apart. */
const TWIN_WINDOW_DAYS = 1;
/** A duplicate Purchase sits at most this many days from its settled twin. */
export const PURCHASE_WINDOW_DAYS = 2;
/** Purchases under `$50` are never surfaced as NeedsYou review questions. */
export const DUPLICATE_PURCHASE_FLOOR_MINOR = 5_000n;

type DuplicateUrgency = "alert" | "missing_fact";

const urgencyFor = (amountMinor: bigint): DuplicateUrgency =>
  (amountMinor < 0n ? -amountMinor : amountMinor) >= ALERT_MINOR
    ? "alert"
    : "missing_fact";

const byId = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;

/**
 * The canonical key of an identity pair: both `entity:id` subjects sorted
 * and joined, the order `answer-needs-you` stores a `Decision(channel =
 * "identity")` in (`subject` the lesser, `slot` the other), so a member's
 * `keep_distinct` answer and this key match 1:1.
 */
export function identityPairKey(
  entity: string,
  idA: string,
  idB: string,
): string {
  return identitySubjectPairKey(`${entity}:${idA}`, `${entity}:${idB}`);
}

/** The pair key of a stored identity decision's `subject` and `slot`. */
export function identitySubjectPairKey(subject: string, other: string) {
  return [subject, other].sort(byId).join("|");
}

// --- Twin FinancialTransactions -------------------------------------------

/** One live statement row a transaction books. */
export type TwinSourceRecord = {
  source: string;
  physicalImportId: string | null;
  providerTransactionId: string | null;
  importBatchId: string | null;
};

/** One live allocation a transaction holds, with its Purchase's totals. */
type TwinAllocation = {
  purchaseId: string;
  purchaseStatedTotalMinor: bigint | null;
  /** Sum of every live allocation to the Purchase, across transactions. */
  purchaseAllocationSum: bigint;
};

/** A live purchase-kind charge that may have a twin. */
export type TwinTransactionCandidate = {
  id: string;
  shortcode: string;
  accountId: string;
  amountMinor: bigint;
  /** `COALESCE(postedDate, transactionDate)`. */
  date: string;
  merchant: string | null;
  rawDescription: string | null;
  status: string;
  proofTier: ProofTier;
  createdAt: Date;
  allocations: readonly TwinAllocation[];
  sourceRecords: readonly TwinSourceRecord[];
};

export type TwinConvergenceAction =
  | { kind: "auto_merge"; keeperId: string; loserId: string }
  | {
      kind: "open_question";
      keeper: TwinTransactionCandidate;
      loser: TwinTransactionCandidate;
      urgency: DuplicateUrgency;
    };

/**
 * The one statement listing a row came from. Rows of one physical import are
 * one snapshot; a live sync's provider ids all belong to one rolling snapshot
 * of that source, so two provider ids of one source on one day are two real
 * charges; otherwise the import batch, else the bare source.
 */
export function twinSnapshotKey(record: TwinSourceRecord): string {
  if (record.physicalImportId) return `import:${record.physicalImportId}`;
  if (record.providerTransactionId) return `live:${record.source}`;
  if (record.importBatchId) return `batch:${record.importBatchId}`;
  return `source:${record.source}`;
}

const snapshotsOf = (candidate: TwinTransactionCandidate) =>
  new Set(candidate.sourceRecords.map(twinSnapshotKey));

const authorityOf = (candidate: TwinTransactionCandidate) =>
  Math.max(
    0,
    ...candidate.sourceRecords.map((record) =>
      sourceAuthorityTier({
        source: record.source,
        isLiveSync:
          record.providerTransactionId !== null &&
          record.physicalImportId === null,
      }),
    ),
  );

/** Best keeper first: most allocations, pinned, posted, authority, oldest. */
function compareKeeper(
  left: TwinTransactionCandidate,
  right: TwinTransactionCandidate,
): number {
  const pinned = (candidate: TwinTransactionCandidate) =>
    candidate.proofTier === "member_pinned" ? 1 : 0;
  const posted = (candidate: TwinTransactionCandidate) =>
    candidate.status === "posted" ? 1 : 0;
  return (
    right.allocations.length - left.allocations.length ||
    pinned(right) - pinned(left) ||
    posted(right) - posted(left) ||
    authorityOf(right) - authorityOf(left) ||
    left.createdAt.getTime() - right.createdAt.getTime() ||
    byId(left.id, right.id)
  );
}

/**
 * Two charges allocated to one Purchase whose stated total still covers
 * every allocation are its installments or tickets, never twins.
 */
function shareCoveredPurchase(
  left: TwinTransactionCandidate,
  right: TwinTransactionCandidate,
): boolean {
  return left.allocations.some((allocation) =>
    right.allocations.some(
      (other) =>
        other.purchaseId === allocation.purchaseId &&
        allocation.purchaseStatedTotalMinor !== null &&
        allocation.purchaseAllocationSum <= allocation.purchaseStatedTotalMinor,
    ),
  );
}

const disjoint = (left: ReadonlySet<string>, right: ReadonlySet<string>) =>
  [...left].every((key) => !right.has(key));

/** Charges of one account, amount and merchant, each within a day of the first. */
function twinClusters(
  candidates: readonly TwinTransactionCandidate[],
): TwinTransactionCandidate[][] {
  const groups = new Map<string, TwinTransactionCandidate[]>();
  for (const candidate of candidates) {
    if (candidate.amountMinor <= 0n) continue;
    const merchantKey = fungibleMerchantKey(
      candidate.merchant,
      candidate.rawDescription,
    );
    if (!merchantKey) continue;
    const key = `${candidate.accountId}:${candidate.amountMinor}:${merchantKey}`;
    groups.set(key, [...(groups.get(key) ?? []), candidate]);
  }
  const clusters: TwinTransactionCandidate[][] = [];
  for (const group of groups.values()) {
    const sorted = [...group].sort(
      (left, right) =>
        (left.date < right.date ? -1 : left.date > right.date ? 1 : 0) ||
        byId(left.id, right.id),
    );
    let current: TwinTransactionCandidate[] = [];
    for (const candidate of sorted) {
      const start = current[0];
      if (
        start &&
        plainDateDaysBetween(start.date, candidate.date) > TWIN_WINDOW_DAYS
      ) {
        clusters.push(current);
        current = [];
      }
      current.push(candidate);
    }
    if (current.length > 0) clusters.push(current);
  }
  return clusters.filter((cluster) => cluster.length > 1);
}

/**
 * Twin charges one listing cannot explain. Every snapshot lists each real
 * charge once, so a cluster no larger than its largest snapshot's count holds
 * only real charges (two taps, two tickets). The excess beyond that count are
 * copies: each pairs with the closest-dated keeper from another snapshot. A
 * copy holding no allocation and no member pin, from a snapshot disjoint from
 * its keeper's, merges automatically; any other pair asks the member.
 */
export function findTwinTransactionConvergenceActions(input: {
  candidates: readonly TwinTransactionCandidate[];
  distinctPairs: ReadonlySet<string>;
}): TwinConvergenceAction[] {
  const actions: TwinConvergenceAction[] = [];
  for (const cluster of twinClusters(input.candidates)) {
    const holders = new Map<string, Set<string>>();
    for (const candidate of cluster) {
      for (const key of snapshotsOf(candidate)) {
        holders.set(key, (holders.get(key) ?? new Set()).add(candidate.id));
      }
    }
    const maxSingleSnapshotCount = Math.max(
      0,
      ...[...holders.values()].map((ids) => ids.size),
    );
    if (cluster.length <= maxSingleSnapshotCount) continue;

    const ranked = [...cluster].sort(compareKeeper);
    const keeperCount = Math.max(1, maxSingleSnapshotCount);
    const keepers = ranked.slice(0, keeperCount);
    const mergeGroups = new Map(
      keepers.map((keeper) => [
        keeper.id,
        { snapshots: snapshotsOf(keeper), members: [keeper] },
      ]),
    );
    for (const loser of ranked.slice(keeperCount)) {
      const loserSnapshots = snapshotsOf(loser);
      const byDistance = [...keepers].sort(
        (left, right) =>
          Math.abs(plainDateDaysBetween(left.date, loser.date)) -
            Math.abs(plainDateDaysBetween(right.date, loser.date)) ||
          compareKeeper(left, right),
      );
      const compatible = byDistance.filter((candidate) => {
        const group = mergeGroups.get(candidate.id)!;
        return (
          (group.members.length === 1 ||
            disjoint(group.snapshots, loserSnapshots)) &&
          group.members.every(
            (member) =>
              !input.distinctPairs.has(
                identityPairKey("financialTransaction", member.id, loser.id),
              ) && !shareCoveredPurchase(member, loser),
          )
        );
      });
      const keeper =
        compatible.find((candidate) =>
          disjoint(mergeGroups.get(candidate.id)!.snapshots, loserSnapshots),
        ) ?? compatible[0];
      if (!keeper) continue;
      const group = mergeGroups.get(keeper.id)!;
      const keeperSnapshots = group.snapshots;
      const autoMerge =
        loser.allocations.length === 0 &&
        loser.proofTier !== "member_pinned" &&
        keeperSnapshots.size > 0 &&
        loserSnapshots.size > 0 &&
        disjoint(keeperSnapshots, loserSnapshots);
      if (autoMerge) {
        group.members.push(loser);
        for (const snapshot of loserSnapshots) group.snapshots.add(snapshot);
      }
      actions.push(
        autoMerge
          ? { kind: "auto_merge", keeperId: keeper.id, loserId: loser.id }
          : {
              kind: "open_question",
              keeper,
              loser,
              urgency: urgencyFor(loser.amountMinor),
            },
      );
    }
  }
  return actions;
}

// --- Duplicate Purchases ---------------------------------------------------

/** A live Purchase at or above the comparison floor. */
export type PurchaseDuplicateCandidate = {
  id: string;
  shortcode: string;
  statedTotalMinor: bigint;
  date: string | null;
  orderId: string | null;
  vendorId: string | null;
  vendorName: string | null;
  purchaserOverrideId: string | null;
  allocationCount: number;
  /** True when the Purchase is a single un-edited, un-projected `allocation` bank lump. */
  isReplaceableBankLump: boolean;
  /** True when the Purchase has at least one `item_line` Expense. */
  hasItemizedLines: boolean;
  /** Sum of priced live `vendor`-role Expenses on the Purchase (minor units). */
  itemizedVendorSumMinor: bigint;
  /** Its mail printed nothing left to pay, so an equal amount proves nothing. */
  nothingDue: boolean;
  /** Proven paid numbered Purchase twin when this candidate is a Shop copy. */
  shopTwinId: string | null;
};

export type PurchaseDuplicateQuestion = {
  kind: "open_question";
  unallocated: PurchaseDuplicateCandidate;
  settled: PurchaseDuplicateCandidate;
  urgency: DuplicateUrgency;
};

export type PurchaseConvergenceAction =
  | {
      kind: "auto_merge";
      unallocated: PurchaseDuplicateCandidate;
      settled: PurchaseDuplicateCandidate;
      reason: "same_order_id" | "unique_bank_lump" | "shop_order";
      urgency: DuplicateUrgency;
    }
  | PurchaseDuplicateQuestion;

const GENERIC_VENDOR_WORDS =
  /\b(?:inc|llc|co|corp|corporation|home improvement|market|america)\b/gu;

/** A vendor name folded for comparison: lowercase words, no legal suffixes. */
function normalizeVendorName(name: string | null): string {
  return (name ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(GENERIC_VENDOR_WORDS, " ")
    .trim()
    .replace(/\s+/gu, " ");
}

/** Equal folded names, or a name of 4+ characters whole-word inside the other. */
export function vendorNamesMatch(
  left: string | null,
  right: string | null,
): boolean {
  const a = normalizeVendorName(left);
  const b = normalizeVendorName(right);
  if (!a || !b) return false;
  if (a === b) return true;
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  return shorter.length >= 4 && ` ${longer} `.includes(` ${shorter} `);
}

/** How strongly two Purchases name one order: 3 order id, 2 vendor, 1 name. */
function purchaseMatchStrength(
  left: PurchaseDuplicateCandidate,
  right: PurchaseDuplicateCandidate,
): number {
  const leftOrder = normalizeOrderKey(left.orderId ?? "");
  const rightOrder = normalizeOrderKey(right.orderId ?? "");
  if (leftOrder && rightOrder) return leftOrder === rightOrder ? 3 : 0;
  if (left.vendorId !== null && left.vendorId === right.vendorId) return 2;
  return vendorNamesMatch(left.vendorName, right.vendorName) ? 1 : 0;
}

/**
 * An unallocated Purchase that repeats a settled one: the same stated total
 * within two days, from the same order, vendor, or a strongly matching vendor
 * name. Two different order ids are two orders. Each unallocated Purchase
 * pairs with its strongest, closest settled match.
 *
 * A strictly 1:1 unique same-vendor pair auto-merges when identity is
 * provable — either both carry the same normalized order id, or the settled
 * side is an id-less un-edited bank lump and the unallocated side is an
 * itemized order. Every other pair asks the member.
 */
export function findDuplicatePurchaseCandidates(input: {
  purchases: readonly PurchaseDuplicateCandidate[];
  distinctPairs: ReadonlySet<string>;
}): PurchaseConvergenceAction[] {
  const eligible = input.purchases.filter(
    (candidate) => candidate.date !== null && candidate.statedTotalMinor > 0n,
  );
  const settled = eligible.filter((candidate) => candidate.allocationCount > 0);
  const candidatesByUnallocated: {
    unallocated: PurchaseDuplicateCandidate;
    matches: {
      candidate: PurchaseDuplicateCandidate;
      strength: number;
      distance: number;
    }[];
  }[] = [];
  const settledMatchCount = new Map<string, number>();

  for (const unallocated of eligible) {
    if (unallocated.allocationCount > 0) continue;
    const matches = settled
      .filter(
        (candidate) =>
          candidate.id !== unallocated.id &&
          candidate.statedTotalMinor === unallocated.statedTotalMinor &&
          arePurchasersCompatible(
            candidate.purchaserOverrideId,
            unallocated.purchaserOverrideId,
          ) &&
          !input.distinctPairs.has(
            identityPairKey("purchase", candidate.id, unallocated.id),
          ),
      )
      .map((candidate) => ({
        candidate,
        distance: Math.abs(
          plainDateDaysBetween(candidate.date!, unallocated.date!),
        ),
      }))
      .filter(({ distance }) => distance <= PURCHASE_WINDOW_DAYS)
      .map((match) => ({
        ...match,
        strength: purchaseMatchStrength(match.candidate, unallocated),
      }))
      .filter(({ strength }) => strength > 0)
      .sort(
        (left, right) =>
          right.strength - left.strength ||
          left.distance - right.distance ||
          byId(left.candidate.id, right.candidate.id),
      );
    if (matches.length === 0) continue;
    for (const match of matches) {
      settledMatchCount.set(
        match.candidate.id,
        (settledMatchCount.get(match.candidate.id) ?? 0) + 1,
      );
    }
    candidatesByUnallocated.push({ unallocated, matches });
  }

  const actions: PurchaseConvergenceAction[] = [];
  for (const { unallocated, matches } of candidatesByUnallocated) {
    const urgency = urgencyFor(unallocated.statedTotalMinor);
    // Choose a proven Shop twin before closest-match sorting so a closer rival
    // cannot hide it.
    const shopTwinMatch =
      unallocated.shopTwinId !== null
        ? matches.find((match) => match.candidate.id === unallocated.shopTwinId)
        : undefined;
    if (shopTwinMatch) {
      actions.push({
        kind: "auto_merge",
        unallocated,
        settled: shopTwinMatch.candidate,
        reason: "shop_order",
        urgency,
      });
      continue;
    }

    const best = matches[0]!;
    const sameVendor =
      best.candidate.vendorId !== null &&
      best.candidate.vendorId === unallocated.vendorId;
    const uniquePair =
      matches.length === 1 && settledMatchCount.get(best.candidate.id) === 1;

    if (sameVendor && uniquePair) {
      if (best.strength === 3) {
        actions.push({
          kind: "auto_merge",
          unallocated,
          settled: best.candidate,
          reason: "same_order_id",
          urgency,
        });
        continue;
      }
      if (
        best.candidate.isReplaceableBankLump &&
        // An id that normalizes to nothing is unreadable, not absent.
        best.candidate.orderId === null &&
        unallocated.hasItemizedLines &&
        unallocated.itemizedVendorSumMinor === best.candidate.statedTotalMinor
      ) {
        // The order's settlement review asks about this charge.
        if (unallocated.nothingDue) continue;
        actions.push({
          kind: "auto_merge",
          unallocated,
          settled: best.candidate,
          reason: "unique_bank_lump",
          urgency,
        });
        continue;
      }
    }

    // Provable pairs auto-merge at any positive amount; only member-review
    // questions stay gated by the $50 floor so small ambiguous charges never
    // flood NeedsYou.
    if (unallocated.statedTotalMinor < DUPLICATE_PURCHASE_FLOOR_MINOR) continue;

    actions.push({
      kind: "open_question",
      unallocated,
      settled: best.candidate,
      urgency,
    });
  }
  return actions;
}

// --- Refund Auto-Linking ---------------------------------------------------

/** Days around a posted refund in which a paid Purchase may have a charge. */
export const REFUND_MATCH_WINDOW = {
  daysBefore: 90,
  daysAfter: 3,
} as const;

/** Merchant/raw-description evidence carried by one posted charge leg. */
type RefundChargeDescriptor = {
  merchant: string | null;
  rawDescription: string | null;
};

/** Candidate paid Purchase across all accounts for automatic refund linking. */
export type RefundPurchaseCandidate = {
  purchaseId: string;
  purchaseShortcode: string;
  /** Distinct posted/transaction dates of eligible positive charge legs on this Purchase. */
  chargeDates: readonly string[];
  /** Remaining un-refunded posted charge capacity on this Purchase (minor units). */
  remainingChargeMinor: bigint;
  vendorName: string | null;
  /** Merchant/raw-description pairs from the Purchase's posted charge legs. */
  chargeDescriptors: readonly RefundChargeDescriptor[];
};

function refundMatchesPurchaseMerchant(
  refund: { merchant: string | null; rawDescription: string | null },
  candidate: Pick<RefundPurchaseCandidate, "vendorName" | "chargeDescriptors">,
): boolean {
  if (vendorNamesMatch(refund.merchant, candidate.vendorName)) return true;
  if (vendorNamesMatch(refund.rawDescription, candidate.vendorName))
    return true;
  const refundKey = fungibleMerchantKey(refund.merchant, refund.rawDescription);
  for (const descriptor of candidate.chargeDescriptors) {
    const chargeKey = fungibleMerchantKey(
      descriptor.merchant,
      descriptor.rawDescription,
    );
    if (refundKey && chargeKey && refundKey === chargeKey) return true;
    if (vendorNamesMatch(refund.merchant, descriptor.merchant)) return true;
  }
  return false;
}

/**
 * Matches one unallocated posted `refund` to a paid Purchase across all
 * accounts with at least one eligible posted charge leg within
 * `REFUND_MATCH_WINDOW`, matching merchant/vendor, and remaining un-refunded
 * posted charge capacity covering the refund.
 *
 * Locked attribution-ambiguity rule: returns a match ONLY when exactly one
 * candidate Purchase fits. An exact amount alone cannot pick one order while
 * another plausible partial return remains — both stay held as unallocated
 * until independent evidence or member review resolves the match.
 */
export function matchRefundToPurchase(
  refund: {
    /** Negative minor units (inflow). */
    amountMinor: bigint;
    date: string;
    merchant: string | null;
    rawDescription: string | null;
  },
  candidates: readonly RefundPurchaseCandidate[],
): { purchaseId: string; purchaseShortcode: string } | null {
  if (refund.amountMinor >= 0n) return null;
  const absAmount = -refund.amountMinor;
  if (absAmount < 100n) return null;

  const chargeWindow =
    refund.date.length === 10
      ? {
          from: shiftPlainDate(refund.date, -REFUND_MATCH_WINDOW.daysBefore),
          to: shiftPlainDate(refund.date, REFUND_MATCH_WINDOW.daysAfter),
        }
      : null;
  const hasOrderedBounds =
    chargeWindow !== null && chargeWindow.from <= chargeWindow.to;
  const isEligibleChargeDate = (chargeDate: string) => {
    // Canonical four-digit dates compare in calendar order. Retain the day
    // calculation for dates outside that range and Date.UTC's years 0–99.
    if (
      hasOrderedBounds &&
      chargeDate.length === 10 &&
      chargeDate >= "0100-01-01"
    ) {
      return chargeDate >= chargeWindow.from && chargeDate <= chargeWindow.to;
    }
    const daysAfterCharge = plainDateDaysBetween(chargeDate, refund.date);
    return (
      daysAfterCharge >= -REFUND_MATCH_WINDOW.daysAfter &&
      daysAfterCharge <= REFUND_MATCH_WINDOW.daysBefore
    );
  };

  let match: RefundPurchaseCandidate | undefined;
  for (const candidate of candidates) {
    if (candidate.remainingChargeMinor < absAmount) continue;
    if (!candidate.chargeDates.some(isEligibleChargeDate)) continue;
    if (!refundMatchesPurchaseMerchant(refund, candidate)) continue;
    if (match) return null;
    match = candidate;
  }

  if (!match) return null;
  return {
    purchaseId: match.purchaseId,
    purchaseShortcode: match.purchaseShortcode,
  };
}
