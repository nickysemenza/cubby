import { createHash } from "node:crypto";

import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import { expenseLineBasisSchema } from "@cubby/schemas/expense-line-kind";
import { decisionChannel, decisionKind } from "@cubby/schemas/field-provenance";
import {
  financialTransactionStatus,
  ORDER_BANK_MATCH_WINDOW_DAYS,
  purchaseSettlementKinds,
} from "@cubby/schemas/financial-transaction";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  problemDetectors,
  type ProblemItem,
} from "@cubby/schemas/problems-raw-read";
import { purchaseLifecycleDisposition } from "@cubby/schemas/purchase-fields";
import {
  compactStatementMerchantKey,
  MIN_COMPACT_MERCHANT_KEY_LENGTH,
  statementMerchantKey,
} from "@cubby/schemas/statement-answers";
import { sql } from "drizzle-orm";

import { plainDateDaysBetween, shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";

const STANDARD_DUPLICATE_WINDOW_DAYS = ORDER_BANK_MATCH_WINDOW_DAYS;
const DELAYED_FORWARD_WINDOW_DAYS = 30;
const DEFAULT_MAX_SUBSET_SIZE = 4;
const DEFAULT_MAX_SUBSET_POOL_SIZE = 12;
const DEFAULT_MAX_SUBSET_STATES = 256;
const DEFAULT_MAX_CANDIDATES_PER_ORDER = 8;

export type DuplicateSettlementOrderInput = {
  id: string;
  shortcode: string;
  vendorId: string;
  vendorShortcode: string;
  vendorName: string;
  vendorAliases: readonly string[];
  date: string;
  effectivePurchaserId: string | null;
  orderTotalMinor: number;
  settledMinor: number;
};

export type DuplicateSettlementBankLumpInput = {
  id: string;
  shortcode: string;
  vendorId: string;
  vendorShortcode: string;
  vendorName: string;
  vendorAliases: readonly string[];
  merchantLabels: readonly string[];
  date: string;
  effectivePurchaserId: string | null;
  bankTotalMinor: number;
  transactionIds: readonly string[];
};

export type GroupedDuplicateSettlementConfig = {
  standardWindowDays?: number;
  delayedForwardWindowDays?: number;
  maxSubsetSize?: number;
  maxSubsetPoolSize?: number;
  maxSubsetStates?: number;
  maxCandidatesPerOrder?: number;
};

export type GroupedDuplicateSettlementResult = {
  orderUuid: string;
  item: ProblemItem<"unsettledOrdersWithBankDuplicates">;
  lumpUuidsByShortcode: Map<string, string>;
};

type VendorRelation = "same_vendor" | "compact_name_collision" | "cross_vendor";
type EvidenceReason =
  ProblemItem<"unsettledOrdersWithBankDuplicates">["candidates"][number]["evidenceReasons"][number];
type AmbiguityReason =
  ProblemItem<"unsettledOrdersWithBankDuplicates">["ambiguityReasons"][number];
type ReviewActionKind =
  ProblemItem<"unsettledOrdersWithBankDuplicates">["recommendedActions"][number];
type Candidate =
  ProblemItem<"unsettledOrdersWithBankDuplicates">["candidates"][number];

const VENDOR_RELATION_RANK: Record<VendorRelation, number> = {
  same_vendor: 0,
  compact_name_collision: 1,
  cross_vendor: 2,
};

export const purchasePairKey = (leftId: string, rightId: string): string =>
  leftId < rightId
    ? `purchase:${leftId}|purchase:${rightId}`
    : `purchase:${rightId}|purchase:${leftId}`;

export const vendorPairKey = (leftId: string, rightId: string): string =>
  leftId < rightId
    ? `vendor:${leftId}|vendor:${rightId}`
    : `vendor:${rightId}|vendor:${leftId}`;

export const txPurchasePairKey = (
  transactionId: string,
  purchaseId: string,
): string => {
  const left = `financialTransaction:${transactionId}`;
  const right = `purchase:${purchaseId}`;
  return left < right ? `${left}|${right}` : `${right}|${left}`;
};

function sameVendorToleranceMinor(remainingCapacityMinor: number): number {
  return Math.max(200, Math.round(Math.abs(remainingCapacityMinor) * 0.15));
}

function crossVendorToleranceMinor(
  remainingCapacityMinor: number,
  isDelayed: boolean,
): number {
  if (isDelayed) return 0;
  return Math.min(
    200,
    Math.max(1, Math.round(Math.abs(remainingCapacityMinor) * 0.05)),
  );
}

function toleranceFor(
  remainingCapacityMinor: number,
  vendorRelation: VendorRelation,
  isDelayed: boolean,
): number {
  return vendorRelation === "cross_vendor"
    ? crossVendorToleranceMinor(remainingCapacityMinor, isDelayed)
    : sameVendorToleranceMinor(remainingCapacityMinor);
}

function hasCompactNameOverlap(
  order: Pick<DuplicateSettlementOrderInput, "vendorName" | "vendorAliases">,
  lump: Pick<
    DuplicateSettlementBankLumpInput,
    "vendorName" | "vendorAliases" | "merchantLabels"
  >,
): boolean {
  const orderCompactKeys = new Set(
    [order.vendorName, ...order.vendorAliases]
      .map(compactStatementMerchantKey)
      .filter((key) => key.length >= MIN_COMPACT_MERCHANT_KEY_LENGTH),
  );
  if (orderCompactKeys.size === 0) return false;
  const orderExactKeys = new Set(
    [order.vendorName, ...order.vendorAliases]
      .map(statementMerchantKey)
      .filter(Boolean),
  );
  const lumpLabels = [
    lump.vendorName,
    ...lump.vendorAliases,
    ...lump.merchantLabels,
  ];
  return lumpLabels.some((label) => {
    const compact = compactStatementMerchantKey(label);
    if (compact.length < MIN_COMPACT_MERCHANT_KEY_LENGTH) return false;
    if (!orderCompactKeys.has(compact)) return false;
    // Both exact-normalized alias collisions across distinct Vendors and
    // spacing/punctuation compact collisions are spelling collisions.
    return Boolean(statementMerchantKey(label)) || orderExactKeys.size > 0;
  });
}

function classifyVendorRelation(
  order: DuplicateSettlementOrderInput,
  lump: DuplicateSettlementBankLumpInput,
  distinctVendorPairs: ReadonlySet<string>,
): VendorRelation {
  if (order.vendorId === lump.vendorId) return "same_vendor";
  if (
    !distinctVendorPairs.has(vendorPairKey(order.vendorId, lump.vendorId)) &&
    hasCompactNameOverlap(order, lump)
  ) {
    return "compact_name_collision";
  }
  return "cross_vendor";
}

function formatSignedDollars(minor: number): string {
  const sign = minor > 0 ? "+" : minor < 0 ? "-" : "";
  return `${sign}$${(Math.abs(minor) / 100).toFixed(2)}`;
}

function formatDollars(minor: number): string {
  return `$${(minor / 100).toFixed(2)}`;
}

function digestDuplicateSettlementReview(payload: {
  orderPurchaseId: string;
  orderTotalMinor: number;
  settledMinor: number;
  remainingCapacityMinor: number;
  subsetSearchOverflow: boolean;
  candidates: readonly Pick<
    Candidate,
    | "candidateKey"
    | "bankPurchaseIds"
    | "bankTotalMinor"
    | "signedDeltaMinor"
    | "vendorRelation"
    | "evidenceReasons"
  >[];
}): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

type EligibleLump = DuplicateSettlementBankLumpInput & {
  dayOffsetFromOrder: number;
  vendorRelation: VendorRelation;
  isDelayed: boolean;
};

function buildCandidate(
  order: DuplicateSettlementOrderInput,
  remainingCapacityMinor: number,
  lumps: readonly EligibleLump[],
): Candidate {
  const orderedLumps = lumps.toSorted(
    (a, b) =>
      a.shortcode.localeCompare(b.shortcode) || a.id.localeCompare(b.id),
  );
  const bankPurchaseIds = orderedLumps.map((lump) =>
    parseShortcodeFor("purchase", lump.shortcode),
  );
  const bankTotalMinor = orderedLumps.reduce(
    (sum, lump) => sum + lump.bankTotalMinor,
    0,
  );
  const signedDeltaMinor = bankTotalMinor - remainingCapacityMinor;
  const vendorRelation: VendorRelation = orderedLumps.every(
    (lump) => lump.vendorRelation === "same_vendor",
  )
    ? "same_vendor"
    : orderedLumps.every(
          (lump) =>
            lump.vendorRelation === "same_vendor" ||
            lump.vendorRelation === "compact_name_collision",
        )
      ? "compact_name_collision"
      : "cross_vendor";
  const isMultiLump = orderedLumps.length > 1;
  const isDelayed = orderedLumps.some((lump) => lump.isDelayed);
  const isPartiallySettled = order.settledMinor > 0;

  const evidenceReasons: EvidenceReason[] = [vendorRelation];
  if (signedDeltaMinor === 0) evidenceReasons.push("exact_amount");
  else evidenceReasons.push("amount_delta");
  if (isMultiLump) evidenceReasons.push("multi_lump_subset");
  if (isPartiallySettled) evidenceReasons.push("partially_settled_order");
  if (isDelayed) evidenceReasons.push("delayed_settlement");

  return {
    candidateKey: bankPurchaseIds.join("+"),
    bankPurchaseIds,
    lumps: orderedLumps.map((lump) => ({
      purchaseId: parseShortcodeFor("purchase", lump.shortcode),
      vendorId: parseShortcodeFor("vendor", lump.vendorShortcode),
      vendorName: lump.vendorName,
      date: lump.date,
      amountMinor: lump.bankTotalMinor,
      dayOffsetFromOrder: lump.dayOffsetFromOrder,
    })),
    bankTotalMinor,
    signedDeltaMinor,
    vendorRelation,
    isMultiLump,
    isDelayed,
    evidenceReasons,
    requiresNonConfirmingMerchant: vendorRelation !== "same_vendor",
  };
}

function compareCandidates(left: Candidate, right: Candidate): number {
  const leftMaxOffset = Math.max(
    ...left.lumps.map((lump) => Math.abs(lump.dayOffsetFromOrder)),
  );
  const rightMaxOffset = Math.max(
    ...right.lumps.map((lump) => Math.abs(lump.dayOffsetFromOrder)),
  );
  return (
    Math.abs(left.signedDeltaMinor) - Math.abs(right.signedDeltaMinor) ||
    left.bankPurchaseIds.length - right.bankPurchaseIds.length ||
    VENDOR_RELATION_RANK[left.vendorRelation] -
      VENDOR_RELATION_RANK[right.vendorRelation] ||
    leftMaxOffset - rightMaxOffset ||
    left.candidateKey.localeCompare(right.candidateKey)
  );
}

type ResolvedDuplicateConfig = {
  standardWindowDays: number;
  delayedForwardWindowDays: number;
  maxSubsetSize: number;
  maxSubsetPoolSize: number;
  maxSubsetStates: number;
  maxCandidatesPerOrder: number;
};

function collectEligibleLumpsForOrder(
  order: DuplicateSettlementOrderInput,
  bankLumps: readonly DuplicateSettlementBankLumpInput[],
  distinctPurchasePairs: ReadonlySet<string>,
  distinctTxPurchasePairs: ReadonlySet<string>,
  distinctVendorPairs: ReadonlySet<string>,
  config: ResolvedDuplicateConfig,
): EligibleLump[] {
  const eligible: EligibleLump[] = [];
  for (const lump of bankLumps) {
    if (lump.id === order.id || lump.bankTotalMinor <= 0) continue;
    if (
      order.effectivePurchaserId !== null &&
      lump.effectivePurchaserId !== null &&
      order.effectivePurchaserId !== lump.effectivePurchaserId
    ) {
      continue;
    }
    if (distinctPurchasePairs.has(purchasePairKey(order.id, lump.id))) {
      continue;
    }
    if (
      lump.transactionIds.length > 0 &&
      lump.transactionIds.every((txId) =>
        distinctTxPurchasePairs.has(txPurchasePairKey(txId, order.id)),
      )
    ) {
      continue;
    }
    const dayOffset = plainDateDaysBetween(order.date, lump.date);
    if (
      dayOffset < -config.standardWindowDays ||
      dayOffset > config.delayedForwardWindowDays
    ) {
      continue;
    }
    eligible.push({
      ...lump,
      dayOffsetFromOrder: dayOffset,
      vendorRelation: classifyVendorRelation(order, lump, distinctVendorPairs),
      isDelayed: dayOffset > config.standardWindowDays,
    });
  }
  return eligible;
}

function buildVendorPools(
  eligibleLumps: readonly EligibleLump[],
): { relation: VendorRelation; lumps: EligibleLump[] }[] {
  const pools: { relation: VendorRelation; lumps: EligibleLump[] }[] = [];
  const sameOrCompact = eligibleLumps.filter(
    (lump) =>
      lump.vendorRelation === "same_vendor" ||
      lump.vendorRelation === "compact_name_collision",
  );
  if (sameOrCompact.length >= 2) {
    pools.push({ relation: "same_vendor", lumps: sameOrCompact });
  }
  const crossByVendor = new Map<string, EligibleLump[]>();
  for (const lump of eligibleLumps) {
    if (lump.vendorRelation !== "cross_vendor") continue;
    const group = crossByVendor.get(lump.vendorId) ?? [];
    group.push(lump);
    crossByVendor.set(lump.vendorId, group);
  }
  for (const group of crossByVendor.values()) {
    if (group.length >= 2) {
      pools.push({ relation: "cross_vendor", lumps: group });
    }
  }
  return pools;
}

function subsetVendorRelation(picked: readonly EligibleLump[]): VendorRelation {
  if (picked.every((item) => item.vendorRelation === "same_vendor")) {
    return "same_vendor";
  }
  if (
    picked.every(
      (item) =>
        item.vendorRelation === "same_vendor" ||
        item.vendorRelation === "compact_name_collision",
    )
  ) {
    return "compact_name_collision";
  }
  return "cross_vendor";
}

function searchPoolSubsets(
  order: DuplicateSettlementOrderInput,
  remainingCapacityMinor: number,
  pools: readonly { relation: VendorRelation; lumps: EligibleLump[] }[],
  config: ResolvedDuplicateConfig,
  candidateMap: Map<string, Candidate>,
  lumpUuidsByShortcode: Map<string, string>,
): boolean {
  let subsetSearchOverflow = false;
  let statesVisited = 0;

  for (const pool of pools) {
    const maxTolerance =
      pool.relation === "cross_vendor"
        ? crossVendorToleranceMinor(remainingCapacityMinor, false)
        : sameVendorToleranceMinor(remainingCapacityMinor);
    const upperBound = remainingCapacityMinor + maxTolerance;
    const filtered = pool.lumps
      .filter((lump) => lump.bankTotalMinor < upperBound)
      .toSorted(
        (a, b) =>
          Math.abs(a.dayOffsetFromOrder) - Math.abs(b.dayOffsetFromOrder) ||
          a.bankTotalMinor - b.bankTotalMinor ||
          a.shortcode.localeCompare(b.shortcode),
      );
    if (filtered.length < 2) continue;

    let bounded = filtered;
    if (filtered.length > config.maxSubsetPoolSize) {
      subsetSearchOverflow = true;
      bounded = filtered.slice(0, config.maxSubsetPoolSize);
    }

    const searchPool = bounded.toSorted(
      (a, b) =>
        a.bankTotalMinor - b.bankTotalMinor ||
        a.shortcode.localeCompare(b.shortcode),
    );

    const picked: EligibleLump[] = [];
    const dfs = (startIndex: number, runningSum: number) => {
      if (statesVisited >= config.maxSubsetStates) {
        subsetSearchOverflow = true;
        return;
      }
      statesVisited++;

      if (picked.length >= 2) {
        const subsetDelayed = picked.some((item) => item.isDelayed);
        const subsetRelation = subsetVendorRelation(picked);
        const subsetTolerance = toleranceFor(
          remainingCapacityMinor,
          subsetRelation,
          subsetDelayed,
        );
        if (Math.abs(runningSum - remainingCapacityMinor) <= subsetTolerance) {
          const candidate = buildCandidate(
            order,
            remainingCapacityMinor,
            picked,
          );
          candidateMap.set(candidate.candidateKey, candidate);
          for (const lump of picked) {
            lumpUuidsByShortcode.set(lump.shortcode, lump.id);
          }
        }
      }

      if (picked.length >= config.maxSubsetSize) return;
      for (let i = startIndex; i < searchPool.length; i++) {
        if (statesVisited >= config.maxSubsetStates) {
          subsetSearchOverflow = true;
          return;
        }
        const next = searchPool[i]!;
        const nextSum = runningSum + next.bankTotalMinor;
        if (nextSum > upperBound) break;
        picked.push(next);
        dfs(i + 1, nextSum);
        picked.pop();
      }
    };

    dfs(0, 0);
  }

  return subsetSearchOverflow;
}

function summarizeAmbiguityAndActions(
  shownCandidates: readonly Candidate[],
  competingCandidateCount: number,
  subsetSearchOverflow: boolean,
): {
  ambiguityReasons: AmbiguityReason[];
  recommendedActions: ReviewActionKind[];
} {
  const ambiguityReasons: AmbiguityReason[] = [];
  if (competingCandidateCount > 1) ambiguityReasons.push("multiple_candidates");
  if (subsetSearchOverflow) ambiguityReasons.push("subset_search_overflow");
  if (shownCandidates.some((c) => c.signedDeltaMinor !== 0)) {
    ambiguityReasons.push("amount_delta");
  }
  if (shownCandidates.some((c) => c.vendorRelation === "cross_vendor")) {
    ambiguityReasons.push("cross_vendor_candidate");
  }
  if (
    shownCandidates.some((c) => c.vendorRelation === "compact_name_collision")
  ) {
    ambiguityReasons.push("compact_name_collision");
  }
  if (shownCandidates.some((c) => c.isDelayed)) {
    ambiguityReasons.push("delayed_settlement");
  }
  if (shownCandidates.some((c) => c.isMultiLump)) {
    ambiguityReasons.push("multi_lump_subset");
  }

  const recommendedActions: ReviewActionKind[] = [];
  if (
    shownCandidates.some((c) => c.signedDeltaMinor !== 0) ||
    subsetSearchOverflow ||
    shownCandidates.length === 0
  ) {
    recommendedActions.push("retrieve_final_receipt");
  }
  if (shownCandidates.some((c) => c.signedDeltaMinor === 0)) {
    recommendedActions.push("reconcile_with_evidence");
  }
  recommendedActions.push("keep_distinct");

  return { ambiguityReasons, recommendedActions };
}

function buildOrderGroupDescription(
  order: DuplicateSettlementOrderInput,
  orderPurchaseId: string,
  remainingCapacityMinor: number,
  shownCandidates: readonly Candidate[],
  competingCandidateCount: number,
  subsetSearchOverflow: boolean,
): string {
  const isPartiallySettled = order.settledMinor > 0;
  const orderScope = isPartiallySettled
    ? `partially settled order ${orderPurchaseId} (${formatDollars(remainingCapacityMinor)} remaining of ${formatDollars(order.orderTotalMinor)}, ${order.date})`
    : `unsettled order ${orderPurchaseId} (${formatDollars(order.orderTotalMinor)}, ${order.date})`;

  const candidateSummary =
    shownCandidates.length === 0
      ? "exceeded bounded multi-lump subset search limits (ambiguous)"
      : shownCandidates
          .slice(0, 3)
          .map((candidate) => {
            const codes = candidate.bankPurchaseIds.join(" + ");
            const deltaText =
              candidate.signedDeltaMinor === 0
                ? "exact"
                : `delta ${formatSignedDollars(candidate.signedDeltaMinor)}`;
            return `${codes} (${formatDollars(candidate.bankTotalMinor)}, ${deltaText})`;
          })
          .join("; ");
  const overflowNote = subsetSearchOverflow
    ? " Subset search overflowed bounds; review all candidates carefully."
    : "";
  const countNote =
    competingCandidateCount > 1
      ? ` ${competingCandidateCount} competing candidates — review before reconciling.`
      : " Review final receipt, reconcile with evidence, or keep distinct.";
  return `${order.vendorName} ${orderScope} has candidate bank lump(s): ${candidateSummary}.${countNote}${overflowNote}`;
}

/**
 * Pure grouped duplicate-settlement candidate planner.
 *
 * Groups single-lump and bounded multi-lump bank duplicate candidates against
 * each order's remaining unallocated capacity, including partially settled
 * orders, compact-name collisions, credible cross-Vendor matches, and delayed
 * forward-window charges. Never treats the first candidate as proof and
 * surfaces subset-search overflow explicitly as ambiguity.
 */
export function buildGroupedDuplicateSettlementCandidates(
  input: {
    orders: readonly DuplicateSettlementOrderInput[];
    bankLumps: readonly DuplicateSettlementBankLumpInput[];
    distinctPurchasePairs: ReadonlySet<string>;
    distinctTxPurchasePairs?: ReadonlySet<string>;
    distinctVendorPairs?: ReadonlySet<string>;
  },
  configInput: GroupedDuplicateSettlementConfig = {},
): GroupedDuplicateSettlementResult[] {
  const config: ResolvedDuplicateConfig = {
    standardWindowDays:
      configInput.standardWindowDays ?? STANDARD_DUPLICATE_WINDOW_DAYS,
    delayedForwardWindowDays:
      configInput.delayedForwardWindowDays ?? DELAYED_FORWARD_WINDOW_DAYS,
    maxSubsetSize: configInput.maxSubsetSize ?? DEFAULT_MAX_SUBSET_SIZE,
    maxSubsetPoolSize:
      configInput.maxSubsetPoolSize ?? DEFAULT_MAX_SUBSET_POOL_SIZE,
    maxSubsetStates: configInput.maxSubsetStates ?? DEFAULT_MAX_SUBSET_STATES,
    maxCandidatesPerOrder:
      configInput.maxCandidatesPerOrder ?? DEFAULT_MAX_CANDIDATES_PER_ORDER,
  };

  const distinctTxPurchasePairs = input.distinctTxPurchasePairs ?? new Set();
  const distinctVendorPairs = input.distinctVendorPairs ?? new Set();
  const results: GroupedDuplicateSettlementResult[] = [];

  for (const order of input.orders) {
    const remainingCapacityMinor = order.orderTotalMinor - order.settledMinor;
    if (order.orderTotalMinor <= 0 || remainingCapacityMinor <= 0) continue;

    const eligibleLumps = collectEligibleLumpsForOrder(
      order,
      input.bankLumps,
      input.distinctPurchasePairs,
      distinctTxPurchasePairs,
      distinctVendorPairs,
      config,
    );
    if (eligibleLumps.length === 0) continue;

    const candidateMap = new Map<string, Candidate>();
    const lumpUuidsByShortcode = new Map<string, string>();

    for (const lump of eligibleLumps) {
      const tolerance = toleranceFor(
        remainingCapacityMinor,
        lump.vendorRelation,
        lump.isDelayed,
      );
      if (Math.abs(lump.bankTotalMinor - remainingCapacityMinor) <= tolerance) {
        const candidate = buildCandidate(order, remainingCapacityMinor, [lump]);
        candidateMap.set(candidate.candidateKey, candidate);
        lumpUuidsByShortcode.set(lump.shortcode, lump.id);
      }
    }

    let subsetSearchOverflow = searchPoolSubsets(
      order,
      remainingCapacityMinor,
      buildVendorPools(eligibleLumps),
      config,
      candidateMap,
      lumpUuidsByShortcode,
    );

    const sortedCandidates = [...candidateMap.values()].toSorted(
      compareCandidates,
    );
    const competingCandidateCount = sortedCandidates.length;
    if (competingCandidateCount === 0 && !subsetSearchOverflow) continue;

    if (sortedCandidates.length > config.maxCandidatesPerOrder) {
      subsetSearchOverflow = true;
    }
    const shownCandidates = sortedCandidates.slice(
      0,
      config.maxCandidatesPerOrder,
    );

    const { ambiguityReasons, recommendedActions } =
      summarizeAmbiguityAndActions(
        shownCandidates,
        competingCandidateCount,
        subsetSearchOverflow,
      );

    const orderPurchaseId = parseShortcodeFor("purchase", order.shortcode);
    const vendorId = parseShortcodeFor("vendor", order.vendorShortcode);
    const reviewDigest = digestDuplicateSettlementReview({
      orderPurchaseId,
      orderTotalMinor: order.orderTotalMinor,
      settledMinor: order.settledMinor,
      remainingCapacityMinor,
      subsetSearchOverflow,
      candidates: shownCandidates.map((c) => ({
        candidateKey: c.candidateKey,
        bankPurchaseIds: c.bankPurchaseIds,
        bankTotalMinor: c.bankTotalMinor,
        signedDeltaMinor: c.signedDeltaMinor,
        vendorRelation: c.vendorRelation,
        evidenceReasons: c.evidenceReasons,
      })),
    });

    const item = problemDetectors.unsettledOrdersWithBankDuplicates.item.parse({
      vendorId,
      vendorName: order.vendorName,
      orderPurchaseId,
      orderDate: order.date,
      orderTotalMinor: order.orderTotalMinor,
      settledMinor: order.settledMinor,
      remainingCapacityMinor,
      isPartiallySettled: order.settledMinor > 0,
      reviewDigest,
      candidates: shownCandidates,
      competingCandidateCount,
      subsetSearchOverflow,
      ambiguityReasons,
      recommendedActions,
      description: buildOrderGroupDescription(
        order,
        orderPurchaseId,
        remainingCapacityMinor,
        shownCandidates,
        competingCandidateCount,
        subsetSearchOverflow,
      ),
    });

    results.push({
      orderUuid: order.id,
      item,
      lumpUuidsByShortcode,
    });
  }

  return results.toSorted(
    (a, b) =>
      b.item.orderDate.localeCompare(a.item.orderDate) ||
      a.item.orderPurchaseId.localeCompare(b.item.orderPurchaseId),
  );
}

const ROW_CAP = 500;

type UnsettledOrderCandidateRow = {
  id: string;
  shortcode: string;
  vendorId: string;
  vendorShortcode: string;
  vendorName: string;
  vendorAliases: string[] | null;
  orderDate: string;
  effectivePurchaserId: string | null;
  orderTotalMinor: string | number;
  settledMinor: string | number;
};

type BankLumpCandidateRow = {
  id: string;
  shortcode: string;
  vendorId: string;
  vendorShortcode: string;
  vendorName: string;
  vendorAliases: string[] | null;
  merchantLabels: string[] | null;
  transactionIds: string[] | null;
  bankDate: string;
  effectivePurchaserId: string | null;
  bankTotalMinor: string | number;
};

type DistinctIdentityPairRow = {
  subject: string;
  other: string;
};

/**
 * Loads unsettled or partially settled itemized accepted-order Purchases and
 * groups candidate bank-booked lump Purchases (single-lump, bounded multi-lump
 * subsets, signed USD deltas, compact-name/cross-Vendor, and delayed
 * forward-window charges), honoring current `DecisionCurrentState` `distinct`
 * decisions.
 */
export async function findUnsettledOrdersWithBankDuplicatesDetailed(
  db: Database,
  options?: {
    orderPurchaseId?: string;
    config?: GroupedDuplicateSettlementConfig;
  },
): Promise<GroupedDuplicateSettlementResult[]> {
  const settlementKindsSql = sql.raw(
    purchaseSettlementKinds.map((kind) => `'${kind}'`).join(", "),
  );
  const orderFilter = options?.orderPurchaseId
    ? sql`AND p.id = ${options.orderPurchaseId}`
    : sql``;
  const standardWindowDays =
    options?.config?.standardWindowDays ?? STANDARD_DUPLICATE_WINDOW_DAYS;
  const delayedForwardWindowDays =
    options?.config?.delayedForwardWindowDays ?? DELAYED_FORWARD_WINDOW_DAYS;

  const orderResult = await getDb(db).execute<UnsettledOrderCandidateRow>(sql`
    WITH accepted_purchase_ids AS MATERIALIZED (
      SELECT DISTINCT coalesce(owner."mergedIntoId", o."purchaseId") AS purchase_id
      FROM "SourceOrderObservation" o
      LEFT JOIN "Entity" owner ON owner.id = o."purchaseId"
      WHERE o."purchaseId" IS NOT NULL
      UNION
      SELECT DISTINCT coalesce(owner."mergedIntoId", (reimport.value->>'purchaseId')::uuid) AS purchase_id
      FROM "Decision" reimport
      LEFT JOIN "Entity" owner ON owner.id = (reimport.value->>'purchaseId')::uuid
      WHERE reimport.channel = ${decisionChannel.enum.assignment}
        AND reimport.field = 'reimport-purchase'
        AND reimport.kind = ${decisionKind.enum.set}
        AND reimport.value->>'observationId' IS NOT NULL
    ),
    settled_purchase_totals AS MATERIALIZED (
      SELECT
        fta."purchaseId" AS purchase_id,
        coalesce(
          sum(fta."amountMinor") FILTER (
            WHERE ft.status NOT IN (${financialTransactionStatus.enum.void}, ${financialTransactionStatus.enum.expected})
              AND fta."amountMinor" > 0
          ),
          0
        )::bigint AS settled_positive_minor
      FROM "FinancialTransactionAllocation" fta
      JOIN "FinancialTransaction" ft
        ON ft.id = fta."transactionId"
       AND ${notDeleted("ft")}
       AND ft.kind IN (${settlementKindsSql})
      WHERE ${notDeleted("fta")}
      GROUP BY fta."purchaseId"
    )
    SELECT
      p.id::text AS id,
      p.shortcode,
      p."vendorId"::text AS "vendorId",
      v.shortcode AS "vendorShortcode",
      v.name AS "vendorName",
      v.aliases AS "vendorAliases",
      p.date::text AS "orderDate",
      coalesce(p."purchaserOverrideId", va."ledgerPartyId")::text AS "effectivePurchaserId",
      coalesce(
        p."statedTotalMinor",
        sum(e."costMinor") FILTER (
          WHERE NOT e.future
            AND e."economicRole" = ${expenseEconomicRoleSchema.enum.vendor}
            AND e."costMinor" IS NOT NULL
        )
      )::bigint AS "orderTotalMinor",
      coalesce(spt.settled_positive_minor, 0)::bigint AS "settledMinor"
    FROM "Purchase" p
    JOIN "Vendor" v ON v.id = p."vendorId" AND ${notDeleted("v")}
    LEFT JOIN "VendorAccount" va ON va.id = p."vendorAccountId" AND ${notDeleted("va")}
    LEFT JOIN accepted_purchase_ids ap ON ap.purchase_id = p.id
    LEFT JOIN settled_purchase_totals spt ON spt.purchase_id = p.id
    JOIN "Expense" e ON e."purchaseId" = p.id AND ${notDeleted("e")}
    WHERE ${notDeleted("p")}
      AND p."lifecycleDisposition" <> ${purchaseLifecycleDisposition.enum.cancelled}
      AND p.date IS NOT NULL
      AND (p."orderId" IS NOT NULL OR ap.purchase_id IS NOT NULL)
      ${orderFilter}
    GROUP BY
      p.id,
      p.shortcode,
      p."vendorId",
      v.shortcode,
      v.name,
      v.aliases,
      p.date,
      p."purchaserOverrideId",
      va."ledgerPartyId",
      p."statedTotalMinor",
      spt.settled_positive_minor
    HAVING bool_or(e."lineBasis" = ${expenseLineBasisSchema.enum.item_line})
       AND coalesce(
             p."statedTotalMinor",
             sum(e."costMinor") FILTER (
               WHERE NOT e.future
                 AND e."economicRole" = ${expenseEconomicRoleSchema.enum.vendor}
                 AND e."costMinor" IS NOT NULL
             )
           ) > coalesce(spt.settled_positive_minor, 0)
       AND coalesce(
             p."statedTotalMinor",
             sum(e."costMinor") FILTER (
               WHERE NOT e.future
                 AND e."economicRole" = ${expenseEconomicRoleSchema.enum.vendor}
                 AND e."costMinor" IS NOT NULL
             )
           ) > 0
  `);

  if (orderResult.rows.length === 0) return [];

  const orders: DuplicateSettlementOrderInput[] = orderResult.rows.map(
    (row) => ({
      id: row.id,
      shortcode: row.shortcode,
      vendorId: row.vendorId,
      vendorShortcode: row.vendorShortcode,
      vendorName: row.vendorName,
      vendorAliases: row.vendorAliases ?? [],
      date: row.orderDate,
      effectivePurchaserId: row.effectivePurchaserId,
      orderTotalMinor: Number(row.orderTotalMinor),
      settledMinor: Number(row.settledMinor),
    }),
  );

  let minOrderDate = orders[0]!.date;
  let maxOrderDate = orders[0]!.date;
  for (const order of orders) {
    if (order.date < minOrderDate) minOrderDate = order.date;
    if (order.date > maxOrderDate) maxOrderDate = order.date;
  }
  const minBankDate = shiftPlainDate(minOrderDate, -standardWindowDays);
  const maxBankDate = shiftPlainDate(maxOrderDate, delayedForwardWindowDays);

  const orderSubjects = orders.map((order) => `purchase:${order.id}`);
  const orderVendorSubjects = [
    ...new Set(orders.map((order) => `vendor:${order.vendorId}`)),
  ];
  const decisionSubjects = [...orderSubjects, ...orderVendorSubjects];

  const [lumpResult, distinctResult] = await Promise.all([
    getDb(db).execute<BankLumpCandidateRow>(sql`
      WITH accepted_purchase_ids AS MATERIALIZED (
        SELECT DISTINCT coalesce(owner."mergedIntoId", o."purchaseId") AS purchase_id
        FROM "SourceOrderObservation" o
        LEFT JOIN "Entity" owner ON owner.id = o."purchaseId"
        WHERE o."purchaseId" IS NOT NULL
        UNION
        SELECT DISTINCT coalesce(owner."mergedIntoId", (reimport.value->>'purchaseId')::uuid) AS purchase_id
        FROM "Decision" reimport
        LEFT JOIN "Entity" owner ON owner.id = (reimport.value->>'purchaseId')::uuid
        WHERE reimport.channel = ${decisionChannel.enum.assignment}
          AND reimport.field = 'reimport-purchase'
          AND reimport.kind = ${decisionKind.enum.set}
          AND reimport.value->>'observationId' IS NOT NULL
      ),
      posted_lump_totals AS MATERIALIZED (
        SELECT
          fta."purchaseId" AS purchase_id,
          coalesce(
            sum(fta."amountMinor") FILTER (WHERE ft.status = ${financialTransactionStatus.enum.posted}),
            0
          )::bigint AS posted_minor,
          array_agg(DISTINCT ft.id::text) FILTER (WHERE ft.status = ${financialTransactionStatus.enum.posted}) AS transaction_ids,
          array_agg(DISTINCT ft.merchant) FILTER (WHERE ft.status = ${financialTransactionStatus.enum.posted} AND ft.merchant IS NOT NULL) AS merchant_labels
        FROM "FinancialTransactionAllocation" fta
        JOIN "FinancialTransaction" ft
          ON ft.id = fta."transactionId"
         AND ${notDeleted("ft")}
         AND ft.kind IN (${settlementKindsSql})
        WHERE ${notDeleted("fta")}
        GROUP BY fta."purchaseId"
      )
      SELECT
        p.id::text AS id,
        p.shortcode,
        p."vendorId"::text AS "vendorId",
        v.shortcode AS "vendorShortcode",
        v.name AS "vendorName",
        v.aliases AS "vendorAliases",
        plt.merchant_labels AS "merchantLabels",
        plt.transaction_ids AS "transactionIds",
        p.date::text AS "bankDate",
        coalesce(p."purchaserOverrideId", va."ledgerPartyId")::text AS "effectivePurchaserId",
        plt.posted_minor AS "bankTotalMinor"
      FROM "Purchase" p
      JOIN "Vendor" v ON v.id = p."vendorId" AND ${notDeleted("v")}
      JOIN posted_lump_totals plt ON plt.purchase_id = p.id AND plt.posted_minor > 0
      LEFT JOIN "VendorAccount" va ON va.id = p."vendorAccountId" AND ${notDeleted("va")}
      LEFT JOIN accepted_purchase_ids ap ON ap.purchase_id = p.id
      JOIN "Expense" e ON e."purchaseId" = p.id AND ${notDeleted("e")}
      WHERE ${notDeleted("p")}
        AND p."lifecycleDisposition" <> ${purchaseLifecycleDisposition.enum.cancelled}
        AND p."orderId" IS NULL
        AND p.date IS NOT NULL
        AND p.date >= ${minBankDate}::date
        AND p.date <= ${maxBankDate}::date
        AND ap.purchase_id IS NULL
      GROUP BY
        p.id,
        p.shortcode,
        p."vendorId",
        v.shortcode,
        v.name,
        v.aliases,
        plt.merchant_labels,
        plt.transaction_ids,
        p.date,
        p."purchaserOverrideId",
        va."ledgerPartyId",
        plt.posted_minor
      HAVING count(e.id) = 1
         AND bool_and(
           e."lineBasis" = ${expenseLineBasisSchema.enum.allocation}
           AND e."economicRole" = ${expenseEconomicRoleSchema.enum.vendor}
         )
    `),
    getDb(db).execute<DistinctIdentityPairRow>(sql`
      SELECT d.subject, d.other
      FROM "DecisionCurrentState" d
      WHERE d.channel = ${decisionChannel.enum.identity}
        AND d.kind = ${decisionKind.enum.distinct}
        AND d.other IS NOT NULL
        AND (
          d.subject = ANY(${textArrayParam(decisionSubjects)})
          OR d.other = ANY(${textArrayParam(decisionSubjects)})
        )
    `),
  ]);

  if (lumpResult.rows.length === 0) return [];

  const bankLumps: DuplicateSettlementBankLumpInput[] = lumpResult.rows.map(
    (row) => ({
      id: row.id,
      shortcode: row.shortcode,
      vendorId: row.vendorId,
      vendorShortcode: row.vendorShortcode,
      vendorName: row.vendorName,
      vendorAliases: row.vendorAliases ?? [],
      merchantLabels: row.merchantLabels ?? [],
      transactionIds: row.transactionIds ?? [],
      date: row.bankDate,
      effectivePurchaserId: row.effectivePurchaserId,
      bankTotalMinor: Number(row.bankTotalMinor),
    }),
  );

  const distinctPurchasePairs = new Set<string>();
  const distinctTxPurchasePairs = new Set<string>();
  const distinctVendorPairs = new Set<string>();
  for (const row of distinctResult.rows) {
    const pair =
      row.subject < row.other
        ? `${row.subject}|${row.other}`
        : `${row.other}|${row.subject}`;
    if (
      row.subject.startsWith("purchase:") &&
      row.other.startsWith("purchase:")
    ) {
      distinctPurchasePairs.add(pair);
    } else if (
      row.subject.startsWith("vendor:") &&
      row.other.startsWith("vendor:")
    ) {
      distinctVendorPairs.add(pair);
    } else if (
      (row.subject.startsWith("financialTransaction:") &&
        row.other.startsWith("purchase:")) ||
      (row.subject.startsWith("purchase:") &&
        row.other.startsWith("financialTransaction:"))
    ) {
      distinctTxPurchasePairs.add(pair);
    }
  }

  const grouped = buildGroupedDuplicateSettlementCandidates(
    {
      orders,
      bankLumps,
      distinctPurchasePairs,
      distinctTxPurchasePairs,
      distinctVendorPairs,
    },
    options?.config,
  );

  return options?.orderPurchaseId ? grouped : grouped.slice(0, ROW_CAP);
}
