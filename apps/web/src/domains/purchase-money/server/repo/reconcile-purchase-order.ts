import { systemActor, type ActorContext } from "@cubby/schemas/context";
import type { AuditProvenance } from "@cubby/schemas/field-provenance";
import { cardLastFoursOn } from "@cubby/schemas/financial-account";
import { financialAccountIdentityKind } from "@cubby/schemas/financial-account-fields";
import {
  financialTransactionSettlementViolation,
  type FinancialTransactionKind,
} from "@cubby/schemas/financial-transaction";
import {
  parseEntityId,
  parseShortcodeFor,
  type EntityId,
  type ExpenseId,
  type LedgerPartyId,
  type PurchaseId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import {
  importExtractionReviewReason,
  isBrowserReviewHeld,
} from "@cubby/schemas/purchase-import";
import { retailerIntakeKey } from "@cubby/schemas/retailer-intake";
import { statementMerchantKey } from "@cubby/schemas/statement-answers";
import { tradeSchema } from "@cubby/schemas/task-fields";
import { minorToMoney, moneyToMinor } from "@cubby/schemas/values/money";
import { generateShortcode } from "@cubby/schemas/values/shortcode";
import {
  and,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";

import { readExactOrderLinkCandidates } from "~/domains/email/server/repo/email-purchase-links";
import { reconcileEmail } from "~/domains/email/server/repo/reconcile-email";
import { removeExpenseChildren } from "~/domains/expense/server/repo/remove-children";
import {
  financialAccountPurchaser,
  soleCardAccess,
} from "~/domains/financial-account/server/policy/purchaser";
import { allocationSetViolation } from "~/domains/financial-transaction/server/policy/allocation-set";
import { bookingAction } from "~/domains/financial-transaction/server/policy/booking-action";
import { statementBookingRows } from "~/domains/financial-transaction/server/policy/booking-rows";
import {
  availableSpendingMinor,
  capacityRefundPairs,
  type CapacityRead,
} from "~/domains/financial-transaction/server/policy/recorded-spending";
import { isRefundPairedLine } from "~/domains/financial-transaction/server/policy/refund-paired";
import {
  opposesSettlementDirection,
  purchaseSettlementDirection,
  type SettlementDirection,
} from "~/domains/financial-transaction/server/policy/settlement-direction";
import { POSTING_WINDOW_DAYS } from "~/domains/financial-transaction/server/policy/settlement-window";
import { transactionSettlementConflicts } from "~/domains/financial-transaction/server/repo/settlement-conflicts";
import {
  dismissNeedsYouByDedupeKey,
  dismissNeedsYouForRecord,
  upsertNeedsYouQuestion,
} from "~/domains/needs-you/server/repo/needs-you";
import {
  loadSellerVendor,
  resolveProvenOrderLineProducts,
} from "~/domains/purchase-import/server/repo/order-line-proof";
import {
  planLineMatch,
  restatesRecordedLines,
} from "~/domains/purchase-money/server/policy/accepted-source";
import {
  originalItemFacts,
  sameLineTitle,
} from "~/domains/purchase-money/server/policy/import-lines";
import { orderBookingInput } from "~/domains/purchase-money/server/policy/order-booking";
import {
  canonicalOrderId,
  checkPurchaseMergeSet,
  normalizeOrderKey,
  ORDER_ID_REUSE_DAYS,
  receiptPhotoTargetField,
} from "~/domains/purchase-money/server/policy/order-identity";
import {
  canRefineOrderPrincipals,
  orderAuthorityRank,
} from "~/domains/purchase-money/server/policy/order-source-descriptors";
import {
  shipmentCharge,
  statementOrderReference,
  uniqueShipmentLines,
} from "~/domains/purchase-money/server/policy/partial-settlement";
import {
  orderEventKey,
  orderIdentityTokens,
  orderPaymentKeys,
  orderSourceHeadField,
  reviewedOrderHead,
  sameOrderOriginal,
} from "~/domains/purchase-money/server/policy/payment-keys";
import {
  completePaymentMatches,
  matchesPaymentCharge,
  matchesPaymentEvidenceCharge,
  paymentEvidenceMerchant,
  paymentEvidenceTarget,
  type ChargeMatchRead,
  type PaymentEvidenceMatchRead,
  type PaymentMatchRead,
} from "~/domains/purchase-money/server/policy/payment-match";
import { isMoreSpecificSiblingVendor } from "~/domains/purchase-money/server/policy/sibling-retailers";
import { reclaimableLineRecords } from "~/domains/purchase-money/server/repo/deleted-purchase-reimport";
import {
  purchaseForOrderAliases,
  retainOrderAliases,
} from "~/domains/purchase-money/server/repo/order-aliases";
import { orderClaimPurchaseKey } from "~/domains/purchase-money/server/repo/order-evidence";
import {
  findVendorOrderOwner,
  vendorOrderIdsSql,
  vendorOrderOwners,
} from "~/domains/purchase-money/server/repo/order-identity";
import { orderObservationsNaming } from "~/domains/purchase-money/server/repo/order-observation-keys";
import { PAYMENT_REVIEW_QUESTIONS } from "~/domains/purchase-money/server/repo/payment-match";
import {
  loadSiblingVendorIds,
  loadVendorDomains,
} from "~/domains/purchase-money/server/repo/sibling-vendors";
import { loadVendorAccountOwners } from "~/domains/vendor-account/server/repo/vendor-account-owners";
import { vendorNameResolution } from "~/domains/vendor/server/policy/vendor-identity";
import { plainDateDaysBetween, shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import {
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withKernelApply } from "~/server/db/kernel-apply-context";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  repositoryQueries,
  repositoryTransaction,
} from "~/server/db/repository-access.boundary";
import { entityIdentity, ledgerSourceClaim } from "~/server/db/retained-tables";
import {
  auditLog,
  email,
  entityAttachment,
  entityExternalId,
  expense,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  importSourceClaim,
  inventoryEntry,
  ledgerParty,
  purchase,
  purchasePaymentEvidence,
  searchDocument,
  shipment,
  sourceOrderObservation,
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { loadReceiptProductAutoCreateHooks } from "~/server/entity-kernel/plugins";
import { insertPayloadWithIdentity } from "~/server/entity-kernel/repo/entity-identity-writer";
import {
  computeChanges,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";

const DEFAULT_MATCH_WINDOW_DAYS = 14;
const RECEIPT_DATE_NOTE =
  "Order date uses email receipt time because the confirmation supplies no order date.";
const NON_MONEY_CANCELLATION_FIELDS = new Set([
  "notes",
  "spendingCategoryId",
  "projectId",
  "defaultProjectId",
  "trade",
  "defaultTrade",
  "costType",
  "name",
  "url",
]);
const BANK_SPENDING_KINDS = new Set<FinancialTransactionKind>([
  "purchase",
  "fee",
  "refund",
]);
const ISSUER_CARD_FEE_RE =
  /^(foreign transaction fee|annual membership fee|renewal membership fee|membership fee|return payment fee|monthly service fee)$/iu;

export type OrderReconcileGap = {
  kind: "decision" | "unsupported" | "evidence" | "time";
  input: string;
  actor: string;
  workClass: string;
  holdKind: string | null;
  cause: string;
  roster: string;
  since: string;
  until: string | null;
  actions: readonly unknown[];
  inputHash: string | null;
};

export type OrderRelatedPaymentOutcome = {
  paymentKey: string;
  gap: OrderReconcileGap;
};

export type ReconcilePurchaseOrderTarget =
  | { kind: "order"; observationId: string }
  | { kind: "transaction"; transactionId: string };

export type ReconcilePurchaseOrderOptions = {
  actor?: ActorContext;
  /** Override date window (days) for matching Purchases to bank transactions/orders. */
  windowDays?: number;
};

/** The `noop` reason of an observation a member has not released yet. */
export const BROWSER_REVIEW_HOLD =
  importExtractionReviewReason.enum.browser_review_hold;

export type ReconcilePurchaseOrderResult =
  | {
      kind: "noop";
      reason: string;
      purchaseId?: string;
      purchaseShortcode?: string;
      purchaseIds?: string[];
      paymentOutcomes?: OrderRelatedPaymentOutcome[];
    }
  | {
      kind: "allocated_existing";
      purchaseId: string;
      purchaseShortcode: string;
      transactionId: string;
      allocationId: string;
    }
  | {
      kind: "created_from_transaction";
      purchaseId: string;
      purchaseShortcode: string;
      expenseId: string;
      transactionId: string;
      allocationId: string;
    }
  | {
      kind: "created_from_order";
      purchaseId: string;
      purchaseShortcode: string;
      createdExpenseIds: string[];
      matchedTransactionIds: string[];
      paymentOutcomes?: OrderRelatedPaymentOutcome[];
    }
  | {
      kind: "enriched_bank_purchase";
      purchaseId: string;
      purchaseShortcode: string;
      replacedExpenseId: string;
      createdExpenseIds: string[];
      paymentOutcomes?: OrderRelatedPaymentOutcome[];
    }
  | {
      kind: "merged_duplicate";
      purchaseId: string;
      purchaseShortcode: string;
      mergedPurchaseId: string;
      mergedPurchaseShortcode: string;
      transferredAllocations: number;
      paymentOutcomes?: OrderRelatedPaymentOutcome[];
    }
  | {
      kind: "ambiguous";
      candidatePurchaseIds: string[];
      transactionId?: string;
      observationId?: string;
    }
  | {
      kind: "conflict";
      reason: string;
      purchaseId?: string;
      purchaseShortcode?: string;
      observationId: string;
      disagreements?: string[];
      gaps?: OrderReconcileGap[];
      paymentOutcomes?: OrderRelatedPaymentOutcome[];
    }
  | {
      kind: "conservation_mismatch";
      reason: string;
      expectedMinor: bigint | null;
      actualMinor: bigint | null;
      purchaseId?: string;
      transactionId?: string;
      observationId?: string;
    };

export type PurchaseEnrichmentExisting = {
  orderId: string | null;
  statedTotal: bigint | null;
  vendorAccountId: EntityId<"vendorAccount"> | null;
  date: string | null;
  purchaserOverrideId: LedgerPartyId | null;
  sourceCurrency: string | null;
  sourceStatedTotalMinor: number | null;
};

export type PurchaseEnrichmentIncoming = {
  authority: "bank" | "order";
  orderId?: string | null;
  statedTotal?: bigint | null;
  vendorAccountId?: EntityId<"vendorAccount"> | null;
  date?: string | null;
  purchaserOverrideId?: LedgerPartyId | null;
  sourceCurrency?: string | null;
  sourceStatedTotalMinor?: number | null;
};

export type PurchaseEnrichmentPatch = {
  orderId?: string;
  statedTotal?: bigint;
  vendorAccountId?: EntityId<"vendorAccount">;
  date?: string;
  purchaserOverrideId?: LedgerPartyId;
  sourceCurrency?: string;
  sourceStatedTotalMinor?: number | null;
  fxStatus?: "estimated";
};

/**
 * Computes the additive-only enrichment patch for an existing Purchase.
 * Enforces ADR 0036 immutable accepted history:
 * - Bank-authority updates NEVER modify `orderId`, `statedTotal`, or `vendorAccountId`.
 * - Non-null `orderId`, `statedTotal`, `vendorAccountId`, `date`, or `purchaserOverrideId`
 *   are NEVER overwritten with null or lower-authority values.
 */
export function planPurchaseEnrichment(
  existing: PurchaseEnrichmentExisting,
  incoming: PurchaseEnrichmentIncoming,
): PurchaseEnrichmentPatch {
  const patch: PurchaseEnrichmentPatch = {};
  if (incoming.authority === "order") {
    const cleanOrderId = canonicalOrderId(incoming.orderId ?? null);
    if (existing.orderId === null && cleanOrderId !== null) {
      patch.orderId = cleanOrderId;
    }
    if (
      existing.statedTotal === null &&
      incoming.statedTotal !== null &&
      incoming.statedTotal !== undefined
    ) {
      patch.statedTotal = incoming.statedTotal;
    }
    if (
      existing.vendorAccountId === null &&
      incoming.vendorAccountId !== null &&
      incoming.vendorAccountId !== undefined
    ) {
      patch.vendorAccountId = incoming.vendorAccountId;
    }
    if (
      existing.sourceCurrency === null &&
      incoming.sourceCurrency !== null &&
      incoming.sourceCurrency !== undefined
    ) {
      patch.sourceCurrency = incoming.sourceCurrency;
      patch.sourceStatedTotalMinor = incoming.sourceStatedTotalMinor ?? null;
      patch.fxStatus = "estimated";
    }
  }
  if (
    existing.date === null &&
    incoming.date !== null &&
    incoming.date !== undefined
  ) {
    patch.date = incoming.date;
  }
  if (
    existing.purchaserOverrideId === null &&
    incoming.purchaserOverrideId !== null &&
    incoming.purchaserOverrideId !== undefined
  ) {
    patch.purchaserOverrideId = incoming.purchaserOverrideId;
  }
  return patch;
}

/**
 * Structural guard: NEVER insert a lump `lineBasis = 'allocation'` Expense
 * onto a Purchase that already has live `lineBasis = 'item_line'` Expenses.
 */
export function canInsertAllocationExpense(
  liveExpenses: readonly { lineBasis: string }[],
): boolean {
  return !liveExpenses.some((line) => line.lineBasis === "item_line");
}

/**
 * Reconciles recorded adjustment Expenses (tax, shipping, discounts) against
 * a refined source's adjustment lines. A recorded line with the same kind,
 * title and amount is kept as is, so re-running a refinement never deletes
 * and recreates an identical line (and never drops its booking code).
 */
export function planAdjustmentRefinement<
  Id extends string,
  Line extends { title: string; amountMinor: bigint | null; lineKind: string },
>(
  existing: readonly {
    id: Id;
    name: string;
    cost: bigint | null;
    lineKind: string;
  }[],
  refined: readonly Line[],
) {
  const used = new Set<Id>();
  const kept: Array<{ expenseId: Id; line: Line }> = [];
  const inserted: Line[] = [];
  for (const line of refined) {
    const match = existing.find(
      (e) =>
        !used.has(e.id) &&
        e.lineKind === line.lineKind &&
        e.cost === line.amountMinor &&
        sameLineTitle(e.name, line.title),
    );
    if (match) {
      used.add(match.id);
      kept.push({ expenseId: match.id, line });
    } else {
      inserted.push(line);
    }
  }
  return {
    kept,
    removedIds: existing.filter((e) => !used.has(e.id)).map((e) => e.id),
    inserted,
  };
}

export type BankLumpExpenseCheck = {
  id: string;
  cost: bigint | null;
  lineBasis: string;
  lineKind: string;
  economicRole: string;
  productId: string | null;
  projectId: string | null;
};

/**
 * Whether a Purchase holds only a single un-edited lump bank allocation Expense
 * that may be replaced cleanly when an itemized order observation arrives.
 */
export function isReplaceableBankLumpPurchase(
  expenses: readonly BankLumpExpenseCheck[],
  memberEditedExpenseIds: ReadonlySet<string>,
): boolean {
  if (expenses.length !== 1) return false;
  const [lump] = expenses;
  if (!lump) return false;
  return (
    lump.lineBasis === "allocation" &&
    (lump.economicRole === "vendor" || lump.economicRole === "reimbursement") &&
    lump.lineKind === "principal" &&
    lump.productId === null &&
    lump.projectId === null &&
    !memberEditedExpenseIds.has(lump.id)
  );
}

/**
 * Verifies exact money conservation before replacing a bank lump Expense with
 * itemized order Expenses. Hard contradictions return `{ ok: false }` so callers
 * surface them to Problems instead of silently overwriting accepted money.
 */
export function checkLumpReplacementConservation(input: {
  lumpCostMinor: bigint | null;
  settledAllocationsMinor: bigint;
  orderTotalMinor: bigint | null;
  newLineAmountsMinor: readonly (bigint | null)[];
}):
  | { ok: true; totalMinor: bigint | null }
  | {
      ok: false;
      reason: string;
      expectedMinor: bigint | null;
      actualMinor: bigint | null;
    } {
  if (input.newLineAmountsMinor.length === 0) {
    return {
      ok: false,
      reason: "no_itemized_lines",
      expectedMinor: input.lumpCostMinor,
      actualMinor: null,
    };
  }
  const allPriced = input.newLineAmountsMinor.every((amt) => amt !== null);
  if (!allPriced) {
    return {
      ok: false,
      reason: "unpriced_itemized_lines",
      expectedMinor: input.lumpCostMinor,
      actualMinor: null,
    };
  }
  const linesSum = input.newLineAmountsMinor.reduce<bigint>(
    (sum, amt) => sum + (amt ?? 0n),
    0n,
  );
  if (input.orderTotalMinor !== null && linesSum !== input.orderTotalMinor) {
    return {
      ok: false,
      reason: "lines_sum_differs_from_order_total",
      expectedMinor: input.orderTotalMinor,
      actualMinor: linesSum,
    };
  }
  if (input.lumpCostMinor !== null && linesSum !== input.lumpCostMinor) {
    return {
      ok: false,
      reason: "lines_sum_differs_from_lump_expense",
      expectedMinor: input.lumpCostMinor,
      actualMinor: linesSum,
    };
  }
  if (
    input.settledAllocationsMinor !== 0n &&
    linesSum !== input.settledAllocationsMinor
  ) {
    return {
      ok: false,
      reason: "lines_sum_differs_from_settled_bank_charge",
      expectedMinor: input.settledAllocationsMinor,
      actualMinor: linesSum,
    };
  }
  return { ok: true, totalMinor: linesSum };
}

/**
 * Purchasers are compatible when they match or when either side is unpinned
 * (for example, a shared household credit card with no sole cardholder).
 */
export function arePurchasersCompatible(
  leftPartyId: string | null,
  rightPartyId: string | null,
): boolean {
  if (leftPartyId === null || rightPartyId === null) return true;
  return leftPartyId === rightPartyId;
}

export type BankTxMatchInput = {
  id: string;
  vendorId: string;
  kind: FinancialTransactionKind;
  amountMinor: bigint;
  date: string;
  purchaserId: string | null;
  distinctPurchaseIds: ReadonlySet<string>;
};

export type BankPurchaseMatchCandidate = {
  id: string;
  shortcode: string;
  vendorId: string;
  date: string | null;
  statedTotal: bigint | null;
  purchaserId: string | null;
  lifecycleDisposition: string;
  direction: SettlementDirection;
  capacity: CapacityRead;
  previouslySettledSameDirectionMinor: bigint;
};

/**
 * Pure bank-first matcher: finds un-settled order Purchases matching a bank
 * transaction by `(vendorId, date ± window, exact amountMinor)` and compatible
 * purchaser while respecting direction, `availableSpendingMinor`, `bookingAction`,
 * and `allocationSetViolation`.
 */
export function matchBankTransactionToPurchases(
  txInput: BankTxMatchInput,
  candidates: readonly BankPurchaseMatchCandidate[],
  windowDays = DEFAULT_MATCH_WINDOW_DAYS,
):
  | { kind: "unique"; purchase: BankPurchaseMatchCandidate }
  | { kind: "ambiguous"; purchases: BankPurchaseMatchCandidate[] }
  | { kind: "none" } {
  const eligible = candidates.filter((candidate) => {
    if (txInput.distinctPurchaseIds.has(candidate.id)) return false;
    if (candidate.vendorId !== txInput.vendorId) return false;
    if (candidate.lifecycleDisposition === "cancelled") return false;
    if (!candidate.date) return false;
    if (
      Math.abs(plainDateDaysBetween(candidate.date, txInput.date)) > windowDays
    ) {
      return false;
    }
    if (!arePurchasersCompatible(txInput.purchaserId, candidate.purchaserId)) {
      return false;
    }
    if (
      opposesSettlementDirection(candidate.direction, {
        amountMinor: txInput.amountMinor,
        kind: txInput.kind,
      })
    ) {
      return false;
    }
    if (
      allocationSetViolation({
        transactionAmountMinor: txInput.amountMinor,
        kind: txInput.kind,
        next: [{ purchaseId: candidate.id, amountMinor: txInput.amountMinor }],
      }) !== null
    ) {
      return false;
    }
    const available = availableSpendingMinor(
      candidate.capacity,
      txInput.amountMinor,
      txInput.id,
    );
    if (available !== txInput.amountMinor) return false;
    const refundPairs = capacityRefundPairs(candidate.capacity);
    const action = bookingAction({
      economicRole: "vendor",
      transactionAmountMinor: txInput.amountMinor,
      expenses: candidate.capacity.lines.map((line) => ({
        costMinor: line.costMinor,
        future: line.future,
        economicRole: line.economicRole,
        lineKind: line.lineKind,
        carriedElsewhere: false,
        refundPaired: isRefundPairedLine(line, refundPairs),
      })),
      previouslySettledMinor: candidate.previouslySettledSameDirectionMinor,
    });
    return action.kind === "ready" && action.action === "link_existing";
  });

  if (eligible.length === 1) {
    return { kind: "unique", purchase: eligible[0]! };
  }
  if (eligible.length > 1) {
    return { kind: "ambiguous", purchases: eligible };
  }
  return { kind: "none" };
}

export type OrderMatchInput = {
  vendorId: string;
  /**
   * Known sibling retailers of `vendorId` (Amazon and Whole Foods Market).
   * Their Purchases match only by the exact order id, for a compatible
   * purchaser, and only when this Vendor has no such Purchase.
   */
  siblingVendorIds?: readonly string[];
  canonicalOrderId: string | null;
  date: string | null;
  totalMinor: bigint | null;
  purchaserId: string | null;
  linkedPurchaseId: string | null;
  distinctPurchaseIds: ReadonlySet<string>;
};

export type OrderPurchaseMatchCandidate = {
  id: string;
  shortcode: string;
  vendorId: string;
  vendorAccountId: EntityId<"vendorAccount"> | null;
  orderId: string | null;
  date: string | null;
  statedTotal: bigint | null;
  purchaserId: string | null;
  hasItemizedLines: boolean;
  isReplaceableLump: boolean;
  lumpCostMinor: bigint | null;
  itemizedTotalMinor: bigint | null;
  settledMinor: bigint;
  allocationTransactionIds: readonly string[];
  /** Each live allocation's paying account, and whether it is stored value. */
  allocationAccounts: readonly {
    accountId: string;
    storedValue: boolean;
    amountMinor: bigint;
  }[];
};

export type OrderMatchDecision =
  | {
      kind: "merge_bank_into_itemized";
      survivor: OrderPurchaseMatchCandidate;
      bankDuplicate: OrderPurchaseMatchCandidate;
    }
  | { kind: "existing_order"; purchase: OrderPurchaseMatchCandidate }
  | { kind: "enrich_bank_purchase"; purchase: OrderPurchaseMatchCandidate }
  | {
      kind: "ambiguous";
      candidates: OrderPurchaseMatchCandidate[];
      reason: OrderMatchTieReason;
    }
  | { kind: "create_new" };

type OrderMatchTieReason =
  | "multiple_order_id_matches"
  | "multiple_itemized_matches"
  | "bank_duplicate_requires_review"
  | "multiple_bank_duplicates"
  | "multiple_bank_purchases";

/** An order match with every tie already broken: what reconcile executes. */
export type ResolvedOrderMatchDecision = Exclude<
  OrderMatchDecision,
  { kind: "ambiguous" }
>;

function withinDateWindow(
  left: string | null,
  right: string | null,
  windowDays: number,
): boolean {
  if (!left || !right) return false;
  return Math.abs(plainDateDaysBetween(left, right)) <= windowDays;
}

function candidateMatchesBankLump(
  orderInput: OrderMatchInput,
  candidate: OrderPurchaseMatchCandidate,
  windowDays: number,
): boolean {
  if (candidate.orderId !== null) return false;
  if (!candidate.isReplaceableLump) return false;
  if (orderInput.totalMinor === null) return false;
  const bankAmount = candidate.lumpCostMinor ?? candidate.statedTotal;
  if (bankAmount !== orderInput.totalMinor) return false;
  if (!withinDateWindow(orderInput.date, candidate.date, windowDays)) {
    return false;
  }
  return arePurchasersCompatible(orderInput.purchaserId, candidate.purchaserId);
}

function candidateMatchesItemizedWithoutOrderId(
  orderInput: OrderMatchInput,
  candidate: OrderPurchaseMatchCandidate,
  windowDays: number,
): boolean {
  if (!candidate.hasItemizedLines) return false;
  if (orderInput.totalMinor === null) return false;
  const candidateTotal = candidate.itemizedTotalMinor ?? candidate.statedTotal;
  if (candidateTotal !== orderInput.totalMinor) return false;
  if (!withinDateWindow(orderInput.date, candidate.date, windowDays)) {
    return false;
  }
  return arePurchasersCompatible(orderInput.purchaserId, candidate.purchaserId);
}

function hasCompatibleMergeAllocations(
  survivor: OrderPurchaseMatchCandidate,
  bankDuplicate: OrderPurchaseMatchCandidate,
): boolean {
  if (bankDuplicate.allocationTransactionIds.length === 0) return false;
  const survivorTxs = new Set(survivor.allocationTransactionIds);
  if (
    bankDuplicate.allocationTransactionIds.some((id) => survivorTxs.has(id))
  ) {
    return false;
  }
  return survivor.settledMinor === 0n;
}

/**
 * Pure order-matching policy covering order-first, order-after-bank, and
 * Souvla-class duplicate convergence (bank lump Purchase + itemized order Purchase
 * sharing vendor, date window, exact total, and compatible purchaser).
 */
export function matchOrderToExistingPurchases(
  orderInput: OrderMatchInput,
  candidates: readonly OrderPurchaseMatchCandidate[],
  windowDays = DEFAULT_MATCH_WINDOW_DAYS,
): OrderMatchDecision {
  const live = candidates.filter(
    (c) =>
      c.vendorId === orderInput.vendorId &&
      !orderInput.distinctPurchaseIds.has(c.id),
  );
  const normKey = orderInput.canonicalOrderId
    ? normalizeOrderKey(orderInput.canonicalOrderId)
    : null;
  const exactOrder = (
    c: OrderPurchaseMatchCandidate,
    requireExplicitSameMember = false,
  ) =>
    normKey !== null &&
    c.orderId !== null &&
    normalizeOrderKey(c.orderId) === normKey &&
    (!c.date ||
      !orderInput.date ||
      Math.abs(plainDateDaysBetween(c.date, orderInput.date)) <=
        ORDER_ID_REUSE_DAYS) &&
    (requireExplicitSameMember
      ? orderInput.purchaserId !== null &&
        c.purchaserId !== null &&
        orderInput.purchaserId === c.purchaserId
      : arePurchasersCompatible(orderInput.purchaserId, c.purchaserId));
  // A sibling retailer's Purchase is reachable only through the exact order
  // id with explicit matching member ownership; never via null wildcard,
  // date/amount bank lumps, or orderless itemizations.
  const siblingVendorIds = new Set(orderInput.siblingVendorIds ?? []);
  const siblingOrders = candidates.filter(
    (c) =>
      siblingVendorIds.has(c.vendorId) &&
      !orderInput.distinctPurchaseIds.has(c.id) &&
      exactOrder(c, true),
  );

  const sameVendorOrderIdMatches = live.filter((c) => exactOrder(c, false));
  const linked = orderInput.linkedPurchaseId
    ? (live.find((c) => c.id === orderInput.linkedPurchaseId) ??
      (sameVendorOrderIdMatches.length === 0
        ? siblingOrders.find((c) => c.id === orderInput.linkedPurchaseId)
        : undefined) ??
      null)
    : null;

  const orderIdMatches =
    sameVendorOrderIdMatches.length > 0
      ? sameVendorOrderIdMatches
      : siblingOrders;

  if (!linked && orderIdMatches.length > 1) {
    return {
      kind: "ambiguous",
      candidates: orderIdMatches,
      reason: "multiple_order_id_matches",
    };
  }

  const anchoredOrder =
    linked ??
    orderIdMatches[0] ??
    (!normKey
      ? (() => {
          const itemizedMatches = live.filter(
            (c) =>
              c.orderId === null &&
              candidateMatchesItemizedWithoutOrderId(orderInput, c, windowDays),
          );
          return itemizedMatches.length === 1 ? itemizedMatches[0]! : null;
        })()
      : null);

  if (!anchoredOrder && !normKey) {
    const itemizedMatches = live.filter((c) =>
      candidateMatchesItemizedWithoutOrderId(orderInput, c, windowDays),
    );
    if (itemizedMatches.length > 1) {
      return {
        kind: "ambiguous",
        candidates: itemizedMatches,
        reason: "multiple_itemized_matches",
      };
    }
  }

  const bankLumpMatches = live.filter(
    (c) =>
      c.id !== anchoredOrder?.id &&
      candidateMatchesBankLump(orderInput, c, windowDays),
  );

  if (anchoredOrder) {
    if (anchoredOrder.hasItemizedLines && bankLumpMatches.length === 1) {
      const bankDuplicate = bankLumpMatches[0]!;
      const mergeViolations = checkPurchaseMergeSet(
        [anchoredOrder, bankDuplicate],
        anchoredOrder,
      );
      if (
        mergeViolations.length === 0 &&
        hasCompatibleMergeAllocations(anchoredOrder, bankDuplicate)
      ) {
        return {
          kind: "merge_bank_into_itemized",
          survivor: anchoredOrder,
          bankDuplicate,
        };
      }
      return {
        kind: "ambiguous",
        candidates: [anchoredOrder, bankDuplicate],
        reason: "bank_duplicate_requires_review",
      };
    }
    if (bankLumpMatches.length > 1) {
      return {
        kind: "ambiguous",
        candidates: [anchoredOrder, ...bankLumpMatches],
        reason: "multiple_bank_duplicates",
      };
    }
    return { kind: "existing_order", purchase: anchoredOrder };
  }

  if (bankLumpMatches.length === 1) {
    return { kind: "enrich_bank_purchase", purchase: bankLumpMatches[0]! };
  }
  if (bankLumpMatches.length > 1) {
    return {
      kind: "ambiguous",
      candidates: bankLumpMatches,
      reason: "multiple_bank_purchases",
    };
  }
  return { kind: "create_new" };
}

/**
 * Deterministic tie-break among Purchases that equally fit one charge or
 * order: closest date to `targetDate`, then earliest date, then lowest id.
 * Purchase-to-charge and order-to-Purchase links are reversible and later
 * evidence can move them, so a tie is never a reason to stop and ask.
 */
export function pickBestPurchaseCandidate<
  T extends { id: string; date: string | null },
>(targetDate: string | null, candidates: readonly T[]): T | null {
  const distance = (candidate: T): number =>
    targetDate && candidate.date
      ? Math.abs(plainDateDaysBetween(candidate.date, targetDate))
      : Number.POSITIVE_INFINITY;
  const byText = (left: string | null, right: string | null): number => {
    if (left === right) return 0;
    if (left === null) return 1;
    if (right === null) return -1;
    return left < right ? -1 : 1;
  };
  let best: T | null = null;
  for (const candidate of candidates) {
    if (
      best === null ||
      (distance(candidate) - distance(best) ||
        byText(candidate.date, best.date) ||
        byText(candidate.id, best.id)) < 0
    ) {
      best = candidate;
    }
  }
  return best;
}

/**
 * Breaks an order-match tie into one concrete decision: a single winning
 * Purchase (via `pickBestPurchaseCandidate`) anchors the order, and a
 * contested bank duplicate leaves the order on its own Purchase rather than
 * blocking it. Non-ambiguous decisions pass through unchanged.
 */
export function resolveOrderMatchTie(
  orderInput: OrderMatchInput,
  match: OrderMatchDecision,
  candidates: readonly OrderPurchaseMatchCandidate[],
  windowDays = DEFAULT_MATCH_WINDOW_DAYS,
): ResolvedOrderMatchDecision {
  if (match.kind !== "ambiguous") return match;
  const [first, ...rest] = match.candidates;
  if (!first) return { kind: "create_new" };
  switch (match.reason) {
    case "multiple_order_id_matches":
    case "multiple_itemized_matches": {
      const winner = pickBestPurchaseCandidate(
        orderInput.date,
        match.candidates,
      )!;
      // Anchoring on the winner leaves only bank-duplicate ties, below.
      const anchoredInput = { ...orderInput, linkedPurchaseId: winner.id };
      const anchored = matchOrderToExistingPurchases(
        anchoredInput,
        candidates,
        windowDays,
      );
      return anchored.kind === "ambiguous" &&
        (anchored.reason === "multiple_order_id_matches" ||
          anchored.reason === "multiple_itemized_matches")
        ? { kind: "existing_order", purchase: winner }
        : resolveOrderMatchTie(anchoredInput, anchored, candidates, windowDays);
    }
    case "bank_duplicate_requires_review":
      return { kind: "existing_order", purchase: first };
    case "multiple_bank_duplicates": {
      const bankDuplicate = pickBestPurchaseCandidate(orderInput.date, rest);
      if (
        bankDuplicate &&
        first.hasItemizedLines &&
        checkPurchaseMergeSet([first, bankDuplicate], first).length === 0 &&
        hasCompatibleMergeAllocations(first, bankDuplicate)
      ) {
        return {
          kind: "merge_bank_into_itemized",
          survivor: first,
          bankDuplicate,
        };
      }
      return { kind: "existing_order", purchase: first };
    }
    case "multiple_bank_purchases":
      return {
        kind: "enrich_bank_purchase",
        purchase: pickBestPurchaseCandidate(orderInput.date, match.candidates)!,
      };
  }
}

function sumMinor(values: readonly bigint[]): bigint {
  return values.reduce((acc, v) => acc + v, 0n);
}

function txEffectiveDate(
  row: Pick<
    typeof financialTransaction.$inferSelect,
    "transactionDate" | "postedDate"
  >,
): string | null {
  return row.transactionDate ?? row.postedDate ?? null;
}

function isIssuerCardFee(
  account: typeof financialAccount.$inferSelect,
  txRow: typeof financialTransaction.$inferSelect,
): boolean {
  if (account.identity.kind !== "credit_card" || txRow.kind !== "fee") {
    return false;
  }
  return [txRow.merchant, txRow.rawDescription].some((value) =>
    ISSUER_CARD_FEE_RE.test(value?.trim() ?? ""),
  );
}

async function resolveAccountPurchaserId(
  tx: Database,
  account: typeof financialAccount.$inferSelect,
  date: string | null,
): Promise<LedgerPartyId | null> {
  const partyIds = [account.ledgerPartyId, account.primaryCardholderId].filter(
    (id): id is LedgerPartyId => id !== null,
  );
  if (partyIds.length === 0) return null;
  const parties = await repositoryQueries(tx)
    .select()
    .from(ledgerParty)
    .where(and(inArray(ledgerParty.id, partyIds), notDeleted(ledgerParty)));
  const partyById = new Map(parties.map((p) => [p.id, p]));
  const ownerParty = account.ledgerPartyId
    ? (partyById.get(account.ledgerPartyId) ?? null)
    : null;
  const primaryCardholder = account.primaryCardholderId
    ? (partyById.get(account.primaryCardholderId) ?? null)
    : null;
  const resolved = financialAccountPurchaser(
    { ...account, ledgerParty: ownerParty },
    {
      soleAccess: soleCardAccess(account.authorizedUsers, date),
      primaryCardholder,
    },
  );
  return resolved ? resolved.id : null;
}

async function resolveTransactionVendor(
  tx: Database,
  ft: typeof financialTransaction.$inferSelect,
  account: typeof financialAccount.$inferSelect,
): Promise<typeof vendor.$inferSelect | null> {
  const q = repositoryQueries(tx);
  const decisions = await q
    .select()
    .from(decision)
    .where(
      and(
        eq(decision.channel, "assignment"),
        eq(decision.slot, "vendorId"),
        or(
          eq(decision.subject, `purchaseEvent:${ft.id}`),
          eq(decision.subject, `financialTransaction:${ft.id}`),
        ),
      ),
    )
    .orderBy(desc(decision.at), desc(decision.id))
    .limit(1);

  const liveVendors = await q.select().from(vendor).where(notDeleted(vendor));

  const latest = decisions[0];
  if (latest?.kind === "set" && typeof latest.value === "string") {
    const val = latest.value;
    const matched = liveVendors.find(
      (v) => v.id === val || v.shortcode === val,
    );
    if (matched) return matched;
  }

  if (isIssuerCardFee(account, ft) && account.providerVendorId) {
    const issuer = liveVendors.find((v) => v.id === account.providerVendorId);
    if (issuer) return issuer;
  }

  const labels = [ft.merchant, ft.rawDescription].filter(
    (s): s is string => typeof s === "string" && s.trim().length > 0,
  );
  for (const label of labels) {
    const resolution = vendorNameResolution(liveVendors, label, new Set());
    if (resolution.kind === "match") return resolution.row;
  }
  return null;
}

async function loadPurchaseIdentityDecisions(
  tx: Database,
  subjects: readonly string[],
): Promise<{ distinctIds: Set<string>; sameIds: Set<string> }> {
  if (subjects.length === 0) {
    return { distinctIds: new Set(), sameIds: new Set() };
  }
  const subjectSet = new Set(subjects);
  const rows = await repositoryQueries(tx)
    .select()
    .from(decision)
    .where(
      and(
        eq(decision.channel, "identity"),
        or(
          inArray(decision.subject, [...subjects]),
          inArray(decision.other, [...subjects]),
        ),
      ),
    )
    .orderBy(desc(decision.at), desc(decision.id));

  const latestByPair = new Map<string, string>();
  for (const row of rows) {
    const peer = subjectSet.has(row.subject)
      ? (row.other ?? row.field)
      : row.subject;
    if (!peer || !peer.startsWith("purchase:")) continue;
    const pid = peer.slice("purchase:".length);
    if (!latestByPair.has(pid)) latestByPair.set(pid, row.kind);
  }
  const distinctIds = new Set<string>();
  const sameIds = new Set<string>();
  for (const [pid, kind] of latestByPair) {
    if (kind === "distinct") distinctIds.add(pid);
    else if (kind === "same") sameIds.add(pid);
  }
  return { distinctIds, sameIds };
}

async function loadDistinctPurchaseIds(
  tx: Database,
  subjects: readonly string[],
): Promise<Set<string>> {
  const { distinctIds } = await loadPurchaseIdentityDecisions(tx, subjects);
  return distinctIds;
}

export async function loadProtectedExpenseIds(
  tx: Database,
  expenseIds: readonly ExpenseId[],
): Promise<Set<string>> {
  if (expenseIds.length === 0) return new Set();
  const q = repositoryQueries(tx);
  const subjects = expenseIds.map((id) => `expense:${id}`);
  const [auditRows, decisionRows, claims] = await Promise.all([
    q
      .select({ entityId: auditLog.entityId })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "expense"),
          inArray(auditLog.entityId, [...expenseIds]),
          eq(auditLog.action, "update"),
          ne(auditLog.channel, "system"),
        ),
      ),
    q
      .select({ subject: decision.subject })
      .from(decision)
      .where(
        and(
          eq(decision.channel, "assignment"),
          inArray(decision.subject, subjects),
        ),
      ),
    q
      .select({ id: ledgerSourceClaim.expenseId })
      .from(ledgerSourceClaim)
      .where(
        and(
          inArray(ledgerSourceClaim.expenseId, [...expenseIds]),
          notDeleted(ledgerSourceClaim),
        ),
      ),
  ]);
  const edited = new Set<string>(auditRows.map((r) => r.entityId));
  for (const claim of claims) if (claim.id) edited.add(claim.id);
  for (const row of decisionRows) {
    if (row.subject.startsWith("expense:")) {
      edited.add(row.subject.slice("expense:".length));
    }
  }
  return edited;
}

async function buildPurchaseCapacities(
  tx: Database,
  purchaseRows: readonly (typeof purchase.$inferSelect)[],
  targetAmountSign: -1 | 1,
): Promise<Map<string, BankPurchaseMatchCandidate>> {
  const result = new Map<string, BankPurchaseMatchCandidate>();
  if (purchaseRows.length === 0) return result;
  const q = repositoryQueries(tx);
  const purchaseIds = purchaseRows.map((p) => p.id);

  const [expenses, allocations] = await Promise.all([
    q
      .select()
      .from(expense)
      .where(
        and(inArray(expense.purchaseId, purchaseIds), notDeleted(expense)),
      ),
    q
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          inArray(financialTransactionAllocation.purchaseId, purchaseIds),
          notDeleted(financialTransactionAllocation),
        ),
      ),
  ]);

  const txIds = [...new Set(allocations.map((a) => a.transactionId))];
  const [linkedTxs, allAllocsForTxs] =
    txIds.length > 0
      ? await Promise.all([
          // includes-deleted: capacity checks inspect deleted flag explicitly.
          q
            .select()
            .from(financialTransaction)
            .where(inArray(financialTransaction.id, txIds)),
          q
            .select()
            .from(financialTransactionAllocation)
            .where(
              and(
                inArray(financialTransactionAllocation.transactionId, txIds),
                notDeleted(financialTransactionAllocation),
              ),
            ),
        ])
      : [[], []];

  const accountIds = [...new Set(linkedTxs.map((t) => t.accountId))];
  const accounts =
    accountIds.length > 0
      ? // includes-deleted: capacity checks inspect accountDeleted flag explicitly.
        await q
          .select({
            id: financialAccount.id,
            deletedAt: financialAccount.deletedAt,
          })
          .from(financialAccount)
          .where(inArray(financialAccount.id, accountIds))
      : [];

  const txById = new Map(linkedTxs.map((t) => [t.id, t]));
  const accountDeletedById = new Map(
    accounts.map((a) => [a.id, a.deletedAt !== null]),
  );
  const allocatedByTxId = new Map<string, bigint>();
  for (const alloc of allAllocsForTxs) {
    allocatedByTxId.set(
      alloc.transactionId,
      (allocatedByTxId.get(alloc.transactionId) ?? 0n) + alloc.amountMinor,
    );
  }

  const vaPartyById = await loadVendorAccountOwners(
    tx,
    purchaseRows.map((p) => p.vendorAccountId),
  );

  for (const row of purchaseRows) {
    const pExpenses = expenses.filter((e) => e.purchaseId === row.id);
    const pAllocs = allocations.filter((a) => a.purchaseId === row.id);
    const lines = pExpenses.map((e) => ({
      costMinor: e.cost,
      lineKind: e.lineKind,
      future: e.future,
      economicRole: e.economicRole,
      bookingTransactionCode: e.bookingTransactionCode,
    }));
    const settlements = pAllocs.map((a) => {
      const linked = txById.get(a.transactionId);
      return {
        transactionId: a.transactionId,
        transactionCode: linked?.shortcode ?? "",
        amountMinor: a.amountMinor,
        transactionAmountMinor: linked?.amount ?? 0n,
        allocatedMinor: allocatedByTxId.get(a.transactionId) ?? 0n,
        deleted: !linked || linked.deletedAt !== null,
        accountDeleted: linked
          ? (accountDeletedById.get(linked.accountId) ?? true)
          : true,
        status: linked?.status ?? "void",
        ledgerTransferId: linked?.ledgerTransferId ?? null,
        kind: linked?.kind ?? "other",
      };
    });
    const previouslySettledSameDirectionMinor = pAllocs
      .filter((a) =>
        targetAmountSign < 0 ? a.amountMinor < 0n : a.amountMinor > 0n,
      )
      .reduce((sum, a) => sum + a.amountMinor, 0n);

    result.set(row.id, {
      id: row.id,
      shortcode: row.shortcode,
      vendorId: row.vendorId,
      date: row.date,
      statedTotal: row.statedTotal,
      purchaserId:
        row.purchaserOverrideId ??
        (row.vendorAccountId
          ? (vaPartyById.get(row.vendorAccountId) ?? null)
          : null),
      lifecycleDisposition: row.lifecycleDisposition,
      direction: purchaseSettlementDirection(lines),
      capacity: { lines, settlements },
      previouslySettledSameDirectionMinor,
    });
  }
  return result;
}

async function resolveCanonicalEntityId(
  tx: Database,
  id: string,
): Promise<string> {
  const q = repositoryQueries(tx);
  let current = id;
  const seen = new Set<string>([current]);
  for (let hop = 0; hop < 10; hop++) {
    const [row] = await q
      .select({ mergedIntoId: entityIdentity.mergedIntoId })
      .from(entityIdentity)
      .where(eq(entityIdentity.id, current))
      .limit(1);
    const next = row?.mergedIntoId ?? null;
    if (!next || seen.has(next)) break;
    seen.add(next);
    current = next;
  }
  return current;
}

function merchantNameTokens(value: string): string {
  return value.match(/[\p{L}\p{N}]+/gu)?.join(" ") ?? "";
}

function merchantMatchesNames(
  txMerchant: string | null,
  txRawDescription: string | null,
  names: readonly (string | null | undefined)[],
): boolean {
  const merchant = statementMerchantKey(txMerchant ?? txRawDescription ?? "");
  if (!merchant) return false;
  const paddedMerchant = ` ${merchantNameTokens(merchant)} `;
  return names.some((raw) => {
    if (!raw) return false;
    const key = statementMerchantKey(raw);
    const tokens = merchantNameTokens(key);
    return (
      tokens.replaceAll(" ", "").length >= 4 &&
      paddedMerchant.includes(` ${tokens} `)
    );
  });
}

/**
 * Stored payment evidence that could settle this bank charge. Undated
 * evidence is dated by its order (`orderedAt`, else its Purchase date) and
 * must still fall inside the posting window; evidence naming another Vendor
 * never matches. Only observations no Purchase holds are offered for
 * re-reconcile; a linked observation contributes its Purchase as a candidate.
 */
async function findPaymentEvidenceMatches(
  tx: Database,
  ft: typeof financialTransaction.$inferSelect,
  account: typeof financialAccount.$inferSelect,
  txDate: string,
  resolvedVendor: typeof vendor.$inferSelect | null,
): Promise<{
  purchaseIds: PurchaseId[];
  unlinkedObservationIds: string[];
}> {
  const minDate = new Date(
    `${shiftPlainDate(txDate, -POSTING_WINDOW_DAYS)}T00:00:00.000Z`,
  );
  const maxDate = new Date(
    `${shiftPlainDate(txDate, POSTING_WINDOW_DAYS)}T23:59:59.999Z`,
  );
  const rows = await repositoryQueries(tx)
    .select({
      payment: purchasePaymentEvidence,
      observationId: sourceOrderObservation.id,
      observationPurchaseId: sourceOrderObservation.purchaseId,
      observationVendorId: sourceOrderObservation.vendorId,
      observationExtraction: sourceOrderObservation.extraction,
      purchaseDate: purchase.date,
      purchaseVendorId: purchase.vendorId,
      vendorName: vendor.name,
      vendorAliases: vendor.aliases,
    })
    .from(purchasePaymentEvidence)
    .leftJoin(
      sourceOrderObservation,
      eq(purchasePaymentEvidence.orderObservationId, sourceOrderObservation.id),
    )
    .leftJoin(
      purchase,
      sql`${purchase.id} = coalesce(${purchasePaymentEvidence.purchaseId}, ${sourceOrderObservation.purchaseId})`,
    )
    .leftJoin(
      vendor,
      sql`${vendor.id} = coalesce(${sourceOrderObservation.vendorId}, ${purchase.vendorId})`,
    )
    .where(
      and(
        eq(purchasePaymentEvidence.amountMinor, ft.amount),
        or(
          isNotNull(purchasePaymentEvidence.purchaseId),
          isNotNull(purchasePaymentEvidence.orderObservationId),
        ),
        or(
          sql`${purchasePaymentEvidence.chargedAt} IS NULL`,
          and(
            gte(purchasePaymentEvidence.chargedAt, minDate),
            lte(purchasePaymentEvidence.chargedAt, maxDate),
          ),
        ),
      ),
    );

  const charge: ChargeMatchRead = {
    id: ft.id,
    amountMinor: ft.amount,
    occurredAt: new Date(`${txDate}T12:00:00.000Z`),
    cardLastFours: cardLastFoursOn(account.cardNumbers, txDate),
    storedValue: account.identity.kind === "stored_value",
  };
  const chargeHasMerchantText = Boolean(
    ft.merchant?.trim() || ft.rawDescription?.trim(),
  );
  const ids = new Set<PurchaseId>();
  const matchingObservationIds = new Set<string>();
  for (const row of rows) {
    if (
      row.observationExtraction &&
      isBrowserReviewHeld(row.observationExtraction)
    )
      continue;
    const candidate = row.observationExtraction?.candidate;
    const fallbackOn =
      candidate?.orderedAt?.slice(0, 10) ?? row.purchaseDate ?? null;
    const rawEvidenceVendorId =
      row.observationVendorId ?? row.purchaseVendorId ?? null;
    const evidenceVendorId =
      rawEvidenceVendorId &&
      resolvedVendor &&
      rawEvidenceVendorId !== resolvedVendor.id
        ? await resolveCanonicalEntityId(tx, rawEvidenceVendorId)
        : rawEvidenceVendorId;
    const merchant = paymentEvidenceMerchant({
      chargeVendorId: resolvedVendor?.id ?? null,
      evidenceVendorId,
      chargeHasMerchantText,
      merchantNamesMatch: merchantMatchesNames(ft.merchant, ft.rawDescription, [
        candidate?.merchant,
        row.vendorName,
        ...(row.vendorAliases ?? []),
      ]),
    });
    const payment: PaymentEvidenceMatchRead = {
      amountMinor: row.payment.amountMinor,
      chargedAt: row.payment.chargedAt,
      cardLastFour: row.payment.cardLastFour,
      tender: row.payment.tender,
      fallbackDate: fallbackOn ? new Date(`${fallbackOn}T12:00:00.000Z`) : null,
      merchant,
    };
    if (!matchesPaymentEvidenceCharge(payment, charge)) continue;
    const target = paymentEvidenceTarget({
      paymentPurchaseId: row.payment.purchaseId,
      observationId: row.observationId,
      observationPurchaseId: row.observationPurchaseId,
      merchant,
    });
    if (target.unlinkedObservationId) {
      matchingObservationIds.add(target.unlinkedObservationId);
    }
    if (target.purchaseId) {
      const canonical = await resolveCanonicalEntityId(tx, target.purchaseId);
      ids.add(parseEntityId("purchase", canonical));
    }
  }
  return {
    purchaseIds: [...ids],
    unlinkedObservationIds: [...matchingObservationIds],
  };
}

async function restoreCancelledPurchaseIfBankProven(
  tx: Database,
  purchaseRow: typeof purchase.$inferSelect,
  ft: typeof financialTransaction.$inferSelect,
  actor: ActorContext,
): Promise<boolean> {
  if (purchaseRow.lifecycleDisposition !== "cancelled") return false;
  const q = repositoryQueries(tx);
  const [vendorRow, obsRows, liveExpenses] = await Promise.all([
    q
      .select()
      .from(vendor)
      .where(and(eq(vendor.id, purchaseRow.vendorId), notDeleted(vendor)))
      .limit(1)
      .then((rows) => rows[0] ?? null),
    q
      .select()
      .from(sourceOrderObservation)
      .where(eq(sourceOrderObservation.purchaseId, purchaseRow.id)),
    q
      .select()
      .from(expense)
      .where(and(eq(expense.purchaseId, purchaseRow.id), notDeleted(expense))),
  ]);
  const merchantNames = [
    vendorRow?.name,
    ...(vendorRow?.aliases ?? []),
    ...obsRows.map((o) => o.extraction.candidate?.merchant),
  ];
  if (!merchantMatchesNames(ft.merchant, ft.rawDescription, merchantNames)) {
    return false;
  }
  const offsetExpenses = liveExpenses.filter((e) =>
    e.name.endsWith(" — cancelled"),
  );
  const originalExpenses = liveExpenses.filter(
    (e) => !e.name.endsWith(" — cancelled"),
  );
  const restoredTotal = sumMinor(
    originalExpenses
      .filter(
        (e) => !e.future && e.economicRole === "vendor" && e.cost !== null,
      )
      .map((e) => e.cost!),
  );
  if (restoredTotal !== ft.amount) return false;

  const now = new Date();
  if (offsetExpenses.length > 0) {
    const offsetIds = offsetExpenses.map((e) => e.id);
    await q
      .update(expense)
      .set({ deletedAt: now, updatedAt: now })
      .where(inArray(expense.id, offsetIds));
    await softDeleteEntityRows(tx, "expense", offsetIds, now);
    for (const offsetId of offsetIds) {
      await logAuditEntry(tx, actor, {
        entityKind: "expense",
        entityId: offsetId,
        action: "update",
        changes: { deletedAt: { from: null, to: now.toISOString() } },
      });
    }
  }
  await q
    .update(purchase)
    .set({
      lifecycleDisposition: "active",
      statedTotal: restoredTotal,
      updatedAt: now,
    })
    .where(eq(purchase.id, purchaseRow.id));
  await logAuditEntry(tx, actor, {
    entityKind: "purchase",
    entityId: purchaseRow.id,
    action: "update",
    changes: {
      lifecycleDisposition: { from: "cancelled", to: "active" },
      statedTotal: {
        from: purchaseRow.statedTotal?.toString() ?? null,
        to: restoredTotal.toString(),
      },
    },
  });
  return true;
}

/** Automated proof tiers an order-backed allocation firms up to `proven`. */
const ORDER_PROMOTABLE_PROOF_TIERS = ["inferred", "assumed"] as const;

/**
 * Bank charges allocated to an order-backed Purchase (one with a retailer
 * order id or an order observation) are proven by that order: promote any
 * `inferred` or `assumed` charge to `proven`. A `member_pinned` or already
 * `proven` charge keeps its tier, as does one allocated to a Purchase only a
 * bank charge backs.
 */
async function promoteOrderProvenTransactions(
  tx: Database,
  input: {
    purchaseId: PurchaseId;
    transactions: readonly (typeof financialTransaction.$inferSelect)[];
    actor: ActorContext;
  },
): Promise<void> {
  const promotable = new Set<string>(ORDER_PROMOTABLE_PROOF_TIERS);
  const candidates = input.transactions.filter((ft) =>
    promotable.has(ft.proofTier),
  );
  if (candidates.length === 0) return;
  const q = repositoryQueries(tx);
  const [orderBacked] = await q
    .select({ id: purchase.id })
    .from(purchase)
    .where(
      and(
        eq(purchase.id, input.purchaseId),
        or(
          isNotNull(purchase.orderId),
          sql`EXISTS (SELECT 1 FROM ${sourceOrderObservation} so WHERE so."purchaseId" = ${purchase.id})`,
        ),
      ),
    )
    .limit(1);
  if (!orderBacked) return;
  const promoted = await q
    .update(financialTransaction)
    .set({ proofTier: "proven", updatedAt: new Date() })
    .where(
      and(
        inArray(
          financialTransaction.id,
          candidates.map((ft) => ft.id),
        ),
        inArray(financialTransaction.proofTier, ORDER_PROMOTABLE_PROOF_TIERS),
      ),
    )
    .returning({ id: financialTransaction.id });
  const byId = new Map(candidates.map((ft) => [ft.id, ft]));
  await Promise.all(
    promoted.map(({ id }) =>
      logAuditEntry(tx, input.actor, {
        entityKind: "financialTransaction",
        entityId: id,
        action: "update",
        changes: {
          proofTier: { from: byId.get(id)?.proofTier ?? null, to: "proven" },
        },
      }),
    ),
  );
}

async function allocateBankTransactionToPurchase(
  tx: Database,
  input: {
    ft: typeof financialTransaction.$inferSelect;
    targetPurchaseId: PurchaseId;
    targetShortcode: string;
    actor: ActorContext;
    shipmentProof?: {
      observationId: string;
      tracking: string;
      incurredTotalMinor: string;
      lineIds: string[];
      lineAmounts: { id: string; amountMinor: string }[];
    };
  },
): Promise<ReconcilePurchaseOrderResult> {
  const { ft, targetPurchaseId, targetShortcode, actor, shipmentProof } = input;
  const q = repositoryQueries(tx);
  const [inserted] = await q
    .insert(financialTransactionAllocation)
    .values({
      transactionId: ft.id,
      purchaseId: targetPurchaseId,
      amountMinor: ft.amount,
      confirmsMerchant: shipmentProof === undefined,
    })
    .returning({ id: financialTransactionAllocation.id });

  await Promise.all([
    logAuditEntry(tx, actor, {
      entityKind: "purchase",
      entityId: targetPurchaseId,
      action: "update",
      changes: {
        allocationAdded: {
          from: null,
          to: {
            transactionId: ft.id,
            transactionShortcode: ft.shortcode,
            amountMinor: ft.amount.toString(),
            ...(shipmentProof && {
              ...shipmentProof,
              allocationId: inserted!.id,
            }),
          },
        },
      },
    }),
    logAuditEntry(tx, actor, {
      entityKind: "financialTransaction",
      entityId: ft.id,
      action: "update",
      changes: {
        allocatedPurchaseId: { from: null, to: targetPurchaseId },
      },
    }),
    dismissNeedsYouForRecord(tx, "financialTransaction", ft.id),
  ]);
  if (!shipmentProof)
    await promoteOrderProvenTransactions(tx, {
      purchaseId: targetPurchaseId,
      transactions: [ft],
      actor,
    });

  return {
    kind: "allocated_existing",
    purchaseId: targetPurchaseId,
    purchaseShortcode: targetShortcode,
    transactionId: ft.id,
    allocationId: inserted!.id,
  };
}

async function tryReconcileUnlinkedObservationForBankTx(
  tx: Database,
  input: {
    unlinkedObservationIds: readonly string[];
    ft: typeof financialTransaction.$inferSelect;
    actor: ActorContext;
    windowDays: number;
  },
): Promise<ReconcilePurchaseOrderResult | null> {
  const { unlinkedObservationIds, ft, actor, windowDays } = input;
  const q = repositoryQueries(tx);
  // Callers pass only observations whose own date and Vendor match `ft`
  // (`findPaymentEvidenceMatches`); the bank scope keeps the observation's
  // reconcile from touching any Purchase but its own.
  for (const unlinkedObsId of unlinkedObservationIds) {
    await reconcileOrderObservationTarget(
      tx,
      unlinkedObsId,
      actor,
      windowDays,
      { bankTransactionId: ft.id },
    );

    const [nowAllocated] = await q
      .select({
        id: financialTransactionAllocation.id,
        purchaseId: financialTransactionAllocation.purchaseId,
      })
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, ft.id),
          notDeleted(financialTransactionAllocation),
        ),
      )
      .limit(1);
    if (!nowAllocated) continue;

    const [allocPurchase] = await q
      .select({ shortcode: purchase.shortcode })
      .from(purchase)
      .where(eq(purchase.id, nowAllocated.purchaseId))
      .limit(1);
    return {
      kind: "allocated_existing",
      purchaseId: nowAllocated.purchaseId,
      purchaseShortcode: allocPurchase?.shortcode ?? "",
      transactionId: ft.id,
      allocationId: nowAllocated.id,
    };
  }
  return null;
}

async function createPurchaseFromBankTransaction(
  tx: Database,
  input: {
    ft: typeof financialTransaction.$inferSelect;
    resolvedVendor: { id: VendorId; name: string; shortcode: string };
    purchaserId: LedgerPartyId | null;
    txDate: string;
    actor: ActorContext;
  },
): Promise<ReconcilePurchaseOrderResult> {
  const { ft, resolvedVendor, purchaserId, txDate, actor } = input;
  const q = repositoryQueries(tx);
  const chargeName = (
    ft.merchant?.trim() ||
    ft.rawDescription?.trim() ||
    resolvedVendor.name
  ).slice(0, 200);
  const purchaserRow = purchaserId
    ? (
        await q
          .select({ shortcode: ledgerParty.shortcode })
          .from(ledgerParty)
          .where(and(eq(ledgerParty.id, purchaserId), notDeleted(ledgerParty)))
          .limit(1)
      )[0]
    : undefined;

  const bookingPlan = statementBookingRows({
    charge: {
      transactionId: parseShortcodeFor("financialTransaction", ft.shortcode),
      amountMinor: ft.amount,
      date: txDate,
      name: chargeName,
    },
    purchaseId: null,
    purchaserId: purchaserRow
      ? parseShortcodeFor("ledgerParty", purchaserRow.shortcode)
      : null,
    vendorId: parseShortcodeFor("vendor", resolvedVendor.shortcode),
    categoryOverride: null,
    economicRole: "vendor",
    costType: "materials",
    trade: "other",
    beneficiaries: undefined,
    confirmsMerchant: true,
    remainingBookedMinor: 0n,
  });

  const { createdPurchase, createdExpense, createdAllocation } =
    await repositoryTransaction(tx, async (innerTx) => {
      const insertedPurchase = await insertPayloadWithIdentity(
        innerTx,
        purchase,
        "purchase",
        {
          shortcode: generateShortcode("purchase"),
          vendorId: resolvedVendor.id,
          vendorAccountId: null,
          purchaserOverrideId: purchaserId,
          orderId: null,
          displayLabel: bookingPlan.purchase?.displayLabel ?? chargeName,
          date: txDate,
          statedTotal: null,
          defaultTrade: "other",
          spendingCategoryId: null,
        },
      );

      const expSpec = bookingPlan.expense!;
      const insertedExpense = await insertPayloadWithIdentity(
        innerTx,
        expense,
        "expense",
        {
          shortcode: generateShortcode("expense"),
          purchaseId: insertedPurchase.id,
          name: expSpec.name,
          cost: expSpec.costMinor,
          date: expSpec.date,
          lineKind: expSpec.lineKind,
          lineBasis: expSpec.lineBasis,
          economicRole: expSpec.economicRole,
          costType: expSpec.costType,
          trade: expSpec.trade,
          bookingTransactionCode: ft.shortcode,
          spendingCategoryId: null,
          future: false,
        },
      );

      const [insertedAllocation] = await innerTx
        .insert(financialTransactionAllocation)
        .values({
          transactionId: ft.id,
          purchaseId: insertedPurchase.id,
          amountMinor: bookingPlan.allocation.amountMinor,
          confirmsMerchant: bookingPlan.allocation.confirmsMerchant,
        })
        .returning({ id: financialTransactionAllocation.id });

      return {
        createdPurchase: insertedPurchase,
        createdExpense: insertedExpense,
        createdAllocation: insertedAllocation!,
      };
    });

  await Promise.all([
    logAuditEntry(tx, actor, {
      entityKind: "purchase",
      entityId: createdPurchase.id,
      action: "create",
      changes: computeChanges(
        {},
        {
          vendorId: createdPurchase.vendorId,
          date: createdPurchase.date,
          displayLabel: createdPurchase.displayLabel,
          purchaserOverrideId: createdPurchase.purchaserOverrideId,
        },
        ["vendorId", "date", "displayLabel", "purchaserOverrideId"],
      ),
    }),
    logAuditEntry(tx, actor, {
      entityKind: "expense",
      entityId: createdExpense.id,
      action: "create",
      changes: computeChanges(
        {},
        {
          purchaseId: createdExpense.purchaseId,
          name: createdExpense.name,
          cost: createdExpense.cost?.toString() ?? null,
          date: createdExpense.date,
          lineBasis: createdExpense.lineBasis,
          bookingTransactionCode: createdExpense.bookingTransactionCode,
        },
        [
          "purchaseId",
          "name",
          "cost",
          "date",
          "lineBasis",
          "bookingTransactionCode",
        ],
      ),
    }),
    logAuditEntry(tx, actor, {
      entityKind: "financialTransaction",
      entityId: ft.id,
      action: "update",
      changes: {
        allocatedPurchaseId: { from: null, to: createdPurchase.id },
      },
    }),
    dismissNeedsYouForRecord(tx, "financialTransaction", ft.id),
  ]);

  return {
    kind: "created_from_transaction",
    purchaseId: createdPurchase.id,
    purchaseShortcode: createdPurchase.shortcode,
    expenseId: createdExpense.id,
    transactionId: ft.id,
    allocationId: createdAllocation.id,
  };
}

async function attachAnchoredCompletePaymentSet(
  tx: Database,
  input: {
    ft: typeof financialTransaction.$inferSelect;
    target: typeof purchase.$inferSelect;
    resolvedVendor: typeof vendor.$inferSelect;
    purchaserId: LedgerPartyId;
    actor: ActorContext;
    completeSets: readonly (typeof sourceOrderObservation.$inferSelect)[];
    available: bigint;
    hasExistingSettlement: boolean;
  },
): Promise<ReconcilePurchaseOrderResult | null> {
  const {
    ft,
    target,
    resolvedVendor,
    purchaserId,
    actor,
    completeSets,
    available,
    hasExistingSettlement,
  } = input;
  const q = repositoryQueries(tx);
  if (
    hasExistingSettlement ||
    !target.date ||
    new Set(
      completeSets.map((row) =>
        normalizedPaymentsSignature(row.extraction.candidate!.payments),
      ),
    ).size !== 1
  )
    return null;
  const source = completeSets[0]!;
  const candidate = source.extraction.candidate!;
  if (
    source.ledgerPartyId !== purchaserId ||
    candidate.currency !== "USD" ||
    candidate.printedGrandTotal == null ||
    moneyToMinor(candidate.printedGrandTotal) !== available ||
    sumMinor(
      candidate.payments.map((payment) => moneyToMinor(payment.amount)),
    ) !== available
  )
    return null;

  const outcome = await tryAttachUnallocatedTransactionsForOrder(tx, {
    observation: source,
    effectiveVendorId: resolvedVendor.id,
    vendorRow: resolvedVendor,
    candidateMerchant: candidate.merchant ?? resolvedVendor.name,
    eventKey: orderEventKey(source),
    purchaseId: target.id,
    orderDate: target.date,
    orderTotalMinor: available,
    purchaserId,
    payments: candidate.payments,
    requiredTransactionId: ft.id,
    actor,
  });
  if (!outcome.matchedTransactionIds.includes(ft.id)) return null;
  const [attached] = await q
    .select({ id: financialTransactionAllocation.id })
    .from(financialTransactionAllocation)
    .where(
      and(
        eq(financialTransactionAllocation.transactionId, ft.id),
        eq(financialTransactionAllocation.purchaseId, target.id),
        notDeleted(financialTransactionAllocation),
      ),
    )
    .limit(1);
  if (!attached) return null;
  return {
    kind: "allocated_existing",
    purchaseId: target.id,
    purchaseShortcode: target.shortcode,
    transactionId: ft.id,
    allocationId: attached.id,
  };
}

/**
 * Atomically recognise one observed shipment invoice against one bank posting.
 * A statement reference reserves the charge while its independent proof arrives.
 */
async function reconcileAnchoredBankCharge(
  tx: Database,
  input: {
    ft: typeof financialTransaction.$inferSelect;
    account: typeof financialAccount.$inferSelect;
    orderRef: string;
    resolvedVendor: typeof vendor.$inferSelect | null;
    purchaserId: LedgerPartyId | null;
    txDate: string;
    distinctPurchaseIds: ReadonlySet<string>;
    samePurchaseIds: ReadonlySet<string>;
    actor: ActorContext;
  },
): Promise<ReconcilePurchaseOrderResult> {
  const {
    ft,
    account,
    orderRef,
    resolvedVendor,
    purchaserId,
    txDate,
    distinctPurchaseIds,
    actor,
  } = input;
  const waiting = {
    kind: "noop",
    reason: "awaiting_shipment_payment_proof",
  } as const;
  if (
    !resolvedVendor ||
    !purchaserId ||
    ft.status !== "posted" ||
    financialAccountIdentityKind.enum.stored_value === account.identity.kind
  )
    return waiting;

  const owner = await findVendorOrderOwner(tx, {
    vendorId: resolvedVendor.id,
    orderId: orderRef,
  });
  if (owner.kind === "none") return waiting;
  if (owner.kind === "ambiguous")
    return {
      kind: "ambiguous",
      candidatePurchaseIds: owner.purchases.map((row) => row.id),
      transactionId: ft.id,
    };
  const target = owner.purchase;
  if (
    target.lifecycleDisposition === "cancelled" ||
    distinctPurchaseIds.has(target.id) ||
    (input.samePurchaseIds.size > 0 &&
      (input.samePurchaseIds.size !== 1 ||
        !input.samePurchaseIds.has(target.id)))
  )
    return waiting;
  const q = repositoryQueries(tx);
  const [observations, scopeObservations, lines, reverted] = await Promise.all([
    q
      .select()
      .from(sourceOrderObservation)
      .where(eq(sourceOrderObservation.purchaseId, target.id)),
    orderObservationsNaming(tx, [
      `order:vendor:${resolvedVendor.id}:${orderRef}`,
      `order-identity:${resolvedVendor.id}:${orderRef}`,
    ]),
    q
      .select()
      .from(expense)
      .where(
        and(
          eq(expense.purchaseId, target.id),
          notDeleted(expense),
          eq(expense.future, false),
        ),
      ),
    // includes-deleted: a rejected edge must not be recreated by replay.
    q
      .select({ id: financialTransactionAllocation.id })
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, ft.id),
          eq(financialTransactionAllocation.purchaseId, target.id),
        ),
      )
      .limit(1),
  ]);
  if (
    reverted.length ||
    [...observations, ...scopeObservations.map((row) => row.observation)].some(
      (row) => isBrowserReviewHeld(row.extraction),
    )
  )
    return waiting;

  const conflicts = await withTransaction(tx, (inner) =>
    transactionSettlementConflicts(inner, {
      transactionId: ft.id,
      purchaseIds: [target.id],
    }),
  );
  if (conflicts.size) return waiting;

  const capacity = (await buildPurchaseCapacities(tx, [target], 1)).get(
    target.id,
  );
  if (
    !capacity ||
    (capacity.purchaserId != null && capacity.purchaserId !== purchaserId)
  )
    return waiting;
  const available = availableSpendingMinor(capacity.capacity, ft.amount, ft.id);
  if (available === null || available < ft.amount) return waiting;
  const decidedEdges = await q
    .select()
    .from(decision)
    .where(
      and(
        eq(decision.channel, "identity"),
        or(
          eq(decision.subject, `financialTransaction:${ft.id}`),
          eq(decision.other, `financialTransaction:${ft.id}`),
          eq(decision.field, `financialTransaction:${ft.id}`),
        ),
      ),
    )
    .orderBy(desc(decision.at), desc(decision.id));
  const eventKeys = new Set(observations.map((row) => orderEventKey(row)));
  const reviewedOrders = new Map<string, string>();
  for (const edge of decidedEdges) {
    const peer =
      edge.subject === `financialTransaction:${ft.id}`
        ? (edge.other ?? edge.field)
        : edge.subject;
    if (peer && !reviewedOrders.has(peer)) reviewedOrders.set(peer, edge.kind);
  }
  if (
    [...reviewedOrders].some(
      ([peer, kind]) =>
        (eventKeys.has(peer) && kind === "distinct") ||
        (peer.startsWith("order:") && !eventKeys.has(peer) && kind === "same"),
    )
  )
    return waiting;

  const accepted = observations.filter(
    (row) =>
      row.extraction.status === "ready" &&
      row.vendorId === resolvedVendor.id &&
      row.extraction.candidate?.orderId != null &&
      normalizeOrderKey(row.extraction.candidate.orderId) === orderRef,
  );
  const completeSets = accepted.filter(({ extraction }) => {
    const candidate = extraction.candidate!;
    return (
      (candidate.sourceEvent ?? "confirmation") === "confirmation" &&
      (candidate.payments.length > 1 ||
        candidate.payments.some((payment) => payment.tender === "stored_value"))
    );
  });
  if (completeSets.length) {
    return (
      (await attachAnchoredCompletePaymentSet(tx, {
        ft,
        target,
        resolvedVendor,
        purchaserId,
        actor,
        completeSets,
        available,
        hasExistingSettlement: capacity.capacity.settlements.length > 0,
      })) ?? waiting
    );
  }
  const charge: ChargeMatchRead = {
    id: ft.id,
    amountMinor: ft.amount,
    occurredAt: new Date(`${txDate}T12:00:00.000Z`),
    cardLastFours: cardLastFoursOn(account.cardNumbers, txDate),
    storedValue: false,
  };
  const isConfirmation = (
    candidate: NonNullable<
      (typeof sourceOrderObservation.$inferSelect)["extraction"]["candidate"]
    >,
  ) =>
    candidate.sourceEvent === undefined ||
    candidate.sourceEvent === "confirmation";
  // The confirmation describes the original basket. Only a paired credit
  // leaves that basket; a negative receipt discount still belongs to it.
  const pairs = capacityRefundPairs(capacity.capacity);
  const basket = lines.filter(
    (line) =>
      !isRefundPairedLine(
        {
          costMinor: line.cost,
          bookingTransactionCode: line.bookingTransactionCode,
        },
        pairs,
      ),
  );
  const incurredTotalMinor = sumMinor(basket.map((line) => line.cost ?? 0n));
  const orderTotalProven =
    lines.every(
      (line) => line.cost != null && line.economicRole === "vendor",
    ) &&
    accepted.some((row) => {
      const candidate = row.extraction.candidate!;
      return (
        row.ledgerPartyId === purchaserId &&
        isConfirmation(candidate) &&
        candidate.currency === "USD" &&
        candidate.printedGrandTotal != null &&
        moneyToMinor(candidate.printedGrandTotal) === incurredTotalMinor
      );
    });
  const fullOrder = accepted.some((row) => {
    const candidate = row.extraction.candidate!;
    return (
      row.ledgerPartyId === purchaserId &&
      isConfirmation(candidate) &&
      candidate.currency === "USD" &&
      candidate.printedGrandTotal != null &&
      moneyToMinor(candidate.printedGrandTotal) === ft.amount &&
      candidate.orderedAt != null &&
      Math.abs(
        plainDateDaysBetween(candidate.orderedAt.slice(0, 10), txDate),
      ) <= POSTING_WINDOW_DAYS &&
      candidate.payments.every((payment) =>
        matchesPaymentCharge(
          orderPaymentReads([payment], candidate.orderedAt!.slice(0, 10))[0]!,
          charge,
        ),
      )
    );
  });

  const namedInvoices = [
    ...new Map(
      scopeObservations.map(({ observation }) => [observation.id, observation]),
    ).values(),
  ].filter(
    (row) =>
      row.purchaseId === null &&
      row.vendorId === resolvedVendor.id &&
      row.extraction.status === "ready",
  );
  const eligible = [...namedInvoices, ...accepted].flatMap((row) => {
    if (!orderTotalProven || row.ledgerPartyId !== purchaserId) return [];
    const candidate = row.extraction.candidate!;
    const proof = shipmentCharge(candidate);
    if (
      !proof ||
      proof.orderRef !== orderRef ||
      !matchesPaymentCharge(proof.payment, charge)
    )
      return [];
    const booked = uniqueShipmentLines(candidate.lines, basket);
    return booked ? [{ row, proof, booked }] : [];
  });
  const conflict = async (): Promise<ReconcilePurchaseOrderResult> => {
    await upsertNeedsYouQuestion(tx, {
      dedupeKey: `settlement:shipment:${ft.id}`,
      clusterKey: `settlement:shipment:${target.id}`,
      prompt: "Which shipment does this charge pay for?",
      kind: "duplicate_or_conflict",
      primaryEntity: "financialTransaction",
      primaryEntityId: ft.id,
      primaryShortcode: ft.shortcode,
      secondaryEntity: "purchase",
      secondaryEntityId: target.id,
      secondaryShortcode: target.shortcode,
      memberPartyId: purchaserId,
      actions: [
        { id: "dismiss", kind: "dismiss", label: "Dismiss", payload: {} },
      ],
    });
    return {
      kind: "ambiguous",
      candidatePurchaseIds: [target.id],
      transactionId: ft.id,
    };
  };
  const matches = new Map(
    eligible.map((match) => [
      JSON.stringify([
        match.proof.tracking,
        match.booked.map((line) => line.id).sort(),
        match.proof.payment.chargedAt.toISOString(),
        match.proof.payment.cardLastFour,
      ]),
      match,
    ]),
  );
  if (matches.size > 1) return conflict();
  const match = matches.values().next().value;
  if (!match && (!fullOrder || available !== ft.amount)) return waiting;
  if (match && match.row.purchaseId !== target.id) return waiting;

  if (match) {
    const other = await loadPostingWindowTransactions(tx, {
      paymentReads: [match.proof.payment],
      date: match.proof.payment.chargedAt.toISOString().slice(0, 10),
      kinds: ["purchase"],
    });
    if (
      other.some(
        (row) =>
          row.id !== ft.id &&
          row.accountId === ft.accountId &&
          statementOrderReference(row.rawDescription) === orderRef,
      )
    )
      return conflict();

    const prior = await q
      .select({
        changes: auditLog.changes,
        transactionId: financialTransactionAllocation.transactionId,
      })
      .from(auditLog)
      .innerJoin(
        financialTransactionAllocation,
        and(
          eq(financialTransactionAllocation.purchaseId, target.id),
          notDeleted(financialTransactionAllocation),
          sql`${financialTransactionAllocation.id}::text = ${auditLog.changes} #>> '{allocationAdded,to,allocationId}'`,
          sql`${financialTransactionAllocation.updatedAt} <= ${auditLog.createdAt}`,
        ),
      )
      .where(
        and(
          eq(auditLog.entityKind, "purchase"),
          eq(auditLog.entityId, target.id),
          sql`(${auditLog.changes} #>> '{allocationAdded,to,tracking}') IS NOT NULL`,
        ),
      );
    // A manually linked debit has no line proof. The remaining capacity
    // cannot establish that a second posting covers different goods.
    const explained = new Set<string>(prior.map((row) => row.transactionId));
    if (
      capacity.capacity.settlements.some(
        (row) =>
          row.amountMinor > 0n &&
          !row.deleted &&
          row.status !== "void" &&
          !explained.has(row.transactionId),
      )
    )
      return waiting;
    const lineIds = match.booked.map((line) => line.id);
    // Shipment evidence may describe another rendition of an already booked
    // line set. Monetary capacity alone cannot authorise a second charge.
    const overlap = prior.some(({ changes }) => {
      const proof = z
        .object({ tracking: z.string(), lineIds: z.array(z.string()) })
        .safeParse(changes?.allocationAdded?.to).data;
      if (!proof) return false;
      const priorLineIds = proof.lineIds;
      return (
        proof.tracking === match.proof.tracking ||
        lineIds.some((id) => priorLineIds.includes(id))
      );
    });
    if (overlap) return waiting;

    return allocateBankTransactionToPurchase(tx, {
      ft,
      targetPurchaseId: target.id,
      targetShortcode: target.shortcode,
      actor,
      shipmentProof: {
        observationId: match.row.id,
        tracking: match.proof.tracking,
        incurredTotalMinor: incurredTotalMinor.toString(),
        lineIds,
        lineAmounts: match.booked.map((line) => ({
          id: line.id,
          amountMinor: line.cost!.toString(),
        })),
      },
    });
  }

  return allocateBankTransactionToPurchase(tx, {
    ft,
    targetPurchaseId: target.id,
    targetShortcode: target.shortcode,
    actor,
  });
}

async function reconcileBankTransactionTarget(
  tx: Database,
  transactionId: string,
  actor: ActorContext,
  windowDays: number,
): Promise<ReconcilePurchaseOrderResult> {
  const q = repositoryQueries(tx);
  const txId = parseEntityId("financialTransaction", transactionId);
  const [ft] = await q
    .select()
    .from(financialTransaction)
    .where(
      and(eq(financialTransaction.id, txId), notDeleted(financialTransaction)),
    )
    .limit(1);

  if (!ft) return { kind: "noop", reason: "missing_transaction" };
  if (ft.status === "void" || ft.status === "expected") {
    return { kind: "noop", reason: "transaction_not_settleable" };
  }
  if (ft.ledgerTransferId !== null) {
    return { kind: "noop", reason: "linked_to_transfer" };
  }
  if (!BANK_SPENDING_KINDS.has(ft.kind)) {
    return { kind: "noop", reason: "non_spending_kind" };
  }
  if (ft.amount === 0n) {
    return { kind: "noop", reason: "zero_amount" };
  }
  const signViolation = financialTransactionSettlementViolation({
    linked: true,
    kind: ft.kind,
    amount: ft.amount < 0n ? -1 : 1,
  });
  if (signViolation) {
    return { kind: "noop", reason: "invalid_settlement_sign" };
  }
  const txDate = txEffectiveDate(ft);
  if (!txDate) return { kind: "noop", reason: "missing_date" };

  const [existingAllocs, existingBookedExpenses] = await Promise.all([
    q
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, ft.id),
          notDeleted(financialTransactionAllocation),
        ),
      ),
    q
      .select()
      .from(expense)
      .where(
        and(
          eq(expense.bookingTransactionCode, ft.shortcode),
          notDeleted(expense),
        ),
      ),
  ]);

  if (existingAllocs.length > 0) {
    const violation = allocationSetViolation({
      transactionAmountMinor: ft.amount,
      kind: ft.kind,
      next: existingAllocs.map((a) => ({
        purchaseId: a.purchaseId,
        amountMinor: a.amountMinor,
      })),
    });
    if (violation) {
      return {
        kind: "conservation_mismatch",
        reason: violation,
        transactionId: ft.id,
        expectedMinor: ft.amount,
        actualMinor: sumMinor(existingAllocs.map((a) => a.amountMinor)),
      };
    }
    await dismissNeedsYouForRecord(tx, "financialTransaction", ft.id);
    return {
      kind: "noop",
      reason: "already_allocated",
      purchaseIds: existingAllocs.map((a) => a.purchaseId),
    };
  }

  if (existingBookedExpenses.length > 0) {
    return { kind: "noop", reason: "already_booked" };
  }

  const [account] = await q
    .select()
    .from(financialAccount)
    .where(
      and(eq(financialAccount.id, ft.accountId), notDeleted(financialAccount)),
    )
    .limit(1);
  if (!account) return { kind: "noop", reason: "missing_account" };

  const purchaserId = await resolveAccountPurchaserId(tx, account, txDate);
  const resolvedVendor = await resolveTransactionVendor(tx, ft, account);
  const [paymentEvidenceMatches, identityDecisions] = await Promise.all([
    findPaymentEvidenceMatches(tx, ft, account, txDate, resolvedVendor),
    loadPurchaseIdentityDecisions(tx, [
      `financialTransaction:${ft.id}`,
      `purchaseEvent:${ft.id}`,
    ]),
  ]);
  const { purchaseIds: evidencePurchaseIds, unlinkedObservationIds } =
    paymentEvidenceMatches;
  const { distinctIds: distinctPurchaseIds, sameIds: samePurchaseIds } =
    identityDecisions;
  const orderRef =
    ft.kind === "purchase" ? statementOrderReference(ft.rawDescription) : null;
  if (orderRef)
    return reconcileAnchoredBankCharge(tx, {
      ft,
      account,
      orderRef,
      resolvedVendor,
      purchaserId,
      txDate,
      distinctPurchaseIds,
      samePurchaseIds,
      actor,
    });

  // If an unlinked revision observation's payment matches this bank charge,
  // try reconciling that observation first (it will apply the bank-proven
  // revision and allocate this transaction atomically if merchant & amount prove it).
  const revAllocated = await tryReconcileUnlinkedObservationForBankTx(tx, {
    unlinkedObservationIds,
    ft,
    actor,
    windowDays,
  });
  if (revAllocated) return revAllocated;

  const minDate = shiftPlainDate(txDate, -windowDays);
  const maxDate = shiftPlainDate(txDate, windowDays);
  const purchaseFilters = [];
  if (resolvedVendor) {
    purchaseFilters.push(
      and(
        eq(purchase.vendorId, resolvedVendor.id),
        gte(purchase.date, minDate),
        lte(purchase.date, maxDate),
      ),
    );
  }
  if (evidencePurchaseIds.length > 0) {
    purchaseFilters.push(inArray(purchase.id, evidencePurchaseIds));
  }
  if (samePurchaseIds.size > 0) {
    purchaseFilters.push(
      inArray(
        purchase.id,
        [...samePurchaseIds].map((id) => parseEntityId("purchase", id)),
      ),
    );
  }

  const candidateRows =
    purchaseFilters.length > 0
      ? await q
          .select()
          .from(purchase)
          .where(and(notDeleted(purchase), or(...purchaseFilters)))
      : [];

  // If a cancelled Purchase is proven by this live bank charge, restore it
  // before computing settlement capacities.
  for (let i = 0; i < candidateRows.length; i++) {
    const row = candidateRows[i]!;
    if (
      row.lifecycleDisposition === "cancelled" &&
      (await restoreCancelledPurchaseIfBankProven(tx, row, ft, actor))
    ) {
      const [refreshed] = await q
        .select()
        .from(purchase)
        .where(eq(purchase.id, row.id))
        .limit(1);
      if (refreshed) candidateRows[i] = refreshed;
    }
  }

  const targetSign: -1 | 1 = ft.amount < 0n ? -1 : 1;
  const capacityMap = await buildPurchaseCapacities(
    tx,
    candidateRows,
    targetSign,
  );
  const candidates = [...capacityMap.values()];

  const confirmedSameTargets =
    samePurchaseIds.size > 0
      ? candidates.filter(
          (candidate) =>
            samePurchaseIds.has(candidate.id) &&
            !distinctPurchaseIds.has(candidate.id) &&
            allocationSetViolation({
              transactionAmountMinor: ft.amount,
              kind: ft.kind,
              next: [{ purchaseId: candidate.id, amountMinor: ft.amount }],
            }) === null,
        )
      : [];

  if (confirmedSameTargets.length === 1) {
    const target = confirmedSameTargets[0]!;
    return allocateBankTransactionToPurchase(tx, {
      ft,
      targetPurchaseId: parseEntityId("purchase", target.id),
      targetShortcode: target.shortcode,
      actor,
    });
  }

  const matchVendorId =
    resolvedVendor?.id ??
    (candidates.length === 1 ? candidates[0]!.vendorId : null);

  if (matchVendorId) {
    const match = matchBankTransactionToPurchases(
      {
        id: ft.id,
        vendorId: matchVendorId,
        kind: ft.kind,
        amountMinor: ft.amount,
        date: txDate,
        purchaserId,
        distinctPurchaseIds,
      },
      candidates,
      windowDays,
    );

    // A tie between equally fitting Purchases is reversible: link the best
    // one now (allocation dismisses this charge's stale questions) and let
    // later evidence move it, rather than holding the charge for review.
    const target =
      match.kind === "unique"
        ? match.purchase
        : match.kind === "ambiguous"
          ? pickBestPurchaseCandidate(txDate, match.purchases)
          : null;
    if (target) {
      return allocateBankTransactionToPurchase(tx, {
        ft,
        targetPurchaseId: parseEntityId("purchase", target.id),
        targetShortcode: target.shortcode,
        actor,
      });
    }
  }

  if (
    ft.amount > 0n &&
    candidates.some(
      (candidate) =>
        evidencePurchaseIds.some((id) => id === candidate.id) &&
        !distinctPurchaseIds.has(candidate.id) &&
        arePurchasersCompatible(candidate.purchaserId, purchaserId) &&
        (availableSpendingMinor(candidate.capacity, ft.amount, ft.id) ?? 0n) >
          ft.amount,
    )
  )
    return { kind: "noop", reason: "awaiting_complete_payment_proof" };

  if (!resolvedVendor) {
    return { kind: "noop", reason: "unresolved_vendor" };
  }

  return createPurchaseFromBankTransaction(tx, {
    ft,
    resolvedVendor,
    purchaserId,
    txDate,
    actor,
  });
}

async function softDeleteEntityRows(
  tx: Database,
  entityKind: "purchase" | "expense",
  ids: readonly string[],
  now: Date,
  mergedIntoId?: string,
): Promise<void> {
  if (ids.length === 0) return;
  const q = repositoryQueries(tx);
  if (entityKind === "expense")
    // SAFETY: every "expense" caller passes Expense row ids.
    await removeExpenseChildren(tx, ids as readonly ExpenseId[]);
  if (mergedIntoId) {
    await q
      .update(entityIdentity)
      .set({
        mergedIntoId,
        deletedAt: sql`coalesce(${entityIdentity.deletedAt}, ${now})`,
      })
      .where(
        or(
          inArray(entityIdentity.id, [...ids]),
          inArray(entityIdentity.mergedIntoId, [...ids]),
        ),
      );
  } else {
    await q
      .update(entityIdentity)
      .set({
        deletedAt: sql`coalesce(${entityIdentity.deletedAt}, ${now})`,
      })
      .where(inArray(entityIdentity.id, [...ids]));
  }
  await q
    .update(searchDocument)
    .set({ deletedAt: now })
    .where(
      and(
        eq(searchDocument.entityKind, entityKind),
        inArray(searchDocument.entityId, [...ids]),
        notDeleted(searchDocument),
      ),
    );
}

type OrderLineDecisionChoice = {
  decision: typeof decision.$inferSelect;
  kind: string;
  productId: string | null;
};

type OrderScopeDecisions = {
  explicitPurchaseId: PurchaseId | null;
  explicitPurchaseNone: boolean;
  hasExplicitReceiptTarget: boolean;
  headerVendorAccountId: EntityId<"vendorAccount"> | null;
  headerDefaultTrade: (typeof purchase.$inferSelect)["defaultTrade"];
  headerDefaultProjectId: EntityId<"project"> | null;
  headerPurchaserId: LedgerPartyId | null;
  headerSpendingCategoryId: EntityId<"spendingCategory"> | null;
  lineChoices: Map<string, OrderLineDecisionChoice>;
  lineRecordChoices: Map<string, typeof decision.$inferSelect>;
  sourceHead: { observationId: string; supersedes: string[] } | null;
  reimport: { priorPurchaseId: PurchaseId; observationId: string } | null;
  reimportPurchases: Array<{
    purchaseId: PurchaseId;
    observationId: string;
    priorPurchaseId: string;
  }>;
  allScopeDecisions: Map<string, typeof decision.$inferSelect>;
  identitySameTxIds: Set<string>;
  identityDistinctTxIds: Set<string>;
};

function makeGap(
  kind: OrderReconcileGap["kind"],
  input: string,
  cause: string,
  options?: {
    actor?: string;
    workClass?: string;
    holdKind?: string | null;
    roster?: string;
    actions?: readonly unknown[];
  },
): OrderReconcileGap {
  return {
    kind,
    input,
    actor: options?.actor ?? "agent",
    workClass: options?.workClass ?? "agent_hold",
    holdKind: options?.holdKind ?? null,
    cause,
    roster: options?.roster ?? "none",
    since: new Date().toISOString(),
    until: null,
    actions: options?.actions ?? [],
    inputHash: null,
  };
}

function buildOrderProvenance(
  eventKey: string,
  observationId: string,
  extraDecisions: readonly (typeof decision.$inferSelect)[] = [],
): AuditProvenance {
  const inputs: AuditProvenance["inputs"] = [
    { kind: "evidence", fact: { kind: "orderObservation", id: observationId } },
  ];
  const seen = new Set<string>();
  for (const d of extraDecisions) {
    if (seen.has(d.id)) continue;
    seen.add(d.id);
    inputs.push({ kind: "decision", id: d.id, subject: d.subject });
  }
  return {
    scope: { kind: "purchaseEvent", key: eventKey },
    version: 1,
    inputs,
  };
}

function buildObservationFactKeys(
  observation: typeof sourceOrderObservation.$inferSelect,
  options: {
    effectiveVendorId: VendorId;
    purchaseId: PurchaseId | null;
  },
): string[] {
  const { effectiveVendorId, purchaseId } = options;
  const effectiveRow = { ...observation, orderVendorId: effectiveVendorId };
  const hadFactKeys = observation.factKeys.length > 0;
  const keys = new Set<string>([
    ...observation.factKeys,
    `row:SourceOrderObservation:${observation.id}`,
    orderEventKey(effectiveRow),
  ]);
  for (const token of orderIdentityTokens(observation.extraction.candidate)) {
    if (token === observation.orderScopeKey) continue;
    keys.add(`order-identity:${effectiveVendorId}:${token}`);
  }
  if (!hadFactKeys && observation.sourceClaimId && purchaseId) {
    keys.add(orderClaimPurchaseKey(observation.sourceClaimId, purchaseId));
  }
  if (observation.emailId) {
    keys.add(`row:Email:${observation.emailId}`);
  }
  for (const paymentKey of orderPaymentKeys(effectiveRow)) {
    keys.add(paymentKey);
  }
  return [...keys];
}

async function syncObservationFactKeys(
  tx: Database,
  observation: typeof sourceOrderObservation.$inferSelect,
  options: {
    effectiveVendorId: VendorId;
    purchaseId: PurchaseId | null;
  },
): Promise<string[]> {
  const nextKeys = buildObservationFactKeys(observation, options);
  if (nextKeys.length === observation.factKeys.length) {
    const existingSet = new Set(observation.factKeys);
    if (nextKeys.every((k) => existingSet.has(k))) return observation.factKeys;
  }
  await repositoryQueries(tx)
    .update(sourceOrderObservation)
    .set({ factKeys: nextKeys })
    .where(eq(sourceOrderObservation.id, observation.id));
  observation.factKeys = nextKeys;
  return nextKeys;
}

async function writeLineRecordDecisions(
  tx: Database,
  input: {
    eventKey: string;
    entries: readonly { stableLine: string; expenseId: string }[];
    actor: ActorContext;
  },
): Promise<void> {
  const { eventKey, entries, actor } = input;
  if (entries.length === 0) return;
  const q = repositoryQueries(tx);
  const subject = `purchaseEvent:${eventKey}`;
  const slots = entries.map((e) => `line-record:${e.stableLine}`);
  const existing = await q
    .select()
    .from(decision)
    .where(
      and(
        eq(decision.subject, subject),
        eq(decision.channel, "assignment"),
        inArray(decision.slot, slots),
      ),
    )
    .orderBy(desc(decision.at), desc(decision.id));
  const latestBySlot = new Map<string, typeof decision.$inferSelect>();
  for (const row of existing) {
    if (!latestBySlot.has(row.slot)) latestBySlot.set(row.slot, row);
  }
  const toInsert: (typeof decision.$inferInsert)[] = [];
  const seenSlots = new Set<string>();
  for (const entry of entries) {
    const slot = `line-record:${entry.stableLine}`;
    if (seenSlots.has(slot)) continue;
    seenSlots.add(slot);
    const prev = latestBySlot.get(slot);
    if (prev?.kind === "set" && prev.value === entry.expenseId) continue;
    toInsert.push({
      channel: "assignment",
      subject,
      slot,
      field: slot,
      kind: "set",
      value: entry.expenseId,
      actorKind: "system",
      actorId: actor.userId ?? null,
    });
  }
  if (toInsert.length > 0) {
    await q.insert(decision).values(toInsert);
  }
}

async function writeExactOrderEmailLinks(
  tx: Database,
  purchaseId: PurchaseId,
): Promise<void> {
  const candidates = await readExactOrderLinkCandidates(tx, {
    purchaseIds: [purchaseId],
  });
  if (candidates.length === 0) return;
  const q = repositoryQueries(tx);
  const subjects = [...new Set(candidates.map((c) => `email:${c.emailId}`))];
  const existing = await q
    .select({
      subject: decision.subject,
      slot: decision.slot,
    })
    .from(decision)
    .where(
      and(
        inArray(decision.subject, subjects),
        eq(decision.channel, "assignment"),
      ),
    );
  const existingPairs = new Set(existing.map((r) => `${r.subject}|${r.slot}`));
  const toInsert: (typeof decision.$inferInsert)[] = [];
  for (const cand of candidates) {
    const subject = `email:${cand.emailId}`;
    const slot = `link:${cand.purchaseId}:${cand.eventId}`;
    if (existingPairs.has(`${subject}|${slot}`)) continue;
    existingPairs.add(`${subject}|${slot}`);
    toInsert.push({
      channel: "assignment",
      subject,
      slot,
      field: slot,
      kind: "set",
      value: {
        decision: "linked",
        eventId: cand.eventId,
        purchaseId: cand.purchaseId,
        originalId: cand.originalId,
        evidenceChecksum: cand.checksum,
        proposedBy: "heuristic",
        authority: "automatic",
        status: "resolved",
        active: true,
      },
      actorKind: "system",
      actorId: null,
    });
  }
  if (toInsert.length > 0) {
    await q.insert(decision).values(toInsert);
    const touchedEmailIds = [...new Set(candidates.map((c) => c.emailId))];
    for (const emailId of touchedEmailIds) {
      await reconcileEmail(tx, emailId);
    }
  }
}

const reimportPurchaseSchema = z.object({
  purchaseId: z.string(),
  observationId: z.string(),
  priorPurchaseId: z.string(),
});

const reimportDecisionSchema = z.object({
  priorPurchaseId: z.string(),
  observationId: z.string(),
});

function parseReimportPurchaseDecision(
  row: typeof decision.$inferSelect,
): OrderScopeDecisions["reimportPurchases"][number] | null {
  if (row.kind !== "set") return null;
  const parsed = reimportPurchaseSchema.safeParse(row.value);
  if (!parsed.success) return null;
  return {
    purchaseId: parseEntityId("purchase", parsed.data.purchaseId),
    observationId: parsed.data.observationId,
    priorPurchaseId: parsed.data.priorPurchaseId,
  };
}

function parseReimportDecision(
  row: typeof decision.$inferSelect | undefined,
): OrderScopeDecisions["reimport"] {
  if (row?.kind !== "set") return null;
  const parsed = reimportDecisionSchema.safeParse(row.value);
  if (!parsed.success) return null;
  return {
    priorPurchaseId: parseEntityId("purchase", parsed.data.priorPurchaseId),
    observationId: parsed.data.observationId,
  };
}

async function loadOrderScopeDecisions(
  tx: Database,
  input: {
    observation: typeof sourceOrderObservation.$inferSelect;
    effectiveObs: typeof sourceOrderObservation.$inferSelect & {
      orderVendorId: VendorId;
    };
    extraScopeKeys?: readonly string[];
  },
): Promise<OrderScopeDecisions> {
  const { observation, effectiveObs, extraScopeKeys = [] } = input;
  const q = repositoryQueries(tx);
  const eventKeys = [
    ...new Set([
      orderEventKey(effectiveObs),
      orderEventKey(observation),
      ...extraScopeKeys,
    ]),
  ];
  const subjects = [
    ...new Set([...eventKeys, ...eventKeys.map((k) => `purchaseEvent:${k}`)]),
  ];
  const rows = await q
    .select()
    .from(decision)
    .where(
      and(
        inArray(decision.subject, subjects),
        inArray(decision.channel, ["assignment", "identity"]),
      ),
    )
    .orderBy(desc(decision.at), desc(decision.id));

  const latestAssignment = new Map<string, typeof decision.$inferSelect>();
  const reimportPurchases: OrderScopeDecisions["reimportPurchases"] = [];
  const identitySameTxIds = new Set<string>();
  const identityDistinctTxIds = new Set<string>();
  const seenTxIdentity = new Set<string>();

  for (const row of rows) {
    if (row.channel === "assignment") {
      const field = row.field ?? row.slot;
      if (field === "reimport-purchase") {
        const parsedReimport = parseReimportPurchaseDecision(row);
        if (parsedReimport) reimportPurchases.push(parsedReimport);
      }
      if (!latestAssignment.has(field)) {
        latestAssignment.set(field, row);
      }
    } else if (row.channel === "identity") {
      const peer = row.other ?? row.field ?? "";
      if (peer.startsWith("financialTransaction:")) {
        const tid = peer.slice("financialTransaction:".length);
        if (!seenTxIdentity.has(tid)) {
          seenTxIdentity.add(tid);
          if (row.kind === "same") identitySameTxIds.add(tid);
          else if (row.kind === "distinct") identityDistinctTxIds.add(tid);
        }
      }
    }
  }

  let explicitPurchaseId: PurchaseId | null = null;
  let explicitPurchaseNone = false;
  const receiptChoice =
    observation.sourceKind === "receipt_photo"
      ? latestAssignment.get(receiptPhotoTargetField(observation.id))
      : undefined;
  const eventPurchaseChoice = latestAssignment.get("purchaseId");
  const eventChoiceIsNewer =
    eventPurchaseChoice !== undefined &&
    receiptChoice !== undefined &&
    rows.indexOf(eventPurchaseChoice) < rows.indexOf(receiptChoice);
  const hasExplicitReceiptTarget =
    !eventChoiceIsNewer &&
    receiptChoice?.kind === "set" &&
    typeof receiptChoice.value === "string";
  const purchaseChoice = hasExplicitReceiptTarget
    ? receiptChoice
    : eventPurchaseChoice;
  if (purchaseChoice?.kind === "none") {
    explicitPurchaseNone = true;
  } else if (
    purchaseChoice?.kind === "set" &&
    typeof purchaseChoice.value === "string"
  ) {
    const canonical = await resolveCanonicalEntityId(tx, purchaseChoice.value);
    explicitPurchaseId = parseEntityId("purchase", canonical);
  }

  const stringField = (name: string): string | null => {
    const row = latestAssignment.get(name);
    if (row?.kind === "set" && typeof row.value === "string") return row.value;
    return null;
  };

  const rawVa = stringField("vendorAccountId");
  const headerVendorAccountId = rawVa
    ? parseEntityId("vendorAccount", rawVa)
    : null;
  const rawTrade = stringField("defaultTrade");
  const parsedTrade =
    rawTrade !== null ? tradeSchema.safeParse(rawTrade) : null;
  const headerDefaultTrade = parsedTrade?.success ? parsedTrade.data : null;
  const rawProject = stringField("defaultProjectId");
  const headerDefaultProjectId = rawProject
    ? parseEntityId("project", rawProject)
    : null;
  const rawPurchaser = stringField("purchaserId");
  const headerPurchaserId = rawPurchaser
    ? parseEntityId("ledgerParty", rawPurchaser)
    : null;
  const rawCategory = stringField("spendingCategoryId");
  const headerSpendingCategoryId = rawCategory
    ? parseEntityId("spendingCategory", rawCategory)
    : null;

  const lineDecisionValueSchema = z
    .object({
      kind: z.string().optional(),
      productId: z.string().optional(),
    })
    .loose();
  const lineChoices = new Map<string, OrderLineDecisionChoice>();
  const lineRecordChoices = new Map<string, typeof decision.$inferSelect>();
  for (const [field, row] of latestAssignment) {
    if (field.startsWith("line:")) {
      const stableLine = field.slice("line:".length);
      if (row.kind === "set") {
        const parsed = lineDecisionValueSchema.safeParse(row.value);
        if (parsed.success) {
          const kind = parsed.data.kind ?? "unknown";
          let productId: string | null = null;
          if (kind === "existing" && parsed.data.productId) {
            productId = await resolveCanonicalEntityId(
              tx,
              parsed.data.productId,
            );
          }
          lineChoices.set(stableLine, { decision: row, kind, productId });
        }
      }
    } else if (field.startsWith("line-record:")) {
      const stableLine = field.slice("line-record:".length);
      lineRecordChoices.set(stableLine, row);
    }
  }

  let sourceHead: { observationId: string; supersedes: string[] } | null = null;
  const headField = orderSourceHeadField(observation);
  const headRow = latestAssignment.get(headField);
  if (headRow?.kind === "set") {
    const parsed = reviewedOrderHead.safeParse(headRow.value);
    if (parsed.success) sourceHead = parsed.data;
  }

  const reimport = parseReimportDecision(latestAssignment.get("reimport"));

  return {
    explicitPurchaseId,
    explicitPurchaseNone,
    hasExplicitReceiptTarget,
    headerVendorAccountId,
    headerDefaultTrade,
    headerDefaultProjectId,
    headerPurchaserId,
    headerSpendingCategoryId,
    lineChoices,
    lineRecordChoices,
    sourceHead,
    reimport,
    reimportPurchases,
    allScopeDecisions: latestAssignment,
    identitySameTxIds,
    identityDistinctTxIds,
  };
}

async function loadExpenseAssignmentDecisions(
  tx: Database,
  expenseIds: readonly string[],
): Promise<Map<string, Map<string, typeof decision.$inferSelect>>> {
  const result = new Map<string, Map<string, typeof decision.$inferSelect>>();
  if (expenseIds.length === 0) return result;
  const subjects = expenseIds.map((id) => `expense:${id}`);
  const rows = await repositoryQueries(tx)
    .select()
    .from(decision)
    .where(
      and(
        inArray(decision.subject, subjects),
        eq(decision.channel, "assignment"),
      ),
    )
    .orderBy(desc(decision.at), desc(decision.id));
  for (const row of rows) {
    const expId = row.subject.slice("expense:".length);
    let fieldMap = result.get(expId);
    if (!fieldMap) {
      fieldMap = new Map();
      result.set(expId, fieldMap);
    }
    const field = row.field ?? row.slot;
    if (!fieldMap.has(field)) fieldMap.set(field, row);
  }
  return result;
}

function normalizedPaymentsSignature(
  payments: readonly {
    amount: number;
    chargedAt?: string | null;
    cardLastFour?: string | null;
    tender?: "card" | "stored_value" | "unknown";
  }[],
): string {
  return JSON.stringify(
    payments
      .map((p) => ({
        amountMinor: moneyToMinor(p.amount).toString(),
        chargedDay: p.chargedAt ? p.chargedAt.slice(0, 10) : null,
        cardLastFour: p.cardLastFour ?? null,
        tender: p.tender ?? "unknown",
      }))
      .sort((a, b) =>
        `${a.amountMinor}|${a.chargedDay ?? ""}|${a.cardLastFour ?? ""}|${a.tender}`.localeCompare(
          `${b.amountMinor}|${b.chargedDay ?? ""}|${b.cardLastFour ?? ""}|${b.tender}`,
        ),
      ),
  );
}

function lineRecordActions(
  subject: string,
  lines: readonly {
    lineIndex: number;
    title: string;
    binding?: { stableLineId?: string | null };
  }[],
  candidates: readonly { id: string; name: string; cost: bigint | null }[],
) {
  return lines.flatMap((line) => {
    const stableLine = line.binding?.stableLineId ?? String(line.lineIndex);
    return candidates.map((cand) => ({
      channel: "assignment" as const,
      kind: "set" as const,
      subject,
      field: `line-record:${stableLine}`,
      value: cand.id,
      label: `Match "${line.title}" to "${cand.name}"`,
    }));
  });
}

type CreatedOrderExpenseEntry = {
  lineIndex: number;
  stableLine: string;
  expenseId: ExpenseId;
};

/** Books the order's item lines and records which Expense each line wrote. */
async function insertOrderLineRecords(
  tx: Database,
  input: Parameters<typeof insertItemizedOrderExpenses>[1],
): Promise<CreatedOrderExpenseEntry[]> {
  const entries = await insertItemizedOrderExpenses(tx, input);
  await writeLineRecordDecisions(tx, {
    eventKey: input.eventKey,
    entries,
    actor: input.actor,
  });
  return entries;
}

/**
 * Proven Products by line index, and the lines whose proof the catalog could
 * not settle (ambiguous or contested), which no later step may create for.
 */
type ReceiptProductDefaults = ReadonlyMap<number, EntityId<"product">> & {
  readonly blockedLineIndexes?: ReadonlySet<number>;
};

/** Read-only: runs before the unlinked-spending check, so it never writes. */
async function receiptProductDefaults(
  tx: Database,
  booking: ReturnType<typeof orderBookingInput>,
  lineChoices?: ReadonlyMap<string, OrderLineDecisionChoice>,
): Promise<ReceiptProductDefaults> {
  // Resolve only newly booked order lines, from any live order source, against
  // the whole catalog's proof. Replays never replace a member assignment or
  // add a derived Product id to the source fingerprint.
  const { observation } = booking;
  if (
    observation.sourceKind === "browser_order" ||
    !observation.extraction.candidate ||
    booking.refund ||
    booking.cancelled
  )
    return new Map();
  const lines = booking.lines.filter(
    (line) =>
      line.lineKind === "principal" &&
      line.amountMinor !== null &&
      line.amountMinor >= 0n &&
      !line.productId &&
      !line.binding?.createProduct &&
      !lineChoices?.has(line.binding?.stableLineId ?? String(line.lineIndex)),
  );
  if (!lines.length) return new Map();
  // A retailer capture's SKUs are issued by that retailer.
  const retailer = observation.sourceExternalKey.split(":", 1)[0];
  const issuerSource =
    observation.sourceKind === "vendor_export" &&
    retailerIntakeKey.safeParse(retailer).success
      ? retailer
      : null;
  const { matches, blockedLineIndexes } = await resolveProvenOrderLineProducts(
    tx,
    lines.map((line) => ({ lineIndex: line.lineIndex, line })),
    await loadSellerVendor(tx, observation.vendorId, issuerSource),
  );
  return Object.assign(matches, { blockedLineIndexes });
}

async function insertItemizedOrderExpenses(
  tx: Database,
  input: {
    purchaseId: PurchaseId;
    date: string | null;
    defaultTrade: (typeof purchase.$inferSelect)["defaultTrade"];
    booking: ReturnType<typeof orderBookingInput>;
    eventKey: string;
    observationId: string;
    receiptProducts?: ReceiptProductDefaults;
    lineChoices?: ReadonlyMap<string, OrderLineDecisionChoice>;
    actor: ActorContext;
  },
): Promise<CreatedOrderExpenseEntry[]> {
  const {
    purchaseId,
    date,
    defaultTrade,
    booking,
    eventKey,
    observationId,
    lineChoices,
    actor,
  } = input;
  const proven =
    input.receiptProducts ??
    (await receiptProductDefaults(tx, booking, lineChoices));
  // Callers have passed every conflict and conservation check: a verified
  // structured receipt line that no Product is proven to be gets an observed
  // Product now, so it books linked. Enrichment is requested after settling.
  const { ensureReceiptLineProducts } =
    await loadReceiptProductAutoCreateHooks();
  const created = await ensureReceiptLineProducts(tx, {
    purchaseId,
    vendorId: parseEntityId(
      "vendor",
      booking.observation.orderVendorId ?? booking.observation.vendorId,
    ),
    booking,
    lineChoices,
    existingMatches: proven,
    blockedLineIndexes: proven.blockedLineIndexes ?? new Set(),
    actor,
  });
  const receiptProducts = new Map([...proven, ...created]);
  const createdEntries: CreatedOrderExpenseEntry[] = [];
  const createdPairs: Array<{
    row: typeof expense.$inferSelect;
    lineIndex: number;
    stableLine: string;
    choice?: OrderLineDecisionChoice;
  }> = [];

  await repositoryTransaction(tx, async (innerTx) => {
    for (const line of booking.lines) {
      const stableLine = line.binding?.stableLineId ?? String(line.lineIndex);
      const choice = lineChoices?.get(stableLine);
      let rawProductId: string | null = null;
      if (line.lineKind === "principal") {
        if (choice?.kind === "existing" && choice.productId) {
          rawProductId = choice.productId;
        } else if (choice?.kind === "expense_only") {
          rawProductId = null;
        } else if (line.productId) {
          rawProductId = await resolveCanonicalEntityId(tx, line.productId);
        } else if (!choice) {
          rawProductId = receiptProducts.get(line.lineIndex) ?? null;
        }
      }
      const productId = rawProductId
        ? parseEntityId("product", rawProductId)
        : null;
      const resolvedQty =
        line.quantity !== undefined && line.quantity !== null
          ? line.quantity
          : booking.policy.unpriced
            ? null
            : 1;
      const validQuantity =
        productId !== null &&
        resolvedQty !== null &&
        (resolvedQty !== 0 ||
          (line.amountMinor !== null && line.amountMinor < 0n))
          ? resolvedQty
          : null;
      const lineCostType =
        line.costType ??
        (line.lineKind === "principal" && choice?.kind !== "expense_only"
          ? "materials"
          : "services");
      const inserted = await insertPayloadWithIdentity(
        innerTx,
        expense,
        "expense",
        {
          shortcode: generateShortcode("expense"),
          purchaseId,
          name: line.title.slice(0, 200),
          cost: booking.policy.unpriced ? null : line.amountMinor,
          sourceCurrency: booking.sourceCurrency,
          sourceCostMinor: line.sourceCostMinor,
          date,
          lineKind: line.lineKind,
          lineBasis: "item_line",
          economicRole: "vendor",
          costType: lineCostType,
          trade: defaultTrade ?? "other",
          productId,
          productQuantity: validQuantity,
          url: line.productUrl ?? null,
          bookingTransactionCode: null,
          future: false,
        },
      );
      createdPairs.push({
        row: inserted,
        lineIndex: line.lineIndex,
        stableLine,
        choice,
      });
    }
  });

  for (const { row, lineIndex, stableLine, choice } of createdPairs) {
    createdEntries.push({ lineIndex, stableLine, expenseId: row.id });
    const provenance = buildOrderProvenance(
      eventKey,
      observationId,
      choice ? [choice.decision] : [],
    );
    await withKernelApply(provenance, () =>
      logAuditEntry(tx, actor, {
        entityKind: "expense",
        entityId: row.id,
        action: "create",
        changes: computeChanges(
          {},
          {
            purchaseId: row.purchaseId,
            name: row.name,
            cost: row.cost?.toString() ?? null,
            date: row.date,
            lineKind: row.lineKind,
            lineBasis: row.lineBasis,
            productId: row.productId,
          },
          [
            "purchaseId",
            "name",
            "cost",
            "date",
            "lineKind",
            "lineBasis",
            "productId",
          ],
        ),
      }),
    );
  }
  return createdEntries;
}

async function insertUnpricedAllocationExpense(
  tx: Database,
  input: {
    purchaseId: PurchaseId;
    name: string;
    cost: bigint;
    date: string | null;
    defaultTrade: (typeof purchase.$inferSelect)["defaultTrade"];
    eventKey: string;
    observationId: string;
    actor: ActorContext;
  },
): Promise<ExpenseId> {
  const inserted = await repositoryTransaction(tx, (innerTx) =>
    insertPayloadWithIdentity(innerTx, expense, "expense", {
      shortcode: generateShortcode("expense"),
      purchaseId: input.purchaseId,
      name: input.name.slice(0, 200),
      cost: input.cost,
      date: input.date,
      lineKind: "principal",
      lineBasis: "allocation",
      economicRole: "vendor",
      costType: "materials",
      trade: input.defaultTrade ?? "other",
      productId: null,
      productQuantity: null,
      bookingTransactionCode: null,
      future: false,
    }),
  );
  await withKernelApply(
    buildOrderProvenance(input.eventKey, input.observationId),
    () =>
      logAuditEntry(tx, input.actor, {
        entityKind: "expense",
        entityId: inserted.id,
        action: "create",
        changes: computeChanges(
          {},
          {
            purchaseId: inserted.purchaseId,
            name: inserted.name,
            cost: inserted.cost?.toString() ?? null,
            date: inserted.date,
            lineKind: inserted.lineKind,
            lineBasis: inserted.lineBasis,
          },
          ["purchaseId", "name", "cost", "date", "lineKind", "lineBasis"],
        ),
      }),
  );
  return inserted.id;
}

async function applyPurchaseEnrichment(
  tx: Database,
  existing: typeof purchase.$inferSelect,
  incoming: PurchaseEnrichmentIncoming,
  actor: ActorContext,
  options?: {
    appendReceiptDateNote?: boolean;
    provenance?: AuditProvenance;
  },
): Promise<boolean> {
  const patch = planPurchaseEnrichment(existing, incoming);
  let nextNotes: string | undefined;
  if (
    options?.appendReceiptDateNote &&
    !existing.notes?.includes(RECEIPT_DATE_NOTE)
  ) {
    nextNotes = [existing.notes, RECEIPT_DATE_NOTE]
      .filter(Boolean)
      .join("\n\n");
  }
  if (Object.keys(patch).length === 0 && nextNotes === undefined) return false;
  await repositoryQueries(tx)
    .update(purchase)
    .set({
      ...patch,
      ...(nextNotes !== undefined ? { notes: nextNotes } : {}),
      updatedAt: new Date(),
    })
    .where(eq(purchase.id, existing.id));
  const changes = computeChanges(
    {
      orderId: existing.orderId,
      statedTotal: existing.statedTotal?.toString() ?? null,
      vendorAccountId: existing.vendorAccountId,
      date: existing.date,
      purchaserOverrideId: existing.purchaserOverrideId,
      sourceCurrency: existing.sourceCurrency,
      sourceStatedTotalMinor: existing.sourceStatedTotalMinor,
      notes: existing.notes,
    },
    {
      orderId: patch.orderId ?? existing.orderId,
      statedTotal:
        (patch.statedTotal ?? existing.statedTotal)?.toString() ?? null,
      vendorAccountId: patch.vendorAccountId ?? existing.vendorAccountId,
      date: patch.date ?? existing.date,
      purchaserOverrideId:
        patch.purchaserOverrideId ?? existing.purchaserOverrideId,
      sourceCurrency: patch.sourceCurrency ?? existing.sourceCurrency,
      sourceStatedTotalMinor:
        patch.sourceStatedTotalMinor ?? existing.sourceStatedTotalMinor,
      notes: nextNotes ?? existing.notes,
    },
    [
      "orderId",
      "statedTotal",
      "vendorAccountId",
      "date",
      "purchaserOverrideId",
      "sourceCurrency",
      "sourceStatedTotalMinor",
      "notes",
    ],
  );
  if (changes) {
    const runAudit = () =>
      logAuditEntry(tx, actor, {
        entityKind: "purchase",
        entityId: existing.id,
        action: "update",
        changes,
      });
    if (options?.provenance) {
      await withKernelApply(options.provenance, runAudit);
    } else {
      await runAudit();
    }
  }
  return true;
}

async function linkObservationToPurchase(
  tx: Database,
  observation: typeof sourceOrderObservation.$inferSelect,
  purchaseId: PurchaseId,
  effectiveVendorId?: VendorId,
  options?: { forceRepoint?: boolean },
): Promise<void> {
  const shouldUpdatePurchaseId =
    observation.purchaseId === null ||
    (options?.forceRepoint === true && observation.purchaseId !== purchaseId);
  if (shouldUpdatePurchaseId) {
    await repositoryQueries(tx)
      .update(sourceOrderObservation)
      .set({ purchaseId })
      .where(eq(sourceOrderObservation.id, observation.id));
    observation.purchaseId = purchaseId;
  }
  await syncObservationFactKeys(tx, observation, {
    effectiveVendorId: effectiveVendorId ?? observation.vendorId,
    purchaseId: observation.purchaseId,
  });
}

/** An order's stated payments as match reads; an undated payment charges at noon UTC on the order date. */
function orderPaymentReads(
  payments: readonly {
    amount: number;
    chargedAt?: string | null;
    cardLastFour?: string | null;
    tender?: "card" | "stored_value" | "unknown";
  }[],
  orderDate: string,
): PaymentMatchRead[] {
  return payments.map((p) => ({
    amountMinor: moneyToMinor(p.amount),
    chargedAt: p.chargedAt
      ? new Date(p.chargedAt)
      : new Date(`${orderDate}T12:00:00.000Z`),
    cardLastFour: p.cardLastFour ?? null,
    tender: p.tender ?? "unknown",
  }));
}

/**
 * Live, untransferred bank rows of the given kinds whose amount equals a
 * payment and whose effective date (transaction date, else posted date)
 * falls within the posting window around the order date.
 */
async function loadPostingWindowTransactions(
  tx: Database,
  input: {
    paymentReads: readonly PaymentMatchRead[];
    date: string;
    kinds: readonly (typeof financialTransaction.$inferSelect)["kind"][];
  },
): Promise<(typeof financialTransaction.$inferSelect)[]> {
  const amounts = [...new Set(input.paymentReads.map((p) => p.amountMinor))];
  const minDate = shiftPlainDate(input.date, -POSTING_WINDOW_DAYS);
  const maxDate = shiftPlainDate(input.date, POSTING_WINDOW_DAYS);
  return repositoryQueries(tx)
    .select()
    .from(financialTransaction)
    .where(
      and(
        notDeleted(financialTransaction),
        inArray(financialTransaction.amount, amounts),
        inArray(financialTransaction.kind, [...input.kinds]),
        inArray(financialTransaction.status, ["observed", "pending", "posted"]),
        sql`${financialTransaction.ledgerTransferId} IS NULL`,
        or(
          and(
            gte(financialTransaction.transactionDate, minDate),
            lte(financialTransaction.transactionDate, maxDate),
          ),
          and(
            sql`${financialTransaction.transactionDate} IS NULL`,
            gte(financialTransaction.postedDate, minDate),
            lte(financialTransaction.postedDate, maxDate),
          ),
        ),
      ),
    );
}

/**
 * A bank row as a charge candidate for the order, or null when it has no live
 * account or date, resolves to another Vendor, fails the caller's merchant
 * gate, or comes from an account whose purchaser cannot have made the order.
 */
async function sellerCompatibleCharge(
  tx: Database,
  input: {
    row: typeof financialTransaction.$inferSelect;
    account: typeof financialAccount.$inferSelect | undefined;
    effectiveVendorId: VendorId;
    purchaserId: LedgerPartyId | null;
    merchantAccepts: (txVendor: typeof vendor.$inferSelect | null) => boolean;
  },
): Promise<ChargeMatchRead | null> {
  const { row, account, effectiveVendorId, purchaserId } = input;
  const date = txEffectiveDate(row);
  if (!account || !date) return null;
  const txVendor = await resolveTransactionVendor(tx, row, account);
  if (txVendor && txVendor.id !== effectiveVendorId) return null;
  if (!input.merchantAccepts(txVendor)) return null;
  const txPurchaser = await resolveAccountPurchaserId(tx, account, date);
  if (!arePurchasersCompatible(purchaserId, txPurchaser)) return null;
  return {
    id: row.id,
    amountMinor: row.amount,
    occurredAt: new Date(`${date}T12:00:00.000Z`),
    cardLastFours: cardLastFoursOn(account.cardNumbers, date),
    storedValue: account.identity.kind === "stored_value",
  };
}

async function checkOrderBankProof(
  tx: Database,
  input: {
    effectiveVendorId: VendorId;
    vendorRow: typeof vendor.$inferSelect;
    candidate: NonNullable<
      (typeof sourceOrderObservation.$inferSelect)["extraction"]["candidate"]
    >;
    booking: ReturnType<typeof orderBookingInput>;
    purchaserId: LedgerPartyId | null;
    ownPurchaseId: PurchaseId;
  },
): Promise<Array<{
  tx: typeof financialTransaction.$inferSelect;
  amountMinor: bigint;
}> | null> {
  const {
    effectiveVendorId,
    vendorRow,
    candidate,
    booking,
    purchaserId,
    ownPurchaseId,
  } = input;
  if (
    candidate.payments.length === 0 ||
    booking.totalMinor === null ||
    !booking.date
  ) {
    return null;
  }
  const paymentReads = orderPaymentReads(candidate.payments, booking.date);
  const paidSum = sumMinor(paymentReads.map((p) => p.amountMinor));
  if (paidSum !== booking.totalMinor) return null;

  const q = repositoryQueries(tx);
  const rawTxs = await loadPostingWindowTransactions(tx, {
    paymentReads,
    date: booking.date,
    kinds: ["purchase"],
  });
  if (rawTxs.length === 0) return null;

  const txIds = rawTxs.map((t) => t.id);
  const accountIds = [...new Set(rawTxs.map((t) => t.accountId))];
  const [allocs, accounts] = await Promise.all([
    q
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          inArray(financialTransactionAllocation.transactionId, txIds),
          notDeleted(financialTransactionAllocation),
        ),
      ),
    q
      .select()
      .from(financialAccount)
      .where(
        and(
          inArray(financialAccount.id, accountIds),
          notDeleted(financialAccount),
        ),
      ),
  ]);
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const allocsByTx = new Map<
    string,
    (typeof financialTransactionAllocation.$inferSelect)[]
  >();
  for (const a of allocs) {
    const list = allocsByTx.get(a.transactionId) ?? [];
    list.push(a);
    allocsByTx.set(a.transactionId, list);
  }

  const merchantNames = [
    candidate.merchant,
    vendorRow.name,
    ...(vendorRow.aliases ?? []),
  ];
  const chargeCandidates: ChargeMatchRead[] = [];
  const txById = new Map<string, typeof financialTransaction.$inferSelect>();
  for (const row of rawTxs) {
    const rowAllocs = allocsByTx.get(row.id) ?? [];
    if (rowAllocs.some((a) => a.purchaseId !== ownPurchaseId)) continue;
    // Bank proof always requires the row's merchant text to name the seller.
    const charge = await sellerCompatibleCharge(tx, {
      row,
      account: accountById.get(row.accountId),
      effectiveVendorId,
      purchaserId,
      merchantAccepts: () =>
        merchantMatchesNames(row.merchant, row.rawDescription, merchantNames),
    });
    if (!charge) continue;
    txById.set(row.id, row);
    chargeCandidates.push(charge);
  }

  const matched = completePaymentMatches(paymentReads, chargeCandidates);
  if (!matched || matched.length !== paymentReads.length) return null;
  const result: Array<{
    tx: typeof financialTransaction.$inferSelect;
    amountMinor: bigint;
  }> = [];
  for (const leg of matched) {
    const matchedTx = txById.get(leg.transactionId);
    if (!matchedTx) return null;
    result.push({ tx: matchedTx, amountMinor: leg.amountMinor });
  }
  return result;
}

async function tryAttachUnallocatedTransactionsForOrder(
  tx: Database,
  input: {
    observation: typeof sourceOrderObservation.$inferSelect;
    effectiveVendorId: VendorId;
    vendorRow: typeof vendor.$inferSelect;
    candidateMerchant: string;
    eventKey: string;
    purchaseId: PurchaseId;
    orderDate: string | null;
    orderTotalMinor: bigint | null;
    purchaserId: LedgerPartyId | null;
    payments: readonly {
      amount: number;
      chargedAt?: string | null;
      cardLastFour?: string | null;
      tender?: "card" | "stored_value" | "unknown";
    }[];
    actor: ActorContext;
    requiredTransactionId?: string;
  },
): Promise<{
  matchedTransactionIds: string[];
  paymentOutcomes: OrderRelatedPaymentOutcome[];
}> {
  const {
    observation,
    effectiveVendorId,
    vendorRow,
    candidateMerchant,
    eventKey,
    purchaseId,
    orderDate,
    orderTotalMinor,
    purchaserId,
    actor,
  } = input;
  if (!orderDate || orderTotalMinor === null || orderTotalMinor === 0n) {
    return { matchedTransactionIds: [], paymentOutcomes: [] };
  }
  const q = repositoryQueries(tx);
  const paymentReads: PaymentMatchRead[] =
    input.payments.length > 0
      ? orderPaymentReads(input.payments, orderDate)
      : [
          {
            amountMinor: orderTotalMinor,
            chargedAt: new Date(`${orderDate}T12:00:00.000Z`),
            cardLastFour: null,
            tender: "unknown",
          },
        ];

  const rawTxs = await loadPostingWindowTransactions(tx, {
    paymentReads,
    date: orderDate,
    kinds: ["purchase", "fee", "refund"],
  });
  if (rawTxs.length === 0) {
    return { matchedTransactionIds: [], paymentOutcomes: [] };
  }

  const txIds = rawTxs.map((t) => t.id);
  const txShortcodes = rawTxs.map((t) => t.shortcode);
  const accountIds = [...new Set(rawTxs.map((t) => t.accountId))];
  const purchaseSubject = `purchase:${purchaseId}`;
  const [existingAllocs, bookedExpenses, accounts, distinctTxDecisions] =
    await Promise.all([
      // includes-deleted: a previously removed edge to this order is excluded from replay.
      q
        .select({ transactionId: financialTransactionAllocation.transactionId })
        .from(financialTransactionAllocation)
        .where(
          and(
            inArray(financialTransactionAllocation.transactionId, txIds),
            or(
              notDeleted(financialTransactionAllocation),
              eq(financialTransactionAllocation.purchaseId, purchaseId),
            ),
          ),
        ),
      q
        .select({ code: expense.bookingTransactionCode })
        .from(expense)
        .where(
          and(
            inArray(expense.bookingTransactionCode, txShortcodes),
            notDeleted(expense),
          ),
        ),
      q
        .select()
        .from(financialAccount)
        .where(
          and(
            inArray(financialAccount.id, accountIds),
            notDeleted(financialAccount),
          ),
        ),
      q
        .select()
        .from(decision)
        .where(
          and(
            eq(decision.channel, "identity"),
            or(
              eq(decision.subject, purchaseSubject),
              eq(decision.other, purchaseSubject),
              eq(decision.subject, eventKey),
              eq(decision.other, eventKey),
            ),
          ),
        )
        .orderBy(desc(decision.at), desc(decision.id)),
    ]);

  const distinctTxIds = new Set<string>();
  const seenTxDecision = new Set<string>();
  for (const rowDecision of distinctTxDecisions) {
    const peer =
      rowDecision.subject === purchaseSubject ||
      rowDecision.subject === eventKey
        ? (rowDecision.other ?? rowDecision.field)
        : rowDecision.subject;
    if (!peer || !peer.startsWith("financialTransaction:")) continue;
    const tid = peer.slice("financialTransaction:".length);
    if (seenTxDecision.has(tid)) continue;
    seenTxDecision.add(tid);
    if (rowDecision.kind === "distinct") distinctTxIds.add(tid);
  }

  const allocatedTxIds = new Set(existingAllocs.map((a) => a.transactionId));
  const bookedShortcodes = new Set(
    bookedExpenses.map((e) => e.code).filter((c): c is string => c !== null),
  );
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const allPaymentsHaveCardLastFour = paymentReads.every(
    (p) => p.cardLastFour !== null,
  );
  const merchantNames = [
    candidateMerchant,
    vendorRow.name,
    ...(vendorRow.aliases ?? []),
  ];
  const chargeCandidates: ChargeMatchRead[] = [];
  const txById = new Map<string, typeof financialTransaction.$inferSelect>();

  for (const row of rawTxs) {
    if (allocatedTxIds.has(row.id)) continue;
    if (bookedShortcodes.has(row.shortcode)) continue;
    if (distinctTxIds.has(row.id)) continue;
    // A separately billed shipment goes through the anchored proof. The
    // complete order path can still claim a full set from that same order.
    const ref =
      row.kind === "purchase"
        ? statementOrderReference(row.rawDescription)
        : null;
    if (
      ref &&
      (ref !==
        normalizeOrderKey(observation.extraction.candidate?.orderId ?? "") ||
        sumMinor(paymentReads.map((payment) => payment.amountMinor)) !==
          orderTotalMinor ||
        observation.extraction.candidate?.sourceEvent === "shipped")
    )
      continue;
    // Attachment trusts a resolved vendor, printed card numbers, or a row
    // with no merchant text; otherwise the merchant text must name the seller.
    const charge = await sellerCompatibleCharge(tx, {
      row,
      account: accountById.get(row.accountId),
      effectiveVendorId,
      purchaserId,
      merchantAccepts: (txVendor) =>
        txVendor !== null ||
        allPaymentsHaveCardLastFour ||
        !(row.merchant?.trim() || row.rawDescription?.trim()) ||
        merchantMatchesNames(row.merchant, row.rawDescription, merchantNames),
    });
    if (!charge) continue;
    txById.set(row.id, row);
    chargeCandidates.push(charge);
  }

  const effectiveObs = { ...observation, orderVendorId: effectiveVendorId };
  const primaryPaymentKey =
    orderPaymentKeys(effectiveObs)[0] ?? `payment:source:${eventKey}`;

  const matched = completePaymentMatches(paymentReads, chargeCandidates);
  if (!matched || matched.length === 0) {
    // Check for ambiguous multiple matching charges for 1 order.
    if (paymentReads.length === 1 && input.payments.length > 0) {
      const compatible = chargeCandidates.filter((c) =>
        matchesPaymentCharge(paymentReads[0]!, c),
      );
      if (compatible.length > 1) {
        return {
          matchedTransactionIds: [],
          paymentOutcomes: [
            {
              paymentKey: primaryPaymentKey,
              gap: makeGap(
                "decision",
                PAYMENT_REVIEW_QUESTIONS.chargeChoice,
                "purchaseEvent.payment.charge-choice",
                {
                  actor: "member",
                  workClass: "member_hold",
                  holdKind: "payment_ambiguity",
                  roster: "candidates",
                  actions: compatible.map((c) => ({
                    channel: "identity",
                    kind: "same",
                    subject: eventKey,
                    field: `financialTransaction:${c.id}`,
                    label: "Same payment",
                  })),
                },
              ),
            },
          ],
        };
      }
    }
    return { matchedTransactionIds: [], paymentOutcomes: [] };
  }

  if (
    input.requiredTransactionId &&
    !matched.some((leg) => leg.transactionId === input.requiredTransactionId)
  )
    return { matchedTransactionIds: [], paymentOutcomes: [] };

  // Check if another distinct order for the same party contends for any matched charge.
  if (input.payments.length > 0 && observation.ledgerPartyId) {
    const partyObservations = await q
      .select()
      .from(sourceOrderObservation)
      .where(
        and(
          eq(sourceOrderObservation.ledgerPartyId, observation.ledgerPartyId),
          ne(sourceOrderObservation.id, observation.id),
        ),
      );
    const otherPurchaseIds = [
      ...new Set(
        partyObservations
          .map((o) => o.purchaseId)
          .filter((id): id is PurchaseId => id !== null && id !== purchaseId),
      ),
    ];
    const allocated = new Map<string, bigint>();
    if (otherPurchaseIds.length) {
      const rows = await q
        .select({
          id: financialTransactionAllocation.purchaseId,
          amount: financialTransactionAllocation.amountMinor,
        })
        .from(financialTransactionAllocation)
        .where(
          and(
            inArray(
              financialTransactionAllocation.purchaseId,
              otherPurchaseIds,
            ),
            notDeleted(financialTransactionAllocation),
          ),
        );
      for (const row of rows)
        allocated.set(row.id, (allocated.get(row.id) ?? 0n) + row.amount);
    }

    const chargeById = new Map(chargeCandidates.map((c) => [c.id, c]));
    for (const leg of matched) {
      const charge = chargeById.get(leg.transactionId);
      if (!charge) continue;
      const contender = partyObservations.find((other) => {
        if (other.purchaseId === purchaseId) return false;
        const otherCand = other.extraction.candidate;
        if (
          other.purchaseId &&
          allocated.has(other.purchaseId) &&
          (otherCand?.printedGrandTotal == null ||
            allocated.get(other.purchaseId) ===
              moneyToMinor(otherCand.printedGrandTotal))
        )
          return false;
        if (
          !otherCand ||
          otherCand.sourceEvent === "cancelled" ||
          otherCand.sourceEvent === "refunded" ||
          otherCand.payments.length === 0
        ) {
          return false;
        }
        const otherKey = orderEventKey(other);
        if (otherKey === eventKey) return false;
        const otherOrderDate = otherCand.orderedAt?.slice(0, 10) ?? null;
        return otherCand.payments.some((p) => {
          const read: PaymentMatchRead = {
            amountMinor: moneyToMinor(p.amount),
            chargedAt: p.chargedAt
              ? new Date(p.chargedAt)
              : otherOrderDate
                ? new Date(`${otherOrderDate}T12:00:00.000Z`)
                : null,
            cardLastFour: p.cardLastFour ?? null,
            tender: p.tender ?? "unknown",
          };
          return matchesPaymentCharge(read, charge);
        });
      });
      if (contender) {
        return {
          matchedTransactionIds: [],
          paymentOutcomes: [
            {
              paymentKey: primaryPaymentKey,
              gap: makeGap(
                "decision",
                PAYMENT_REVIEW_QUESTIONS.ownerChoice,
                "purchaseEvent.payment.owner-choice",
                {
                  actor: "member",
                  workClass: "member_hold",
                  holdKind: "payment_ambiguity",
                  roster: "candidates",
                  actions: [
                    {
                      channel: "identity",
                      kind: "same",
                      subject: eventKey,
                      field: `financialTransaction:${leg.transactionId}`,
                      label: "Same payment",
                    },
                  ],
                },
              ),
            },
          ],
        };
      }
    }
  }

  const attachedIds: string[] = [];
  for (const leg of matched) {
    const matchedTx = txById.get(leg.transactionId);
    if (!matchedTx) continue;
    if (
      allocationSetViolation({
        transactionAmountMinor: matchedTx.amount,
        kind: matchedTx.kind,
        next: [{ purchaseId, amountMinor: leg.amountMinor }],
      }) !== null
    ) {
      continue;
    }
    await q.insert(financialTransactionAllocation).values({
      transactionId: matchedTx.id,
      purchaseId,
      amountMinor: leg.amountMinor,
      confirmsMerchant: true,
    });
    await Promise.all([
      logAuditEntry(tx, actor, {
        entityKind: "purchase",
        entityId: purchaseId,
        action: "update",
        changes: {
          allocationAdded: {
            from: null,
            to: {
              transactionId: matchedTx.id,
              transactionShortcode: matchedTx.shortcode,
              amountMinor: leg.amountMinor.toString(),
            },
          },
        },
      }),
      dismissNeedsYouForRecord(tx, "financialTransaction", matchedTx.id),
    ]);
    attachedIds.push(matchedTx.id);
  }
  await promoteOrderProvenTransactions(tx, {
    purchaseId,
    transactions: attachedIds.flatMap((id) => {
      const matchedTx = txById.get(id);
      return matchedTx ? [matchedTx] : [];
    }),
    actor,
  });
  return { matchedTransactionIds: attachedIds, paymentOutcomes: [] };
}

/**
 * A receipt whose stored-value leg was settled from that receipt attaches its
 * remaining payment lines only as one complete, unique set, under the same
 * merchant, purchaser, contender and distinct-decision gates as order
 * convergence. Nothing attaches when any line lacks a sole charge.
 */
export async function attachResidualOrderPayments(
  tx: Database,
  input: {
    observation: typeof sourceOrderObservation.$inferSelect;
    purchaseId: PurchaseId;
    purchaseDate: string | null;
    purchaserId: LedgerPartyId | null;
    payments: readonly {
      amount: number;
      chargedAt?: string | null;
      cardLastFour?: string | null;
      tender?: "card" | "stored_value" | "unknown";
    }[];
    actor: ActorContext;
  },
): Promise<{
  matchedTransactionIds: string[];
  paymentOutcomes: OrderRelatedPaymentOutcome[];
}> {
  const none = { matchedTransactionIds: [], paymentOutcomes: [] };
  const candidate = input.observation.extraction.candidate;
  if (!input.payments.length || !candidate) return none;
  const effectiveVendorId = parseEntityId(
    "vendor",
    await resolveCanonicalEntityId(tx, input.observation.vendorId),
  );
  const [vendorRow] = await repositoryQueries(tx)
    .select()
    .from(vendor)
    .where(and(eq(vendor.id, effectiveVendorId), notDeleted(vendor)))
    .limit(1);
  if (!vendorRow) return none;
  return tryAttachUnallocatedTransactionsForOrder(tx, {
    observation: input.observation,
    effectiveVendorId,
    vendorRow,
    candidateMerchant: candidate.merchant ?? vendorRow.name,
    eventKey: orderEventKey({
      ...input.observation,
      orderVendorId: effectiveVendorId,
    }),
    purchaseId: input.purchaseId,
    orderDate: candidate.orderedAt?.slice(0, 10) ?? input.purchaseDate,
    orderTotalMinor: sumMinor(
      input.payments.map((payment) => moneyToMinor(payment.amount)),
    ),
    purchaserId: input.purchaserId,
    payments: input.payments,
    actor: input.actor,
  });
}

async function executeSouvlaDuplicateMerge(
  tx: Database,
  input: {
    observation: typeof sourceOrderObservation.$inferSelect;
    effectiveVendorId: VendorId;
    eventKey: string;
    survivorRow: typeof purchase.$inferSelect;
    bankDuplicateRow: typeof purchase.$inferSelect;
    bankDuplicateExpenses: readonly (typeof expense.$inferSelect)[];
    bankDuplicateAllocs: readonly (typeof financialTransactionAllocation.$inferSelect)[];
    survivorExpenses: readonly (typeof expense.$inferSelect)[];
    survivorAllocs?: readonly (typeof financialTransactionAllocation.$inferSelect)[];
    enrichment: PurchaseEnrichmentIncoming;
    actor: ActorContext;
  },
): Promise<ReconcilePurchaseOrderResult> {
  const {
    observation,
    effectiveVendorId,
    eventKey,
    survivorRow,
    bankDuplicateRow,
    bankDuplicateExpenses,
    bankDuplicateAllocs,
    survivorExpenses,
    survivorAllocs = [],
    enrichment,
    actor,
  } = input;

  const { expenseIds: bankRefundIds, allocationIds: bankRefundAllocIds } =
    await refundPairedGraphIds(tx, bankDuplicateExpenses, bankDuplicateAllocs);
  const { expenseIds: survivorRefundIds } = await refundPairedGraphIds(
    tx,
    survivorExpenses,
    survivorAllocs,
  );
  const grossBankAllocs = bankDuplicateAllocs.filter(
    (a) => !bankRefundAllocIds.has(a.id),
  );
  const bankSettledMinor = sumMinor(grossBankAllocs.map((a) => a.amountMinor));
  const survivorVendorExpenses = survivorExpenses.filter(
    (e) =>
      !survivorRefundIds.has(e.id) &&
      !e.future &&
      e.economicRole === "vendor" &&
      e.cost !== null,
  );
  const survivorTotalMinor = sumMinor(
    survivorVendorExpenses.map((e) => e.cost!),
  );
  if (bankSettledMinor !== 0n && survivorTotalMinor !== bankSettledMinor) {
    return {
      kind: "conservation_mismatch",
      reason: "bank_duplicate_amount_mismatch",
      observationId: observation.id,
      purchaseId: survivorRow.id,
      expectedMinor: survivorTotalMinor,
      actualMinor: bankSettledMinor,
    };
  }

  const q = repositoryQueries(tx);
  const now = new Date();
  const allocIds = bankDuplicateAllocs.map((a) => a.id);

  // 1. Transfer live FinancialTransactionAllocation rows to survivor.
  if (allocIds.length > 0) {
    await q
      .update(financialTransactionAllocation)
      .set({ purchaseId: survivorRow.id, updatedAt: now })
      .where(inArray(financialTransactionAllocation.id, allocIds));
  }

  // 2. Preserve refund-paired credit Expenses by repointing them to the survivor
  // alongside their transferred refund allocations; soft-delete only the gross
  // lump allocation Expense(s) that the survivor's itemized lines replace.
  const refundExpenseIds = bankDuplicateExpenses
    .filter((e) => bankRefundIds.has(e.id))
    .map((e) => e.id);
  if (refundExpenseIds.length > 0) {
    await q
      .update(expense)
      .set({ purchaseId: survivorRow.id, updatedAt: now })
      .where(inArray(expense.id, refundExpenseIds));
  }
  const lumpIds = bankDuplicateExpenses
    .filter((e) => !bankRefundIds.has(e.id))
    .map((e) => e.id);
  if (lumpIds.length > 0) {
    await q
      .update(expense)
      .set({ deletedAt: now, updatedAt: now })
      .where(inArray(expense.id, lumpIds));
    await softDeleteEntityRows(tx, "expense", lumpIds, now);
  }

  // 3. Repoint any auxiliary live FKs from bankDuplicate -> survivor.
  await Promise.all([
    q
      .update(shipment)
      .set({ purchaseId: survivorRow.id, updatedAt: now })
      .where(
        and(eq(shipment.purchaseId, bankDuplicateRow.id), notDeleted(shipment)),
      ),
    q
      .update(purchasePaymentEvidence)
      .set({ purchaseId: survivorRow.id, updatedAt: now })
      .where(eq(purchasePaymentEvidence.purchaseId, bankDuplicateRow.id)),
    q
      .update(inventoryEntry)
      .set({ sourcePurchaseId: survivorRow.id, updatedAt: now })
      .where(
        and(
          eq(inventoryEntry.sourcePurchaseId, bankDuplicateRow.id),
          notDeleted(inventoryEntry),
        ),
      ),
    q
      .update(entityAttachment)
      .set({ entityId: survivorRow.id })
      .where(
        and(
          eq(entityAttachment.entityKind, "purchase"),
          eq(entityAttachment.entityId, bankDuplicateRow.id),
          notDeleted(entityAttachment),
        ),
      ),
    q
      .update(entityExternalId)
      .set({ entityId: survivorRow.id })
      .where(
        and(
          eq(entityExternalId.entityKind, "purchase"),
          eq(entityExternalId.entityId, bankDuplicateRow.id),
          notDeleted(entityExternalId),
        ),
      ),
  ]);

  // 4. Enrich survivor without overwriting accepted non-null order fields.
  await applyPurchaseEnrichment(tx, survivorRow, enrichment, actor, {
    provenance: buildOrderProvenance(eventKey, observation.id),
  });

  // 5. Soft-delete bankDuplicate Purchase + set Entity.mergedIntoId redirect.
  await q
    .update(purchase)
    .set({ deletedAt: now, updatedAt: now })
    .where(eq(purchase.id, bankDuplicateRow.id));
  await softDeleteEntityRows(
    tx,
    "purchase",
    [bankDuplicateRow.id],
    now,
    survivorRow.id,
  );

  // 6. Link observation & dismiss stale duplicate questions.
  await Promise.all([
    linkObservationToPurchase(
      tx,
      observation,
      survivorRow.id,
      effectiveVendorId,
    ),
    dismissNeedsYouForRecord(tx, "purchase", bankDuplicateRow.id),
    dismissNeedsYouForRecord(tx, "purchase", survivorRow.id),
    logAuditEntry(tx, actor, {
      entityKind: "purchase",
      entityId: survivorRow.id,
      action: "update",
      changes: {
        mergedFrom: { from: null, to: bankDuplicateRow.id },
        transferredAllocations: { from: 0, to: allocIds.length },
      },
    }),
    logAuditEntry(tx, actor, {
      entityKind: "purchase",
      entityId: bankDuplicateRow.id,
      action: "update",
      changes: {
        mergedIntoId: { from: null, to: survivorRow.id },
        deletedAt: { from: null, to: now.toISOString() },
      },
    }),
    ...lumpIds.map((lumpId) =>
      logAuditEntry(tx, actor, {
        entityKind: "expense",
        entityId: lumpId,
        action: "update",
        changes: {
          deletedAt: { from: null, to: now.toISOString() },
          replacedByMergedPurchaseId: { from: null, to: survivorRow.id },
        },
      }),
    ),
  ]);

  return {
    kind: "merged_duplicate",
    purchaseId: survivorRow.id,
    purchaseShortcode: survivorRow.shortcode,
    mergedPurchaseId: bankDuplicateRow.id,
    mergedPurchaseShortcode: bankDuplicateRow.shortcode,
    transferredAllocations: allocIds.length,
  };
}

async function executeEnrichBankPurchase(
  tx: Database,
  input: {
    observation: typeof sourceOrderObservation.$inferSelect;
    effectiveVendorId: VendorId;
    eventKey: string;
    scopeDecisions: OrderScopeDecisions;
    bankPurchaseRow: typeof purchase.$inferSelect;
    bankExpenses: readonly (typeof expense.$inferSelect)[];
    bankAllocs: readonly (typeof financialTransactionAllocation.$inferSelect)[];
    booking: ReturnType<typeof orderBookingInput>;
    enrichment: PurchaseEnrichmentIncoming;
    orderDate: string | null;
    actor: ActorContext;
  },
): Promise<ReconcilePurchaseOrderResult> {
  const {
    observation,
    effectiveVendorId,
    eventKey,
    scopeDecisions,
    bankPurchaseRow,
    bankExpenses,
    bankAllocs,
    booking,
    enrichment,
    orderDate,
    actor,
  } = input;

  const { expenseIds: refundIds, allocationIds: refundAllocIds } =
    await refundPairedGraphIds(tx, bankExpenses, bankAllocs);
  const grossExpenses = bankExpenses.filter((e) => !refundIds.has(e.id));
  const grossAllocs = bankAllocs.filter((a) => !refundAllocIds.has(a.id));

  const [lumpExpense] = grossExpenses;
  if (!lumpExpense) {
    return {
      kind: "noop",
      reason: "missing_lump_expense",
      purchaseId: bankPurchaseRow.id,
      purchaseShortcode: bankPurchaseRow.shortcode,
    };
  }

  const settledMinor = sumMinor(grossAllocs.map((a) => a.amountMinor));
  const conservation = checkLumpReplacementConservation({
    lumpCostMinor: lumpExpense.cost,
    settledAllocationsMinor: settledMinor,
    orderTotalMinor: booking.totalMinor,
    newLineAmountsMinor: booking.lines.map((l) => l.amountMinor),
  });
  if (!conservation.ok) {
    return {
      kind: "conservation_mismatch",
      reason: conservation.reason,
      expectedMinor: conservation.expectedMinor,
      actualMinor: conservation.actualMinor,
      purchaseId: bankPurchaseRow.id,
      observationId: observation.id,
    };
  }

  const now = new Date();
  const q = repositoryQueries(tx);

  // Enrich Purchase (never overwrites non-null orderId/statedTotal/vendorAccountId).
  await applyPurchaseEnrichment(tx, bankPurchaseRow, enrichment, actor, {
    appendReceiptDateNote: booking.dateFromReceipt,
    provenance: buildOrderProvenance(eventKey, observation.id),
  });

  // Soft-delete ONLY the lump allocation Expense, preserving FinancialTransactionAllocation.
  await q
    .update(expense)
    .set({ deletedAt: now, updatedAt: now })
    .where(eq(expense.id, lumpExpense.id));
  await softDeleteEntityRows(tx, "expense", [lumpExpense.id], now);

  // Insert itemized lineBasis='item_line' Expenses conserving SUM(Expense.cost).
  const createdEntries = await insertOrderLineRecords(tx, {
    purchaseId: bankPurchaseRow.id,
    date: orderDate ?? bankPurchaseRow.date,
    defaultTrade:
      scopeDecisions.headerDefaultTrade ?? bankPurchaseRow.defaultTrade,
    booking,
    eventKey,
    observationId: observation.id,
    lineChoices: scopeDecisions.lineChoices,
    actor,
  });

  const candidateAliases = observation.extraction.candidate?.orderAliases;
  if (candidateAliases?.length) {
    await retainOrderAliases(tx, bankPurchaseRow.id, candidateAliases);
  }

  await Promise.all([
    linkObservationToPurchase(
      tx,
      observation,
      bankPurchaseRow.id,
      effectiveVendorId,
    ),
    dismissNeedsYouForRecord(tx, "purchase", bankPurchaseRow.id),
    logAuditEntry(tx, actor, {
      entityKind: "expense",
      entityId: lumpExpense.id,
      action: "update",
      changes: {
        deletedAt: { from: null, to: now.toISOString() },
        replacedByItemization: { from: false, to: true },
      },
    }),
  ]);
  if (enrichment.orderId || bankPurchaseRow.orderId) {
    await writeExactOrderEmailLinks(tx, bankPurchaseRow.id);
  }

  return {
    kind: "enriched_bank_purchase",
    purchaseId: bankPurchaseRow.id,
    purchaseShortcode: bankPurchaseRow.shortcode,
    replacedExpenseId: lumpExpense.id,
    createdExpenseIds: createdEntries.map((e) => e.expenseId),
  };
}

async function loadOrderCandidateGraph(
  tx: Database,
  input: {
    observation: typeof sourceOrderObservation.$inferSelect;
    effectiveVendorId: VendorId;
    eventKey: string;
    linkedPurchaseId: PurchaseId | null;
    canonOrderId: string | null;
    orderDate: string | null;
    windowDays: number;
    siblingVendorIds: readonly VendorId[];
  },
) {
  const {
    observation,
    effectiveVendorId,
    eventKey,
    linkedPurchaseId,
    canonOrderId,
    orderDate,
    windowDays,
    siblingVendorIds,
  } = input;
  const q = repositoryQueries(tx);
  const vendorScopedFilters = [];
  if (canonOrderId) vendorScopedFilters.push(isNotNull(purchase.orderId));
  if (orderDate) {
    vendorScopedFilters.push(
      and(
        gte(purchase.date, shiftPlainDate(orderDate, -windowDays)),
        lte(purchase.date, shiftPlainDate(orderDate, windowDays)),
      ),
    );
  }
  const topFilters = [];
  if (vendorScopedFilters.length > 0) {
    topFilters.push(
      and(eq(purchase.vendorId, effectiveVendorId), or(...vendorScopedFilters)),
    );
  }
  // A sibling retailer's Purchases load only by this exact order id, never by
  // a date window, so no bank lump crosses Vendors.
  if (canonOrderId && siblingVendorIds.length > 0) {
    topFilters.push(
      and(
        inArray(purchase.vendorId, [...siblingVendorIds]),
        isNotNull(purchase.orderId),
        vendorOrderIdsSql(purchase.orderId, [canonOrderId]),
      ),
    );
  }
  if (linkedPurchaseId) {
    topFilters.push(eq(purchase.id, linkedPurchaseId));
  }
  if (observation.purchaseId && observation.purchaseId !== linkedPurchaseId) {
    topFilters.push(eq(purchase.id, observation.purchaseId));
  }

  const purchaseRows =
    topFilters.length > 0
      ? await q
          .select()
          .from(purchase)
          .where(and(notDeleted(purchase), or(...topFilters)))
      : [];

  const purchaseIds = purchaseRows.map((p) => p.id);
  const [allExpenses, allAllocs, distinctPurchaseIds, boundObsRows] =
    await Promise.all([
      purchaseIds.length > 0
        ? q
            .select()
            .from(expense)
            .where(
              and(
                inArray(expense.purchaseId, purchaseIds),
                notDeleted(expense),
              ),
            )
        : Promise.resolve([]),
      purchaseIds.length > 0
        ? q
            .select()
            .from(financialTransactionAllocation)
            .where(
              and(
                inArray(financialTransactionAllocation.purchaseId, purchaseIds),
                notDeleted(financialTransactionAllocation),
              ),
            )
        : Promise.resolve([]),
      loadDistinctPurchaseIds(tx, [
        `orderObservation:${observation.id}`,
        eventKey,
        `purchaseEvent:${eventKey}`,
        ...(linkedPurchaseId ? [`purchase:${linkedPurchaseId}`] : []),
      ]),
      purchaseIds.length > 0
        ? q
            .select()
            .from(sourceOrderObservation)
            .where(inArray(sourceOrderObservation.purchaseId, purchaseIds))
        : Promise.resolve([]),
    ]);

  const memberEditedExpenseIds = await loadProtectedExpenseIds(
    tx,
    allExpenses.map((e) => e.id),
  );

  const vaIds = [
    ...new Set(
      purchaseRows
        .map((p) => p.vendorAccountId)
        .filter((id): id is EntityId<"vendorAccount"> => id !== null),
    ),
  ];
  const candidateVAs =
    vaIds.length > 0
      ? await q
          .select({
            id: vendorAccount.id,
            ledgerPartyId: vendorAccount.ledgerPartyId,
          })
          .from(vendorAccount)
          .where(
            and(inArray(vendorAccount.id, vaIds), notDeleted(vendorAccount)),
          )
      : [];
  const candidateVaParty = new Map(
    candidateVAs.map((va) => [va.id, va.ledgerPartyId]),
  );

  const expensesByPurchase = new Map<string, (typeof expense.$inferSelect)[]>();
  for (const exp of allExpenses) {
    if (!exp.purchaseId) continue;
    const list = expensesByPurchase.get(exp.purchaseId) ?? [];
    list.push(exp);
    expensesByPurchase.set(exp.purchaseId, list);
  }
  const allocsByPurchase = new Map<
    string,
    (typeof financialTransactionAllocation.$inferSelect)[]
  >();
  for (const alloc of allAllocs) {
    const list = allocsByPurchase.get(alloc.purchaseId) ?? [];
    list.push(alloc);
    allocsByPurchase.set(alloc.purchaseId, list);
  }
  const allocTxIds = [...new Set(allAllocs.map((a) => a.transactionId))];
  const allocAccountByTx = new Map(
    (allocTxIds.length
      ? await q
          .select({
            id: financialTransaction.id,
            shortcode: financialTransaction.shortcode,
            status: financialTransaction.status,
            accountId: financialTransaction.accountId,
            identityKind: sql<
              string | null
            >`${financialAccount.identity}->>'kind'`,
          })
          .from(financialTransaction)
          .innerJoin(
            financialAccount,
            and(
              eq(financialAccount.id, financialTransaction.accountId),
              notDeleted(financialAccount),
            ),
          )
          .where(
            and(
              inArray(financialTransaction.id, allocTxIds),
              notDeleted(financialTransaction),
              ne(financialTransaction.status, "void"),
            ),
          )
      : []
    ).map((row) => [
      row.id,
      {
        shortcode: row.shortcode,
        live: row.status !== "void",
        accountId: row.accountId,
        storedValue:
          row.identityKind === financialAccountIdentityKind.enum.stored_value,
      },
    ]),
  );
  const observationsByPurchase = new Map<
    string,
    (typeof sourceOrderObservation.$inferSelect)[]
  >();
  for (const obs of boundObsRows) {
    if (!obs.purchaseId) continue;
    const list = observationsByPurchase.get(obs.purchaseId) ?? [];
    list.push(obs);
    observationsByPurchase.set(obs.purchaseId, list);
  }
  const purchaseRowById = new Map<string, typeof purchase.$inferSelect>(
    purchaseRows.map((p) => [p.id, p]),
  );

  // Prevent distinct orderless receipts from heuristically collapsing onto
  // another orderless Purchase already owned by a different source observation.
  if (!canonOrderId && !linkedPurchaseId) {
    for (const row of purchaseRows) {
      if (row.orderId !== null) continue;
      const obsList = observationsByPurchase.get(row.id) ?? [];
      if (obsList.length === 0) continue;
      const ownsSameScope = obsList.some((obs) => {
        const obsKey = orderEventKey({
          ...obs,
          orderVendorId: effectiveVendorId,
        });
        return obsKey === eventKey || obs.id === observation.id;
      });
      if (!ownsSameScope) {
        distinctPurchaseIds.add(row.id);
      }
    }
  }

  const matchCandidates: OrderPurchaseMatchCandidate[] = purchaseRows.map(
    (row) => {
      const pExpenses = expensesByPurchase.get(row.id) ?? [];
      const pAllocs = allocsByPurchase.get(row.id) ?? [];
      const refundPairs = pAllocs.flatMap((a) => {
        const txMeta = allocAccountByTx.get(a.transactionId);
        return txMeta && a.amountMinor < 0n
          ? [
              {
                transactionCode: txMeta.shortcode,
                amountMinor: a.amountMinor,
                live: txMeta.live,
              },
            ]
          : [];
      });
      const pairedCreditCodes = new Set<string>();
      const nonRefundExpenses = pExpenses.filter((e) => {
        const paired = isRefundPairedLine(
          {
            costMinor: e.cost,
            bookingTransactionCode: e.bookingTransactionCode,
          },
          refundPairs,
        );
        if (paired && e.bookingTransactionCode) {
          pairedCreditCodes.add(e.bookingTransactionCode);
        }
        return !paired;
      });
      const nonRefundAllocs = pAllocs.filter((a) => {
        if (a.amountMinor >= 0n) return true;
        const txMeta = allocAccountByTx.get(a.transactionId);
        return !(txMeta && pairedCreditCodes.has(txMeta.shortcode));
      });
      const replaceable = isReplaceableBankLumpPurchase(
        nonRefundExpenses,
        memberEditedExpenseIds,
      );
      const itemizedLines = nonRefundExpenses.filter(
        (e) =>
          e.lineBasis === "item_line" &&
          !e.future &&
          e.economicRole === "vendor",
      );
      const allItemizedPriced =
        itemizedLines.length > 0 && itemizedLines.every((e) => e.cost !== null);
      return {
        id: row.id,
        shortcode: row.shortcode,
        vendorId: row.vendorId,
        vendorAccountId: row.vendorAccountId,
        orderId: row.orderId,
        date: row.date,
        statedTotal: row.statedTotal,
        purchaserId:
          row.purchaserOverrideId ??
          (row.vendorAccountId
            ? (candidateVaParty.get(row.vendorAccountId) ?? null)
            : null),
        hasItemizedLines: itemizedLines.length > 0,
        isReplaceableLump: replaceable,
        lumpCostMinor: replaceable
          ? (nonRefundExpenses[0]?.cost ?? null)
          : null,
        itemizedTotalMinor: allItemizedPriced
          ? sumMinor(itemizedLines.map((e) => e.cost!))
          : null,
        settledMinor: sumMinor(nonRefundAllocs.map((a) => a.amountMinor)),
        allocationTransactionIds: pAllocs.map((a) => a.transactionId),
        allocationAccounts: pAllocs.flatMap((a) => {
          const account = allocAccountByTx.get(a.transactionId);
          return account ? [{ ...account, amountMinor: a.amountMinor }] : [];
        }),
      };
    },
  );

  return {
    purchaseRowById,
    expensesByPurchase,
    allocsByPurchase,
    observationsByPurchase,
    memberEditedExpenseIds,
    matchCandidates,
    distinctPurchaseIds,
  };
}

function isIncompleteOrderBooking(
  booking: ReturnType<typeof orderBookingInput>,
): boolean {
  return (
    !booking.policy.writesLines ||
    !booking.date ||
    (!booking.policy.unpriced && booking.totalMinor === null)
  );
}

async function applyExpenseProductDecisions(
  tx: Database,
  expenses: readonly (typeof expense.$inferSelect)[],
  expenseDecisions: ReadonlyMap<
    string,
    ReadonlyMap<string, typeof decision.$inferSelect>
  >,
  actor: ActorContext,
): Promise<boolean> {
  const q = repositoryQueries(tx);
  let updatedAny = false;
  for (const row of expenses) {
    const fieldMap = expenseDecisions.get(row.id);
    if (!fieldMap) continue;
    const prodChoice = fieldMap.get("productId");
    const qtyChoice = fieldMap.get("productQuantity");
    const patch: Partial<typeof expense.$inferInsert> = {};
    if (prodChoice) {
      const nextProd =
        prodChoice.kind === "set" && typeof prodChoice.value === "string"
          ? parseEntityId(
              "product",
              await resolveCanonicalEntityId(tx, prodChoice.value),
            )
          : prodChoice.kind === "none"
            ? null
            : row.productId;
      if (nextProd !== row.productId) patch.productId = nextProd;
    }
    if (qtyChoice) {
      const nextQty =
        qtyChoice.kind === "set" && typeof qtyChoice.value === "number"
          ? qtyChoice.value
          : qtyChoice.kind === "none"
            ? null
            : row.productQuantity;
      if (nextQty !== row.productQuantity) patch.productQuantity = nextQty;
    }
    if (Object.keys(patch).length > 0) {
      await q
        .update(expense)
        .set({ ...patch, updatedAt: new Date() })
        .where(eq(expense.id, row.id));
      await logAuditEntry(tx, actor, {
        entityKind: "expense",
        entityId: row.id,
        action: "update",
        changes: computeChanges(
          {
            productId: row.productId,
            productQuantity: row.productQuantity,
          },
          {
            productId:
              "productId" in patch ? (patch.productId ?? null) : row.productId,
            productQuantity:
              "productQuantity" in patch
                ? (patch.productQuantity ?? null)
                : row.productQuantity,
          },
          ["productId", "productQuantity"],
        ),
      });
      updatedAny = true;
    }
  }
  return updatedAny;
}

/**
 * A recorded item-line Expense stands for an incoming order line when kind and
 * title agree and, for a USD-priced order, the cost does too.
 */
function matchesExistingLineRecord(
  existing: typeof expense.$inferSelect,
  line: ReturnType<typeof orderBookingInput>["lines"][number],
  booking: ReturnType<typeof orderBookingInput>,
): boolean {
  return (
    existing.lineBasis === "item_line" &&
    existing.lineKind === line.lineKind &&
    (booking.policy.unpriced || existing.cost === line.amountMinor) &&
    sameLineTitle(existing.name, line.title)
  );
}

async function healReplayExpenseProducts(
  tx: Database,
  input: {
    booking: ReturnType<typeof orderBookingInput>;
    existingExpenses: readonly (typeof expense.$inferSelect)[];
    scopeDecisions: OrderScopeDecisions;
    eventKey: string;
    actor: ActorContext;
  },
): Promise<void> {
  const { booking, existingExpenses, scopeDecisions, eventKey, actor } = input;
  const q = repositoryQueries(tx);
  const expenseById = new Map<string, typeof expense.$inferSelect>(
    existingExpenses.map((e) => [e.id, e]),
  );
  const usedIds = new Set<string>();
  const lineEntries: Array<{ stableLine: string; expenseId: string }> = [];

  for (const line of booking.lines) {
    const stableLine = line.binding?.stableLineId ?? String(line.lineIndex);
    const mappedChoice = scopeDecisions.lineRecordChoices.get(stableLine);
    let matched: typeof expense.$inferSelect | undefined;
    if (
      mappedChoice?.kind === "set" &&
      typeof mappedChoice.value === "string"
    ) {
      matched = expenseById.get(mappedChoice.value);
    }
    if (!matched) {
      matched = existingExpenses.find(
        (e) =>
          !usedIds.has(e.id) && matchesExistingLineRecord(e, line, booking),
      );
    }
    if (!matched) continue;
    usedIds.add(matched.id);
    lineEntries.push({ stableLine, expenseId: matched.id });

    // Heal missing productId on an unlinked principal line (e.g. Shopify variant re-sync).
    if (line.lineKind === "principal" && matched.productId === null) {
      const choice = scopeDecisions.lineChoices.get(stableLine);
      let resolvedProd: string | null = null;
      if (choice?.kind === "existing" && choice.productId) {
        resolvedProd = choice.productId;
      } else if (choice?.kind !== "expense_only" && line.productId) {
        resolvedProd = await resolveCanonicalEntityId(tx, line.productId);
      }
      if (resolvedProd) {
        const nextProductId = parseEntityId("product", resolvedProd);
        const nextQuantity =
          line.quantity !== undefined && line.quantity !== null
            ? line.quantity
            : booking.policy.unpriced
              ? null
              : 1;
        await q
          .update(expense)
          .set({
            productId: nextProductId,
            productQuantity: nextQuantity,
            updatedAt: new Date(),
          })
          .where(eq(expense.id, matched.id));
        await logAuditEntry(tx, actor, {
          entityKind: "expense",
          entityId: matched.id,
          action: "update",
          changes: computeChanges(
            { productId: null, productQuantity: matched.productQuantity },
            { productId: nextProductId, productQuantity: nextQuantity },
            ["productId", "productQuantity"],
          ),
        });
      }
    }
  }
  await writeLineRecordDecisions(tx, {
    eventKey,
    entries: lineEntries,
    actor,
  });
}

// A zero balance alone can hide unrelated credits. Require the entire booking
// to consist of original vendor lines and their distinct cancellation offsets.
export function hasCompleteCancellationOffsets(
  rows: readonly (typeof expense.$inferSelect)[],
) {
  if (
    rows.some(
      (row) =>
        row.future ||
        row.economicRole !== "vendor" ||
        row.cost === null ||
        row.bookingTransactionCode,
    )
  )
    return false;
  const offsets = rows.filter((row) => row.name.endsWith(" — cancelled"));
  if (!offsets.length) return false;
  for (const row of rows) {
    if (row.name.endsWith(" — cancelled")) continue;
    if (row.cost === 0n && !row.productQuantity) continue;
    const index = offsets.findIndex(
      (offset) =>
        offset.name === row.name + " — cancelled" &&
        offset.lineKind === row.lineKind &&
        offset.cost === -row.cost! &&
        offset.productId === row.productId &&
        offset.productQuantity ===
          (row.productQuantity ? -row.productQuantity : null),
    );
    if (index < 0) return false;
    offsets.splice(index, 1);
  }
  return offsets.length === 0;
}

async function handleOrderCancellation(
  tx: Database,
  input: {
    observation: typeof sourceOrderObservation.$inferSelect;
    effectiveVendorId: VendorId;
    vendorRow: typeof vendor.$inferSelect;
    eventKey: string;
    existingRow: typeof purchase.$inferSelect | null;
    existingExpenses: readonly (typeof expense.$inferSelect)[];
    existingAllocs: readonly (typeof financialTransactionAllocation.$inferSelect)[];
    priorObservations: readonly (typeof sourceOrderObservation.$inferSelect)[];
    booking: ReturnType<typeof orderBookingInput>;
    candidate: NonNullable<
      (typeof sourceOrderObservation.$inferSelect)["extraction"]["candidate"]
    >;
    actor: ActorContext;
  },
): Promise<ReconcilePurchaseOrderResult> {
  const {
    observation,
    effectiveVendorId,
    eventKey,
    existingRow,
    existingExpenses,
    existingAllocs,
    priorObservations,
    booking,
    candidate,
    actor,
  } = input;

  if (!existingRow) {
    await syncObservationFactKeys(tx, observation, {
      effectiveVendorId,
      purchaseId: null,
    });
    return { kind: "noop", reason: "cancelled_order_without_purchase" };
  }

  const q = repositoryQueries(tx);
  const priorActiveObs = priorObservations.filter(
    (o) =>
      o.id !== observation.id &&
      o.extraction.candidate?.sourceEvent !== "cancelled",
  );
  const alreadyCancelled =
    existingRow.lifecycleDisposition === "cancelled" ||
    existingExpenses.some((e) => e.name.endsWith(" — cancelled"));

  // Retraction hold checks:
  // 1. Any live bank allocation or refund observation holds cancellation for refund accounting.
  if (
    existingAllocs.length > 0 ||
    priorActiveObs.some(
      (o) => o.extraction.candidate?.sourceEvent === "refunded",
    )
  ) {
    await linkObservationToPurchase(
      tx,
      observation,
      existingRow.id,
      effectiveVendorId,
    );
    const msg =
      "refund accounting for the cancelled order's recorded settlement";
    return {
      kind: "conflict",
      reason: msg,
      purchaseId: existingRow.id,
      purchaseShortcode: existingRow.shortcode,
      observationId: observation.id,
      gaps: [
        makeGap("decision", msg, "purchaseEvent.order.cancellation-settled", {
          actor: "member",
          workClass: "member_hold",
        }),
      ],
    };
  }

  // 2. Non-mail prior observations cannot be automatically retracted by a mail cancellation.
  const lifecycleOnly =
    observation.sourceKind === "vendor_export" &&
    candidate.printedGrandTotal === 0 &&
    candidate.lines.length === 0 &&
    candidate.payments.length === 0 &&
    existingRow.statedTotal === 0n &&
    priorActiveObs.every(
      (o) =>
        (o.sourceKind === "mail_message" || o.sourceKind === "vendor_export") &&
        (o.extraction.candidate?.sourceEvent ?? "confirmation") ===
          "confirmation",
    ) &&
    hasCompleteCancellationOffsets(existingExpenses);
  if (
    !lifecycleOnly &&
    priorActiveObs.some((o) => o.sourceKind !== "mail_message")
  ) {
    await linkObservationToPurchase(
      tx,
      observation,
      existingRow.id,
      effectiveVendorId,
    );
    const msg =
      "whether the merchant's cancellation retracts the independently captured order";
    return {
      kind: "conflict",
      reason: msg,
      purchaseId: existingRow.id,
      purchaseShortcode: existingRow.shortcode,
      observationId: observation.id,
      gaps: [
        makeGap("decision", msg, "purchaseEvent.order.cancellation-source", {
          actor: "member",
          workClass: "member_hold",
        }),
      ],
    };
  }

  // 3. Check for shipments, reimbursement lines, or blocking member decisions.
  const [shipRows, memberDecisions] = await Promise.all([
    q
      .select({ id: shipment.id })
      .from(shipment)
      .where(and(eq(shipment.purchaseId, existingRow.id), notDeleted(shipment)))
      .limit(1),
    q
      .select()
      .from(decision)
      .where(
        and(
          eq(decision.actorKind, "member"),
          inArray(decision.subject, [
            `purchase:${existingRow.id}`,
            ...existingExpenses.map((e) => `expense:${e.id}`),
          ]),
        ),
      ),
  ]);

  const blockingMemberDecision = memberDecisions.some((d) => {
    const field = d.field ?? d.slot;
    if (field === "vendorAccountId") return false;
    if (lifecycleOnly && field === "lineKind") return false;
    if (alreadyCancelled && NON_MONEY_CANCELLATION_FIELDS.has(field)) {
      return false;
    }
    return true;
  });

  if (
    shipRows.length > 0 ||
    existingExpenses.some((e) => e.economicRole === "reimbursement") ||
    blockingMemberDecision
  ) {
    await linkObservationToPurchase(
      tx,
      observation,
      existingRow.id,
      effectiveVendorId,
    );
    const msg =
      "the merchant cancelled this order, and its booking carries member decisions";
    return {
      kind: "conflict",
      reason: msg,
      purchaseId: existingRow.id,
      purchaseShortcode: existingRow.shortcode,
      observationId: observation.id,
      gaps: [
        makeGap("unsupported", msg, "purchaseEvent.order.cancellation-hold", {
          actor: "member",
          workClass: "member_hold",
        }),
      ],
    };
  }

  // Verify partial vs whole-order cancellation when lines are supplied on cancellation.
  const originalLines = existingExpenses.filter(
    (e) =>
      !e.name.endsWith(" — cancelled") &&
      e.economicRole === "vendor" &&
      !e.future,
  );
  if (candidate.lines.length > 0 && originalLines.length > 0) {
    const cancelTotal =
      candidate.printedGrandTotal !== null &&
      candidate.printedGrandTotal !== undefined
        ? moneyToMinor(candidate.printedGrandTotal)
        : null;
    const origTotal = originalLines.every((e) => e.cost !== null)
      ? sumMinor(originalLines.map((e) => e.cost!))
      : null;
    if (
      cancelTotal !== null &&
      origTotal !== null &&
      cancelTotal !== origTotal
    ) {
      await linkObservationToPurchase(
        tx,
        observation,
        existingRow.id,
        effectiveVendorId,
      );
      const msg = "accounting for the merchant's partial cancellation";
      return {
        kind: "conflict",
        reason: msg,
        purchaseId: existingRow.id,
        purchaseShortcode: existingRow.shortcode,
        observationId: observation.id,
        gaps: [
          makeGap(
            "decision",
            msg,
            "purchaseEvent.order.accounting-merchant-s-partial-cancellation",
          ),
        ],
      };
    }
  }

  // Apply whole-order cancellation idempotently: keep Purchase live with
  // lifecycleDisposition = 'cancelled', statedTotal = 0n, and signed offset lines.
  const now = new Date();
  const provenance = buildOrderProvenance(eventKey, observation.id);
  if (
    existingRow.lifecycleDisposition !== "cancelled" ||
    existingRow.statedTotal !== 0n
  ) {
    await q
      .update(purchase)
      .set({
        lifecycleDisposition: "cancelled",
        statedTotal: 0n,
        updatedAt: now,
      })
      .where(eq(purchase.id, existingRow.id));
    await withKernelApply(provenance, () =>
      logAuditEntry(tx, actor, {
        entityKind: "purchase",
        entityId: existingRow.id,
        action: "update",
        changes: {
          lifecycleDisposition: {
            from: existingRow.lifecycleDisposition,
            to: "cancelled",
          },
          ...(existingRow.statedTotal === 0n
            ? {}
            : {
                statedTotal: {
                  from: existingRow.statedTotal?.toString() ?? null,
                  to: "0",
                },
              }),
        },
      }),
    );
  }

  const existingOffsets = existingExpenses.filter((e) =>
    e.name.endsWith(" — cancelled"),
  );
  const usedOffsets = new Set<string>();
  const createdOffsets: (typeof expense.$inferSelect)[] = [];
  await repositoryTransaction(tx, async (innerTx) => {
    if (lifecycleOnly) return;
    for (const row of originalLines) {
      const offsetCost = row.cost !== null ? -row.cost : null;
      const offsetProductId =
        row.lineKind === "principal" ? (row.productId ?? null) : null;
      const offsetQuantity =
        offsetProductId &&
        row.productQuantity !== null &&
        row.productQuantity !== 0
          ? -row.productQuantity
          : null;
      if (
        (offsetCost === null || offsetCost === 0n) &&
        (offsetQuantity === null || offsetQuantity === 0)
      ) {
        continue;
      }
      const offsetName = `${row.name} — cancelled`.slice(0, 200);
      const alreadyOffset = existingOffsets.find(
        (o) =>
          !usedOffsets.has(o.id) &&
          o.name === offsetName &&
          o.cost === offsetCost &&
          o.lineKind === row.lineKind,
      );
      if (alreadyOffset) {
        usedOffsets.add(alreadyOffset.id);
        continue;
      }
      const inserted = await insertPayloadWithIdentity(
        innerTx,
        expense,
        "expense",
        {
          shortcode: generateShortcode("expense"),
          purchaseId: existingRow.id,
          name: offsetName,
          cost: offsetCost,
          date: booking.date ?? row.date,
          lineKind: row.lineKind,
          lineBasis: row.lineBasis,
          economicRole: "vendor",
          costType: row.costType,
          trade: row.trade,
          projectId: row.projectId,
          spendingCategoryId: row.spendingCategoryId,
          productId: offsetProductId,
          productQuantity: offsetQuantity,
          bookingTransactionCode: null,
          future: false,
        },
      );
      createdOffsets.push(inserted);
    }
  });
  for (const offsetRow of createdOffsets) {
    await withKernelApply(provenance, () =>
      logAuditEntry(tx, actor, {
        entityKind: "expense",
        entityId: offsetRow.id,
        action: "create",
        changes: computeChanges(
          {},
          {
            purchaseId: offsetRow.purchaseId,
            name: offsetRow.name,
            cost: offsetRow.cost?.toString() ?? null,
            date: offsetRow.date,
            lineKind: offsetRow.lineKind,
            lineBasis: offsetRow.lineBasis,
          },
          ["purchaseId", "name", "cost", "date", "lineKind", "lineBasis"],
        ),
      }),
    );
  }

  await linkObservationToPurchase(
    tx,
    observation,
    existingRow.id,
    effectiveVendorId,
  );
  return {
    kind: "noop",
    reason: "order_cancelled",
    purchaseId: existingRow.id,
    purchaseShortcode: existingRow.shortcode,
  };
}

type ExistingOrderPurchaseInput = {
  observation: typeof sourceOrderObservation.$inferSelect;
  effectiveVendorId: VendorId;
  vendorRow: typeof vendor.$inferSelect;
  eventKey: string;
  scopeDecisions: OrderScopeDecisions;
  hasExplicitTarget: boolean;
  existingRow: typeof purchase.$inferSelect;
  existingExpenses: readonly (typeof expense.$inferSelect)[];
  existingAllocs: readonly (typeof financialTransactionAllocation.$inferSelect)[];
  priorAcceptedObs: readonly (typeof sourceOrderObservation.$inferSelect)[];
  memberEditedExpenseIds: ReadonlySet<string>;
  isReplaceableLump: boolean;
  booking: ReturnType<typeof orderBookingInput>;
  candidate: NonNullable<
    (typeof sourceOrderObservation.$inferSelect)["extraction"]["candidate"]
  >;
  enrichment: PurchaseEnrichmentIncoming;
  orderDate: string | null;
  orderTotalMinor: bigint | null;
  purchaserId: LedgerPartyId | null;
  actor: ActorContext;
};

/**
 * Binds an accepted source to its existing Purchase: retains the order's
 * aliases, links the observation, and (when asked) pins exact order Email
 * links once either side carries an order id.
 */
async function linkOrderSource(
  tx: Database,
  input: ExistingOrderPurchaseInput,
  options: { emailLinks: boolean; forceRepoint?: boolean },
): Promise<void> {
  const { observation, effectiveVendorId, existingRow, candidate, enrichment } =
    input;
  if (candidate.orderAliases?.length) {
    await retainOrderAliases(tx, existingRow.id, candidate.orderAliases);
  }
  await linkObservationToPurchase(
    tx,
    observation,
    existingRow.id,
    effectiveVendorId,
    { forceRepoint: options.forceRepoint },
  );
  if (options.emailLinks && (enrichment.orderId || existingRow.orderId)) {
    await writeExactOrderEmailLinks(tx, existingRow.id);
  }
}

/** An existing Purchase with no allocations tries to claim its order's unallocated charges. */
async function attachOrderPaymentsWhenUnallocated(
  tx: Database,
  input: ExistingOrderPurchaseInput,
): Promise<{
  matchedTransactionIds: string[];
  paymentOutcomes: OrderRelatedPaymentOutcome[];
}> {
  const {
    observation,
    effectiveVendorId,
    vendorRow,
    eventKey,
    existingRow,
    existingAllocs,
    candidate,
    orderDate,
    orderTotalMinor,
    purchaserId,
    actor,
  } = input;
  if (existingAllocs.length > 0) {
    return { matchedTransactionIds: [], paymentOutcomes: [] };
  }
  return tryAttachUnallocatedTransactionsForOrder(tx, {
    observation,
    effectiveVendorId,
    vendorRow,
    candidateMerchant: candidate.merchant ?? vendorRow.name,
    eventKey,
    purchaseId: existingRow.id,
    orderDate: orderDate ?? existingRow.date,
    orderTotalMinor: orderTotalMinor ?? existingRow.statedTotal,
    purchaserId,
    payments: candidate.payments,
    actor,
  });
}

/**
 * A source whose itemization contradicts recorded item spending binds to the
 * target Purchase and returns the conflict that opens its
 * reconcile_source_order review; recorded money is untouched.
 */
async function linkConflictingOrderSource(
  tx: Database,
  input: ExistingOrderPurchaseInput,
): Promise<ReconcilePurchaseOrderResult> {
  const { observation, effectiveVendorId, existingRow } = input;
  await linkObservationToPurchase(
    tx,
    observation,
    existingRow.id,
    effectiveVendorId,
  );
  const msg = "how the new source corresponds to recorded item spending";
  return {
    kind: "conflict",
    reason: msg,
    purchaseId: existingRow.id,
    purchaseShortcode: existingRow.shortcode,
    observationId: observation.id,
    disagreements: ["new source itemization contradicts recorded spending"],
    gaps: [
      makeGap(
        "decision",
        msg,
        "purchaseEvent.order.how-new-source-corresponds-recorded-item-spe",
      ),
    ],
  };
}

async function handleCancelledExistingOrderPurchase(
  tx: Database,
  input: ExistingOrderPurchaseInput,
  incomplete: boolean,
): Promise<ReconcilePurchaseOrderResult> {
  const {
    observation,
    effectiveVendorId,
    vendorRow,
    existingRow,
    booking,
    candidate,
    purchaserId,
    actor,
  } = input;
  const q = repositoryQueries(tx);
  if (!incomplete && candidate.payments.length > 0) {
    const proof = await checkOrderBankProof(tx, {
      effectiveVendorId,
      vendorRow,
      candidate,
      booking,
      purchaserId,
      ownPurchaseId: existingRow.id,
    });
    if (proof && proof.length > 0) {
      const restored = await restoreCancelledPurchaseIfBankProven(
        tx,
        existingRow,
        proof[0]!.tx,
        actor,
      );
      if (restored) {
        for (const leg of proof) {
          await q.insert(financialTransactionAllocation).values({
            transactionId: leg.tx.id,
            purchaseId: existingRow.id,
            amountMinor: leg.amountMinor,
            confirmsMerchant: true,
          });
        }
        await promoteOrderProvenTransactions(tx, {
          purchaseId: existingRow.id,
          transactions: proof.map((leg) => leg.tx),
          actor,
        });
        await linkObservationToPurchase(
          tx,
          observation,
          existingRow.id,
          effectiveVendorId,
        );
        return {
          kind: "noop",
          reason: "cancelled_order_reinstated_by_bank",
          purchaseId: existingRow.id,
          purchaseShortcode: existingRow.shortcode,
        };
      }
    }
  }
  await linkObservationToPurchase(
    tx,
    observation,
    existingRow.id,
    effectiveVendorId,
  );
  return {
    kind: "noop",
    reason: "cancelled_order_preserved",
    purchaseId: existingRow.id,
    purchaseShortcode: existingRow.shortcode,
  };
}

/** Live Expenses and matching credit allocations that are refund-paired on this Purchase. */
async function refundPairedGraphIds(
  tx: Database,
  expenses: readonly (typeof expense.$inferSelect)[],
  allocations: readonly (typeof financialTransactionAllocation.$inferSelect)[],
): Promise<{ expenseIds: Set<string>; allocationIds: Set<string> }> {
  const credits = expenses.filter(
    (e) => e.bookingTransactionCode && e.cost !== null && e.cost < 0n,
  );
  const creditAllocs = allocations.filter(
    (a) => a.deletedAt === null && a.amountMinor < 0n,
  );
  if (!credits.length || !creditAllocs.length)
    return { expenseIds: new Set(), allocationIds: new Set() };
  const transactions = await repositoryQueries(tx)
    .select({
      id: financialTransaction.id,
      shortcode: financialTransaction.shortcode,
      status: financialTransaction.status,
    })
    .from(financialTransaction)
    .where(
      and(
        inArray(
          financialTransaction.id,
          creditAllocs.map((a) => a.transactionId),
        ),
        notDeleted(financialTransaction),
      ),
    );
  const byId = new Map(transactions.map((t) => [t.id, t]));
  const pairs = creditAllocs.flatMap((a) => {
    const linked = byId.get(a.transactionId);
    return linked
      ? [
          {
            transactionCode: linked.shortcode,
            amountMinor: a.amountMinor,
            live: linked.status !== "void",
          },
        ]
      : [];
  });
  const pairedExpenses = credits.filter((e) =>
    isRefundPairedLine(
      {
        costMinor: e.cost,
        bookingTransactionCode: e.bookingTransactionCode,
      },
      pairs,
    ),
  );
  const pairedCodes = new Set(
    pairedExpenses.flatMap((e) =>
      e.bookingTransactionCode ? [e.bookingTransactionCode] : [],
    ),
  );
  const allocationIds = new Set(
    creditAllocs
      .filter((a) => {
        const linked = byId.get(a.transactionId);
        return (
          linked &&
          linked.status !== "void" &&
          pairedCodes.has(linked.shortcode)
        );
      })
      .map((a) => a.id),
  );
  return {
    expenseIds: new Set(pairedExpenses.map((e) => e.id)),
    allocationIds,
  };
}

async function hasUnlinkedOrderSpending(
  tx: Database,
  booking: ExistingOrderPurchaseInput["booking"],
  scopeDecisions: OrderScopeDecisions,
  orderDate: string,
  receiptProducts: ReadonlyMap<number, EntityId<"product">>,
) {
  const q = repositoryQueries(tx);
  const resolvedProductIds: EntityId<"product">[] = [];
  const lineProductByIndex = new Map<number, EntityId<"product">>();
  for (const line of booking.lines) {
    if (
      line.lineKind !== "principal" ||
      line.amountMinor === null ||
      line.amountMinor < 0n
    ) {
      continue;
    }
    const stableLine = line.binding?.stableLineId ?? String(line.lineIndex);
    const choice = scopeDecisions.lineChoices.get(stableLine);
    let rawPid: string | null = null;
    if (choice?.kind === "existing" && choice.productId) {
      rawPid = choice.productId;
    } else if (choice?.kind !== "expense_only" && line.productId) {
      rawPid = await resolveCanonicalEntityId(tx, line.productId);
    }
    rawPid ??= receiptProducts.get(line.lineIndex) ?? null;
    if (rawPid) {
      const pid = parseEntityId("product", rawPid);
      resolvedProductIds.push(pid);
      lineProductByIndex.set(line.lineIndex, pid);
    }
  }
  if (resolvedProductIds.length > 0) {
    const orphanRows = await q
      .select()
      .from(expense)
      .where(
        and(
          notDeleted(expense),
          sql`${expense.purchaseId} IS NULL`,
          inArray(expense.productId, resolvedProductIds),
          eq(expense.date, orderDate),
        ),
      );
    return booking.lines.some((line) => {
      const pid = lineProductByIndex.get(line.lineIndex);
      if (!pid || line.amountMinor === null) return false;
      return orphanRows.some(
        (row) =>
          row.productId === pid &&
          row.cost !== null &&
          row.cost === line.amountMinor &&
          row.cost >= 0n &&
          (row.productQuantity ?? 1) > 0,
      );
    });
  }
  return false;
}

function unlinkedSpendingConflict(
  createdPurchase: typeof purchase.$inferSelect,
  observation: ExistingOrderPurchaseInput["observation"],
): ReconcilePurchaseOrderResult {
  const msg = "how this order corresponds to existing unlinked item spending";
  return {
    kind: "conflict",
    reason: msg,
    purchaseId: createdPurchase.id,
    purchaseShortcode: createdPurchase.shortcode,
    observationId: observation.id,
    gaps: [
      makeGap(
        "decision",
        msg,
        "purchaseEvent.order.how-order-corresponds-existing-unlinked-item",
      ),
    ],
  };
}

async function handleZeroExpenseExistingOrderPurchase(
  tx: Database,
  input: ExistingOrderPurchaseInput,
  provenance: AuditProvenance,
): Promise<ReconcilePurchaseOrderResult> {
  const {
    observation,
    vendorRow,
    eventKey,
    scopeDecisions,
    existingRow,
    existingAllocs,
    booking,
    candidate,
    enrichment,
    orderDate,
    orderTotalMinor,
    actor,
  } = input;
  const settledMinor = sumMinor(existingAllocs.map((a) => a.amountMinor));
  if (!booking.policy.unpriced && booking.lines.length > 0) {
    const conservation = checkLumpReplacementConservation({
      lumpCostMinor: null,
      settledAllocationsMinor: settledMinor,
      orderTotalMinor,
      newLineAmountsMinor: booking.lines.map((l) => l.amountMinor),
    });
    if (!conservation.ok) {
      return {
        kind: "conservation_mismatch",
        reason: conservation.reason,
        expectedMinor: conservation.expectedMinor,
        actualMinor: conservation.actualMinor,
        purchaseId: existingRow.id,
        observationId: observation.id,
      };
    }
  }
  const receiptProducts = await receiptProductDefaults(
    tx,
    booking,
    scopeDecisions.lineChoices,
  );
  // A retry can reach the empty Purchase retained by the original duplicate
  // hold. Like a new Purchase, any priced non-replay booking checks for
  // existing unlinked item spending before writing its lines.
  const date = orderDate ?? existingRow.date;
  if (
    !booking.policy.unpriced &&
    !isIncompleteOrderBooking(booking) &&
    date &&
    (await hasUnlinkedOrderSpending(
      tx,
      booking,
      scopeDecisions,
      date,
      receiptProducts,
    ))
  )
    return unlinkedSpendingConflict(existingRow, observation);
  await applyPurchaseEnrichment(tx, existingRow, enrichment, actor, {
    appendReceiptDateNote: booking.dateFromReceipt,
    provenance,
  });
  const createdExpenseIds: ExpenseId[] = [];
  if (booking.policy.unpricedItemization && orderTotalMinor !== null) {
    const allocExpId = await insertUnpricedAllocationExpense(tx, {
      purchaseId: existingRow.id,
      name: candidate.merchant ?? vendorRow.name,
      cost: orderTotalMinor,
      date: orderDate ?? existingRow.date,
      defaultTrade:
        scopeDecisions.headerDefaultTrade ?? existingRow.defaultTrade,
      eventKey,
      observationId: observation.id,
      actor,
    });
    createdExpenseIds.push(allocExpId);
  }
  const createdEntries = await insertOrderLineRecords(tx, {
    receiptProducts,
    purchaseId: existingRow.id,
    date: orderDate ?? existingRow.date,
    defaultTrade: scopeDecisions.headerDefaultTrade ?? existingRow.defaultTrade,
    booking,
    eventKey,
    observationId: observation.id,
    lineChoices: scopeDecisions.lineChoices,
    actor,
  });
  createdExpenseIds.push(...createdEntries.map((e) => e.expenseId));
  await linkOrderSource(tx, input, { emailLinks: true });
  const paymentAttach = await attachOrderPaymentsWhenUnallocated(tx, input);
  return {
    kind: "created_from_order",
    purchaseId: existingRow.id,
    purchaseShortcode: existingRow.shortcode,
    createdExpenseIds,
    matchedTransactionIds: paymentAttach.matchedTransactionIds,
    paymentOutcomes: paymentAttach.paymentOutcomes,
  };
}

async function tryHandleReviewedOrderSource(
  tx: Database,
  input: ExistingOrderPurchaseInput,
  ctx: {
    provenance: AuditProvenance;
    priorOtherObs: readonly (typeof sourceOrderObservation.$inferSelect)[];
    expenseById: ReadonlyMap<string, typeof expense.$inferSelect>;
    hasPendingNewProductChoice: boolean;
  },
): Promise<ReconcilePurchaseOrderResult | null> {
  const {
    observation,
    eventKey,
    scopeDecisions,
    hasExplicitTarget,
    existingRow,
    existingExpenses,
    booking,
    enrichment,
    actor,
  } = input;
  const { provenance, priorOtherObs, expenseById, hasPendingNewProductChoice } =
    ctx;

  const supersededBySourceHead =
    scopeDecisions.sourceHead?.observationId === observation.id;
  const usedExplicitIds = new Set<string>();
  let explicitMappedCount = 0;
  for (const line of booking.lines) {
    const stableLine = line.binding?.stableLineId ?? String(line.lineIndex);
    const choice = scopeDecisions.lineRecordChoices.get(stableLine);
    if (choice?.kind === "set" && typeof choice.value === "string") {
      if (expenseById.has(choice.value)) {
        usedExplicitIds.add(choice.value);
        explicitMappedCount++;
      }
    } else if (choice?.kind === "none") {
      explicitMappedCount++;
    }
  }
  const implicitNonPrincipalMatches = new Map<
    number,
    typeof expense.$inferSelect
  >();
  const allLinesMappedByDecision =
    booking.lines.length > 0 &&
    explicitMappedCount > 0 &&
    booking.lines.every((line) => {
      const stableLine = line.binding?.stableLineId ?? String(line.lineIndex);
      const choice = scopeDecisions.lineRecordChoices.get(stableLine);
      if (choice) {
        if (choice.kind === "none") return true;
        return (
          choice.kind === "set" &&
          typeof choice.value === "string" &&
          expenseById.has(choice.value)
        );
      }
      if (line.lineKind !== "principal") {
        const candidates = existingExpenses.filter(
          (e) =>
            !usedExplicitIds.has(e.id) &&
            matchesExistingLineRecord(e, line, booking),
        );
        if (candidates.length === 1) {
          usedExplicitIds.add(candidates[0]!.id);
          implicitNonPrincipalMatches.set(line.lineIndex, candidates[0]!);
          return true;
        }
      }
      return false;
    });
  const allLineRecordsMemberReviewed =
    allLinesMappedByDecision &&
    booking.lines.every((line) => {
      const stableLine = line.binding?.stableLineId ?? String(line.lineIndex);
      const choice = scopeDecisions.lineRecordChoices.get(stableLine);
      if (!choice) return implicitNonPrincipalMatches.has(line.lineIndex);
      return (
        choice.actorKind === "member" && choice.at >= observation.createdAt
      );
    });
  const anyLineRecordWrittenForThisObs = booking.lines.some((line) => {
    const stableLine = line.binding?.stableLineId ?? String(line.lineIndex);
    const choice = scopeDecisions.lineRecordChoices.get(stableLine);
    return (
      choice !== undefined &&
      (choice.actorKind === "member" || choice.at >= observation.createdAt)
    );
  });
  const priorOtherNonMatchingObs = priorOtherObs.filter(
    (o) => !sameOrderOriginal(o, observation),
  );

  if (
    !supersededBySourceHead &&
    !(allLineRecordsMemberReviewed && !hasPendingNewProductChoice) &&
    !(
      allLinesMappedByDecision &&
      anyLineRecordWrittenForThisObs &&
      priorOtherNonMatchingObs.length === 0 &&
      !hasPendingNewProductChoice
    )
  ) {
    return null;
  }

  const mappedEntries: Array<{ stableLine: string; expenseId: string }> = [];
  const mappedExpenseRows: (typeof expense.$inferSelect)[] = [];
  for (const line of booking.lines) {
    const stableLine = line.binding?.stableLineId ?? String(line.lineIndex);
    const choice = scopeDecisions.lineRecordChoices.get(stableLine);
    if (choice?.kind === "set" && typeof choice.value === "string") {
      const expRow = expenseById.get(choice.value);
      if (expRow) {
        mappedEntries.push({ stableLine, expenseId: expRow.id });
        mappedExpenseRows.push(expRow);
      }
    } else {
      const implicitExp = implicitNonPrincipalMatches.get(line.lineIndex);
      if (implicitExp) {
        mappedEntries.push({ stableLine, expenseId: implicitExp.id });
      }
    }
  }
  if (mappedExpenseRows.length > 0) {
    const expDecisions = await loadExpenseAssignmentDecisions(
      tx,
      mappedExpenseRows.map((e) => e.id),
    );
    await applyExpenseProductDecisions(
      tx,
      mappedExpenseRows,
      expDecisions,
      actor,
    );
  }
  await applyPurchaseEnrichment(tx, existingRow, enrichment, actor, {
    provenance,
  });
  await writeLineRecordDecisions(tx, {
    eventKey,
    entries: mappedEntries,
    actor,
  });
  await linkOrderSource(tx, input, {
    emailLinks: true,
    forceRepoint:
      hasExplicitTarget &&
      scopeDecisions.explicitPurchaseId === existingRow.id &&
      priorOtherObs.length > 0,
  });
  const paymentAttach = await attachOrderPaymentsWhenUnallocated(tx, input);
  return {
    kind: "noop",
    reason: "reconciled_source_accepted",
    purchaseId: existingRow.id,
    purchaseShortcode: existingRow.shortcode,
    paymentOutcomes: paymentAttach.paymentOutcomes,
  };
}

async function handleAggregateLumpExistingOrderPurchase(
  tx: Database,
  input: ExistingOrderPurchaseInput,
  provenance: AuditProvenance,
): Promise<ReconcilePurchaseOrderResult> {
  const {
    observation,
    effectiveVendorId,
    eventKey,
    scopeDecisions,
    hasExplicitTarget,
    existingRow,
    existingExpenses,
    existingAllocs,
    isReplaceableLump,
    booking,
    enrichment,
    orderDate,
    orderTotalMinor,
    actor,
  } = input;
  if (booking.policy.unpricedItemization && orderTotalMinor !== null) {
    const existingSum = existingExpenses.every((e) => e.cost !== null)
      ? sumMinor(existingExpenses.map((e) => e.cost!))
      : null;
    if (existingSum !== orderTotalMinor) {
      await linkObservationToPurchase(
        tx,
        observation,
        existingRow.id,
        effectiveVendorId,
      );
      const msg =
        "how recorded aggregate spending transfers to the priced order lines";
      return {
        kind: "conflict",
        reason: msg,
        purchaseId: existingRow.id,
        purchaseShortcode: existingRow.shortcode,
        observationId: observation.id,
        disagreements: ["new source total contradicts recorded spending"],
        gaps: [
          makeGap(
            "decision",
            msg,
            "purchaseEvent.order.unpriced-total-mismatch",
          ),
        ],
      };
    }
    await applyPurchaseEnrichment(tx, existingRow, enrichment, actor, {
      appendReceiptDateNote: booking.dateFromReceipt,
      provenance,
    });
    const createdEntries = await insertOrderLineRecords(tx, {
      purchaseId: existingRow.id,
      date: orderDate ?? existingRow.date,
      defaultTrade:
        scopeDecisions.headerDefaultTrade ?? existingRow.defaultTrade,
      booking,
      eventKey,
      observationId: observation.id,
      lineChoices: scopeDecisions.lineChoices,
      actor,
    });
    await linkObservationToPurchase(
      tx,
      observation,
      existingRow.id,
      effectiveVendorId,
    );
    return {
      kind: "created_from_order",
      purchaseId: existingRow.id,
      purchaseShortcode: existingRow.shortcode,
      createdExpenseIds: createdEntries.map((e) => e.expenseId),
      matchedTransactionIds: [],
    };
  }

  if (hasExplicitTarget || !isReplaceableLump || existingAllocs.length === 0) {
    await linkObservationToPurchase(
      tx,
      observation,
      existingRow.id,
      effectiveVendorId,
    );
    const msg =
      "how recorded aggregate spending transfers to the priced order lines";
    return {
      kind: "conflict",
      reason: msg,
      purchaseId: existingRow.id,
      purchaseShortcode: existingRow.shortcode,
      observationId: observation.id,
      gaps: [
        makeGap(
          "decision",
          msg,
          "purchaseEvent.order.how-recorded-aggregate-spending-transfers-pr",
        ),
      ],
    };
  }

  return executeEnrichBankPurchase(tx, {
    observation,
    effectiveVendorId,
    eventKey,
    scopeDecisions,
    bankPurchaseRow: existingRow,
    bankExpenses: existingExpenses,
    bankAllocs: existingAllocs,
    booking,
    enrichment,
    orderDate,
    actor,
  });
}

async function tryHandleReplayOrCosmeticOrderSource(
  tx: Database,
  input: ExistingOrderPurchaseInput,
  ctx: {
    provenance: AuditProvenance;
    priorOtherObs: readonly (typeof sourceOrderObservation.$inferSelect)[];
    hasPendingNewProductChoice: boolean;
  },
): Promise<ReconcilePurchaseOrderResult | null> {
  const {
    observation,
    eventKey,
    scopeDecisions,
    existingRow,
    existingExpenses,
    priorAcceptedObs,
    booking,
    candidate,
    enrichment,
    actor,
  } = input;
  const { provenance, priorOtherObs, hasPendingNewProductChoice } = ctx;

  const isSelfAlreadyAccepted =
    priorOtherObs.length === 0 &&
    priorAcceptedObs.some((p) => p.id === observation.id);
  const isExactReplay =
    !hasPendingNewProductChoice &&
    (isSelfAlreadyAccepted ||
      priorOtherObs.some((p) => sameOrderOriginal(p, observation)));
  if (isExactReplay) {
    await healReplayExpenseProducts(tx, {
      booking,
      existingExpenses,
      scopeDecisions,
      eventKey,
      actor,
    });
    await linkOrderSource(tx, input, { emailLinks: false });
    const paymentAttach = await attachOrderPaymentsWhenUnallocated(tx, input);
    return {
      kind: "noop",
      reason: "accepted_history_preserved",
      purchaseId: existingRow.id,
      purchaseShortcode: existingRow.shortcode,
      paymentOutcomes: paymentAttach.paymentOutcomes,
    };
  }

  if (!hasPendingNewProductChoice && priorOtherObs.length > 0) {
    const incomingItemsJson = JSON.stringify(originalItemFacts(candidate));
    const incomingPaySig = normalizedPaymentsSignature(candidate.payments);
    const cosmeticMatch = priorOtherObs.some((p) => {
      const pc = p.extraction.candidate;
      if (!pc || p.sourceKind !== observation.sourceKind) return false;
      return (
        JSON.stringify(originalItemFacts(pc)) === incomingItemsJson &&
        normalizedPaymentsSignature(pc.payments) === incomingPaySig
      );
    });
    if (cosmeticMatch) {
      await applyPurchaseEnrichment(tx, existingRow, enrichment, actor, {
        provenance,
      });
      await healReplayExpenseProducts(tx, {
        booking,
        existingExpenses,
        scopeDecisions,
        eventKey,
        actor,
      });
      await linkOrderSource(tx, input, { emailLinks: true });
      return {
        kind: "noop",
        reason: "cosmetic_source_update",
        purchaseId: existingRow.id,
        purchaseShortcode: existingRow.shortcode,
      };
    }
  }

  return null;
}

async function tryHandleMultiSourceRefinement(
  tx: Database,
  input: ExistingOrderPurchaseInput,
  ctx: {
    provenance: AuditProvenance;
    priorOtherObs: readonly (typeof sourceOrderObservation.$inferSelect)[];
    existingItemLines: readonly (typeof expense.$inferSelect)[];
    existingItemizedTotal: bigint | null;
    hasPendingNewProductChoice: boolean;
  },
): Promise<ReconcilePurchaseOrderResult | null> {
  const {
    observation,
    eventKey,
    scopeDecisions,
    existingRow,
    existingExpenses,
    memberEditedExpenseIds,
    booking,
    candidate,
    enrichment,
    orderDate,
    orderTotalMinor,
    actor,
  } = input;
  const {
    provenance,
    priorOtherObs,
    existingItemLines,
    existingItemizedTotal,
    hasPendingNewProductChoice,
  } = ctx;

  if (
    priorOtherObs.length === 0 ||
    orderTotalMinor === null ||
    existingItemizedTotal !== orderTotalMinor ||
    hasPendingNewProductChoice
  ) {
    return null;
  }

  const q = repositoryQueries(tx);
  const incomingRank = orderAuthorityRank(observation.sourceKind, candidate);
  const highestPriorRank = Math.max(
    ...priorOtherObs.map((p) =>
      orderAuthorityRank(p.sourceKind, p.extraction.candidate),
    ),
  );
  const existingAsRefinementLines = existingItemLines.map((e) => ({
    lineKind: e.lineKind,
    title: e.name,
    amountMinor: e.cost,
    quantity: e.productQuantity,
  }));

  if (
    incomingRank > highestPriorRank &&
    canRefineOrderPrincipals(existingAsRefinementLines, booking.lines) &&
    existingItemLines.every((e) => !memberEditedExpenseIds.has(e.id))
  ) {
    await applyPurchaseEnrichment(tx, existingRow, enrichment, actor, {
      provenance,
    });
    const now = new Date();
    const existingPrincipals = existingItemLines.filter(
      (e) => e.lineKind === "principal",
    );
    const existingAdjustments = existingItemLines.filter(
      (e) => e.lineKind !== "principal",
    );
    const usedPrincipalIds = new Set<string>();
    const lineEntries: Array<{ stableLine: string; expenseId: string }> = [];

    for (const line of booking.lines) {
      if (line.lineKind !== "principal") continue;
      const stableLine = line.binding?.stableLineId ?? String(line.lineIndex);
      const matched = existingPrincipals.find(
        (e) =>
          !usedPrincipalIds.has(e.id) &&
          sameLineTitle(e.name, line.title) &&
          (e.cost === null || e.cost === line.amountMinor),
      );
      if (!matched) continue;
      usedPrincipalIds.add(matched.id);
      lineEntries.push({ stableLine, expenseId: matched.id });
      const choice = scopeDecisions.lineChoices.get(stableLine);
      let nextProductId = matched.productId;
      if (nextProductId === null) {
        if (choice?.kind === "existing" && choice.productId) {
          nextProductId = parseEntityId("product", choice.productId);
        } else if (choice?.kind !== "expense_only" && line.productId) {
          nextProductId = parseEntityId(
            "product",
            await resolveCanonicalEntityId(tx, line.productId),
          );
        }
      }
      const nextCost = matched.cost === null ? line.amountMinor : matched.cost;
      if (nextProductId !== matched.productId || nextCost !== matched.cost) {
        await q
          .update(expense)
          .set({
            cost: nextCost,
            productId: nextProductId,
            productQuantity:
              nextProductId && matched.productQuantity === null
                ? (line.quantity ?? 1)
                : matched.productQuantity,
            updatedAt: now,
          })
          .where(eq(expense.id, matched.id));
      }
    }

    const adjustmentPlan = planAdjustmentRefinement(
      existingAdjustments,
      booking.lines.filter((l) => l.lineKind !== "principal"),
    );
    for (const { expenseId, line } of adjustmentPlan.kept) {
      lineEntries.push({
        stableLine: line.binding?.stableLineId ?? String(line.lineIndex),
        expenseId,
      });
    }
    const adjIdsToDelete = adjustmentPlan.removedIds;
    if (adjIdsToDelete.length > 0) {
      await q
        .update(expense)
        .set({ deletedAt: now, updatedAt: now })
        .where(inArray(expense.id, adjIdsToDelete));
      await softDeleteEntityRows(tx, "expense", adjIdsToDelete, now);
    }
    if (adjustmentPlan.inserted.length > 0) {
      const createdAdjEntries = await insertItemizedOrderExpenses(tx, {
        purchaseId: existingRow.id,
        date: orderDate ?? existingRow.date,
        defaultTrade:
          scopeDecisions.headerDefaultTrade ?? existingRow.defaultTrade,
        booking: { ...booking, lines: adjustmentPlan.inserted },
        eventKey,
        observationId: observation.id,
        lineChoices: scopeDecisions.lineChoices,
        actor,
      });
      lineEntries.push(...createdAdjEntries);
    }
    await writeLineRecordDecisions(tx, {
      eventKey,
      entries: lineEntries,
      actor,
    });
    await linkOrderSource(tx, input, { emailLinks: true });
    return {
      kind: "noop",
      reason: "refined_breakdown_applied",
      purchaseId: existingRow.id,
      purchaseShortcode: existingRow.shortcode,
    };
  }

  if (
    (incomingRank < highestPriorRank ||
      (incomingRank === highestPriorRank &&
        priorOtherObs.some((p) => p.sourceKind !== observation.sourceKind))) &&
    canRefineOrderPrincipals(booking.lines, existingAsRefinementLines)
  ) {
    await applyPurchaseEnrichment(tx, existingRow, enrichment, actor, {
      provenance,
    });
    await healReplayExpenseProducts(tx, {
      booking,
      existingExpenses,
      scopeDecisions,
      eventKey,
      actor,
    });
    await linkOrderSource(tx, input, { emailLinks: false });
    return {
      kind: "noop",
      reason: "higher_authority_preserved",
      purchaseId: existingRow.id,
      purchaseShortcode: existingRow.shortcode,
    };
  }

  return null;
}

async function tryHandleBankProvenOrderRevision(
  tx: Database,
  input: ExistingOrderPurchaseInput,
  ctx: {
    provenance: AuditProvenance;
    priorOtherObs: readonly (typeof sourceOrderObservation.$inferSelect)[];
    existingItemLines: readonly (typeof expense.$inferSelect)[];
  },
): Promise<ReconcilePurchaseOrderResult | null> {
  const {
    observation,
    effectiveVendorId,
    vendorRow,
    eventKey,
    scopeDecisions,
    existingRow,
    existingAllocs,
    memberEditedExpenseIds,
    booking,
    candidate,
    enrichment,
    orderDate,
    orderTotalMinor,
    purchaserId,
    actor,
  } = input;
  const { provenance, priorOtherObs, existingItemLines } = ctx;

  if (
    priorOtherObs.length === 0 ||
    !priorOtherObs.every(
      (p) =>
        p.sourceKind === observation.sourceKind &&
        p.checksum !== observation.checksum,
    ) ||
    existingAllocs.length > 0 ||
    existingItemLines.some((e) => memberEditedExpenseIds.has(e.id))
  ) {
    return null;
  }

  const bankProof = await checkOrderBankProof(tx, {
    effectiveVendorId,
    vendorRow,
    candidate,
    booking,
    purchaserId,
    ownPurchaseId: existingRow.id,
  });
  if (!bankProof || bankProof.length === 0) return null;

  const q = repositoryQueries(tx);
  const now = new Date();
  await q
    .update(purchase)
    .set({
      statedTotal: orderTotalMinor,
      ...planPurchaseEnrichment(existingRow, enrichment),
      updatedAt: now,
    })
    .where(eq(purchase.id, existingRow.id));
  await withKernelApply(provenance, () =>
    logAuditEntry(tx, actor, {
      entityKind: "purchase",
      entityId: existingRow.id,
      action: "update",
      changes: {
        statedTotal: {
          from: existingRow.statedTotal?.toString() ?? null,
          to: orderTotalMinor?.toString() ?? null,
        },
      },
    }),
  );

  const usedIds = new Set<string>();
  const lineEntries: Array<{ stableLine: string; expenseId: string }> = [];
  const newLinesToInsert: typeof booking.lines = [];

  for (const line of booking.lines) {
    const stableLine = line.binding?.stableLineId ?? String(line.lineIndex);
    const matched = existingItemLines.find(
      (e) =>
        !usedIds.has(e.id) &&
        e.lineKind === line.lineKind &&
        sameLineTitle(e.name, line.title),
    );
    if (matched) {
      usedIds.add(matched.id);
      lineEntries.push({ stableLine, expenseId: matched.id });
      if (matched.cost !== line.amountMinor) {
        await q
          .update(expense)
          .set({ cost: line.amountMinor, updatedAt: now })
          .where(eq(expense.id, matched.id));
        await withKernelApply(provenance, () =>
          logAuditEntry(tx, actor, {
            entityKind: "expense",
            entityId: matched.id,
            action: "update",
            changes: {
              cost: {
                from: matched.cost?.toString() ?? null,
                to: line.amountMinor?.toString() ?? null,
              },
            },
          }),
        );
      }
    } else {
      newLinesToInsert.push(line);
    }
  }
  const removedIds = existingItemLines
    .filter((e) => !usedIds.has(e.id))
    .map((e) => e.id);
  if (removedIds.length > 0) {
    await q
      .update(expense)
      .set({ deletedAt: now, updatedAt: now })
      .where(inArray(expense.id, removedIds));
    await softDeleteEntityRows(tx, "expense", removedIds, now);
  }
  if (newLinesToInsert.length > 0) {
    const inserted = await insertItemizedOrderExpenses(tx, {
      purchaseId: existingRow.id,
      date: orderDate ?? existingRow.date,
      defaultTrade:
        scopeDecisions.headerDefaultTrade ?? existingRow.defaultTrade,
      booking: { ...booking, lines: newLinesToInsert },
      eventKey,
      observationId: observation.id,
      lineChoices: scopeDecisions.lineChoices,
      actor,
    });
    lineEntries.push(...inserted);
  }

  for (const leg of bankProof) {
    await q.insert(financialTransactionAllocation).values({
      transactionId: leg.tx.id,
      purchaseId: existingRow.id,
      amountMinor: leg.amountMinor,
      confirmsMerchant: true,
    });
    await dismissNeedsYouForRecord(tx, "financialTransaction", leg.tx.id);
  }
  await promoteOrderProvenTransactions(tx, {
    purchaseId: existingRow.id,
    transactions: bankProof.map((leg) => leg.tx),
    actor,
  });

  await writeLineRecordDecisions(tx, {
    eventKey,
    entries: lineEntries,
    actor,
  });
  await linkObservationToPurchase(
    tx,
    observation,
    existingRow.id,
    effectiveVendorId,
  );
  return {
    kind: "noop",
    reason: "bank_proven_revision_applied",
    purchaseId: existingRow.id,
    purchaseShortcode: existingRow.shortcode,
  };
}

async function tryHandleManualItemizedOrderMatch(
  tx: Database,
  input: ExistingOrderPurchaseInput,
  ctx: {
    provenance: AuditProvenance;
    existingItemLines: readonly (typeof expense.$inferSelect)[];
    existingItemizedTotal: bigint | null;
    hasPendingNewProductChoice: boolean;
  },
): Promise<ReconcilePurchaseOrderResult | null> {
  const {
    observation,
    effectiveVendorId,
    eventKey,
    scopeDecisions,
    existingRow,
    existingExpenses,
    booking,
    candidate,
    enrichment,
    orderDate,
    orderTotalMinor,
    actor,
  } = input;
  const {
    provenance,
    existingItemLines,
    existingItemizedTotal,
    hasPendingNewProductChoice,
  } = ctx;

  const existingSnapshots = existingItemLines.map((e) => ({
    id: e.id,
    title: e.name,
    amount: e.cost === null ? null : minorToMoney(e.cost),
    lineKind: e.lineKind,
    productId: e.productId,
    tradeId: e.trade,
    projectId: e.projectId,
    costType: e.costType,
    sourceClaimed: false,
    lineBasis: e.lineBasis,
    productQuantity: e.productQuantity,
  }));
  const lineMatch = planLineMatch(
    candidate,
    existingSnapshots,
    booking.policy.unpriced,
    booking.policy.valuation,
    { sources: [], bindings: [] },
  );
  const ambiguousLine = booking.lines.find(
    (line) => lineMatch.matchingExpenses(line, line.lineIndex).length > 1,
  );
  if (ambiguousLine) {
    const matches = lineMatch.matchingExpenses(
      ambiguousLine,
      ambiguousLine.lineIndex,
    );
    const actions = lineRecordActions(
      `purchaseEvent:${eventKey}`,
      [ambiguousLine],
      matches.map((m) => ({
        id: m.id,
        name: m.title,
        cost: m.amount !== null ? moneyToMinor(m.amount) : null,
      })),
    );
    await linkObservationToPurchase(
      tx,
      observation,
      existingRow.id,
      effectiveVendorId,
    );
    const msg = "which recorded item is this order line";
    return {
      kind: "conflict",
      reason: msg,
      purchaseId: existingRow.id,
      purchaseShortcode: existingRow.shortcode,
      observationId: observation.id,
      gaps: [
        makeGap(
          "decision",
          msg,
          "purchaseEvent.order.which-recorded-item-order-line",
          {
            roster: "candidates",
            actions,
          },
        ),
      ],
    };
  }

  const sameTotal =
    orderTotalMinor !== null &&
    existingItemizedTotal !== null &&
    orderTotalMinor === existingItemizedTotal;
  const exactManualLineSkip =
    lineMatch.decision.kind === "no_op" &&
    !hasPendingNewProductChoice &&
    booking.lines.every((line) => {
      const stableLine = line.binding?.stableLineId ?? String(line.lineIndex);
      const choice = scopeDecisions.lineChoices.get(stableLine);
      if (!choice) return true;
      const matched = lineMatch.matchingExpenses(line, line.lineIndex)[0];
      if (!matched) return false;
      if (choice.kind === "existing") {
        return matched.productId === choice.productId;
      }
      if (choice.kind === "expense_only" || choice.kind === "unresolved") {
        return matched.productId === null;
      }
      return false;
    });
  if (
    exactManualLineSkip ||
    (sameTotal &&
      scopeDecisions.lineChoices.size === 0 &&
      scopeDecisions.lineRecordChoices.size === 0 &&
      restatesRecordedLines(
        booking.lines.map((l) => ({
          amountMinor: l.amountMinor,
          lineKind: l.lineKind,
          productId: l.productId,
          quantity: l.quantity,
        })),
        existingItemLines.map((e) => ({
          cost: e.cost,
          lineKind: e.lineKind,
          productId: e.productId,
          productQuantity: e.productQuantity,
          date: e.date,
        })),
        orderDate,
      ))
  ) {
    await applyPurchaseEnrichment(tx, existingRow, enrichment, actor, {
      provenance,
    });
    await healReplayExpenseProducts(tx, {
      booking,
      existingExpenses,
      scopeDecisions,
      eventKey,
      actor,
    });
    await linkObservationToPurchase(
      tx,
      observation,
      existingRow.id,
      effectiveVendorId,
    );
    return {
      kind: "noop",
      reason: "restated_recorded_lines",
      purchaseId: existingRow.id,
      purchaseShortcode: existingRow.shortcode,
    };
  }

  return null;
}

/**
 * An order matched to its sibling retailer's Purchase by the exact order id
 * (Amazon mail, then the Whole Foods Market receipt) books under the more
 * specific Vendor: an Amazon Purchase moves to Whole Foods Market, taking the
 * incoming account only when it is that Vendor's and the same member's. A
 * Whole Foods Market Purchase never moves back to Amazon. Another Purchase
 * already holding this order id at the target Vendor keeps the move off, so
 * the order identity guard never sees two.
 */
async function convergeSiblingOrderVendor(
  tx: Database,
  input: {
    existingRow: typeof purchase.$inferSelect;
    incomingVendor: typeof vendor.$inferSelect;
    incomingVendorAccountId: EntityId<"vendorAccount"> | null;
    actor: ActorContext;
    provenance: AuditProvenance;
  },
): Promise<typeof purchase.$inferSelect> {
  const { existingRow, incomingVendor } = input;
  if (existingRow.vendorId === incomingVendor.id) return existingRow;
  const existingVendor = (
    await loadVendorDomains(tx, [existingRow.vendorId])
  ).get(existingRow.vendorId);
  if (
    !existingVendor ||
    !isMoreSpecificSiblingVendor(incomingVendor, existingVendor)
  )
    return existingRow;
  if (
    existingRow.orderId &&
    vendorOrderOwners(
      await findVendorOrderOwner(tx, {
        vendorId: incomingVendor.id,
        orderId: existingRow.orderId,
      }),
    ).some((row) => row.id !== existingRow.id)
  )
    return existingRow;
  const q = repositoryQueries(tx);
  const accountIds = [
    input.incomingVendorAccountId,
    existingRow.vendorAccountId,
  ].filter((id): id is EntityId<"vendorAccount"> => id !== null);
  const accounts = accountIds.length
    ? await q
        .select({
          id: vendorAccount.id,
          vendorId: vendorAccount.vendorId,
          ledgerPartyId: vendorAccount.ledgerPartyId,
        })
        .from(vendorAccount)
        .where(
          and(inArray(vendorAccount.id, accountIds), notDeleted(vendorAccount)),
        )
    : [];
  const incomingAccount = accounts.find(
    (row) =>
      row.id === input.incomingVendorAccountId &&
      row.vendorId === incomingVendor.id,
  );
  const existingParty =
    existingRow.purchaserOverrideId ??
    accounts.find((row) => row.id === existingRow.vendorAccountId)
      ?.ledgerPartyId ??
    null;
  const vendorAccountId =
    incomingAccount &&
    (existingParty === null || incomingAccount.ledgerPartyId === existingParty)
      ? incomingAccount.id
      : null;
  // Clearing an account whose inferred member owned the Purchase must keep
  // that owner pinned via purchaserOverrideId rather than dropping ownership.
  const purchaserOverrideId =
    existingRow.purchaserOverrideId ??
    (vendorAccountId === null &&
    existingRow.vendorAccountId !== null &&
    existingParty !== null
      ? existingParty
      : null);
  await q
    .update(purchase)
    .set({
      vendorId: incomingVendor.id,
      vendorAccountId,
      purchaserOverrideId,
      updatedAt: new Date(),
    })
    .where(eq(purchase.id, existingRow.id));
  const changes = computeChanges(
    {
      vendorId: existingRow.vendorId,
      vendorAccountId: existingRow.vendorAccountId,
      purchaserOverrideId: existingRow.purchaserOverrideId,
    },
    { vendorId: incomingVendor.id, vendorAccountId, purchaserOverrideId },
    ["vendorId", "vendorAccountId", "purchaserOverrideId"],
  );
  if (changes)
    await withKernelApply(input.provenance, () =>
      logAuditEntry(tx, input.actor, {
        entityKind: "purchase",
        entityId: existingRow.id,
        action: "update",
        changes,
      }),
    );
  return {
    ...existingRow,
    vendorId: incomingVendor.id,
    vendorAccountId,
    purchaserOverrideId,
  };
}

/**
 * The matched Purchase an existing-order booking proceeds on, and the header
 * enrichment it takes. A sibling retailer's Purchase first converges its
 * Vendor; its account never takes the other Vendor's account, since the move
 * already chose one.
 */
async function siblingOrderTarget(
  tx: Database,
  input: {
    matchedRow: typeof purchase.$inferSelect;
    incomingVendor: typeof vendor.$inferSelect;
    incomingVendorAccountId: EntityId<"vendorAccount"> | null;
    enrichment: PurchaseEnrichmentIncoming;
    actor: ActorContext;
    provenance: AuditProvenance;
  },
): Promise<{
  existingRow: typeof purchase.$inferSelect;
  enrichment: PurchaseEnrichmentIncoming;
}> {
  const { matchedRow, enrichment } = input;
  if (matchedRow.vendorId === input.incomingVendor.id)
    return { existingRow: matchedRow, enrichment };
  return {
    existingRow: await convergeSiblingOrderVendor(tx, {
      ...input,
      existingRow: matchedRow,
    }),
    enrichment: { ...enrichment, vendorAccountId: null },
  };
}

async function handleExistingOrderPurchase(
  tx: Database,
  input: ExistingOrderPurchaseInput,
): Promise<ReconcilePurchaseOrderResult> {
  const {
    observation,
    effectiveVendorId,
    eventKey,
    scopeDecisions,
    existingRow,
    existingExpenses,
    existingAllocs,
    priorAcceptedObs,
    booking,
    candidate,
    enrichment,
    orderTotalMinor,
    actor,
  } = input;

  const provenance = buildOrderProvenance(eventKey, observation.id);
  const incomplete = isIncompleteOrderBooking(booking);

  // Case A: Existing Purchase is currently cancelled.
  if (existingRow.lifecycleDisposition === "cancelled") {
    return handleCancelledExistingOrderPurchase(tx, input, incomplete);
  }

  // Incomplete / identity-only observation onto an existing Purchase:
  // enrich missing header metadata only, never touch existing expenses.
  if (incomplete) {
    await applyPurchaseEnrichment(
      tx,
      existingRow,
      {
        ...enrichment,
        statedTotal: null,
        sourceCurrency: null,
        sourceStatedTotalMinor: null,
      },
      actor,
      { provenance },
    );
    await linkObservationToPurchase(
      tx,
      observation,
      existingRow.id,
      effectiveVendorId,
    );
    if (candidate.orderAliases?.length) {
      await retainOrderAliases(tx, existingRow.id, candidate.orderAliases);
    }
    return {
      kind: "noop",
      reason: "incomplete_order_linked",
      purchaseId: existingRow.id,
      purchaseShortcode: existingRow.shortcode,
    };
  }

  // Case B: Existing Purchase has ZERO live expenses (e.g. incomplete-then-complete upgrade).
  if (existingExpenses.length === 0) {
    return handleZeroExpenseExistingOrderPurchase(tx, input, provenance);
  }

  // Case C: Explicit reviewed reconciliation (source-head or complete line-record:* mappings).
  const expenseById = new Map<string, typeof expense.$inferSelect>(
    existingExpenses.map((e) => [e.id, e]),
  );
  const priorOtherObs = priorAcceptedObs.filter(
    (o) =>
      o.id !== observation.id &&
      !(scopeDecisions.sourceHead?.supersedes.includes(o.id) ?? false),
  );
  const hasPendingNewProductChoice = booking.lines.some((line) => {
    if (line.lineKind !== "principal") return false;
    const stableLine = line.binding?.stableLineId ?? String(line.lineIndex);
    const choice = scopeDecisions.lineChoices.get(stableLine);
    const isRequestingNew =
      choice?.kind === "new" ||
      (!choice && Boolean(line.binding?.createProduct));
    if (!isRequestingNew) return false;
    const mappedId = scopeDecisions.lineRecordChoices.get(stableLine)?.value;
    const matchedExp =
      typeof mappedId === "string" ? expenseById.get(mappedId) : undefined;
    return !matchedExp?.productId;
  });

  const reviewedResult = await tryHandleReviewedOrderSource(tx, input, {
    provenance,
    priorOtherObs,
    expenseById,
    hasPendingNewProductChoice,
  });
  if (reviewedResult) return reviewedResult;

  // Money returned after the order (receipt- or statement-first refund
  // credits) is neither an order line nor its aggregate, so later sources
  // compare against the gross order and converge without a false conflict.
  const { expenseIds: refundPairedIds, allocationIds: refundPairedAllocIds } =
    await refundPairedGraphIds(tx, existingExpenses, existingAllocs);

  // Case D: Existing Purchase holds a recorded allocation aggregate (bank lump or total-only).
  const grossExpenses = existingExpenses.filter(
    (e) => !refundPairedIds.has(e.id),
  );
  const grossAllocs = existingAllocs.filter(
    (a) => !refundPairedAllocIds.has(a.id),
  );
  const recordedLump = grossExpenses.find(
    (e) =>
      e.lineBasis === "allocation" &&
      e.economicRole !== "reimbursement" &&
      !e.name.endsWith(" — cancelled"),
  );
  const existingItemLines = grossExpenses.filter(
    (e) =>
      e.lineBasis === "item_line" &&
      !e.future &&
      e.economicRole === "vendor" &&
      !e.name.endsWith(" — cancelled"),
  );
  if (recordedLump && existingItemLines.length === 0) {
    return handleAggregateLumpExistingOrderPurchase(
      tx,
      {
        ...input,
        existingExpenses: grossExpenses,
        existingAllocs: grossAllocs,
      },
      provenance,
    );
  }

  // Case E1 & E1b: Exact replay or cosmetic source update / order-id adoption.
  const replayResult = await tryHandleReplayOrCosmeticOrderSource(tx, input, {
    provenance,
    priorOtherObs,
    hasPendingNewProductChoice,
  });
  if (replayResult) return replayResult;

  // Case E2: Separate source with equivalent unpriced foreign lines.
  if (booking.policy.unpriced) {
    const existingAllUnpricedItems =
      existingItemLines.length === booking.lines.length &&
      existingItemLines.every((e) => e.cost === null);
    const priorEquivalent = priorOtherObs.some((p) => {
      const pc = p.extraction.candidate;
      return (
        pc !== undefined &&
        pc !== null &&
        JSON.stringify(originalItemFacts(pc)) ===
          JSON.stringify(originalItemFacts(candidate))
      );
    });
    if (priorEquivalent && existingAllUnpricedItems) {
      await healReplayExpenseProducts(tx, {
        booking,
        existingExpenses,
        scopeDecisions,
        eventKey,
        actor,
      });
      await linkObservationToPurchase(
        tx,
        observation,
        existingRow.id,
        effectiveVendorId,
      );
      return {
        kind: "noop",
        reason: "equivalent_unpriced_source",
        purchaseId: existingRow.id,
        purchaseShortcode: existingRow.shortcode,
      };
    }
    return linkConflictingOrderSource(tx, input);
  }

  // Case E3: Priced USD source arriving over existing unpriced foreign lines -> hold for review.
  if (existingItemLines.some((e) => e.cost === null)) {
    await linkObservationToPurchase(
      tx,
      observation,
      existingRow.id,
      effectiveVendorId,
    );
    const msg = "how the new source corresponds to recorded item spending";
    return {
      kind: "conflict",
      reason: msg,
      purchaseId: existingRow.id,
      purchaseShortcode: existingRow.shortcode,
      observationId: observation.id,
      disagreements: [
        "priced source over unpriced foreign lines requires review",
      ],
      gaps: [
        makeGap(
          "decision",
          msg,
          "purchaseEvent.order.priced-over-unpriced-foreign",
        ),
      ],
    };
  }

  // Case E4: Payment evidence disagreement against already-accepted observation(s).
  const incomingPaymentSig =
    candidate.payments.length > 0
      ? normalizedPaymentsSignature(candidate.payments)
      : null;
  const priorWithPayments = priorOtherObs.filter(
    (p) => (p.extraction.candidate?.payments.length ?? 0) > 0,
  );
  const existingItemizedTotal =
    existingItemLines.length > 0 &&
    existingItemLines.every((e) => e.cost !== null)
      ? sumMinor(existingItemLines.map((e) => e.cost!))
      : null;

  if (
    incomingPaymentSig !== null &&
    priorWithPayments.length > 0 &&
    orderTotalMinor !== null &&
    existingItemizedTotal === orderTotalMinor &&
    priorWithPayments.some((p) => {
      const pc = p.extraction.candidate;
      return (
        pc !== undefined &&
        pc !== null &&
        p.sourceKind === observation.sourceKind &&
        normalizedPaymentsSignature(pc.payments) !== incomingPaymentSig
      );
    })
  ) {
    await linkObservationToPurchase(
      tx,
      observation,
      existingRow.id,
      effectiveVendorId,
    );
    const msg = PAYMENT_REVIEW_QUESTIONS.evidenceConflict;
    return {
      kind: "conflict",
      reason: msg,
      purchaseId: existingRow.id,
      purchaseShortcode: existingRow.shortcode,
      observationId: observation.id,
      gaps: [
        makeGap("decision", msg, "purchaseEvent.payment.evidence-conflict"),
      ],
    };
  }

  // Case E5: Multi-source authority refinement.
  const refinementResult = await tryHandleMultiSourceRefinement(tx, input, {
    provenance,
    priorOtherObs,
    existingItemLines,
    existingItemizedTotal,
    hasPendingNewProductChoice,
  });
  if (refinementResult) return refinementResult;

  // Case E6: Bank-proven revision.
  const bankRevisionResult = await tryHandleBankProvenOrderRevision(tx, input, {
    provenance,
    priorOtherObs,
    existingItemLines,
  });
  if (bankRevisionResult) return bankRevisionResult;

  // Case E7: Manual itemized spend (no prior accepted source).
  if (priorOtherObs.length === 0) {
    const manualResult = await tryHandleManualItemizedOrderMatch(tx, input, {
      provenance,
      existingItemLines,
      existingItemizedTotal,
      hasPendingNewProductChoice,
    });
    if (manualResult) return manualResult;
  }

  // Otherwise: conflicting second source, uncorroborated revision, or unmapped manual
  // aggregate -> bind observation to target Purchase so publishSourceOrderReconciliation
  // opens its reconcile_source_order review finding.
  return linkConflictingOrderSource(tx, input);
}

async function createNewPurchaseFromOrder(
  tx: Database,
  input: {
    observation: typeof sourceOrderObservation.$inferSelect;
    effectiveVendorId: VendorId;
    vendorRow: typeof vendor.$inferSelect;
    eventKey: string;
    scopeDecisions: OrderScopeDecisions;
    vendorAccountId: EntityId<"vendorAccount"> | null;
    purchaserId: LedgerPartyId | null;
    purchaserOverrideId: LedgerPartyId | null;
    canonOrderId: string | null;
    orderDate: string | null;
    orderTotalMinor: bigint | null;
    booking: ReturnType<typeof orderBookingInput>;
    candidate: NonNullable<
      (typeof sourceOrderObservation.$inferSelect)["extraction"]["candidate"]
    >;
    reimport?: {
      priorPurchaseId: PurchaseId;
      reattachExpenseIds: readonly ExpenseId[];
    };
    actor: ActorContext;
  },
): Promise<ReconcilePurchaseOrderResult> {
  const {
    observation,
    effectiveVendorId,
    vendorRow,
    eventKey,
    scopeDecisions,
    vendorAccountId,
    purchaserId,
    purchaserOverrideId,
    canonOrderId,
    orderDate,
    orderTotalMinor,
    booking,
    candidate,
    reimport,
    actor,
  } = input;

  const incomplete = isIncompleteOrderBooking(booking);
  const displayLabel =
    candidate.lines.length === 1
      ? candidate.lines[0]!.title.slice(0, 200)
      : vendorRow.name;
  const notes = booking.dateFromReceipt ? RECEIPT_DATE_NOTE : null;
  const provenance = buildOrderProvenance(eventKey, observation.id);

  const createdPurchase = await repositoryTransaction(tx, async (innerTx) =>
    insertPayloadWithIdentity(innerTx, purchase, "purchase", {
      shortcode: generateShortcode("purchase"),
      vendorId: effectiveVendorId,
      vendorAccountId,
      purchaserOverrideId,
      orderId: canonOrderId,
      displayLabel,
      date: orderDate,
      statedTotal: incomplete ? null : orderTotalMinor,
      sourceCurrency: incomplete ? null : booking.sourceCurrency,
      sourceStatedTotalMinor: incomplete
        ? null
        : booking.sourceStatedTotalMinor,
      fxStatus: !incomplete && booking.sourceCurrency ? "estimated" : null,
      defaultTrade: scopeDecisions.headerDefaultTrade ?? "other",
      defaultProjectId: scopeDecisions.headerDefaultProjectId,
      spendingCategoryId: scopeDecisions.headerSpendingCategoryId,
      notes,
      runId: observation.runId ?? null,
    }),
  );

  await withKernelApply(provenance, () =>
    logAuditEntry(tx, actor, {
      entityKind: "purchase",
      entityId: createdPurchase.id,
      action: "create",
      changes: computeChanges(
        {},
        {
          vendorId: createdPurchase.vendorId,
          vendorAccountId: createdPurchase.vendorAccountId,
          orderId: createdPurchase.orderId,
          date: createdPurchase.date,
          statedTotal: createdPurchase.statedTotal?.toString() ?? null,
          purchaserOverrideId: createdPurchase.purchaserOverrideId,
          notes: createdPurchase.notes,
        },
        notes
          ? [
              "vendorId",
              "vendorAccountId",
              "orderId",
              "date",
              "statedTotal",
              "purchaserOverrideId",
              "notes",
            ]
          : [
              "vendorId",
              "vendorAccountId",
              "orderId",
              "date",
              "statedTotal",
              "purchaserOverrideId",
            ],
      ),
    }),
  );

  const receiptProducts = await receiptProductDefaults(
    tx,
    booking,
    scopeDecisions.lineChoices,
  );
  // Check for existing unlinked (orphan) itemized spending matching any principal line's
  // resolved Product, date, and exact positive cost before creating duplicate Expenses.
  if (!reimport && !incomplete && !booking.policy.unpriced && orderDate) {
    if (
      await hasUnlinkedOrderSpending(
        tx,
        booking,
        scopeDecisions,
        orderDate,
        receiptProducts,
      )
    ) {
      if (candidate.orderAliases?.length) {
        await retainOrderAliases(
          tx,
          createdPurchase.id,
          candidate.orderAliases,
        );
      }
      await linkObservationToPurchase(
        tx,
        observation,
        createdPurchase.id,
        effectiveVendorId,
      );
      return unlinkedSpendingConflict(createdPurchase, observation);
    }
  }

  const createdExpenseIds: ExpenseId[] = [];
  if (reimport && reimport.reattachExpenseIds.length > 0) {
    await repositoryQueries(tx)
      .update(expense)
      .set({ purchaseId: createdPurchase.id })
      .where(
        and(
          inArray(expense.id, [...reimport.reattachExpenseIds]),
          notDeleted(expense),
        ),
      );
  } else if (!incomplete) {
    if (booking.policy.unpricedItemization && orderTotalMinor !== null) {
      const allocId = await insertUnpricedAllocationExpense(tx, {
        purchaseId: createdPurchase.id,
        name: candidate.merchant ?? vendorRow.name,
        cost: orderTotalMinor,
        date: orderDate,
        defaultTrade: createdPurchase.defaultTrade,
        eventKey,
        observationId: observation.id,
        actor,
      });
      createdExpenseIds.push(allocId);
    }
    const createdEntries = await insertOrderLineRecords(tx, {
      receiptProducts,
      purchaseId: createdPurchase.id,
      date: orderDate,
      defaultTrade: createdPurchase.defaultTrade,
      booking,
      eventKey,
      observationId: observation.id,
      lineChoices: scopeDecisions.lineChoices,
      actor,
    });
    createdExpenseIds.push(...createdEntries.map((e) => e.expenseId));
  }

  if (candidate.orderAliases?.length) {
    await retainOrderAliases(tx, createdPurchase.id, candidate.orderAliases);
  }
  if (reimport) {
    const actorKind =
      actor.channel === "system"
        ? ("system" as const)
        : actor.agentId
          ? ("agent" as const)
          : ("member" as const);
    await repositoryQueries(tx)
      .insert(decision)
      .values({
        channel: "assignment",
        kind: "set",
        subject: `purchaseEvent:${eventKey}`,
        slot: `reimport-purchase:${reimport.priorPurchaseId}`,
        field: "reimport-purchase",
        value: {
          purchaseId: createdPurchase.id,
          observationId: observation.id,
          priorPurchaseId: reimport.priorPurchaseId,
        },
        other: null,
        actorKind,
        actorId: actor.agentId ?? actor.userId,
      });
  } else {
    await linkObservationToPurchase(
      tx,
      observation,
      createdPurchase.id,
      effectiveVendorId,
    );
  }
  if (canonOrderId) {
    await writeExactOrderEmailLinks(tx, createdPurchase.id);
  }

  const paymentAttach = !incomplete
    ? await tryAttachUnallocatedTransactionsForOrder(tx, {
        observation,
        effectiveVendorId,
        vendorRow,
        candidateMerchant: candidate.merchant ?? vendorRow.name,
        eventKey,
        purchaseId: createdPurchase.id,
        orderDate,
        orderTotalMinor,
        purchaserId,
        payments: candidate.payments,
        actor,
      })
    : { matchedTransactionIds: [], paymentOutcomes: [] };

  return {
    kind: "created_from_order",
    purchaseId: createdPurchase.id,
    purchaseShortcode: createdPurchase.shortcode,
    createdExpenseIds,
    matchedTransactionIds: paymentAttach.matchedTransactionIds,
    paymentOutcomes: paymentAttach.paymentOutcomes,
  };
}

function validateOrderBooking(
  observationId: string,
  booking: ReturnType<typeof orderBookingInput>,
): ReconcilePurchaseOrderResult | null {
  if (booking.cancelled) return null;
  if (
    booking.policy.semanticPlan.writeBlockReason === "sum_mismatch" &&
    booking.policy.valuation === "USD" &&
    booking.lines.some((l) => l.amountMinor !== null)
  ) {
    const pricedSum = booking.lines.every((l) => l.amountMinor !== null)
      ? sumMinor(booking.lines.map((l) => l.amountMinor!))
      : null;
    return {
      kind: "conservation_mismatch",
      reason: "extracted_lines_sum_mismatch",
      observationId,
      expectedMinor: booking.totalMinor,
      actualMinor: pricedSum,
    };
  }
  if (
    booking.policy.valuation === "USD" &&
    booking.lines.length > 0 &&
    booking.lines.every((l) => l.amountMinor !== null) &&
    booking.totalMinor !== null
  ) {
    const linesSum = sumMinor(booking.lines.map((l) => l.amountMinor!));
    if (linesSum !== booking.totalMinor) {
      return {
        kind: "conservation_mismatch",
        reason: "lines_sum_differs_from_order_total",
        observationId,
        expectedMinor: booking.totalMinor,
        actualMinor: linesSum,
      };
    }
  }
  return null;
}

async function resolveLinkedPurchaseForObservation(
  tx: Database,
  input: {
    observation: typeof sourceOrderObservation.$inferSelect;
    priorScopeObservations: readonly (typeof sourceOrderObservation.$inferSelect)[];
    aliasPurchaseIdRaw: string | null;
    scopeDecisions: OrderScopeDecisions;
  },
): Promise<
  | { kind: "member_deleted" }
  | { kind: "reimport"; priorPurchaseId: PurchaseId }
  | { kind: "resolved"; linkedPurchaseId: PurchaseId | null }
> {
  const {
    observation,
    priorScopeObservations,
    aliasPurchaseIdRaw,
    scopeDecisions,
  } = input;
  const q = repositoryQueries(tx);
  const hasExplicitTarget = scopeDecisions.explicitPurchaseId !== null;
  let linkedPurchaseId: PurchaseId | null = scopeDecisions.explicitPurchaseId;

  const reimportIds = scopeDecisions.reimportPurchases
    .filter((r) => r.observationId === observation.id)
    .map((r) => r.purchaseId);

  if (!linkedPurchaseId && !scopeDecisions.explicitPurchaseNone) {
    const candidateLinkIds = [
      ...reimportIds,
      observation.purchaseId,
      ...priorScopeObservations.map((o) => o.purchaseId),
      aliasPurchaseIdRaw,
    ].filter((id): id is string => id !== null && id !== undefined);
    for (const rawId of candidateLinkIds) {
      const canonical = parseEntityId(
        "purchase",
        await resolveCanonicalEntityId(tx, rawId),
      );
      const [live] = await q
        .select({ id: purchase.id })
        .from(purchase)
        .where(and(eq(purchase.id, canonical), notDeleted(purchase)))
        .limit(1);
      if (live) {
        linkedPurchaseId = live.id;
        break;
      }
    }
  }

  // Member-deleted Purchase protection: if a prior observation (or prior
  // reimport replacement) in this order scope points to a soft-deleted
  // Purchase that was NOT merged into a live Purchase, never silently
  // re-create a new Purchase unless an explicit `reimport` Decision authorizes
  // replacing that exact deleted Purchase.
  if (!linkedPurchaseId && !hasExplicitTarget) {
    const deletedCandidateIds = [
      ...new Set(
        [
          ...reimportIds,
          observation.purchaseId,
          ...priorScopeObservations.map((o) => o.purchaseId),
        ].filter((id): id is PurchaseId => id !== null),
      ),
    ];
    if (deletedCandidateIds.length > 0) {
      const deletedRows = await q
        .select({
          id: purchase.id,
          deletedAt: purchase.deletedAt,
          mergedIntoId: entityIdentity.mergedIntoId,
        })
        .from(purchase)
        .leftJoin(entityIdentity, eq(entityIdentity.id, purchase.id))
        .where(inArray(purchase.id, deletedCandidateIds));
      const deletedById = new Map(deletedRows.map((row) => [row.id, row]));
      const latestDeleted = deletedCandidateIds
        .map((id) => deletedById.get(id))
        .find(
          (row) => row && row.deletedAt !== null && row.mergedIntoId === null,
        );
      if (latestDeleted) {
        if (
          scopeDecisions.reimport &&
          scopeDecisions.reimport.priorPurchaseId === latestDeleted.id &&
          scopeDecisions.reimport.observationId === observation.id
        ) {
          return { kind: "reimport", priorPurchaseId: latestDeleted.id };
        }
        return { kind: "member_deleted" };
      }
    }
  }

  return { kind: "resolved", linkedPurchaseId };
}

async function loadObservationReconcileContext(
  tx: Database,
  observation: typeof sourceOrderObservation.$inferSelect,
) {
  const q = repositoryQueries(tx);
  const effectiveVendorId = parseEntityId(
    "vendor",
    await resolveCanonicalEntityId(tx, observation.vendorId),
  );
  const effectiveObs = { ...observation, orderVendorId: effectiveVendorId };
  const eventKey = orderEventKey(effectiveObs);

  const [vendorRow, linkedEmail, sourceClaim] = await Promise.all([
    q
      .select()
      .from(vendor)
      .where(and(eq(vendor.id, effectiveVendorId), notDeleted(vendor)))
      .limit(1)
      .then((rows) => rows[0] ?? null),
    observation.emailId
      ? q
          .select({ id: email.id, receivedAt: email.receivedAt })
          .from(email)
          .where(and(eq(email.id, observation.emailId), notDeleted(email)))
          .limit(1)
          .then((rows) => rows[0] ?? null)
      : Promise.resolve(null),
    observation.sourceClaimId
      ? q
          .select()
          .from(importSourceClaim)
          .where(eq(importSourceClaim.id, observation.sourceClaimId))
          .limit(1)
          .then((rows) => rows[0] ?? null)
      : Promise.resolve(null),
  ]);

  if (!vendorRow) return { kind: "noop" as const, reason: "missing_vendor" };
  const candidate = observation.extraction.candidate;
  if (!candidate) {
    return { kind: "noop" as const, reason: "unreadable_extraction" };
  }

  // Ensure observation factKeys are populated immediately so scope & alias queries find it.
  await syncObservationFactKeys(tx, observation, {
    effectiveVendorId,
    purchaseId: observation.purchaseId,
  });

  // A known sibling retailer (Amazon for Whole Foods Market) shares this
  // order number: its same-member observations of the printed order id are
  // prior sources of this order too.
  const siblingVendorIds = await loadSiblingVendorIds(tx, vendorRow);
  const printedToken = normalizeOrderKey(candidate.orderId ?? "");
  const siblingKeys =
    printedToken && siblingVendorIds.length
      ? siblingVendorIds.flatMap((siblingId) => [
          `order:vendor:${siblingId}:${printedToken}`,
          `order-identity:${siblingId}:${printedToken}`,
        ])
      : [];

  // Discover prior observations sharing this order scope or any alternate identity token.
  const identityKeysToSearch = [
    eventKey,
    ...(effectiveVendorId !== observation.vendorId
      ? [orderEventKey(observation)]
      : []),
    ...orderIdentityTokens(candidate).flatMap((token) => [
      `order:vendor:${effectiveVendorId}:${token}`,
      `order-identity:${effectiveVendorId}:${token}`,
    ]),
    ...siblingKeys,
  ];
  const [namedPriorRows, aliasPurchaseIdRaw] = await Promise.all([
    orderObservationsNaming(tx, identityKeysToSearch),
    purchaseForOrderAliases(tx, candidate.orderAliases).catch(() => null),
  ]);
  const siblingKeySet = new Set(siblingKeys);
  const priorScopeObservations = [
    ...new Map(
      namedPriorRows
        // A held Browser Companion clip is no source of this order until its
        // member releases it.
        .filter((r) => !isBrowserReviewHeld(r.observation.extraction))
        // A sibling's observation counts only for the same member.
        .filter(
          (r) =>
            !siblingKeySet.has(r.key) ||
            arePurchasersCompatible(
              r.observation.ledgerPartyId,
              observation.ledgerPartyId,
            ),
        )
        .map((r) => [r.observation.id, r.observation]),
    ).values(),
  ];
  const extraScopeKeys = priorScopeObservations.map((o) =>
    orderEventKey({ ...o, orderVendorId: effectiveVendorId }),
  );
  const scopeDecisions = await loadOrderScopeDecisions(tx, {
    observation,
    effectiveObs,
    extraScopeKeys,
  });

  // A retained claim may have gained an account after booking. Replaying
  // its linked observation must not change the Purchase ownership or
  // invalidate a prepared target. Explicit decisions still take precedence.
  const bookingClaim =
    !observation.purchaseId &&
    sourceClaim?.ledgerPartyId === observation.ledgerPartyId
      ? sourceClaim
      : null;
  const resolvedVaId =
    scopeDecisions.headerVendorAccountId ?? bookingClaim?.vendorAccountId;
  const vaRow = resolvedVaId
    ? await q
        .select()
        .from(vendorAccount)
        .where(
          and(
            eq(vendorAccount.id, resolvedVaId),
            eq(vendorAccount.vendorId, effectiveVendorId),
            bookingClaim && !scopeDecisions.headerVendorAccountId
              ? eq(vendorAccount.ledgerPartyId, bookingClaim.ledgerPartyId)
              : undefined,
            notDeleted(vendorAccount),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null)
    : null;

  return {
    kind: "ready" as const,
    effectiveVendorId,
    effectiveObs,
    eventKey,
    vendorRow,
    linkedEmail,
    candidate,
    priorScopeObservations,
    aliasPurchaseIdRaw,
    scopeDecisions,
    vaRow,
    siblingVendorIds,
  };
}

async function executeDeletedPurchaseReimport(
  tx: Database,
  input: {
    observation: typeof sourceOrderObservation.$inferSelect;
    effectiveVendorId: VendorId;
    vendorRow: typeof vendor.$inferSelect;
    eventKey: string;
    scopeDecisions: OrderScopeDecisions;
    vendorAccountId: EntityId<"vendorAccount"> | null;
    purchaserId: LedgerPartyId | null;
    purchaserOverrideId: LedgerPartyId | null;
    canonOrderId: string | null;
    initialBooking: ReturnType<typeof orderBookingInput>;
    candidate: NonNullable<
      (typeof sourceOrderObservation.$inferSelect)["extraction"]["candidate"]
    >;
    priorPurchaseId: PurchaseId;
    actor: ActorContext;
  },
): Promise<ReconcilePurchaseOrderResult> {
  const {
    observation,
    effectiveVendorId,
    vendorRow,
    eventKey,
    scopeDecisions,
    vendorAccountId,
    purchaserId,
    purchaserOverrideId,
    canonOrderId,
    initialBooking,
    candidate,
    priorPurchaseId,
    actor,
  } = input;
  const q = repositoryQueries(tx);
  let reattachExpenseIds: ExpenseId[] = [];
  if (
    initialBooking.policy.writesLines &&
    !initialBooking.refund &&
    scopeDecisions.lineRecordChoices.size > 0
  ) {
    const recordedIds = [
      ...new Set(
        [...scopeDecisions.lineRecordChoices.values()]
          .filter(
            (row): row is typeof row & { value: string } =>
              row.kind === "set" && typeof row.value === "string",
          )
          .map((row) => parseEntityId("expense", row.value)),
      ),
    ];
    const liveRecorded = recordedIds.length
      ? await q
          .select()
          .from(expense)
          .where(and(inArray(expense.id, recordedIds), notDeleted(expense)))
      : [];
    const liveById = new Map(liveRecorded.map((row) => [row.id, row]));
    const matched = initialBooking.lines.map((line) => {
      const stableLine = line.binding?.stableLineId ?? String(line.lineIndex);
      const choice = scopeDecisions.lineRecordChoices.get(stableLine);
      if (choice?.kind !== "set" || typeof choice.value !== "string") {
        return undefined;
      }
      return liveById.get(parseEntityId("expense", choice.value));
    });
    const reclaimed = reclaimableLineRecords(
      matched,
      initialBooking.lines.length,
      liveRecorded.length,
    );
    if (!reclaimed) {
      const msg =
        "how this reimport corresponds to moved or altered prior item spending";
      return {
        kind: "conflict",
        reason: msg,
        observationId: observation.id,
        gaps: [
          makeGap(
            "decision",
            msg,
            "purchaseEvent.order.reimport-spending-conflict",
          ),
        ],
      };
    }
    reattachExpenseIds = reclaimed.map((item) => item.id);
  }
  return createNewPurchaseFromOrder(tx, {
    observation,
    effectiveVendorId,
    vendorRow,
    eventKey,
    scopeDecisions,
    vendorAccountId,
    purchaserId,
    purchaserOverrideId,
    canonOrderId,
    orderDate: initialBooking.date,
    orderTotalMinor: initialBooking.totalMinor,
    booking: initialBooking,
    candidate,
    reimport: { priorPurchaseId, reattachExpenseIds },
    actor,
  });
}

function collectPriorAcceptedObservations(
  existingId: PurchaseId,
  observation: typeof sourceOrderObservation.$inferSelect,
  graphObservations: readonly (typeof sourceOrderObservation.$inferSelect)[],
  priorScopeObservations: readonly (typeof sourceOrderObservation.$inferSelect)[],
  reimportPurchases: OrderScopeDecisions["reimportPurchases"],
): Array<typeof sourceOrderObservation.$inferSelect> {
  const isReimportFor = (obsId: string) =>
    reimportPurchases.some(
      (r) => r.purchaseId === existingId && r.observationId === obsId,
    );
  return [
    ...new Map(
      [
        ...graphObservations,
        ...priorScopeObservations.filter(
          (o) => o.purchaseId === existingId || isReimportFor(o.id),
        ),
        ...(isReimportFor(observation.id) ? [observation] : []),
      ].map((o) => [o.id, o]),
    ).values(),
  ];
}

/** Closes the pair cards an earlier reconcile opened for a now-broken tie. */
async function dismissTiedPurchaseQuestions(
  tx: Database,
  candidates: readonly OrderPurchaseMatchCandidate[],
): Promise<void> {
  const ids = candidates.map((candidate) => candidate.id).sort();
  await Promise.all(
    ids.flatMap((left, index) =>
      ids
        .slice(index + 1)
        .map((right) =>
          dismissNeedsYouByDedupeKey(tx, `duplicate:purchase:${left}|${right}`),
        ),
    ),
  );
}

function orderMatchPurchaseId(
  match: ResolvedOrderMatchDecision,
): string | null {
  switch (match.kind) {
    case "existing_order":
    case "enrich_bank_purchase":
      return match.purchase.id;
    case "merge_bank_into_itemized":
      return match.survivor.id;
    default:
      return null;
  }
}

/**
 * A bank charge may only book an observation onto its own order Purchase or
 * a new one, where that charge can settle it. Merging, enriching or
 * cancelling other Purchases waits for the observation's own reconcile.
 */
function outsideBankTriggerScope(
  bankTrigger: { bankTransactionId: string } | undefined,
  cancelled: boolean,
  match: OrderMatchDecision,
): boolean {
  if (!bankTrigger) return false;
  return (
    cancelled ||
    (match.kind !== "existing_order" && match.kind !== "create_new")
  );
}

export function matchOrderObservation(
  input: OrderMatchInput,
  candidates: readonly OrderPurchaseMatchCandidate[],
  windowDays: number,
  ownership: {
    purchaserId: LedgerPartyId | null;
    purchaserOverrideId: LedgerPartyId | null;
    vendorAccountId: EntityId<"vendorAccount"> | null;
  },
  hasExplicitReceiptTarget: boolean,
) {
  if (hasExplicitReceiptTarget) {
    // An explicitly attached receipt can describe this Purchase and its
    // payments. It supplies neither new ownership nor a second Purchase.
    // A sibling-vendor explicit target still requires exact order identity,
    // reuse-window, explicit matching member ownership, and no exact
    // same-vendor match for this order.
    const normKey = input.canonicalOrderId
      ? normalizeOrderKey(input.canonicalOrderId)
      : null;
    const sameVendorExactExists =
      normKey !== null &&
      candidates.some(
        (row) =>
          row.vendorId === input.vendorId &&
          !input.distinctPurchaseIds.has(row.id) &&
          row.orderId !== null &&
          normalizeOrderKey(row.orderId) === normKey &&
          (!row.date ||
            !input.date ||
            Math.abs(plainDateDaysBetween(row.date, input.date)) <=
              ORDER_ID_REUSE_DAYS) &&
          arePurchasersCompatible(input.purchaserId, row.purchaserId),
      );
    const target = candidates.find(
      (row) =>
        row.id === input.linkedPurchaseId &&
        (row.vendorId === input.vendorId ||
          (!sameVendorExactExists &&
            (input.siblingVendorIds ?? []).includes(row.vendorId) &&
            normKey !== null &&
            row.orderId !== null &&
            normalizeOrderKey(row.orderId) === normKey &&
            (!row.date ||
              !input.date ||
              Math.abs(plainDateDaysBetween(row.date, input.date)) <=
                ORDER_ID_REUSE_DAYS) &&
            input.purchaserId !== null &&
            row.purchaserId !== null &&
            input.purchaserId === row.purchaserId)) &&
        !input.distinctPurchaseIds.has(row.id),
    );
    if (!target) return null;
    const match = { kind: "existing_order", purchase: target } as const;
    return {
      match,
      rawMatch: match,
      purchaserId: target.purchaserId
        ? parseEntityId("ledgerParty", target.purchaserId)
        : null,
      purchaserOverrideId: null,
      vendorAccountId: null,
    };
  }
  const rawMatch = matchOrderToExistingPurchases(input, candidates, windowDays);
  // Ties never hold the order for review: the best Purchase wins now and
  // later evidence can move the link.
  const match = resolveOrderMatchTie(input, rawMatch, candidates, windowDays);
  return { match, rawMatch, ...ownership };
}

function receiptTarget(
  input: OrderMatchInput,
  candidates: readonly OrderPurchaseMatchCandidate[],
  windowDays: number,
  ownership: Parameters<typeof matchOrderObservation>[3],
  explicit: boolean,
  payments: readonly { tender?: string | null; amount: number }[],
) {
  const matched = matchOrderObservation(
    input,
    candidates,
    windowDays,
    ownership,
    explicit,
  );
  if (!matched)
    return {
      reason: "The selected receipt Purchase is unavailable or distinct.",
    };
  if (hasBookedCardLeg(input, matched.match, candidates, payments, windowDays))
    return {
      reason:
        "A statement Purchase may already cover this payment. Confirm the receipt target before booking.",
    };
  return matched;
}

/**
 * Whether a bank Purchase's allocations agree with a split receipt's tenders:
 * its stored-value allocations fit within the receipt's gift card tender, and
 * each card allocation is exactly one of the receipt's card charges. An
 * all-gift-card receipt agrees only with stored-value allocations, so it never
 * folds into a card-paid lump.
 */
export function allocationsAgreeWithTenders(
  allocations: OrderPurchaseMatchCandidate["allocationAccounts"],
  payments: readonly { tender?: string | null; amount: number }[],
): boolean {
  const positive = allocations.filter((a) => a.amountMinor > 0n);
  if (!positive.length) return false;
  const storedMinor = sumMinor(
    payments
      .filter((p) => p.tender === "stored_value" && p.amount > 0)
      .map((p) => moneyToMinor(p.amount)),
  );
  const cardCharges = payments
    .filter((p) => p.tender !== "stored_value" && p.amount > 0)
    .map((p) => moneyToMinor(p.amount));
  const storedAllocated = sumMinor(
    positive.filter((a) => a.storedValue).map((a) => a.amountMinor),
  );
  if (storedAllocated > storedMinor) return false;
  for (const allocation of positive.filter((a) => !a.storedValue)) {
    const index = cardCharges.indexOf(allocation.amountMinor);
    if (index < 0) return false;
    cardCharges.splice(index, 1);
  }
  return true;
}

// A date and amount alone cannot authorize folding a statement Purchase into
// a split receipt: the statement's paying accounts must agree with the
// receipt's tenders. Card-only receipts (including multi-charge mail and Shop
// orders) are never held here.
function hasBookedCardLeg(
  input: OrderMatchInput,
  match: ResolvedOrderMatchDecision,
  candidates: readonly OrderPurchaseMatchCandidate[],
  payments: readonly { tender?: string | null; amount: number }[],
  windowDays: number,
) {
  if (!payments.some((p) => p.tender === "stored_value" && p.amount > 0))
    return false;
  if (match.kind === "enrich_bank_purchase")
    return !allocationsAgreeWithTenders(
      match.purchase.allocationAccounts,
      payments,
    );
  if (match.kind === "merge_bank_into_itemized")
    return !allocationsAgreeWithTenders(
      match.bankDuplicate.allocationAccounts,
      payments,
    );
  if (match.kind !== "create_new") return false;
  // A statement lump already holding one card leg of this split must not be
  // booked again by a new Purchase.
  const residual = payments.filter(
    (p) => p.tender !== "stored_value" && p.amount > 0,
  );
  return candidates.some(
    (c) =>
      c.vendorId === input.vendorId &&
      !input.distinctPurchaseIds.has(c.id) &&
      !c.allocationAccounts.some((a) => a.storedValue) &&
      residual.some((p) =>
        candidateMatchesBankLump(
          { ...input, totalMinor: moneyToMinor(p.amount) },
          c,
          windowDays,
        ),
      ),
  );
}

/**
 * The observation a reconcile may act on. A held Browser Companion clip waits
 * for a member's release: nothing (Purchase, Expense, allocation, enrichment
 * or even its fact keys) runs for it, whatever triggered this reconcile.
 */
async function loadReconcilableObservation(
  tx: Database,
  observationId: string,
): Promise<
  | { kind: "ok"; observation: typeof sourceOrderObservation.$inferSelect }
  | { kind: "noop"; reason: string }
> {
  const [observation] = await repositoryQueries(tx)
    .select()
    .from(sourceOrderObservation)
    .where(eq(sourceOrderObservation.id, observationId))
    .limit(1);
  if (!observation) return { kind: "noop", reason: "missing_observation" };
  if (isBrowserReviewHeld(observation.extraction))
    return { kind: "noop", reason: BROWSER_REVIEW_HOLD };
  return { kind: "ok", observation };
}

async function reconcileShipmentInvoice(
  tx: Database,
  observation: typeof sourceOrderObservation.$inferSelect,
  target: typeof purchase.$inferSelect | null,
  proof: NonNullable<ReturnType<typeof shipmentCharge>>,
  actor: ActorContext,
  windowDays: number,
): Promise<ReconcilePurchaseOrderResult> {
  if (
    !target ||
    !observation.ledgerPartyId ||
    target.vendorId !== observation.vendorId ||
    target.lifecycleDisposition === "cancelled" ||
    normalizeOrderKey(target.orderId ?? "") !== proof.orderRef ||
    (observation.purchaseId && observation.purchaseId !== target.id)
  ) {
    return { kind: "noop", reason: "awaiting_shipment_invoice_order" };
  }
  const scope = await orderObservationsNaming(tx, [
    `order:vendor:${target.vendorId}:${proof.orderRef}`,
    `order-identity:${target.vendorId}:${proof.orderRef}`,
  ]);
  if (scope.some((row) => isBrowserReviewHeld(row.observation.extraction))) {
    return { kind: "noop", reason: BROWSER_REVIEW_HOLD };
  }
  await linkObservationToPurchase(tx, observation, target.id);
  const postings = await loadPostingWindowTransactions(tx, {
    date: proof.payment.chargedAt.toISOString().slice(0, 10),
    kinds: ["purchase"],
    paymentReads: [proof.payment],
  });
  for (const posting of postings) {
    if (
      posting.status !== "posted" ||
      statementOrderReference(posting.rawDescription) !== proof.orderRef
    )
      continue;
    const result = await reconcileBankTransactionTarget(
      tx,
      posting.id,
      actor,
      windowDays,
    );
    if (result.kind === "allocated_existing") return result;
  }
  return {
    kind: "noop",
    reason: "shipment_invoice_linked",
    purchaseId: target.id,
    purchaseShortcode: target.shortcode,
  };
}

async function reconcileOrderObservationTarget(
  tx: Database,
  observationId: string,
  actor: ActorContext,
  windowDays: number,
  /** Set when a bank charge, not the observation, started this reconcile. */
  bankTrigger?: { bankTransactionId: string },
): Promise<ReconcilePurchaseOrderResult> {
  const loaded = await loadReconcilableObservation(tx, observationId);
  if (loaded.kind === "noop") return loaded;
  const { observation } = loaded;

  const ctx = await loadObservationReconcileContext(tx, observation);
  if (ctx.kind === "noop") return ctx;
  const invoice =
    observation.extraction.status === "ready"
      ? shipmentCharge(ctx.candidate)
      : null;
  if (invoice) {
    if (ctx.scopeDecisions.explicitPurchaseNone)
      return { kind: "noop", reason: "shipment_invoice_explicit_target" };
    const owner = await findVendorOrderOwner(tx, {
      vendorId: ctx.effectiveVendorId,
      orderId: invoice.orderRef,
    });
    const linked = await resolveLinkedPurchaseForObservation(tx, {
      observation,
      priorScopeObservations: ctx.priorScopeObservations,
      aliasPurchaseIdRaw: ctx.aliasPurchaseIdRaw,
      scopeDecisions: ctx.scopeDecisions,
    });
    const targetPurchase = owner.kind === "one" ? owner.purchase : null;
    const requested =
      ctx.scopeDecisions.explicitPurchaseId ??
      (linked.kind === "resolved" ? linked.linkedPurchaseId : null);
    if (
      linked.kind === "member_deleted" ||
      linked.kind === "reimport" ||
      (requested && requested !== targetPurchase?.id)
    ) {
      return { kind: "noop", reason: "shipment_invoice_explicit_target" };
    }
    return reconcileShipmentInvoice(
      tx,
      observation,
      targetPurchase,
      invoice,
      actor,
      windowDays,
    );
  }
  return reconcileRegularOrderObservationTarget(
    tx,
    observation,
    ctx,
    actor,
    windowDays,
    bankTrigger,
  );
}

async function reconcileRegularOrderObservationTarget(
  tx: Database,
  observation: typeof sourceOrderObservation.$inferSelect,
  ctx: Extract<
    Awaited<ReturnType<typeof loadObservationReconcileContext>>,
    { kind: "ready" }
  >,
  actor: ActorContext,
  windowDays: number,
  bankTrigger?: { bankTransactionId: string },
): Promise<ReconcilePurchaseOrderResult> {
  const q = repositoryQueries(tx);
  const {
    effectiveVendorId,
    effectiveObs,
    eventKey,
    vendorRow,
    linkedEmail,
    candidate,
    priorScopeObservations,
    aliasPurchaseIdRaw,
    scopeDecisions,
    vaRow,
    siblingVendorIds,
  } = ctx;

  const hasExplicitTarget = scopeDecisions.explicitPurchaseId !== null;
  const linkedResult = await resolveLinkedPurchaseForObservation(tx, {
    observation,
    priorScopeObservations,
    aliasPurchaseIdRaw,
    scopeDecisions,
  });
  if (linkedResult.kind === "member_deleted") {
    return { kind: "noop", reason: "member_deleted_purchase" };
  }
  const reimportPriorPurchaseId =
    linkedResult.kind === "reimport" ? linkedResult.priorPurchaseId : null;
  const linkedPurchaseId =
    linkedResult.kind === "resolved" ? linkedResult.linkedPurchaseId : null;

  // Initial booking pass (using linkedPurchase date if already known) to determine orderDate for graph loading.
  const preLinkedPurchase = linkedPurchaseId
    ? await q
        .select()
        .from(purchase)
        .where(and(eq(purchase.id, linkedPurchaseId), notDeleted(purchase)))
        .limit(1)
        .then((rows) => rows[0] ?? null)
    : null;

  const initialBooking = orderBookingInput(effectiveObs, {
    purchaseDate: preLinkedPurchase?.date ?? null,
    receivedAt: linkedEmail?.receivedAt ?? null,
  });
  const bookingBlock = validateOrderBooking(observation.id, initialBooking);
  if (bookingBlock) return bookingBlock;

  const canonOrderId = canonicalOrderId(candidate.orderId);
  const sourceOwnership = {
    vendorAccountId: vaRow?.id ?? null,
    purchaserId:
      scopeDecisions.headerPurchaserId ??
      vaRow?.ledgerPartyId ??
      observation.ledgerPartyId ??
      null,
    purchaserOverrideId: scopeDecisions.headerPurchaserId,
  };

  if (reimportPriorPurchaseId !== null) {
    if (bankTrigger)
      return { kind: "noop", reason: "outside_bank_trigger_scope" };
    return executeDeletedPurchaseReimport(tx, {
      observation,
      effectiveVendorId,
      vendorRow,
      eventKey,
      scopeDecisions,
      ...sourceOwnership,
      canonOrderId,
      initialBooking,
      candidate,
      priorPurchaseId: reimportPriorPurchaseId,
      actor,
    });
  }

  const graph = await loadOrderCandidateGraph(tx, {
    observation,
    effectiveVendorId,
    eventKey,
    linkedPurchaseId,
    canonOrderId,
    orderDate: initialBooking.date,
    windowDays,
    siblingVendorIds,
  });

  const matchInput: OrderMatchInput = {
    vendorId: effectiveVendorId,
    siblingVendorIds,
    canonicalOrderId: canonOrderId,
    date: initialBooking.date,
    totalMinor: initialBooking.totalMinor,
    purchaserId: sourceOwnership.purchaserId,
    linkedPurchaseId,
    distinctPurchaseIds: graph.distinctPurchaseIds,
  };
  const target = receiptTarget(
    matchInput,
    graph.matchCandidates,
    windowDays,
    sourceOwnership,
    scopeDecisions.hasExplicitReceiptTarget,
    candidate.payments,
  );
  if ("reason" in target) {
    const { reason } = target;
    return {
      kind: "conflict",
      reason,
      observationId: observation.id,
      gaps: [makeGap("decision", reason, "purchaseEvent.order.receipt-target")],
    };
  }
  const { match, rawMatch, purchaserId, purchaserOverrideId, vendorAccountId } =
    target;

  // Recompute booking once matched Purchase is known so existingPurchase.date
  // takes precedence over email receipt time fallback.
  const matchedPurchaseId = orderMatchPurchaseId(match);
  const matchedPurchaseRow = matchedPurchaseId
    ? (graph.purchaseRowById.get(matchedPurchaseId) ?? null)
    : null;

  const booking =
    matchedPurchaseRow && matchedPurchaseRow.id !== preLinkedPurchase?.id
      ? orderBookingInput(effectiveObs, {
          purchaseDate: matchedPurchaseRow.date,
          receivedAt: linkedEmail?.receivedAt ?? null,
        })
      : initialBooking;

  const postBlock = validateOrderBooking(observation.id, booking);
  if (postBlock) return postBlock;

  if (outsideBankTriggerScope(bankTrigger, booking.cancelled, match)) {
    return { kind: "noop", reason: "outside_bank_trigger_scope" };
  }
  if (rawMatch.kind === "ambiguous") {
    await dismissTiedPurchaseQuestions(tx, rawMatch.candidates);
  }

  const orderDate = booking.date;
  const orderTotalMinor = booking.totalMinor;
  const enrichment: PurchaseEnrichmentIncoming = {
    authority: "order",
    orderId: canonOrderId,
    statedTotal: orderTotalMinor,
    vendorAccountId,
    date: orderDate,
    purchaserOverrideId,
    sourceCurrency: booking.sourceCurrency,
    sourceStatedTotalMinor: booking.sourceStatedTotalMinor,
  };

  // Whole-order cancellation handling:
  if (booking.cancelled) {
    const cancelTarget = matchedPurchaseRow;
    return handleOrderCancellation(tx, {
      observation,
      effectiveVendorId,
      vendorRow,
      eventKey,
      existingRow: cancelTarget,
      existingExpenses: cancelTarget
        ? (graph.expensesByPurchase.get(cancelTarget.id) ?? [])
        : [],
      existingAllocs: cancelTarget
        ? (graph.allocsByPurchase.get(cancelTarget.id) ?? [])
        : [],
      priorObservations: [
        ...priorScopeObservations,
        ...(cancelTarget
          ? (graph.observationsByPurchase.get(cancelTarget.id) ?? [])
          : []),
      ],
      booking,
      candidate,
      actor,
    });
  }

  switch (match.kind) {
    case "merge_bank_into_itemized": {
      const survivorRow = graph.purchaseRowById.get(match.survivor.id)!;
      const bankDuplicateRow = graph.purchaseRowById.get(
        match.bankDuplicate.id,
      )!;
      return executeSouvlaDuplicateMerge(tx, {
        observation,
        effectiveVendorId,
        eventKey,
        survivorRow,
        bankDuplicateRow,
        bankDuplicateExpenses:
          graph.expensesByPurchase.get(bankDuplicateRow.id) ?? [],
        bankDuplicateAllocs:
          graph.allocsByPurchase.get(bankDuplicateRow.id) ?? [],
        survivorExpenses: graph.expensesByPurchase.get(survivorRow.id) ?? [],
        survivorAllocs: graph.allocsByPurchase.get(survivorRow.id),
        enrichment,
        actor,
      });
    }

    case "enrich_bank_purchase": {
      const bankPurchaseRow = graph.purchaseRowById.get(match.purchase.id)!;
      return executeEnrichBankPurchase(tx, {
        observation,
        effectiveVendorId,
        eventKey,
        scopeDecisions,
        bankPurchaseRow,
        bankExpenses: graph.expensesByPurchase.get(bankPurchaseRow.id) ?? [],
        bankAllocs: graph.allocsByPurchase.get(bankPurchaseRow.id) ?? [],
        booking,
        enrichment,
        orderDate,
        actor,
      });
    }

    case "existing_order": {
      const matchedRow = graph.purchaseRowById.get(match.purchase.id)!;
      const runExistingOrder = async (targetTx: Database) => {
        const { existingRow, enrichment: existingEnrichment } =
          await siblingOrderTarget(targetTx, {
            matchedRow,
            incomingVendor: vendorRow,
            incomingVendorAccountId: vendorAccountId,
            enrichment,
            actor,
            provenance: buildOrderProvenance(eventKey, observation.id),
          });
        const priorAcceptedObs = collectPriorAcceptedObservations(
          existingRow.id,
          observation,
          graph.observationsByPurchase.get(existingRow.id) ?? [],
          priorScopeObservations,
          scopeDecisions.reimportPurchases,
        );
        return handleExistingOrderPurchase(targetTx, {
          observation,
          effectiveVendorId,
          vendorRow,
          eventKey,
          scopeDecisions,
          hasExplicitTarget,
          existingRow,
          existingExpenses: graph.expensesByPurchase.get(existingRow.id) ?? [],
          existingAllocs: graph.allocsByPurchase.get(existingRow.id) ?? [],
          priorAcceptedObs,
          memberEditedExpenseIds: graph.memberEditedExpenseIds,
          isReplaceableLump: match.purchase.isReplaceableLump,
          booking,
          candidate,
          enrichment: existingEnrichment,
          orderDate,
          orderTotalMinor,
          purchaserId,
          actor,
        });
      };
      if (matchedRow.vendorId === effectiveVendorId)
        return runExistingOrder(tx);
      // Roll back any sibling vendor/account move if settlement refuses with a
      // conflict so refused writes never mutate the existing Purchase.
      class SiblingConflictRollback extends Error {
        readonly outcome: ReconcilePurchaseOrderResult;
        constructor(outcome: ReconcilePurchaseOrderResult) {
          super("sibling_conflict_rollback");
          this.outcome = outcome;
        }
      }
      try {
        return await withTransactionDatabase(tx, async (savepoint) => {
          const outcome = await runExistingOrder(savepoint);
          if (outcome.kind === "conflict")
            throw new SiblingConflictRollback(outcome);
          return outcome;
        });
      } catch (error) {
        if (error instanceof SiblingConflictRollback) return error.outcome;
        throw error;
      }
    }

    case "create_new":
      return createNewPurchaseFromOrder(tx, {
        observation,
        effectiveVendorId,
        vendorRow,
        eventKey,
        scopeDecisions,
        vendorAccountId,
        purchaserId,
        purchaserOverrideId,
        canonOrderId,
        orderDate,
        orderTotalMinor,
        booking,
        candidate,
        actor,
      });
  }
}

/**
 * Direct transactional replacement for `purchaseEvent`, `order-purchase-event`,
 * and `payment-match` reconcilers (ADR 0036).
 *
 * Serialized under `withMoneyLock`, enforces immutable accepted history
 * (never replays `ManualEntry` cutover baselines, never overwrites accepted
 * order fields with lower-authority values, never inserts a lump allocation
 * Expense onto an itemized Purchase), and converges bank feeds and order
 * receipts in any arrival order without double-counting `Expense.cost`.
 */
export async function reconcilePurchaseOrder(
  db: Database,
  target: ReconcilePurchaseOrderTarget,
  options?: ReconcilePurchaseOrderOptions,
): Promise<ReconcilePurchaseOrderResult> {
  const actor = options?.actor ?? systemActor();
  const windowDays = options?.windowDays ?? DEFAULT_MATCH_WINDOW_DAYS;
  return withMoneyLock(db, async (tx) => {
    if (target.kind === "transaction") {
      return reconcileBankTransactionTarget(
        tx,
        target.transactionId,
        actor,
        windowDays,
      );
    }
    return reconcileOrderObservationTarget(
      tx,
      target.observationId,
      actor,
      windowDays,
    );
  });
}

type RetireBankLumpOptions = {
  allowUnitemizedSurvivor?: boolean;
  /**
   * Also retire the lump when its total equals this amount: the money of a
   * duplicated charge the keeper already counts.
   */
  matchTotalMinor?: bigint;
};

/**
 * Soft-deletes a matching un-edited bank-lump `allocation` Expense on `loserId`
 * before folding `loserId` into an itemized `keeperId` so merging a bank lump
 * into an itemized Purchase preserves money conservation without double-counting.
 */
export async function retireMatchingBankLumpBeforeFold(
  tx: Database,
  keeperId: PurchaseId,
  loserId: PurchaseId,
  actor: ActorContext,
  options: RetireBankLumpOptions = {},
): Promise<void> {
  const q = repositoryQueries(tx);
  const liveExpenses = await q
    .select()
    .from(expense)
    .where(
      and(
        inArray(expense.purchaseId, [keeperId, loserId]),
        notDeleted(expense),
      ),
    );
  const keeperExpenses = liveExpenses.filter((e) => e.purchaseId === keeperId);
  const loserExpenses = liveExpenses.filter((e) => e.purchaseId === loserId);
  await retireMatchingBankLumpFromLoaded(
    tx,
    keeperExpenses,
    loserExpenses,
    actor,
    options,
  );
}

async function retireMatchingBankLumpFromLoaded(
  tx: Database,
  keeperExpenses: readonly (typeof expense.$inferSelect)[],
  loserExpenses: readonly (typeof expense.$inferSelect)[],
  actor: ActorContext,
  options: RetireBankLumpOptions = {},
): Promise<void> {
  const keeperIsItemized = keeperExpenses.some(
    (e) => e.lineBasis === "item_line",
  );
  if (
    (!keeperIsItemized && !options.allowUnitemizedSurvivor) ||
    loserExpenses.length === 0
  )
    return;

  const memberEditedIds = await loadProtectedExpenseIds(
    tx,
    loserExpenses.map((e) => e.id),
  );
  const loserIsLump = isReplaceableBankLumpPurchase(
    loserExpenses.map((e) => ({
      id: e.id,
      lineBasis: e.lineBasis,
      lineKind: e.lineKind,
      economicRole: e.economicRole,
      cost: e.cost,
      bookingTransactionCode: e.bookingTransactionCode,
      productId: e.productId,
      projectId: e.projectId,
    })),
    memberEditedIds,
  );
  if (!loserIsLump) return;

  const loserRole = loserExpenses[0]!.economicRole;
  const keeperTotal = sumMinor(
    keeperExpenses
      .filter(
        (e) => !e.future && e.economicRole === loserRole && e.cost !== null,
      )
      .map((e) => e.cost!),
  );
  const loserTotal = sumMinor(
    loserExpenses.filter((e) => e.cost !== null).map((e) => e.cost!),
  );
  if (keeperTotal !== loserTotal && loserTotal !== options.matchTotalMinor)
    return;

  const q = repositoryQueries(tx);
  const now = new Date();
  const lumpIds = loserExpenses.map((e) => e.id);
  await q
    .update(expense)
    .set({ deletedAt: now, updatedAt: now })
    .where(inArray(expense.id, lumpIds));
  await softDeleteEntityRows(tx, "expense", lumpIds, now);
  await Promise.all(
    lumpIds.map((lumpId) =>
      logAuditEntry(tx, actor, {
        entityKind: "expense",
        entityId: lumpId,
        action: "update",
        changes: {
          deletedAt: { from: null, to: now.toISOString() },
        },
      }),
    ),
  );
}

/**
 * Selects the surviving keeper for a member-confirmed Purchase pair merge
 * (preferring itemized `item_line` Purchases, then `orderId`, then `primary`)
 * and soft-deletes a matching un-edited bank-lump `allocation` Expense on the
 * loser so `mergePurchases` never double-counts spend or attaches a lump line
 * onto an itemized Purchase.
 */
export async function preparePurchasePairMerge(
  tx: Database,
  input: {
    primary: { id: PurchaseId; shortcode: string; orderId: string | null };
    secondary: { id: PurchaseId; shortcode: string; orderId: string | null };
    actor: ActorContext;
  },
): Promise<{
  keeper: { id: PurchaseId; shortcode: string; orderId: string | null };
  loser: { id: PurchaseId; shortcode: string; orderId: string | null };
}> {
  const q = repositoryQueries(tx);
  const liveExpenses = await q
    .select()
    .from(expense)
    .where(
      and(
        inArray(expense.purchaseId, [input.primary.id, input.secondary.id]),
        notDeleted(expense),
      ),
    );
  const primaryExpenses = liveExpenses.filter(
    (e) => e.purchaseId === input.primary.id,
  );
  const secondaryExpenses = liveExpenses.filter(
    (e) => e.purchaseId === input.secondary.id,
  );
  const primaryItemLines = primaryExpenses.filter(
    (e) => e.lineBasis === "item_line",
  ).length;
  const secondaryItemLines = secondaryExpenses.filter(
    (e) => e.lineBasis === "item_line",
  ).length;
  const primaryItemized = primaryItemLines > 0;
  const secondaryItemized = secondaryItemLines > 0;

  let keeper = input.primary;
  let loser = input.secondary;
  if (
    (!primaryItemized && secondaryItemized) ||
    (primaryItemized &&
      secondaryItemized &&
      secondaryItemLines > primaryItemLines)
  ) {
    keeper = input.secondary;
    loser = input.primary;
  } else if (
    primaryItemLines === secondaryItemLines &&
    !input.primary.orderId &&
    input.secondary.orderId
  ) {
    keeper = input.secondary;
    loser = input.primary;
  }

  const keeperExpenses =
    keeper.id === input.primary.id ? primaryExpenses : secondaryExpenses;
  const loserExpenses =
    loser.id === input.primary.id ? primaryExpenses : secondaryExpenses;

  await retireMatchingBankLumpFromLoaded(
    tx,
    keeperExpenses,
    loserExpenses,
    input.actor,
  );

  return { keeper, loser };
}
