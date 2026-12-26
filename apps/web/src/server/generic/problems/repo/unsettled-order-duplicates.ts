import { createHash } from "node:crypto";

import { entitySchema } from "@cubby/schemas/entity";
import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import { expenseLineBasisSchema } from "@cubby/schemas/expense-line-kind";
import { decisionChannel, decisionKind } from "@cubby/schemas/field-provenance";
import { cardLastFoursOn } from "@cubby/schemas/financial-account";
import {
  financialTransactionKind,
  financialTransactionStatus,
  ORDER_BANK_MATCH_WINDOW_DAYS,
} from "@cubby/schemas/financial-transaction";
import {
  parseEntityId,
  parseShortcodeFor,
  type ExpenseId,
  type FinancialAccountId,
  type PurchaseId,
} from "@cubby/schemas/identifiers";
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
import { and, eq, ne, sql } from "drizzle-orm";
import { countBy } from "es-toolkit";

import { plainDateDaysBetween, shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import {
  columnArrayParam,
  textArrayParam,
} from "~/server/db/helpers/array-param";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  auditLog,
  decisionCurrentState,
  entityLink,
  expense,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  ledgerSourceClaim,
  purchasePaymentEvidence,
} from "~/server/db/schema";
import { loadIntegrityProblemHooks } from "~/server/entity-kernel/plugins";

const STANDARD_DUPLICATE_WINDOW_DAYS = ORDER_BANK_MATCH_WINDOW_DAYS;
const DELAYED_FORWARD_WINDOW_DAYS = 30;
const DEFAULT_MAX_SUBSET_SIZE = 4;
const DEFAULT_MAX_SUBSET_POOL_SIZE = 12;
const DEFAULT_MAX_SUBSET_STATES = 256;
const DEFAULT_MAX_CANDIDATES_PER_ORDER = 8;

type OrderExpenseDigestEvidence = {
  id: string;
  costMinor: string | null;
  economicRole: string;
  lineKind: string;
  lineBasis: string;
  future: boolean;
  offsetsExpenseId: string | null;
  bookingTransactionCode: string | null;
  updatedAt: string;
};

type AllocationDigestEvidence = {
  id: string;
  transactionId: string;
  amountMinor: string;
  transactionAmountMinor: string | null;
  confirmsMerchant: boolean;
  transactionDate: string | null;
  postedDate: string | null;
  merchant: string | null;
  status: string;
  kind: string;
  accountId: string | null;
  updatedAt: string;
  transactionUpdatedAt: string | null;
};

type LumpLineFacts = {
  projectId: string | null;
  spendingCategoryId: string | null;
};

export type DuplicateSettlementOrderInput = {
  id: string;
  shortcode: string;
  vendorId: string;
  vendorAccountId?: string | null;
  vendorShortcode: string;
  vendorName: string;
  vendorAliases: readonly string[];
  date: string;
  effectivePurchaserId: string | null;
  /** Null only for an empty order whose mails print no one amount. */
  orderTotalMinor: number | null;
  settledMinor: number;
  /** Set when the order has a number but no total, line or payment yet. */
  empty?: {
    /** Charges that somebody took off this order. */
    removedTransactionIds: readonly string[];
    /** Purchases that a member refused for a mail with this order's number. */
    refusedPurchaseIds: ReadonlySet<string>;
    /** The first day a charge can be this order's without a question. */
    chargedFrom: string;
    /** Whether its mails print several payments or totals, or no dollars. */
    hasMixedMail: boolean;
    /** Whose order number a bank line prints, if one. */
    orderOn: (
      statement: string | null,
    ) => "this" | "another" | "unclear" | null;
    /** Whether anything known about a charge or in the mails speaks against it. */
    isContradictedBy: (
      lump: Pick<
        DuplicateSettlementBankLumpInput,
        "accountId" | "edited" | "statement"
      >,
    ) => boolean;
  };
  lifecycleDisposition?: string;
  statedTotalMinor?: number | null;
  orderId?: string | null;
  updatedAt?: string | null;
  paymentCardLastFours?: readonly string[];
  paymentAccountIds?: readonly string[];
  corroboratedTransactionIds?: readonly string[];
  expenses?: readonly OrderExpenseDigestEvidence[];
  allocations?: readonly AllocationDigestEvidence[];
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
  accountId?: string | null;
  accountCardLastFours?: readonly string[];
  /** The bank never gave this charge a status, so only an exact match at the
   * same Vendor is worth a question. */
  exactOnly?: boolean;
  /** What somebody gave its line, which then only an empty order may take. */
  edited?: LumpLineFacts;
  statement?: string | null;
  statedTotalMinor?: number | null;
  updatedAt?: string | null;
  expenses?: readonly OrderExpenseDigestEvidence[];
  allocations?: readonly AllocationDigestEvidence[];
};

export type GroupedDuplicateSettlementConfig = {
  standardWindowDays?: number;
  delayedForwardWindowDays?: number;
  maxSubsetSize?: number;
  maxSubsetPoolSize?: number;
  maxSubsetStates?: number;
  maxCandidatesPerOrder?: number;
};

type OverflowLumpSummary = {
  id: string;
  shortcode: string;
  vendorName: string;
  date: string;
  amountMinor: number;
};

export type GroupedDuplicateSettlementResult = {
  orderUuid: string;
  item: ProblemItem<"unsettledOrdersWithBankDuplicates">;
  lumpUuidsByShortcode: Map<string, string>;
  overflowLumps: OverflowLumpSummary[];
  /** The order has nothing yet, so a charge brings its own spending along. */
  isEmpty: boolean;
  /** The one charge of an empty order is proven to be its payment. */
  proven: { transactionId: string; isNamed: boolean } | null;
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

type PreparedOrder = {
  input: DuplicateSettlementOrderInput;
  compactKeys: ReadonlySet<string>;
  hasExactKey: boolean;
  paymentCardLastFours: ReadonlySet<string> | null;
  paymentAccountIds: ReadonlySet<string> | null;
  corroboratedTransactionIds: ReadonlySet<string> | null;
};

type PreparedBankLump = {
  input: DuplicateSettlementBankLumpInput;
  date: string;
  compactKeysWithExact: ReadonlySet<string>;
  compactKeysAny: ReadonlySet<string>;
};

function prepareOrder(input: DuplicateSettlementOrderInput): PreparedOrder {
  const compactKeys = new Set<string>();
  let hasExactKey = false;
  const addLabel = (label: string) => {
    if (!hasExactKey && statementMerchantKey(label)) hasExactKey = true;
    const compact = compactStatementMerchantKey(label);
    if (compact.length >= MIN_COMPACT_MERCHANT_KEY_LENGTH) {
      compactKeys.add(compact);
    }
  };
  addLabel(input.vendorName);
  for (const alias of input.vendorAliases) addLabel(alias);
  return {
    input,
    compactKeys,
    hasExactKey,
    paymentCardLastFours: input.paymentCardLastFours?.length
      ? new Set(input.paymentCardLastFours)
      : null,
    paymentAccountIds: input.paymentAccountIds?.length
      ? new Set(input.paymentAccountIds)
      : null,
    corroboratedTransactionIds: input.corroboratedTransactionIds?.length
      ? new Set(input.corroboratedTransactionIds)
      : null,
  };
}

function prepareBankLump(
  input: DuplicateSettlementBankLumpInput,
): PreparedBankLump {
  const compactKeysWithExact = new Set<string>();
  let compactKeysAny: Set<string> | null = null;
  const addLabel = (label: string) => {
    const compact = compactStatementMerchantKey(label);
    if (compact.length < MIN_COMPACT_MERCHANT_KEY_LENGTH) return;
    // Both exact-normalized alias collisions across distinct Vendors and
    // spacing/punctuation compact collisions are spelling collisions.
    if (statementMerchantKey(label)) {
      compactKeysWithExact.add(compact);
      if (compactKeysAny) compactKeysAny.add(compact);
    } else {
      compactKeysAny ??= new Set(compactKeysWithExact);
      compactKeysAny.add(compact);
    }
  };
  addLabel(input.vendorName);
  for (const alias of input.vendorAliases) addLabel(alias);
  for (const label of input.merchantLabels) addLabel(label);
  return {
    input,
    date: input.date,
    compactKeysWithExact,
    compactKeysAny: compactKeysAny ?? compactKeysWithExact,
  };
}

function hasCompactNameOverlap(
  order: PreparedOrder,
  lump: PreparedBankLump,
): boolean {
  if (order.compactKeys.size === 0) return false;
  const lumpKeys = order.hasExactKey
    ? lump.compactKeysAny
    : lump.compactKeysWithExact;
  if (lumpKeys.size === 0) return false;
  const [smaller, larger] =
    order.compactKeys.size <= lumpKeys.size
      ? [order.compactKeys, lumpKeys]
      : [lumpKeys, order.compactKeys];
  for (const key of smaller) {
    if (larger.has(key)) return true;
  }
  return false;
}

function classifyVendorRelation(
  order: PreparedOrder,
  lump: PreparedBankLump,
  distinctVendorPairs: ReadonlySet<string>,
): VendorRelation {
  if (order.input.vendorId === lump.input.vendorId) return "same_vendor";
  if (
    !distinctVendorPairs.has(
      vendorPairKey(order.input.vendorId, lump.input.vendorId),
    ) &&
    hasCompactNameOverlap(order, lump)
  ) {
    return "compact_name_collision";
  }
  return "cross_vendor";
}

function hasCrossVendorCorroboration(
  order: PreparedOrder,
  lump: DuplicateSettlementBankLumpInput,
): boolean {
  if (
    order.input.effectivePurchaserId !== null &&
    lump.effectivePurchaserId !== null &&
    order.input.effectivePurchaserId === lump.effectivePurchaserId
  ) {
    return true;
  }
  if (
    order.paymentCardLastFours &&
    lump.accountCardLastFours?.length &&
    lump.accountCardLastFours.some((card) =>
      order.paymentCardLastFours!.has(card),
    )
  ) {
    return true;
  }
  if (
    lump.accountId &&
    order.paymentAccountIds &&
    order.paymentAccountIds.has(lump.accountId)
  ) {
    return true;
  }
  if (
    order.corroboratedTransactionIds &&
    lump.transactionIds.some((txId) =>
      order.corroboratedTransactionIds!.has(txId),
    )
  ) {
    return true;
  }
  return false;
}

function formatSignedDollars(minor: number): string {
  const sign = minor > 0 ? "+" : minor < 0 ? "-" : "";
  // oxlint-disable-next-line cubby/no-raw-to-fixed -- server diagnostic money string
  return `${sign}$${(Math.abs(minor) / 100).toFixed(2)}`;
}

function formatDollars(minor: number): string {
  // oxlint-disable-next-line cubby/no-raw-to-fixed -- server diagnostic money string
  return `$${(minor / 100).toFixed(2)}`;
}

function lumpDigestEvidence(lump: EligibleLump, order: PreparedOrder) {
  return {
    purchaseId: lump.id,
    shortcode: lump.shortcode,
    vendorId: lump.vendorId,
    purchaserId: lump.effectivePurchaserId,
    date: lump.date,
    bankTotalMinor: lump.bankTotalMinor,
    statedTotalMinor: lump.statedTotalMinor ?? null,
    updatedAt: lump.updatedAt ?? null,
    vendorRelation: lump.vendorRelation,
    isDelayed: lump.isDelayed,
    corroborated:
      lump.vendorRelation === "cross_vendor"
        ? hasCrossVendorCorroboration(order, lump)
        : true,
    transactionIds: [...lump.transactionIds].toSorted(),
    merchantLabels: [...lump.merchantLabels].toSorted(),
    expenses: [...(lump.expenses ?? [])].toSorted((a, b) =>
      a.id.localeCompare(b.id),
    ),
    allocations: [...(lump.allocations ?? [])].toSorted((a, b) =>
      a.id.localeCompare(b.id),
    ),
  };
}

function digestDuplicateSettlementReview(payload: {
  order: {
    id: string;
    shortcode: string;
    vendorId: string;
    vendorAccountId: string | null;
    purchaserId: string | null;
    lifecycleDisposition: string;
    statedTotalMinor: number | null;
    orderId: string | null;
    updatedAt: string | null;
    date: string;
    orderTotalMinor: number | null;
    settledMinor: number;
    remainingCapacityMinor: number | null;
    expenses: readonly OrderExpenseDigestEvidence[];
    allocations: readonly AllocationDigestEvidence[];
  };
  subsetSearchOverflow: boolean;
  overflowLumps: readonly ReturnType<typeof lumpDigestEvidence>[];
  candidates: readonly {
    candidateKey: string;
    bankPurchaseIds: readonly string[];
    bankTotalMinor: number;
    signedDeltaMinor: number;
    vendorRelation: VendorRelation;
    evidenceReasons: readonly EvidenceReason[];
    requiresNonConfirmingMerchant: boolean;
    legs: readonly ReturnType<typeof lumpDigestEvidence>[];
  }[];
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
  remainingCapacityMinor: number | null,
  lumps: readonly EligibleLump[],
): { candidate: Candidate; orderedLumps: EligibleLump[] } {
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
  const signedDeltaMinor =
    remainingCapacityMinor === null
      ? 0
      : bankTotalMinor - remainingCapacityMinor;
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
  if (signedDeltaMinor !== 0) evidenceReasons.push("amount_delta");
  else if (remainingCapacityMinor !== null)
    evidenceReasons.push("exact_amount");
  if (isMultiLump) evidenceReasons.push("multi_lump_subset");
  if (isPartiallySettled) evidenceReasons.push("partially_settled_order");
  if (isDelayed) evidenceReasons.push("delayed_settlement");

  return {
    orderedLumps,
    candidate: {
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
    },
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

function bankWindow(
  order: DuplicateSettlementOrderInput,
  standardWindowDays: number,
  delayedForwardWindowDays: number,
) {
  const capacity = (order.orderTotalMinor ?? 0) - order.settledMinor;
  // All donors are positive. No single or subset can use a larger donor.
  return {
    earliest: shiftPlainDate(order.date, -standardWindowDays),
    latest: shiftPlainDate(
      order.date,
      order.empty ? standardWindowDays : delayedForwardWindowDays,
    ),
    purchaser: order.effectivePurchaserId,
    ceiling: order.empty
      ? Number.MAX_SAFE_INTEGER
      : capacity + sameVendorToleranceMinor(capacity),
  };
}

function lowerBoundDate(
  lumps: readonly PreparedBankLump[],
  date: string,
): number {
  let lo = 0;
  let hi = lumps.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (lumps[mid]!.date < date) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function collectEligibleLumpsForOrder(
  preparedOrder: PreparedOrder,
  bankLumps: readonly PreparedBankLump[],
  distinctPurchasePairs: ReadonlySet<string>,
  distinctTxPurchasePairs: ReadonlySet<string>,
  distinctVendorPairs: ReadonlySet<string>,
  config: ResolvedDuplicateConfig,
): EligibleLump[] {
  const order = preparedOrder.input;
  const eligible: EligibleLump[] = [];
  const window = bankWindow(
    order,
    config.standardWindowDays,
    config.delayedForwardWindowDays,
  );
  const startIndex = lowerBoundDate(bankLumps, window.earliest);
  for (let i = startIndex; i < bankLumps.length; i++) {
    const preparedLump = bankLumps[i]!;
    if (preparedLump.date > window.latest) break;
    const lump = preparedLump.input;
    if (lump.bankTotalMinor > window.ceiling) continue;
    if (lump.id === order.id || lump.bankTotalMinor <= 0) continue;
    if (
      order.empty
        ? lump.vendorId !== order.vendorId ||
          lump.statedTotalMinor != null ||
          order.empty.refusedPurchaseIds.has(lump.id) ||
          order.empty.orderOn(lump.statement ?? null) === "another" ||
          lump.transactionIds.some((id) =>
            order.empty!.removedTransactionIds.includes(id),
          )
        : lump.edited
    )
      continue;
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
    // Exclude a donor lump if ANY of its transactions is marked distinct from the order.
    if (
      lump.transactionIds.some((txId) =>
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
    const vendorRelation = classifyVendorRelation(
      preparedOrder,
      preparedLump,
      distinctVendorPairs,
    );
    const isDelayed = dayOffset > config.standardWindowDays;
    // A payment service, marketplace or portal can bill for the store under its
    // own name, and then bills the whole amount once. A near amount or a sum of
    // several charges of another Vendor is a coincidence. An exact one still
    // needs a matching purchaser, card, account or order reference.
    if (
      vendorRelation === "cross_vendor" &&
      (lump.exactOnly ||
        lump.bankTotalMinor !==
          (order.orderTotalMinor ?? 0) - order.settledMinor ||
        !hasCrossVendorCorroboration(preparedOrder, lump))
    ) {
      continue;
    }
    eligible.push({
      ...lump,
      dayOffsetFromOrder: dayOffset,
      vendorRelation,
      isDelayed,
    });
  }
  return eligible;
}

function searchPoolSubsets(
  order: DuplicateSettlementOrderInput,
  remainingCapacityMinor: number,
  lumps: readonly EligibleLump[],
  config: ResolvedDuplicateConfig,
  candidateMap: Map<
    string,
    { candidate: Candidate; orderedLumps: EligibleLump[] }
  >,
  lumpUuidsByShortcode: Map<string, string>,
  overflowLumpById: Map<string, EligibleLump>,
): boolean {
  let subsetSearchOverflow = false;
  let statesVisited = 0;

  const maxTolerance = sameVendorToleranceMinor(remainingCapacityMinor);
  const upperBound = remainingCapacityMinor + maxTolerance;
  const lowerBound = Math.max(0, remainingCapacityMinor - maxTolerance);
  const filtered = lumps
    .filter(
      (lump) =>
        lump.vendorRelation !== "cross_vendor" &&
        lump.bankTotalMinor < upperBound,
    )
    .toSorted(
      (a, b) =>
        Math.abs(a.dayOffsetFromOrder) - Math.abs(b.dayOffsetFromOrder) ||
        a.bankTotalMinor - b.bankTotalMinor ||
        a.shortcode.localeCompare(b.shortcode),
    );
  if (filtered.length < 2) return false;

  let poolOverflowed = false;
  let bounded = filtered;
  if (filtered.length > config.maxSubsetPoolSize) {
    poolOverflowed = true;
    subsetSearchOverflow = true;
    bounded = filtered.slice(0, config.maxSubsetPoolSize);
  }

  const searchPool = bounded.toSorted(
    (a, b) =>
      a.bankTotalMinor - b.bankTotalMinor ||
      a.shortcode.localeCompare(b.shortcode),
  );
  const suffixSum: number[] = Array.from(
    { length: searchPool.length + 1 },
    () => 0,
  );
  for (let i = searchPool.length - 1; i >= 0; i--) {
    suffixSum[i] = suffixSum[i + 1]! + searchPool[i]!.bankTotalMinor;
  }

  const picked: EligibleLump[] = [];
  const dfs = (startIndex: number, runningSum: number) => {
    if (statesVisited >= config.maxSubsetStates) {
      poolOverflowed = true;
      subsetSearchOverflow = true;
      return;
    }
    statesVisited++;

    if (picked.length >= 2) {
      const subsetTolerance = picked.some((item) => item.exactOnly)
        ? 0
        : maxTolerance;
      if (Math.abs(runningSum - remainingCapacityMinor) <= subsetTolerance) {
        const built = buildCandidate(order, remainingCapacityMinor, picked);
        candidateMap.set(built.candidate.candidateKey, built);
        for (const lump of picked) {
          lumpUuidsByShortcode.set(lump.shortcode, lump.id);
        }
      }
    }

    if (picked.length >= config.maxSubsetSize) {
      // Flag depth overflow whenever remaining candidates could still reach
      // the target window [lowerBound, upperBound] at deeper cardinality.
      if (
        startIndex < searchPool.length &&
        runningSum + searchPool[startIndex]!.bankTotalMinor <= upperBound &&
        runningSum + suffixSum[startIndex]! >= lowerBound
      ) {
        poolOverflowed = true;
        subsetSearchOverflow = true;
      }
      return;
    }
    for (let i = startIndex; i < searchPool.length; i++) {
      if (statesVisited >= config.maxSubsetStates) {
        poolOverflowed = true;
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

  if (poolOverflowed) {
    for (const lump of filtered) {
      overflowLumpById.set(lump.id, lump);
      lumpUuidsByShortcode.set(lump.shortcode, lump.id);
    }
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
  remainingCapacityMinor: number | null,
  shownCandidates: readonly Candidate[],
  competingCandidateCount: number,
  subsetSearchOverflow: boolean,
): string {
  if (order.empty || remainingCapacityMinor === null)
    return `Which charge paid ${order.vendorName} order ${order.orderId ?? orderPurchaseId} of ${order.date}? ${
      order.orderTotalMinor === null
        ? `Cubby found no ${order.empty?.hasMixedMail ? "clear " : ""}total in its mail`
        : `Cubby found ${formatDollars(order.orderTotalMinor)} in its mail`
    } and has no payment for it.`;
  const isPartiallySettled = order.settledMinor > 0;
  const orderScope = isPartiallySettled
    ? `partially settled order ${orderPurchaseId} (${formatDollars(remainingCapacityMinor)} remaining of ${formatDollars(order.orderTotalMinor ?? 0)}, ${order.date})`
    : `unsettled order ${orderPurchaseId} (${formatDollars(order.orderTotalMinor ?? 0)}, ${order.date})`;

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

const MAX_CHARGE_SUMS = 10_000;

/** Whether some of these charges add up to a total, or too many might. */
function canAddUpTo(totalMinor: number, lumps: readonly EligibleLump[]) {
  let sums = new Set([0]);
  for (const { bankTotalMinor } of lumps) {
    const larger = [...sums]
      .map((sum) => sum + bankTotalMinor)
      .filter((sum) => sum <= totalMinor);
    sums = new Set([...sums, ...larger]);
    if (sums.has(totalMinor) || sums.size > MAX_CHARGE_SUMS) return true;
  }
  return false;
}

/** The only charge that fits an empty order, when the order's own amount or its
 * number on the bank line shows that it is the payment, and nothing speaks
 * against it or for several other charges near the order. */
function provenPayment(
  order: DuplicateSettlementOrderInput,
  [sole, ...others]: readonly EligibleLump[],
  isNamed: boolean,
  near: readonly EligibleLump[],
): GroupedDuplicateSettlementResult["proven"] {
  return order.empty &&
    sole &&
    !others.length &&
    !order.empty.isContradictedBy(sole) &&
    (order.orderTotalMinor === null ||
      !canAddUpTo(
        order.orderTotalMinor,
        near.filter(({ id }) => id !== sole.id),
      )) &&
    order.effectivePurchaserId !== null &&
    sole.effectivePurchaserId === order.effectivePurchaserId &&
    sole.date >= order.empty.chargedFrom &&
    (order.orderTotalMinor === null
      ? isNamed
      : sole.bankTotalMinor === order.orderTotalMinor)
    ? { transactionId: sole.transactionIds[0]!, isNamed }
    : null;
}

/**
 * Pure grouped duplicate-settlement candidate planner.
 *
 * Groups single-lump and bounded multi-lump bank duplicate candidates against
 * each order's remaining unallocated capacity, including partially settled
 * orders, compact-name collisions, corroborated cross-Vendor matches, and
 * delayed forward-window charges. Never treats the first candidate as proof
 * and surfaces subset-search overflow explicitly as ambiguity.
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
  const preparedLumps = input.bankLumps
    .filter((lump) => lump.bankTotalMinor > 0)
    .map(prepareBankLump)
    .toSorted((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  if (preparedLumps.length === 0) return [];
  const results: GroupedDuplicateSettlementResult[] = [];

  for (const order of input.orders) {
    const remainingCapacityMinor =
      order.orderTotalMinor === null
        ? null
        : order.orderTotalMinor - order.settledMinor;
    if (
      remainingCapacityMinor === null
        ? !order.empty
        : remainingCapacityMinor <= 0
    )
      continue;
    if (order.orderTotalMinor !== null && order.orderTotalMinor <= 0) continue;

    const preparedOrder = prepareOrder(order);
    const eligibleLumps = collectEligibleLumpsForOrder(
      preparedOrder,
      preparedLumps,
      input.distinctPurchasePairs,
      distinctTxPurchasePairs,
      distinctVendorPairs,
      config,
    );
    if (eligibleLumps.length === 0) continue;

    const candidateMap = new Map<
      string,
      { candidate: Candidate; orderedLumps: EligibleLump[] }
    >();
    const lumpUuidsByShortcode = new Map<string, string>();
    const overflowLumpById = new Map<string, EligibleLump>();

    // A charge whose bank line prints the order's number needs no amount.
    const named = eligibleLumps.filter(
      (lump) => order.empty?.orderOn(lump.statement ?? null) === "this",
    );
    const expected = named.length ? null : remainingCapacityMinor;
    for (const lump of named.length ? named : eligibleLumps) {
      const tolerance =
        expected === null ||
        order.empty ||
        lump.exactOnly ||
        lump.vendorRelation === "cross_vendor"
          ? 0
          : sameVendorToleranceMinor(expected);
      if (
        expected === null ||
        Math.abs(lump.bankTotalMinor - expected) <= tolerance
      ) {
        const built = buildCandidate(order, expected, [lump]);
        candidateMap.set(built.candidate.candidateKey, built);
        lumpUuidsByShortcode.set(lump.shortcode, lump.id);
      }
    }

    // An empty order takes one charge, so it is never offered several.
    let subsetSearchOverflow =
      !order.empty &&
      remainingCapacityMinor !== null &&
      searchPoolSubsets(
        order,
        remainingCapacityMinor,
        eligibleLumps,
        config,
        candidateMap,
        lumpUuidsByShortcode,
        overflowLumpById,
      );

    const sortedBuilt = [...candidateMap.values()].toSorted((a, b) =>
      compareCandidates(a.candidate, b.candidate),
    );
    const competingCandidateCount = sortedBuilt.length;
    if (competingCandidateCount === 0 && !subsetSearchOverflow) continue;

    if (sortedBuilt.length > config.maxCandidatesPerOrder) {
      subsetSearchOverflow = true;
      for (const dropped of sortedBuilt.slice(config.maxCandidatesPerOrder)) {
        for (const lump of dropped.orderedLumps) {
          overflowLumpById.set(lump.id, lump);
          lumpUuidsByShortcode.set(lump.shortcode, lump.id);
        }
      }
    }
    const shownBuilt = sortedBuilt.slice(0, config.maxCandidatesPerOrder);
    const shownCandidates = shownBuilt.map((entry) => entry.candidate);

    const { ambiguityReasons, recommendedActions } =
      summarizeAmbiguityAndActions(
        shownCandidates,
        competingCandidateCount,
        subsetSearchOverflow,
      );

    const orderedOverflowLumps = [...overflowLumpById.values()].toSorted(
      (a, b) =>
        a.shortcode.localeCompare(b.shortcode) || a.id.localeCompare(b.id),
    );

    const orderPurchaseId = parseShortcodeFor("purchase", order.shortcode);
    const vendorId = parseShortcodeFor("vendor", order.vendorShortcode);
    const reviewDigest = digestDuplicateSettlementReview({
      order: {
        id: order.id,
        shortcode: orderPurchaseId,
        vendorId: order.vendorId,
        vendorAccountId: order.vendorAccountId ?? null,
        purchaserId: order.effectivePurchaserId,
        lifecycleDisposition: order.lifecycleDisposition ?? "active",
        statedTotalMinor: order.statedTotalMinor ?? null,
        orderId: order.orderId ?? null,
        updatedAt: order.updatedAt ?? null,
        date: order.date,
        orderTotalMinor: order.orderTotalMinor,
        settledMinor: order.settledMinor,
        remainingCapacityMinor,
        expenses: [...(order.expenses ?? [])].toSorted((a, b) =>
          a.id.localeCompare(b.id),
        ),
        allocations: [...(order.allocations ?? [])].toSorted((a, b) =>
          a.id.localeCompare(b.id),
        ),
      },
      subsetSearchOverflow,
      overflowLumps: orderedOverflowLumps.map((lump) =>
        lumpDigestEvidence(lump, preparedOrder),
      ),
      candidates: shownBuilt.map(({ candidate: c, orderedLumps }) => ({
        candidateKey: c.candidateKey,
        bankPurchaseIds: c.bankPurchaseIds,
        bankTotalMinor: c.bankTotalMinor,
        signedDeltaMinor: c.signedDeltaMinor,
        vendorRelation: c.vendorRelation,
        evidenceReasons: c.evidenceReasons,
        requiresNonConfirmingMerchant: c.requiresNonConfirmingMerchant,
        legs: orderedLumps.map((lump) =>
          lumpDigestEvidence(lump, preparedOrder),
        ),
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
      isEmpty: !!order.empty,
      proven: provenPayment(
        order,
        sortedBuilt.flatMap((built) => built.orderedLumps),
        named.length > 0,
        eligibleLumps,
      ),
      lumpUuidsByShortcode,
      overflowLumps: orderedOverflowLumps.map((lump) => ({
        id: lump.id,
        shortcode: lump.shortcode,
        vendorName: lump.vendorName,
        date: lump.date,
        amountMinor: lump.bankTotalMinor,
      })),
    });
  }

  // A charge that also fits another order proves neither.
  const uses = countBy(
    results.flatMap((group) => [...group.lumpUuidsByShortcode.values()]),
    (id) => id,
  );
  for (const group of results)
    if ([...group.lumpUuidsByShortcode.values()].some((id) => uses[id]! > 1))
      group.proven = null;

  return results.toSorted(
    (a, b) =>
      b.item.orderDate.localeCompare(a.item.orderDate) ||
      a.item.orderPurchaseId.localeCompare(b.item.orderPurchaseId),
  );
}

const ROW_CAP = 500;

type CandidateOrderHeaderRow = {
  id: string;
  shortcode: string;
  vendorId: string;
  vendorAccountId: string | null;
  vendorShortcode: string;
  vendorName: string;
  vendorAliases: string[] | null;
  orderDate: string;
  effectivePurchaserId: string | null;
  lifecycleDisposition: string;
  statedTotalMinor: string | number | null;
  sourceCurrency: string | null;
  sourceStatedTotalMinor: number | null;
  orderId: string | null;
  updatedAt: Date | string;
};

type CandidateLumpHeaderRow = {
  id: string;
  shortcode: string;
  vendorId: string;
  vendorShortcode: string;
  vendorName: string;
  vendorAliases: string[] | null;
  bankDate: string;
  effectivePurchaserId: string | null;
  statedTotalMinor: string | number | null;
  updatedAt: Date | string;
};

type DistinctIdentityPairRow = {
  subject: string;
  other: string;
};

const DUPLICATE_EXPENSE_FIELDS = {
  id: expense.id,
  purchaseId: expense.purchaseId,
  cost: expense.cost,
  date: expense.date,
  sourceCurrency: expense.sourceCurrency,
  sourceCostMinor: expense.sourceCostMinor,
  economicRole: expense.economicRole,
  lineKind: expense.lineKind,
  lineBasis: expense.lineBasis,
  future: expense.future,
  offsetsExpenseId: expense.offsetsExpenseId,
  bookingTransactionCode: expense.bookingTransactionCode,
  updatedAt: expense.updatedAt,
};

const LUMP_EXPENSE_FIELDS = {
  ...DUPLICATE_EXPENSE_FIELDS,
  productId: expense.productId,
  projectId: expense.projectId,
  spendingCategoryId: expense.spendingCategoryId,
};

const DUPLICATE_ALLOCATION_FIELDS = {
  id: financialTransactionAllocation.id,
  purchaseId: financialTransactionAllocation.purchaseId,
  transactionId: financialTransactionAllocation.transactionId,
  amountMinor: financialTransactionAllocation.amountMinor,
  confirmsMerchant: financialTransactionAllocation.confirmsMerchant,
  updatedAt: financialTransactionAllocation.updatedAt,
};

const TX_ALLOCATION_TOTAL_FIELDS = {
  transactionId: financialTransactionAllocation.transactionId,
  amountMinor: financialTransactionAllocation.amountMinor,
};

const DUPLICATE_TRANSACTION_FIELDS = {
  id: financialTransaction.id,
  shortcode: financialTransaction.shortcode,
  accountId: financialTransaction.accountId,
  amount: financialTransaction.amount,
  rawDescription: financialTransaction.rawDescription,
  status: financialTransaction.status,
  kind: financialTransaction.kind,
  ledgerTransferId: financialTransaction.ledgerTransferId,
  transactionDate: financialTransaction.transactionDate,
  postedDate: financialTransaction.postedDate,
  merchant: financialTransaction.merchant,
  updatedAt: financialTransaction.updatedAt,
  deletedAt: financialTransaction.deletedAt,
};

async function loadProtectedBankLumpExpenseIds(
  db: Database,
  expenseIds: readonly ExpenseId[],
): Promise<Set<string>> {
  if (expenseIds.length === 0) return new Set();
  const q = repositoryQueries(db);
  const subjects = expenseIds.map((id) => `expense:${id}`);
  const [auditRows, decisionRows, claims] = await Promise.all([
    q
      .select({ entityId: auditLog.entityId })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "expense"),
          sql`${auditLog.entityId} = ANY(${columnArrayParam(expenseIds)})`,
          eq(auditLog.action, "update"),
          ne(auditLog.channel, "system"),
        ),
      ),
    q
      .select({ subject: decisionCurrentState.subject })
      .from(decisionCurrentState)
      .where(
        and(
          eq(decisionCurrentState.channel, "assignment"),
          sql`${decisionCurrentState.subject} = ANY(${textArrayParam(subjects)})`,
          ne(decisionCurrentState.kind, "release"),
        ),
      ),
    q
      .select({ id: ledgerSourceClaim.expenseId })
      .from(ledgerSourceClaim)
      .where(
        and(
          sql`${ledgerSourceClaim.expenseId} = ANY(${columnArrayParam(expenseIds)})`,
          notDeleted(ledgerSourceClaim),
        ),
      ),
  ]);
  const protectedIds = new Set<string>(auditRows.map((r) => r.entityId));
  for (const claim of claims) if (claim.id) protectedIds.add(claim.id);
  for (const row of decisionRows) {
    if (row.subject.startsWith("expense:")) {
      protectedIds.add(row.subject.slice("expense:".length));
    }
  }
  return protectedIds;
}

type IntegrityDuplicateHooks = Awaited<
  ReturnType<typeof loadIntegrityProblemHooks>
>;

async function loadAuthoritativeUnsettledOrders(
  db: Database,
  orderPurchaseId: string | undefined,
  hooks: Pick<IntegrityDuplicateHooks, "computeAuthoritativeOrderCapacity">,
): Promise<DuplicateSettlementOrderInput[]> {
  // The full report need not load every settled order's line items.
  // For any graph accepted by computeAuthoritativeOrderCapacity, all live
  // allocations reduce incurred vendor spending unless a reimbursement
  // excludes one. Keep every such exception for the full policy below.
  // A focused review always reads the entire graph.
  const orderFilter = orderPurchaseId
    ? sql`AND p.id = ${orderPurchaseId}`
    : sql`AND EXISTS (
        SELECT 1 FROM "Expense" line
        WHERE line."purchaseId" = p.id AND ${notDeleted("line")}
        GROUP BY line."purchaseId"
        HAVING bool_or(line."economicRole" = ${expenseEconomicRoleSchema.enum.reimbursement})
          OR sum(line."costMinor") FILTER (
            WHERE NOT line.future AND line."economicRole" = ${expenseEconomicRoleSchema.enum.vendor}
          ) > coalesce((
            SELECT sum(a."amountMinor") FROM "FinancialTransactionAllocation" a
            WHERE a."purchaseId" = line."purchaseId" AND ${notDeleted("a")}
          ), 0)
      )`;
  const orderHeaderResult = await getDb(db)
    .execute<CandidateOrderHeaderRow>(sql`
    WITH merged_purchases AS MATERIALIZED (
      SELECT id, "mergedIntoId"
      FROM "Entity"
      WHERE kind = ${entitySchema.enum.purchase} AND "mergedIntoId" IS NOT NULL
    ), accepted_purchase_ids AS MATERIALIZED (
      SELECT DISTINCT coalesce(owner."mergedIntoId", o."purchaseId") AS purchase_id
      FROM "SourceOrderObservation" o
      LEFT JOIN merged_purchases owner ON owner.id = o."purchaseId"
      WHERE o."purchaseId" IS NOT NULL
      UNION
      SELECT DISTINCT coalesce(owner."mergedIntoId", (reimport.value->>'purchaseId')::uuid) AS purchase_id
      FROM "Decision" reimport
      LEFT JOIN merged_purchases owner ON owner.id = (reimport.value->>'purchaseId')::uuid
      WHERE reimport.channel = ${decisionChannel.enum.assignment}
        AND reimport.field = 'reimport-purchase'
        AND reimport.kind = ${decisionKind.enum.set}
        AND reimport.value->>'observationId' IS NOT NULL
    )
    SELECT
      p.id::text AS id,
      p.shortcode,
      p."vendorId"::text AS "vendorId",
      p."vendorAccountId"::text AS "vendorAccountId",
      v.shortcode AS "vendorShortcode",
      v.name AS "vendorName",
      v.aliases AS "vendorAliases",
      p.date::text AS "orderDate",
      coalesce(p."purchaserOverrideId", va."ledgerPartyId")::text AS "effectivePurchaserId",
      p."lifecycleDisposition" AS "lifecycleDisposition",
      p."statedTotalMinor" AS "statedTotalMinor",
      p."sourceCurrency" AS "sourceCurrency",
      p."sourceStatedTotalMinor" AS "sourceStatedTotalMinor",
      p."orderId" AS "orderId",
      p."updatedAt" AS "updatedAt"
    FROM "Purchase" p
    JOIN "Vendor" v ON v.id = p."vendorId" AND ${notDeleted("v")}
    LEFT JOIN "VendorAccount" va ON va.id = p."vendorAccountId" AND ${notDeleted("va")}
    LEFT JOIN accepted_purchase_ids ap ON ap.purchase_id = p.id
    WHERE ${notDeleted("p")}
      AND p."lifecycleDisposition" <> ${purchaseLifecycleDisposition.enum.cancelled}
      AND p.date IS NOT NULL
      AND (p."orderId" IS NOT NULL OR ap.purchase_id IS NOT NULL)
      AND EXISTS (
        SELECT 1 FROM "Expense" e
        WHERE e."purchaseId" = p.id
          AND ${notDeleted("e")}
          AND e."lineBasis" = ${expenseLineBasisSchema.enum.item_line}
      )
      ${orderFilter}
  `);

  if (orderHeaderResult.rows.length === 0) return [];

  const q = repositoryQueries(db);
  const candidateOrderIds = orderHeaderResult.rows.map((row) =>
    parseEntityId("purchase", row.id),
  );

  const [orderExpenses, orderAllocs, orderPaymentEvidences, orderAccountLinks] =
    await Promise.all([
      q
        .select(DUPLICATE_EXPENSE_FIELDS)
        .from(expense)
        .where(
          and(
            sql`${expense.purchaseId} = ANY(${columnArrayParam(candidateOrderIds)})`,
            notDeleted(expense),
          ),
        ),
      q
        .select(DUPLICATE_ALLOCATION_FIELDS)
        .from(financialTransactionAllocation)
        .where(
          and(
            sql`${financialTransactionAllocation.purchaseId} = ANY(${columnArrayParam(candidateOrderIds)})`,
            notDeleted(financialTransactionAllocation),
          ),
        ),
      q
        .select({
          purchaseId: purchasePaymentEvidence.purchaseId,
          cardLastFour: purchasePaymentEvidence.cardLastFour,
        })
        .from(purchasePaymentEvidence)
        .where(
          and(
            sql`${purchasePaymentEvidence.purchaseId} = ANY(${columnArrayParam(candidateOrderIds)})`,
            notDeleted(purchasePaymentEvidence),
          ),
        ),
      q
        .select({
          purchaseId: entityLink.fromEntityId,
          accountId: entityLink.toEntityId,
        })
        .from(entityLink)
        .where(
          and(
            eq(entityLink.kind, "purchasePaymentAccount"),
            sql`${entityLink.fromEntityId} = ANY(${columnArrayParam(candidateOrderIds)})`,
            notDeleted(entityLink),
          ),
        ),
    ]);

  const orderTxIds = [...new Set(orderAllocs.map((row) => row.transactionId))];
  const [orderLinkedTxs, orderTxAllAllocs] =
    orderTxIds.length > 0
      ? await Promise.all([
          // includes-deleted: capacity checks inspect deleted flag explicitly.
          q
            .select(DUPLICATE_TRANSACTION_FIELDS)
            .from(financialTransaction)
            .where(
              sql`${financialTransaction.id} = ANY(${columnArrayParam(orderTxIds)})`,
            ),
          q
            .select(TX_ALLOCATION_TOTAL_FIELDS)
            .from(financialTransactionAllocation)
            .where(
              and(
                sql`${financialTransactionAllocation.transactionId} = ANY(${columnArrayParam(orderTxIds)})`,
                notDeleted(financialTransactionAllocation),
              ),
            ),
        ])
      : [[], []];

  const orderAccountIds = [
    ...new Set(orderLinkedTxs.map((row) => row.accountId)),
  ];
  const orderAccounts =
    orderAccountIds.length > 0
      ? // includes-deleted: capacity checks inspect accountDeleted flag explicitly.
        await q
          .select({
            id: financialAccount.id,
            deletedAt: financialAccount.deletedAt,
          })
          .from(financialAccount)
          .where(
            sql`${financialAccount.id} = ANY(${columnArrayParam(orderAccountIds)})`,
          )
      : [];

  const orderTxById = new Map(orderLinkedTxs.map((row) => [row.id, row]));
  const orderAccountDeletedById = new Map(
    orderAccounts.map((row) => [row.id, row.deletedAt !== null]),
  );
  const orderAllocatedByTxId = new Map<string, bigint>();
  for (const alloc of orderTxAllAllocs) {
    orderAllocatedByTxId.set(
      alloc.transactionId,
      (orderAllocatedByTxId.get(alloc.transactionId) ?? 0n) + alloc.amountMinor,
    );
  }

  const orderExpensesByPurchase = new Map<string, typeof orderExpenses>();
  for (const row of orderExpenses) {
    if (!row.purchaseId) continue;
    const list = orderExpensesByPurchase.get(row.purchaseId) ?? [];
    list.push(row);
    orderExpensesByPurchase.set(row.purchaseId, list);
  }
  const orderAllocsByPurchase = new Map<string, typeof orderAllocs>();
  for (const row of orderAllocs) {
    const list = orderAllocsByPurchase.get(row.purchaseId) ?? [];
    list.push(row);
    orderAllocsByPurchase.set(row.purchaseId, list);
  }
  const orderCardsByPurchase = new Map<string, Set<string>>();
  for (const row of orderPaymentEvidences) {
    if (!row.purchaseId || !row.cardLastFour) continue;
    const cards = orderCardsByPurchase.get(row.purchaseId) ?? new Set();
    cards.add(row.cardLastFour);
    orderCardsByPurchase.set(row.purchaseId, cards);
  }
  const orderAccountsByPurchase = new Map<string, Set<string>>();
  for (const row of orderAccountLinks) {
    const accounts = orderAccountsByPurchase.get(row.purchaseId) ?? new Set();
    accounts.add(row.accountId);
    orderAccountsByPurchase.set(row.purchaseId, accounts);
  }

  const negativeOrderExpenseIds = orderExpenses
    .filter(
      (e) =>
        (e.cost !== null && e.cost < 0n) ||
        (e.sourceCostMinor !== null && e.sourceCostMinor < 0),
    )
    .map((e) => e.id);
  const orderClaimDatesByExpenseId = new Map<string, string[]>();
  if (negativeOrderExpenseIds.length > 0) {
    const claimRows = await q
      .select({
        expenseId: ledgerSourceClaim.expenseId,
        occurredOn: sql<
          string | null
        >`(${ledgerSourceClaim.normalizedEvidence}->>'occurredOn')`,
      })
      .from(ledgerSourceClaim)
      .where(
        and(
          sql`${ledgerSourceClaim.expenseId} = ANY(${columnArrayParam(negativeOrderExpenseIds)})`,
          notDeleted(ledgerSourceClaim),
          sql`(${ledgerSourceClaim.normalizedEvidence}->>'occurredOn') IS NOT NULL`,
        ),
      );
    for (const claim of claimRows) {
      if (!claim.expenseId || !claim.occurredOn) continue;
      const list = orderClaimDatesByExpenseId.get(claim.expenseId) ?? [];
      list.push(claim.occurredOn);
      orderClaimDatesByExpenseId.set(claim.expenseId, list);
    }
  }

  const orders: DuplicateSettlementOrderInput[] = [];
  for (const row of orderHeaderResult.rows) {
    const pExpenses = orderExpensesByPurchase.get(row.id) ?? [];
    const pAllocs = orderAllocsByPurchase.get(row.id) ?? [];

    const capacity = hooks.computeAuthoritativeOrderCapacity({
      purchaseDate: row.orderDate,
      statedTotalMinor:
        row.statedTotalMinor === null ? null : BigInt(row.statedTotalMinor),
      sourceCurrency: row.sourceCurrency,
      sourceStatedTotalMinor: row.sourceStatedTotalMinor,
      lines: pExpenses.map((e) => ({
        costMinor: e.cost,
        lineKind: e.lineKind,
        future: e.future,
        economicRole: e.economicRole,
        bookingTransactionCode: e.bookingTransactionCode,
        date: e.date,
        sourceCurrency: e.sourceCurrency,
        sourceCostMinor: e.sourceCostMinor,
        claimDates: orderClaimDatesByExpenseId.get(e.id) ?? [],
        offsetsExpenseId: e.offsetsExpenseId,
      })),
      settlements: pAllocs.map((a) => {
        const linked = orderTxById.get(a.transactionId);
        return {
          transactionId: a.transactionId,
          transactionCode: linked?.shortcode ?? "",
          amountMinor: a.amountMinor,
          transactionAmountMinor: linked?.amount ?? 0n,
          allocatedMinor: orderAllocatedByTxId.get(a.transactionId) ?? 0n,
          deleted: !linked || linked.deletedAt !== null,
          accountDeleted: linked
            ? (orderAccountDeletedById.get(linked.accountId) ?? true)
            : true,
          status: linked?.status ?? "void",
          ledgerTransferId: linked?.ledgerTransferId ?? null,
          kind: linked?.kind ?? "other",
        };
      }),
    });
    if (!capacity) continue;

    orders.push({
      id: row.id,
      shortcode: row.shortcode,
      vendorId: row.vendorId,
      vendorAccountId: row.vendorAccountId,
      vendorShortcode: row.vendorShortcode,
      vendorName: row.vendorName,
      vendorAliases: row.vendorAliases ?? [],
      date: row.orderDate,
      effectivePurchaserId: row.effectivePurchaserId,
      orderTotalMinor: capacity.orderTotalMinor,
      settledMinor: capacity.settledMinor,
      lifecycleDisposition: row.lifecycleDisposition,
      statedTotalMinor:
        row.statedTotalMinor === null ? null : Number(row.statedTotalMinor),
      orderId: row.orderId,
      updatedAt:
        row.updatedAt instanceof Date
          ? row.updatedAt.toISOString()
          : String(row.updatedAt),
      paymentCardLastFours: [...(orderCardsByPurchase.get(row.id) ?? [])],
      paymentAccountIds: [...(orderAccountsByPurchase.get(row.id) ?? [])],
      expenses: pExpenses.map((e) => ({
        id: e.id,
        costMinor: e.cost === null ? null : e.cost.toString(),
        economicRole: e.economicRole,
        lineKind: e.lineKind,
        lineBasis: e.lineBasis,
        future: e.future,
        offsetsExpenseId: e.offsetsExpenseId,
        bookingTransactionCode: e.bookingTransactionCode,
        updatedAt: e.updatedAt.toISOString(),
      })),
      allocations: pAllocs.map((a) => {
        const linked = orderTxById.get(a.transactionId);
        return {
          id: a.id,
          transactionId: a.transactionId,
          amountMinor: a.amountMinor.toString(),
          transactionAmountMinor: linked ? linked.amount.toString() : null,
          confirmsMerchant: a.confirmsMerchant,
          transactionDate: linked?.transactionDate ?? null,
          postedDate: linked?.postedDate ?? null,
          merchant: linked?.merchant ?? null,
          status: linked?.status ?? "void",
          kind: linked?.kind ?? "other",
          accountId: linked?.accountId ?? null,
          updatedAt: a.updatedAt.toISOString(),
          transactionUpdatedAt: linked ? linked.updatedAt.toISOString() : null,
        };
      }),
    });
  }
  return orders;
}

async function loadEligibleBankLumps(
  db: Database,
  lumpHeaders: readonly CandidateLumpHeaderRow[],
  hooks: Pick<
    IntegrityDuplicateHooks,
    "countsAsPosted" | "isReplaceableBankLumpPurchase"
  >,
): Promise<DuplicateSettlementBankLumpInput[]> {
  if (lumpHeaders.length === 0) return [];
  const q = repositoryQueries(db);
  const candidateLumpIds: PurchaseId[] = lumpHeaders.map((row) =>
    parseEntityId("purchase", row.id),
  );
  const [lumpExpenses, lumpAllocs] = await Promise.all([
    q
      .select(LUMP_EXPENSE_FIELDS)
      .from(expense)
      .where(
        and(
          sql`${expense.purchaseId} = ANY(${columnArrayParam(candidateLumpIds)})`,
          notDeleted(expense),
        ),
      ),
    q
      .select(DUPLICATE_ALLOCATION_FIELDS)
      .from(financialTransactionAllocation)
      .where(
        and(
          sql`${financialTransactionAllocation.purchaseId} = ANY(${columnArrayParam(candidateLumpIds)})`,
          notDeleted(financialTransactionAllocation),
        ),
      ),
  ]);

  const lumpTxIds = [...new Set(lumpAllocs.map((row) => row.transactionId))];
  const [lumpTxs, allAllocsOnLumpTxs, protectedLumpExpenseIds] =
    await Promise.all([
      lumpTxIds.length > 0
        ? q
            .select(DUPLICATE_TRANSACTION_FIELDS)
            .from(financialTransaction)
            .where(
              sql`${financialTransaction.id} = ANY(${columnArrayParam(lumpTxIds)})`,
            )
        : [],
      lumpTxIds.length > 0
        ? q
            .select(TX_ALLOCATION_TOTAL_FIELDS)
            .from(financialTransactionAllocation)
            .where(
              and(
                sql`${financialTransactionAllocation.transactionId} = ANY(${columnArrayParam(lumpTxIds)})`,
                notDeleted(financialTransactionAllocation),
              ),
            )
        : [],
      loadProtectedBankLumpExpenseIds(
        db,
        lumpExpenses.map((row) => row.id),
      ),
    ]);

  const lumpAccountIds: FinancialAccountId[] = [
    ...new Set(lumpTxs.map((row) => row.accountId)),
  ];
  const lumpAccounts =
    lumpAccountIds.length > 0
      ? await q
          .select({
            id: financialAccount.id,
            deletedAt: financialAccount.deletedAt,
            cardNumbers: financialAccount.cardNumbers,
          })
          .from(financialAccount)
          .where(
            sql`${financialAccount.id} = ANY(${columnArrayParam(lumpAccountIds)})`,
          )
      : [];

  const lumpTxById = new Map(lumpTxs.map((row) => [row.id, row]));
  const lumpAccountById = new Map(lumpAccounts.map((row) => [row.id, row]));
  const lumpTxAllocStats = new Map<
    string,
    { count: number; totalMinor: bigint }
  >();
  for (const row of allAllocsOnLumpTxs) {
    const stats = lumpTxAllocStats.get(row.transactionId) ?? {
      count: 0,
      totalMinor: 0n,
    };
    stats.count += 1;
    stats.totalMinor += row.amountMinor;
    lumpTxAllocStats.set(row.transactionId, stats);
  }

  const lumpExpensesByPurchase = new Map<string, typeof lumpExpenses>();
  for (const row of lumpExpenses) {
    if (!row.purchaseId) continue;
    const list = lumpExpensesByPurchase.get(row.purchaseId) ?? [];
    list.push(row);
    lumpExpensesByPurchase.set(row.purchaseId, list);
  }
  const lumpAllocsByPurchase = new Map<string, typeof lumpAllocs>();
  for (const row of lumpAllocs) {
    const list = lumpAllocsByPurchase.get(row.purchaseId) ?? [];
    list.push(row);
    lumpAllocsByPurchase.set(row.purchaseId, list);
  }

  const bankLumps: DuplicateSettlementBankLumpInput[] = [];
  for (const row of lumpHeaders) {
    const ownExpenses = lumpExpensesByPurchase.get(row.id) ?? [];
    const ownAllocs = lumpAllocsByPurchase.get(row.id) ?? [];

    if (ownAllocs.length !== 1 || ownExpenses.length !== 1) continue;
    const soleAlloc = ownAllocs[0]!;
    const soleExpense = ownExpenses[0]!;
    if (soleAlloc.amountMinor <= 0n) continue;

    const linkedTx = lumpTxById.get(soleAlloc.transactionId);
    const account = linkedTx ? lumpAccountById.get(linkedTx.accountId) : null;
    const txStats = linkedTx ? lumpTxAllocStats.get(linkedTx.id) : null;
    const validSingleTx =
      linkedTx !== undefined &&
      linkedTx.deletedAt === null &&
      hooks.countsAsPosted(linkedTx) &&
      linkedTx.kind === "purchase" &&
      linkedTx.ledgerTransferId === null &&
      linkedTx.amount > 0n &&
      linkedTx.amount === soleAlloc.amountMinor &&
      account !== null &&
      account !== undefined &&
      account.deletedAt === null &&
      txStats !== null &&
      txStats !== undefined &&
      txStats.count === 1 &&
      txStats.totalMinor === linkedTx.amount;
    if (!validSingleTx) continue;

    if (
      soleExpense.cost === null ||
      soleExpense.economicRole !== expenseEconomicRoleSchema.enum.vendor ||
      soleExpense.future ||
      soleExpense.offsetsExpenseId !== null ||
      soleExpense.cost !== soleAlloc.amountMinor ||
      soleExpense.lineBasis !== expenseLineBasisSchema.enum.allocation ||
      soleExpense.bookingTransactionCode !== linkedTx.shortcode
    ) {
      continue;
    }

    const txDate =
      linkedTx.transactionDate ?? linkedTx.postedDate ?? row.bankDate;
    const accountCards = cardLastFoursOn(account.cardNumbers, txDate);

    bankLumps.push({
      id: row.id,
      shortcode: row.shortcode,
      vendorId: row.vendorId,
      vendorShortcode: row.vendorShortcode,
      vendorName: row.vendorName,
      vendorAliases: row.vendorAliases ?? [],
      merchantLabels: linkedTx.merchant ? [linkedTx.merchant] : [],
      transactionIds: [linkedTx.id],
      date: row.bankDate,
      effectivePurchaserId: row.effectivePurchaserId,
      bankTotalMinor: Number(soleAlloc.amountMinor),
      accountId: linkedTx.accountId,
      accountCardLastFours: accountCards,
      exactOnly: linkedTx.status !== financialTransactionStatus.enum.posted,
      ...(!hooks.isReplaceableBankLumpPurchase(
        ownExpenses,
        protectedLumpExpenseIds,
      ) && { edited: soleExpense }),
      statement: linkedTx.rawDescription,
      statedTotalMinor:
        row.statedTotalMinor === null ? null : Number(row.statedTotalMinor),
      updatedAt:
        row.updatedAt instanceof Date
          ? row.updatedAt.toISOString()
          : String(row.updatedAt),
      expenses: [
        {
          id: soleExpense.id,
          costMinor: soleExpense.cost.toString(),
          economicRole: soleExpense.economicRole,
          lineKind: soleExpense.lineKind,
          lineBasis: soleExpense.lineBasis,
          future: soleExpense.future,
          offsetsExpenseId: soleExpense.offsetsExpenseId,
          bookingTransactionCode: soleExpense.bookingTransactionCode,
          updatedAt: soleExpense.updatedAt.toISOString(),
        },
      ],
      allocations: [
        {
          id: soleAlloc.id,
          transactionId: soleAlloc.transactionId,
          amountMinor: soleAlloc.amountMinor.toString(),
          transactionAmountMinor: linkedTx.amount.toString(),
          confirmsMerchant: soleAlloc.confirmsMerchant,
          transactionDate: linkedTx.transactionDate,
          postedDate: linkedTx.postedDate,
          merchant: linkedTx.merchant,
          status: linkedTx.status,
          kind: linkedTx.kind,
          accountId: linkedTx.accountId,
          updatedAt: soleAlloc.updatedAt.toISOString(),
          transactionUpdatedAt: linkedTx.updatedAt.toISOString(),
        },
      ],
    });
  }
  return bankLumps;
}

function parseDistinctIdentityPairs(rows: readonly DistinctIdentityPairRow[]) {
  const distinctPurchasePairs = new Set<string>();
  const distinctTxPurchasePairs = new Set<string>();
  const distinctVendorPairs = new Set<string>();
  for (const row of rows) {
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
  return {
    distinctPurchasePairs,
    distinctTxPurchasePairs,
    distinctVendorPairs,
  };
}

/**
 * Loads unsettled or partially settled itemized accepted-order Purchases using
 * authoritative `availableSpendingMinor` capacity, and orders that have a number
 * but no total, line or payment yet, and groups candidate
 * single-transaction replaceable bank-booked lump Purchases, honoring current
 * `DecisionCurrentState` `distinct` decisions.
 */
export async function findUnsettledOrdersWithBankDuplicatesDetailed(
  db: Database,
  options?: {
    orderPurchaseId?: string;
    config?: GroupedDuplicateSettlementConfig;
  },
): Promise<GroupedDuplicateSettlementResult[]> {
  const hooks = await loadIntegrityProblemHooks();
  const [unsettled, empty] = await Promise.all([
    loadAuthoritativeUnsettledOrders(db, options?.orderPurchaseId, hooks),
    hooks.loadEmptyOrders(db, options?.orderPurchaseId),
  ]);
  const orders = [...unsettled, ...empty];
  if (orders.length === 0) return [];

  const standardWindowDays =
    options?.config?.standardWindowDays ?? STANDARD_DUPLICATE_WINDOW_DAYS;
  const delayedForwardWindowDays =
    options?.config?.delayedForwardWindowDays ?? DELAYED_FORWARD_WINDOW_DAYS;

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
  const windows = orders.map((order) =>
    bankWindow(order, standardWindowDays, delayedForwardWindowDays),
  );

  const [lumpHeaderResult, distinctResult] = await Promise.all([
    getDb(db).execute<CandidateLumpHeaderRow>(sql`
      WITH bank_windows AS MATERIALIZED (
        SELECT * FROM jsonb_to_recordset(${JSON.stringify(windows)}::jsonb)
          AS w(earliest date, latest date, purchaser uuid, ceiling numeric)
      ), merged_purchases AS MATERIALIZED (
        SELECT id, "mergedIntoId"
        FROM "Entity"
        WHERE kind = ${entitySchema.enum.purchase} AND "mergedIntoId" IS NOT NULL
      ), accepted_purchase_ids AS MATERIALIZED (
        SELECT DISTINCT coalesce(owner."mergedIntoId", o."purchaseId") AS purchase_id
        FROM "SourceOrderObservation" o
        LEFT JOIN merged_purchases owner ON owner.id = o."purchaseId"
        WHERE o."purchaseId" IS NOT NULL
        UNION
        SELECT DISTINCT coalesce(owner."mergedIntoId", (reimport.value->>'purchaseId')::uuid) AS purchase_id
        FROM "Decision" reimport
        LEFT JOIN merged_purchases owner ON owner.id = (reimport.value->>'purchaseId')::uuid
        WHERE reimport.channel = ${decisionChannel.enum.assignment}
          AND reimport.field = 'reimport-purchase'
          AND reimport.kind = ${decisionKind.enum.set}
          AND reimport.value->>'observationId' IS NOT NULL
      )
      SELECT
        p.id::text AS id,
        p.shortcode,
        p."vendorId"::text AS "vendorId",
        v.shortcode AS "vendorShortcode",
        v.name AS "vendorName",
        v.aliases AS "vendorAliases",
        p.date::text AS "bankDate",
        coalesce(p."purchaserOverrideId", va."ledgerPartyId")::text AS "effectivePurchaserId",
        p."statedTotalMinor" AS "statedTotalMinor",
        p."updatedAt" AS "updatedAt"
      FROM "Purchase" p
      JOIN "Vendor" v ON v.id = p."vendorId" AND ${notDeleted("v")}
      LEFT JOIN "VendorAccount" va ON va.id = p."vendorAccountId" AND ${notDeleted("va")}
      LEFT JOIN accepted_purchase_ids ap ON ap.purchase_id = p.id
      WHERE ${notDeleted("p")}
        AND p."lifecycleDisposition" <> ${purchaseLifecycleDisposition.enum.cancelled}
        AND p."orderId" IS NULL
        AND p.date IS NOT NULL
        AND p.date >= ${minBankDate}::date
        AND p.date <= ${maxBankDate}::date
        AND ap.purchase_id IS NULL
        AND EXISTS (
          SELECT 1
          FROM "FinancialTransactionAllocation" fta
          JOIN "FinancialTransaction" ft
            ON ft.id = fta."transactionId"
           AND ${notDeleted("ft")}
           AND ft.status IN (${financialTransactionStatus.enum.posted}, ${financialTransactionStatus.enum.observed})
           AND ft.kind = ${financialTransactionKind.enum.purchase}
           AND ft."ledgerTransferId" IS NULL
           AND ft."amountMinor" = fta."amountMinor"
          JOIN bank_windows w ON p.date BETWEEN w.earliest AND w.latest
            AND (w.purchaser IS NULL OR coalesce(p."purchaserOverrideId", va."ledgerPartyId") IS NULL
              OR w.purchaser = coalesce(p."purchaserOverrideId", va."ledgerPartyId"))
            AND fta."amountMinor" BETWEEN 1 AND w.ceiling
          WHERE fta."purchaseId" = p.id
            AND ${notDeleted("fta")}
            AND NOT EXISTS (
              SELECT 1
              FROM "FinancialTransactionAllocation" other_fta
              WHERE other_fta."purchaseId" = p.id
                AND other_fta.id <> fta.id
                AND ${notDeleted("other_fta")}
            )
            AND NOT EXISTS (
              SELECT 1
              FROM "FinancialTransactionAllocation" tx_fta
              WHERE tx_fta."transactionId" = ft.id
                AND tx_fta.id <> fta.id
                AND ${notDeleted("tx_fta")}
            )
            AND EXISTS (
              SELECT 1
              FROM "Expense" e
              WHERE e."purchaseId" = p.id
                AND ${notDeleted("e")}
                AND e."economicRole" = ${expenseEconomicRoleSchema.enum.vendor}
                AND NOT e.future
                AND e."offsetsExpenseId" IS NULL
                AND e."costMinor" = fta."amountMinor"
                AND e."bookingTransactionCode" = ft.shortcode
                AND NOT EXISTS (
                  SELECT 1
                  FROM "Expense" other_e
                  WHERE other_e."purchaseId" = p.id
                    AND other_e.id <> e.id
                    AND ${notDeleted("other_e")}
                )
            )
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

  // Limit intermediate expense and transaction rows in memory. Group only
  // after collecting every batch so competing charges remain visible.
  const bankLumps: DuplicateSettlementBankLumpInput[] = [];
  const batchSize = 2048;
  for (let i = 0; i < lumpHeaderResult.rows.length; i += batchSize) {
    bankLumps.push(
      ...(await loadEligibleBankLumps(
        db,
        lumpHeaderResult.rows.slice(i, i + batchSize),
        hooks,
      )),
    );
  }
  if (bankLumps.length === 0) return [];

  const {
    distinctPurchasePairs,
    distinctTxPurchasePairs,
    distinctVendorPairs,
  } = parseDistinctIdentityPairs(distinctResult.rows);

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
