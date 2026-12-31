import { randomUUID } from "node:crypto";

import { systemActor, type ActorContext } from "@cubby/schemas/context";
import { emailPurchaseLinkState } from "@cubby/schemas/email-fields";
import { costTypeSchema, type CostType } from "@cubby/schemas/expense-fields";
import {
  decisionActorKind,
  decisionChannel,
  decisionKind,
  type AuditProvenance,
} from "@cubby/schemas/field-provenance";
import { cardLastFoursOn } from "@cubby/schemas/financial-account";
import { financialAccountIdentityKind } from "@cubby/schemas/financial-account-fields";
import {
  financialTransactionSettlementViolation,
  type FinancialTransactionKind,
  ORDER_BANK_MATCH_WINDOW_DAYS,
  purchaseSettlementKinds,
} from "@cubby/schemas/financial-transaction";
import {
  financialTransactionProofTier,
  financialTransactionStatus,
} from "@cubby/schemas/financial-transaction-fields";
import {
  parseEntityId,
  parseShortcodeFor,
  type EntityId,
  type ExpenseId,
  type FinancialTransactionId,
  type LedgerPartyId,
  type PurchaseId,
  type ShipmentId,
  type SpendingCategoryId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { mailEvent } from "@cubby/schemas/mailbox-research";
import { fxStatusSchema } from "@cubby/schemas/money";
import { RECONCILIATION_TOLERANCE } from "@cubby/schemas/purchase";
import {
  type ExtractedOrderCandidate,
  importExtractionReviewReason,
  isBrowserReviewHeld,
  type PaymentTender,
} from "@cubby/schemas/purchase-import";
import { retailerIntakeKey } from "@cubby/schemas/retailer-intake";
import {
  shipmentEventKind,
  shipmentTimeBasis,
} from "@cubby/schemas/shipment-evidence";
import { statementMerchantKey } from "@cubby/schemas/statement-answers";
import { tradeSchema } from "@cubby/schemas/task-fields";
import {
  allocateProportionalMinor,
  cents,
  minorToMoney,
  moneyToMinor,
  sourceMinorToMajor,
} from "@cubby/schemas/values/money";
import {
  and,
  arrayOverlaps,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  like,
  lt,
  lte,
  ne,
  notInArray,
  or,
  sql,
  notExists,
} from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { countBy } from "es-toolkit";
import { z } from "zod";

import { emailLinkDecisionsForPurchasesSql } from "~/domains/email/server/repo/email-decision-sql";
import { readExactOrderLinkCandidates } from "~/domains/email/server/repo/email-purchase-links";
import { reconcileEmail } from "~/domains/email/server/repo/reconcile-email";
import { effectiveExpenseOutingSql } from "~/domains/expense/server/repo/expense-inheritance";
import { expenseReceiptRow } from "~/domains/expense/server/repo/helpers";
import { validateProductPolicy } from "~/domains/expense/server/repo/inheritance-validation";
import { memberHoldsProductLink } from "~/domains/expense/server/repo/product-link-hold";
import { removeExpenseChildren } from "~/domains/expense/server/repo/remove-children";
import {
  financialAccountPurchaser,
  soleCardAccess,
} from "~/domains/financial-account/server/policy/purchaser";
import { allocationSetViolation } from "~/domains/financial-transaction/server/policy/allocation-set";
import { bookingAction } from "~/domains/financial-transaction/server/policy/booking-action";
import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
import { paymentAmountKey } from "~/domains/financial-transaction/server/policy/payment-amount-key";
import {
  availableSpendingMinor,
  capacityBookingFacts,
  capacityRefundPairs,
  computeAuthoritativeOrderCapacity,
} from "~/domains/financial-transaction/server/policy/recorded-spending";
import { isRefundPairedLine } from "~/domains/financial-transaction/server/policy/refund-paired";
import {
  opposesSettlementDirection,
  purchaseSettlementDirection,
} from "~/domains/financial-transaction/server/policy/settlement-direction";
import {
  countsAsPosted,
  isOldObserved,
  POSTING_WINDOW_DAYS,
  withinPostingDateWindow,
} from "~/domains/financial-transaction/server/policy/settlement-window";
import {
  acceptFreshFinancialSources,
  lockFreshFinancialSources,
} from "~/domains/financial-transaction/server/repo/financial-source-evidence";
import {
  commitSettlementAllocations,
  restoreSettlementAllocations,
} from "~/domains/financial-transaction/server/repo/financial-transaction-allocations";
import {
  createdMoneyChanges,
  purchaseEventAuditDiff,
  updatePurchaseEventWhere,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { transactionSettlementConflicts } from "~/domains/financial-transaction/server/repo/settlement-conflicts";
import { getCachedExchangeRate } from "~/domains/fx/server/repo/exchange-rate";
import {
  collectForeignPurchaseFxSnaps,
  snapForeignPurchasesFxAfterCommit,
  snapForeignPurchasesFxInTransaction,
} from "~/domains/fx/server/repo/fx-snap";
import {
  dismissNeedsYouForRecord,
  dismissNeedsYouByDedupeKey,
  upsertNeedsYouQuestion,
  purchaseSettlementReviews,
} from "~/domains/needs-you/server/repo/needs-you";
import {
  loadSellerVendor,
  resolveProvenOrderLineProducts,
} from "~/domains/purchase-import/server/repo/order-line-proof";
import {
  planLineMatch,
  restatesRecordedLines,
} from "~/domains/purchase-money/server/policy/accepted-source";
import { hasCompleteCancellationOffsets } from "~/domains/purchase-money/server/policy/cancellation-offsets";
import {
  agreedOrderFacts,
  originalItemFacts,
  sameLineTitle,
} from "~/domains/purchase-money/server/policy/import-lines";
import { isOpenTotal } from "~/domains/purchase-money/server/policy/import-plan";
import { orderBookingInput } from "~/domains/purchase-money/server/policy/order-booking";
import {
  evaluateOrderCancellationPreChecks,
  planOrderCancellationPostChecks,
  type OrderCancellationHold,
} from "~/domains/purchase-money/server/policy/order-cancellation";
import {
  type PurchaseEnrichmentIncoming,
  planPurchaseEnrichment,
  planAdjustmentRefinement,
  isReplaceableBankLumpPurchase,
  checkLumpReplacementConservation,
} from "~/domains/purchase-money/server/policy/order-enrichment";
import {
  canonicalOrderId,
  checkPurchaseMergeSet,
  normalizeOrderKey,
  ORDER_ID_REUSE_DAYS,
  receiptPhotoTargetField,
} from "~/domains/purchase-money/server/policy/order-identity";
import {
  sumMinor,
  arePurchasersCompatible,
  allocationsAgreeWithTenders,
  foreignFxToleranceMinor,
  hasBookedCardLeg,
  isForeignCurrency,
  isWithinForeignFxTolerance,
  splitStoredValueCardResidual,
  type BankPurchaseMatchCandidate,
  matchBankTransactionToPurchases,
  matchOrderObservation,
  type OrderMatchInput,
  type OrderPurchaseMatchCandidate,
  type OrderMatchDecision,
  type ProvedChargeAnchor,
  resolveBankLumpTie,
} from "~/domains/purchase-money/server/policy/order-match";
import {
  extractVerifiedProviderIdentityKeys,
  planOrderSettlementSet,
  type OrderSettlementSetOutcome,
  type SettlementBankLumpCandidate,
  type SettlementCandidateCharge,
  type SettlementExistingAllocation,
  type SettlementPaymentLeg,
  type SourceTransactionIdentityRecord,
} from "~/domains/purchase-money/server/policy/order-settlement-set";
import {
  canRefineOrderPrincipals,
  orderAuthorityRank,
} from "~/domains/purchase-money/server/policy/order-source-descriptors";
import {
  paymentProofAnchor,
  shipmentCharge,
  shipmentInvoiceDate,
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
import {
  hasExplicitAmazonSubstoreMerchant,
  isLessSpecificSiblingVendor,
  isMoreSpecificSiblingVendor,
  siblingDomainFromMerchantName,
} from "~/domains/purchase-money/server/policy/sibling-retailers";
import {
  acceptedOrderLinesBoundToSql,
  acceptedOrdersBoundTo,
  acceptedOrdersBoundToSql,
} from "~/domains/purchase-money/server/repo/accepted-order-read";
import { resolveCanonicalEntityId } from "~/domains/purchase-money/server/repo/canonical-entity";
import { reclaimableLineRecords } from "~/domains/purchase-money/server/repo/deleted-purchase-reimport";
import { loadCreditClaimDates } from "~/domains/purchase-money/server/repo/expense-claim-dates";
import { assertMemberShipmentAssociation } from "~/domains/purchase-money/server/repo/fulfillment-graph";
import {
  decisionActor,
  DUPLICATE_FOLD_FIELD,
  ITEMIZATION_UNDONE,
  matchUndoneOrder,
} from "~/domains/purchase-money/server/repo/itemization-undo";
import {
  loadMerchantConfirmationContext,
  merchantTextNamesVendor,
  resolveAllocationConfirmsMerchant,
} from "~/domains/purchase-money/server/repo/merchant-confirmation-policy";
import {
  joinedCharge,
  matchOpenOrder,
  recordOpenOrderJoin,
  refusedPurchases,
} from "~/domains/purchase-money/server/repo/open-order-charge";
import {
  purchaseForOrderAliases,
  retainOrderAliases,
} from "~/domains/purchase-money/server/repo/order-aliases";
import {
  appendOrderPayments,
  orderClaimPurchaseKey,
} from "~/domains/purchase-money/server/repo/order-evidence";
import {
  findVendorOrderOwner,
  vendorOrderIdsSql,
  vendorOrderOwners,
} from "~/domains/purchase-money/server/repo/order-identity";
import { matchingOrderIdSql } from "~/domains/purchase-money/server/repo/order-identity-sql";
import {
  notPrivateToOthersSql,
  orderObservationsNaming,
} from "~/domains/purchase-money/server/repo/order-observation-keys";
import { PAYMENT_REVIEW_QUESTIONS } from "~/domains/purchase-money/server/repo/payment-match";
import { hasProtectedRefundExpenseDate } from "~/domains/purchase-money/server/repo/protected-expense-date";
import { resolveSiblingDomainFromOrderMails } from "~/domains/purchase-money/server/repo/sender-vendors";
import {
  loadSiblingVendorIds,
  loadVendorDomains,
  resolveMoreSpecificSiblingVendor,
} from "~/domains/purchase-money/server/repo/sibling-vendors";
import { sourceOrderKey } from "~/domains/purchase-money/server/repo/source-order-key";
import { safeSqlUtcDate } from "~/domains/purchase-money/server/repo/sql-date-guard";
import { receiptProductQuantityUnit } from "~/domains/purchase-money/server/repo/writer-plan";
import { unpricedForeignExpenseSql } from "~/domains/purchase-money/server/repo/writer-policy";
import { purchaseDigestRow } from "~/domains/purchase/server/policy/purchase-points";
import { readBookingLineFacts } from "~/domains/purchase/server/repo/booking-fold-lines";
import { foldChargeInto } from "~/domains/purchase/server/repo/purchase-fold";
import {
  readFoldSources,
  assertFoldResult,
  verifyFoldBindings,
} from "~/domains/purchase/server/repo/purchase-fold-evidence";
import {
  insertPurchaseWithIdentity,
  restorePurchasesWithOrderIdentity,
  softDeletePurchasesWithOrderIdentity,
  updatePurchaseRowWithOrderIdentity,
} from "~/domains/purchase/server/repo/purchase-order-identity";
import { refreshPurchaseReadSnapshots } from "~/domains/purchase/server/repo/purchase-read-snapshot";
import { parcelItemProblems } from "~/domains/shipment/server/repo/item-integrity";
import { loadVendorAccountOwners } from "~/domains/vendor-account/server/repo/vendor-account-owners";
import { vendorNameResolution } from "~/domains/vendor/server/policy/vendor-identity";
import {
  householdLocalDate,
  plainDateDaysBetween,
  shiftPlainDate,
} from "~/lib/household-date";
import { formatCurrency } from "~/lib/number-format";
import type { DrizzleTransaction } from "~/server/db";
import { browserOrderLocator } from "~/server/db/browser-companion-schema";
import type { Database } from "~/server/db/database";
import {
  databaseForTransaction,
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { hasNewerOrderSource } from "~/server/db/helpers/order-source-revision";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  columnArrayParam,
  textArrayParam,
  uuidArrayParam,
} from "~/server/db/helpers/query";
import { withKernelApply } from "~/server/db/kernel-apply-context";
import { acquireMoneyLock, withMoneyLock } from "~/server/db/money-lock";
import { piPublicationCheck } from "~/server/db/pi-write-context";
import {
  repositoryQueries,
  type RepositoryQueryInput,
  repositoryTransaction,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import {
  entityExternalId,
  entityIdentity,
  financialEvidenceAlias,
  ledgerSourceClaim,
  utilityBill,
} from "~/server/db/retained-tables";
import {
  auditLog,
  email,
  emailPurchaseLink,
  entityAttachment,
  entityLink,
  expense,
  expenseAttribution,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  importSourceClaim,
  importSourceOrder,
  inventoryEntry,
  ledgerParty,
  needsYouQuestion,
  orderMailEvent,
  purchase,
  purchasePaymentEvidence,
  run as runTable,
  searchDocument,
  shipment,
  shipmentItem,
  shopOrder,
  sourceOrderObservation,
  sourceTransactionRecord,
  spendingCategory,
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import {
  decision,
  decisionCurrentState,
} from "~/server/db/tables/field-provenance";
import { needsYouQuestionStatus } from "~/server/db/tables/needs-you";
import { loadReceiptProductAutoCreateHooks } from "~/server/entity-kernel/plugins";
import {
  resolveEntityIdentity,
  resolveEntityIdentityById,
} from "~/server/entity-kernel/repo/entity-identity";
import {
  insertPayloadWithIdentity,
  redirectAndTombstoneEntityIdentities,
  repointEntityMergeRedirects,
  restoreEntityIdentities,
  tombstoneEntityIdentities,
} from "~/server/entity-kernel/repo/entity-identity-writer";
import {
  AppError,
  constraintViolation,
  createAppError,
} from "~/server/errors/app-error";
import {
  auditedInRun,
  computeChanges,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";
import {
  findUnsettledOrdersWithBankDuplicatesDetailed,
  purchasePairKey,
  summarizeAmbiguityAndActions,
  txPurchasePairKey,
  type GroupedDuplicateSettlementConfig,
  type GroupedDuplicateSettlementResult,
} from "~/server/generic/problems/repo/unsettled-order-duplicates";
import { jsonSnapshot, sha256CanonicalJson } from "~/server/lib/canonical-json";

type Queries = ReturnType<typeof repositoryQueries>;
const readPurchases = (q: Queries, ids: readonly PurchaseId[]) =>
  q
    .select()
    .from(purchase)
    .where(and(inArray(purchase.id, [...ids]), notDeleted(purchase)));
const readExpensesOf = (q: Queries, purchaseIds: readonly PurchaseId[]) =>
  q
    .select()
    .from(expense)
    .where(
      and(inArray(expense.purchaseId, [...purchaseIds]), notDeleted(expense)),
    );
const readAllocations = (q: Queries, where: SQL) =>
  q
    .select()
    .from(financialTransactionAllocation)
    .where(and(where, notDeleted(financialTransactionAllocation)));
const readAllocationsOf = (q: Queries, purchaseIds: readonly PurchaseId[]) =>
  readAllocations(
    q,
    inArray(financialTransactionAllocation.purchaseId, [...purchaseIds]),
  );
const readAllocationsFrom = (
  q: Queries,
  transactionIds: readonly FinancialTransactionId[],
) =>
  readAllocations(
    q,
    inArray(financialTransactionAllocation.transactionId, [...transactionIds]),
  );

function groupRows<K extends string, T extends Record<K, string | null>>(
  rows: readonly T[],
  key: K,
): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const id = row[key];
    if (!id) continue;
    const group = groups.get(id);
    if (group) group.push(row);
    else groups.set(id, [row]);
  }
  return groups;
}

const nothingAttached = () => ({
  matchedTransactionIds: [],
  paymentOutcomes: [],
});

/** Asks which charge paid, or which order this charge paid for. */
const paymentChoice = (
  eventKey: string,
  paymentKey: string,
  question: "chargeChoice" | "ownerChoice",
  transactionIds: readonly string[],
) => ({
  matchedTransactionIds: [],
  paymentOutcomes: transactionIds.length
    ? [
        {
          paymentKey,
          gap: makeGap(
            "decision",
            PAYMENT_REVIEW_QUESTIONS[question],
            question === "chargeChoice"
              ? "purchaseEvent.payment.charge-choice"
              : "purchaseEvent.payment.owner-choice",
            {
              actor: "member",
              workClass: "member_hold",
              holdKind: "payment_ambiguity",
              roster: "candidates",
              actions: transactionIds.map((id) => ({
                channel: "identity" as const,
                kind: "same" as const,
                subject: eventKey,
                field: `financialTransaction:${id}`,
                label: "Same payment",
              })),
            },
          ),
        },
      ]
    : [],
});

/** Commit matched charges to their order, each audited and proven by it. */
async function attachMatchedCharges(
  tx: Database,
  input: {
    purchaseId: PurchaseId;
    txById: ReadonlyMap<string, typeof financialTransaction.$inferSelect>;
    actor: ActorContext;
  },
  matched: readonly {
    transactionId: string;
    amountMinor: bigint;
    confirmsMerchant: boolean;
  }[],
) {
  const { purchaseId, txById, actor } = input;
  const legs = matched.map(
    ({ transactionId, amountMinor, confirmsMerchant }) => {
      const charge = txById.get(transactionId);
      const next = [{ purchaseId, amountMinor, confirmsMerchant }];
      return charge &&
        allocationSetViolation({
          transactionAmountMinor: charge.amount,
          kind: charge.kind,
          next,
        }) === null
        ? { charge, amountMinor, next }
        : null;
    },
  );
  // A proved set must be committed whole, even if a leg fails write validation.
  if (!legs.every((leg) => leg !== null)) return nothingAttached();
  if (legs.length > 0)
    await commitSettlementAllocations(
      tx,
      legs.map(({ charge, next }) => ({ transactionId: charge.id, next })),
      actor,
      { merchantConfirmation: "policy" },
    );
  for (const { charge, amountMinor } of legs)
    await Promise.all([
      logAuditEntry(tx, actor, {
        entityKind: "purchase",
        entityId: purchaseId,
        action: "update",
        changes: {
          allocationAdded: {
            from: null,
            to: {
              transactionId: charge.id,
              transactionShortcode: charge.shortcode,
              amountMinor: amountMinor.toString(),
            },
          },
        },
      }),
      dismissNeedsYouForRecord(tx, "financialTransaction", charge.id),
    ]);
  const transactions = legs.map(({ charge }) => charge);
  await promoteOrderProvenTransactions(tx, { purchaseId, transactions, actor });
  return {
    matchedTransactionIds: transactions.map(({ id }) => id),
    paymentOutcomes: [],
  };
}

async function settleProvenCharges(
  tx: Database,
  purchaseId: PurchaseId,
  proof: readonly (CancelledPurchaseBankProofLeg & {
    confirmsMerchant: boolean;
  })[],
  actor: ActorContext,
) {
  await commitSettlementAllocations(
    tx,
    proof.map(({ tx: charge, amountMinor, confirmsMerchant }) => ({
      transactionId: charge.id,
      next: [{ purchaseId, amountMinor, confirmsMerchant }],
    })),
    actor,
    { merchantConfirmation: "policy" },
  );
  for (const leg of proof)
    await dismissNeedsYouForRecord(tx, "financialTransaction", leg.tx.id);
  await promoteOrderProvenTransactions(tx, {
    purchaseId,
    transactions: proof.map((leg) => leg.tx),
    actor,
  });
}

const RECEIPT_DATE_NOTE =
  "Order date uses email receipt time because the confirmation supplies no order date.";
const NON_FINANCIAL_REVISION_FIELDS = new Set([
  "productId",
  "spendingCategoryId",
  "projectId",
  "trade",
  "notes",
  "importReview",
  "acceptedSourceProduct",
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
  /** Re-evaluate an existing charge review without starting any unrelated work.
   * An empty list refreshes choices only. */
  settlementReview?: { allocateCandidateIds: readonly string[]; probe?: true };
  /** The bank placeholder the order's items may replace although a member
   * renamed it or chose its category or project. The caller carries those over
   * or refuses them. */
  placeholderId?: string;
  /** The Purchase a member asked to itemize from this order. */
  askedPurchaseId?: PurchaseId;
  /** Purchases a reviewer named as other orders than this one. */
  distinctFrom?: readonly PurchaseId[];
  /** The order settlement entry point supplies the dependency-tested inverse. */
  recordLumpReplacement?: (
    tx: Database,
    input: {
      observation: typeof sourceOrderObservation.$inferSelect;
      purchaseId: PurchaseId;
      effectiveVendorId: VendorId;
      eventKey: string;
      actor: ActorContext;
    },
    apply: (tx: Database) => Promise<ReconcilePurchaseOrderResult>,
  ) => Promise<ReconcilePurchaseOrderResult | null>;
};

/** The conflict of an order with one recorded sum its items cannot replace. */
const AGGREGATE_TRANSFER =
  "how recorded aggregate spending transfers to the priced order lines";

export const AGGREGATE_TRANSFER_CAUSE =
  "purchaseEvent.order.how-recorded-aggregate-spending-transfers-pr";

export const UNPRICED_TOTAL_MISMATCH =
  "purchaseEvent.order.unpriced-total-mismatch";

/** The `noop` reason of an observation a member has not released yet. */
export const BROWSER_REVIEW_HOLD =
  importExtractionReviewReason.enum.browser_review_hold;

/** The `noop` reason when a cancellation arrives before its order's Purchase. */
export const CANCELLED_ORDER_WITHOUT_PURCHASE =
  "cancelled_order_without_purchase";

/** A cancellation or refund may not book the order it names, so it waits. */
async function awaitOrderPurchase(
  tx: Database,
  observation: typeof sourceOrderObservation.$inferSelect,
  effectiveVendorId: VendorId,
): Promise<ReconcilePurchaseOrderResult> {
  await syncObservationFactKeys(tx, observation, {
    effectiveVendorId,
    purchaseId: null,
  });
  return { kind: "noop", reason: CANCELLED_ORDER_WITHOUT_PURCHASE };
}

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
      settlementFoldId?: string;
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
      settlementFoldId?: string;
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
      mergedPurchaseIds?: string[];
      matchedTransactionIds?: string[];
      transferredAllocations: number;
      paymentOutcomes?: OrderRelatedPaymentOutcome[];
      settlementFoldId?: string;
    }
  | {
      kind: "ambiguous";
      candidatePurchaseIds: string[];
      settlementReviewKey?: string;
      orderChoice?: { key: string };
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

/**
 * Cubby's own step inside another actor's write: never a member's edit, but
 * part of the same Run.
 */
function internalStep({ runId, receiptRunId }: ActorContext): ActorContext {
  const within = runId ?? receiptRunId;
  return within ? auditedInRun(systemActor(), within) : systemActor();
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

/** The one member whose card or account this was on that day, if it was one's. */
export async function resolveAccountPurchaserId(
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

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const BANK_BOOKING_BENEFICIARIES = z.array(
  z.object({
    partyId: z.string().nullable(),
    weight: z.number().int().positive(),
  }),
);

type BankBookingDecisions = {
  purchaseChoice:
    | { kind: "set"; value: string; at: Date; decisionId: string }
    | { kind: "none"; at: Date; decisionId: string }
    | null;
  spendingCategoryId: SpendingCategoryId | null;
  costType?: CostType;
  beneficiaries?: readonly { partyId: LedgerPartyId | null; weight: number }[];
};

async function resolveLiveEntityId(
  tx: Database,
  expectedKind: "purchase" | "spendingCategory" | "ledgerParty",
  codeOrId: string,
): Promise<string | null> {
  const resolved = UUID_RE.test(codeOrId)
    ? await resolveEntityIdentityById(tx, codeOrId)
    : await resolveEntityIdentity(tx, codeOrId);
  if (resolved.state === "live" && resolved.kind === expectedKind) {
    return resolved.id;
  }
  if (
    resolved.state === "redirected" &&
    resolved.kind === expectedKind &&
    resolved.canonicalDeletedAt === null
  ) {
    return resolved.canonicalId;
  }
  return null;
}

async function loadBankBookingDecisions(
  tx: Database,
  ftId: string,
): Promise<BankBookingDecisions> {
  const q = repositoryQueries(tx);
  const rows = await q
    .select()
    .from(decision)
    .where(
      and(
        eq(decision.channel, "assignment"),
        or(
          eq(decision.subject, `purchaseEvent:${ftId}`),
          eq(decision.subject, `financialTransaction:${ftId}`),
        ),
        inArray(decision.slot, [
          "purchaseId",
          "spendingCategoryId",
          "costType",
          "beneficiaries",
        ]),
      ),
    )
    .orderBy(desc(decision.at), desc(decision.id));

  const latest = new Map<string, typeof decision.$inferSelect>();
  for (const row of rows) {
    const slot = row.field ?? row.slot;
    if (!latest.has(slot)) latest.set(slot, row);
  }

  let purchaseChoice: BankBookingDecisions["purchaseChoice"] = null;
  const rawPurchase = latest.get("purchaseId");
  if (rawPurchase?.kind === "none") {
    purchaseChoice = {
      kind: "none",
      at: rawPurchase.at,
      decisionId: rawPurchase.id,
    };
  } else if (
    rawPurchase?.kind === "set" &&
    typeof rawPurchase.value === "string" &&
    rawPurchase.value.trim().length > 0
  ) {
    purchaseChoice = {
      kind: "set",
      value: rawPurchase.value.trim(),
      at: rawPurchase.at,
      decisionId: rawPurchase.id,
    };
  }

  let spendingCategoryId: SpendingCategoryId | null = null;
  const rawCategory = latest.get("spendingCategoryId");
  if (rawCategory?.kind === "set" && typeof rawCategory.value === "string") {
    const resolvedCat = await resolveLiveEntityId(
      tx,
      "spendingCategory",
      rawCategory.value,
    );
    if (resolvedCat) {
      const [liveCat] = await q
        .select({ id: spendingCategory.id })
        .from(spendingCategory)
        .where(
          and(
            eq(
              spendingCategory.id,
              parseEntityId("spendingCategory", resolvedCat),
            ),
            notDeleted(spendingCategory),
          ),
        )
        .limit(1);
      spendingCategoryId = liveCat?.id ?? null;
    }
  }

  let costType: BankBookingDecisions["costType"];
  const rawCostType = latest.get("costType");
  if (rawCostType?.kind === "set") {
    const parsed = costTypeSchema.safeParse(rawCostType.value);
    if (parsed.success) costType = parsed.data;
  }

  let beneficiaries: BankBookingDecisions["beneficiaries"];
  const rawBeneficiaries = latest.get("beneficiaries");
  if (rawBeneficiaries?.kind === "set") {
    const parsed = BANK_BOOKING_BENEFICIARIES.safeParse(rawBeneficiaries.value);
    if (parsed.success) {
      const resolvedShares: {
        partyId: LedgerPartyId | null;
        weight: number;
      }[] = [];
      let valid = true;
      for (const share of parsed.data) {
        if (share.partyId === null) {
          resolvedShares.push({ partyId: null, weight: share.weight });
          continue;
        }
        const resolvedParty = await resolveLiveEntityId(
          tx,
          "ledgerParty",
          share.partyId,
        );
        if (!resolvedParty) {
          valid = false;
          break;
        }
        resolvedShares.push({
          partyId: parseEntityId("ledgerParty", resolvedParty),
          weight: share.weight,
        });
      }
      if (valid) beneficiaries = resolvedShares;
    }
  }

  return { purchaseChoice, spendingCategoryId, costType, beneficiaries };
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
        inArray(decision.slot, ["vendorId", "vendorName"]),
        or(
          eq(decision.subject, `purchaseEvent:${ft.id}`),
          eq(decision.subject, `financialTransaction:${ft.id}`),
        ),
      ),
    )
    .orderBy(desc(decision.at), desc(decision.id));

  const liveVendors = await q.select().from(vendor).where(notDeleted(vendor));

  const latestVendorId = decisions.find((row) => row.slot === "vendorId");
  const latestVendorName = decisions.find((row) => row.slot === "vendorName");
  const vendorNameIsNewer =
    latestVendorName?.kind === "set" &&
    typeof latestVendorName.value === "string" &&
    latestVendorName.value.trim().length > 0 &&
    latestVendorId?.kind === "set" &&
    latestVendorName.at > latestVendorId.at;

  if (
    !vendorNameIsNewer &&
    latestVendorId?.kind === "set" &&
    typeof latestVendorId.value === "string"
  ) {
    const val = latestVendorId.value;
    const matched = liveVendors.find(
      (v) => v.id === val || v.shortcode === val,
    );
    if (matched) return matched;
  }

  if (
    latestVendorName?.kind === "set" &&
    typeof latestVendorName.value === "string" &&
    latestVendorName.value.trim().length > 0
  ) {
    const resolution = vendorNameResolution(
      liveVendors,
      latestVendorName.value.trim(),
      new Set(),
    );
    // An explicit reviewedVendorName never silently falls back to statement labels.
    return resolution.kind === "match" ? resolution.row : null;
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
): Promise<{
  distinctIds: Set<string>;
  sameIds: Set<string>;
  distinctAtById: Map<string, { at: Date; id: string }>;
}> {
  if (subjects.length === 0) {
    return {
      distinctIds: new Set(),
      sameIds: new Set(),
      distinctAtById: new Map(),
    };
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

  const latestByPair = new Map<
    string,
    { kind: string; at: Date; id: string }
  >();
  for (const row of rows) {
    const peer = subjectSet.has(row.subject)
      ? (row.other ?? row.field)
      : row.subject;
    if (!peer || !peer.startsWith("purchase:")) continue;
    const pid = await resolveCanonicalEntityId(
      tx,
      peer.slice("purchase:".length),
    );
    // Merged since then: a Purchase is not distinct from itself.
    if (subjectSet.has(`purchase:${pid}`)) continue;
    if (!latestByPair.has(pid)) {
      latestByPair.set(pid, { kind: row.kind, at: row.at, id: row.id });
    }
  }
  const distinctIds = new Set<string>();
  const sameIds = new Set<string>();
  const distinctAtById = new Map<string, { at: Date; id: string }>();
  for (const [pid, latest] of latestByPair) {
    if (latest.kind === "distinct") {
      distinctIds.add(pid);
      distinctAtById.set(pid, { at: latest.at, id: latest.id });
    } else if (latest.kind === "same") {
      sameIds.add(pid);
    }
  }
  if (sameIds.size) {
    const live = await repositoryQueries(tx)
      .select({ id: purchase.id })
      .from(purchase)
      .where(
        and(
          notDeleted(purchase),
          inArray(
            purchase.id,
            [...sameIds].map((id) => parseEntityId("purchase", id)),
          ),
        ),
      );
    return {
      distinctIds,
      sameIds: new Set(live.map((row) => row.id)),
      distinctAtById,
    };
  }
  return { distinctIds, sameIds, distinctAtById };
}

export async function loadDistinctPurchaseIds(
  tx: Database,
  subjects: readonly string[],
): Promise<Set<string>> {
  const { distinctIds } = await loadPurchaseIdentityDecisions(tx, subjects);
  return distinctIds;
}

/** Store that an order's Purchase is none of these. False when all were. */
export async function keepApart(
  tx: Database,
  actor: ActorContext,
  id: PurchaseId,
  named: Iterable<PurchaseId>,
) {
  const stored = await loadDistinctPurchaseIds(tx, [`purchase:${id}`]);
  const apart = [...new Set(named)].filter(
    (other) => other !== id && !stored.has(other),
  );
  if (!apart.length) return false;
  await repositoryQueries(tx)
    .insert(decision)
    .values(
      apart.map((another) => {
        const [subject, other] = [
          `purchase:${another}`,
          `purchase:${id}`,
        ].toSorted();
        return {
          channel: "identity" as const,
          kind: "distinct" as const,
          subject: subject!,
          slot: other!,
          ...decisionActor(actor),
          other: other!,
        };
      }),
    );
  return true;
}

/** Keep an order apart from every charge a member refused on an Email that
 * prints its number. Read when a started order gets its first total, so the
 * answer counts whether it came before or after a notice started the order. */
async function keepRefusedChargesApart(
  tx: Database,
  actor: ActorContext,
  id: PurchaseId,
) {
  const refused = await refusedPurchases(tx, [id]);
  await keepApart(tx, actor, id, refused.get(id) ?? []);
}

/** What a member may choose for a placeholder that its items can take over. */
const CARRIED_CHOICES = ["spendingCategoryId", "projectId"] as const;

/** What every line that replaces another keeps of it, whoever chose it. */
const KEPT_FIELDS = ["outingId", "beneficiaries"] as const;

/** What all these lines agree on, or nothing. Read before they are deleted,
 * which ends their shares too. */
const loadKeptFields = async (
  tx: Database,
  replaced: readonly (typeof expense.$inferSelect)[],
) => {
  const rows = await repositoryQueries(tx)
    .select({
      expenseId: expenseAttribution.expenseId,
      role: expenseAttribution.role,
      ledgerPartyId: expenseAttribution.ledgerPartyId,
      weight: expenseAttribution.weight,
    })
    .from(expenseAttribution)
    .where(
      and(
        inArray(
          expenseAttribution.expenseId,
          replaced.map(({ id }) => id),
        ),
        notDeleted(expenseAttribution),
      ),
    )
    .orderBy(expenseAttribution.role, expenseAttribution.ledgerPartyId);
  const sharesByExpenseId = groupRows(rows, "expenseId");
  const each = replaced.map(({ id, outingId }) => ({
    outingId,
    shares: (sharesByExpenseId.get(id) ?? []).map(
      ({ expenseId: _expenseId, ...share }) => share,
    ),
  }));
  return new Set(each.map((line) => digestValue(line))).size === 1
    ? each[0]
    : undefined;
};

/** The category and project a member chose for one line, and who did. One that
 * is gone has no `shortcode`. */
export const loadCarriedChoices = (tx: Database, expenseId: string) =>
  repositoryQueries(tx)
    .select({
      slot: decisionCurrentState.slot,
      actorId: decisionCurrentState.actorId,
      shortcode: entityIdentity.shortcode,
    })
    .from(decisionCurrentState)
    .leftJoin(
      entityIdentity,
      sql`${entityIdentity.id}::text = ${decisionCurrentState.value} #>> '{}' AND ${entityIdentity.deletedAt} IS NULL`,
    )
    .where(
      and(
        eq(decisionCurrentState.channel, "assignment"),
        eq(decisionCurrentState.subject, `expense:${expenseId}`),
        eq(decisionCurrentState.kind, "set"),
        eq(decisionCurrentState.actorKind, "member"),
        inArray(decisionCurrentState.slot, [...CARRIED_CHOICES]),
      ),
    );

export async function loadProtectedExpenseIds(
  tx: Database,
  expenseIds: readonly ExpenseId[],
  placeholderId = "",
  /** On these, no merge of their Purchases is an edit, nor is the mark that
   * the undo of an itemization leaves. */
  placeholderIds: readonly string[] = [placeholderId],
  choices: readonly string[] = ["name", ...CARRIED_CHOICES],
  options?: {
    /**
     * Treat edits limited to `KEPT_FIELDS` (`outingId`, `beneficiaries`) as
     * non-blocking. Only set by lump-replacement callers whose writer copies
     * those fields onto every replacement line (`executeEnrichBankPurchase`).
     */
    allowKeptFields?: boolean;
  },
): Promise<Set<string>> {
  if (expenseIds.length === 0) return new Set();
  const q = repositoryQueries(tx);
  const subjects = expenseIds.map((id) => `expense:${id}`);
  const allowKeptFields = options?.allowKeptFields === true;
  // On the placeholder, a member's `choices`, the kept fields and a line kind
  // sent as it already was are no edit. Each choice sent left a decision.
  const harmless = sql`(SELECT d.slot FROM ${decisionCurrentState} d
    WHERE d.channel = ${"assignment"} AND d.subject = ${`expense:${placeholderId}`} AND (
      (d.slot = ${"lineKind"} AND d.value #>> '{}' = ${"principal"})
      OR (d.slot = ANY(${textArrayParam(choices)}) AND d.kind = ${"set"} AND d."actorKind" = ${"member"}))
    UNION ALL SELECT unnest(${textArrayParam(KEPT_FIELDS)}))`;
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
          // The kernel's own replacement of a bank lump, undone since, is not
          // a member edit. The undo leaves its own decision on the Expense.
          sql`NOT coalesce(jsonb_exists(${auditLog.changes}, 'replacedByItemization'), false)`,
          sql`NOT (${auditLog.entityId}::text = ${placeholderId} AND coalesce(${auditLog.changes} - ARRAY${harmless} = '{}', false))`,
          ...(allowKeptFields
            ? [
                sql`NOT coalesce(${auditLog.changes} - ${textArrayParam(KEPT_FIELDS)} = '{}', false)`,
              ]
            : []),
          sql`NOT (${auditLog.entityId}::text = ANY(${textArrayParam(placeholderIds)}) AND ${auditLog.changes} - 'purchaseId' = '{}' AND EXISTS (
            SELECT 1 FROM ${entityIdentity} WHERE ${entityIdentity.id}::text = ${auditLog.changes} #>> '{purchaseId,from}'
              AND ${entityIdentity.mergedIntoId}::text = ${auditLog.changes} #>> '{purchaseId,to}'))`,
        ),
      ),
    q
      .select({ subject: decisionCurrentState.subject })
      .from(decisionCurrentState)
      .where(
        and(
          eq(decisionCurrentState.channel, "assignment"),
          inArray(decisionCurrentState.subject, subjects),
          ne(decisionCurrentState.kind, "release"),
          sql`NOT (${decisionCurrentState.subject} = ${`expense:${placeholderId}`} AND ${decisionCurrentState.slot} IN ${harmless})`,
          ...(allowKeptFields
            ? [
                sql`NOT (${decisionCurrentState.slot} = ANY(${textArrayParam(KEPT_FIELDS)}))`,
              ]
            : []),
          sql`NOT (${decisionCurrentState.subjectKey} = ANY(${textArrayParam(placeholderIds)}) AND ${decisionCurrentState.slot} = ${"itemization"})`,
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
  for (const row of decisionRows)
    edited.add(row.subject.slice("expense:".length));
  return edited;
}

async function loadExpenseRevisionProtection(
  tx: Database,
  expenseIds: readonly ExpenseId[],
): Promise<{
  strictProtectedIds: Set<string>;
  metadataProtectedIds: Set<string>;
}> {
  const strictProtectedIds = new Set<string>();
  const metadataProtectedIds = new Set<string>();
  if (expenseIds.length === 0) {
    return { strictProtectedIds, metadataProtectedIds };
  }
  const q = repositoryQueries(tx);
  const subjects = expenseIds.map((id) => `expense:${id}`);
  const [auditRows, decisionRows, claims] = await Promise.all([
    q
      .select({ entityId: auditLog.entityId, changes: auditLog.changes })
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
      .select({
        subject: decisionCurrentState.subject,
        field: decisionCurrentState.field,
        slot: decisionCurrentState.slot,
        actorKind: decisionCurrentState.actorKind,
      })
      .from(decisionCurrentState)
      .where(
        and(
          eq(decisionCurrentState.channel, "assignment"),
          inArray(decisionCurrentState.subject, subjects),
          ne(decisionCurrentState.kind, "release"),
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
  for (const claim of claims) {
    if (claim.id) strictProtectedIds.add(claim.id);
  }
  for (const row of auditRows) {
    const keys =
      row.changes &&
      typeof row.changes === "object" &&
      !Array.isArray(row.changes)
        ? Object.keys(row.changes)
        : [];
    if (
      keys.length > 0 &&
      keys.every((key) => NON_FINANCIAL_REVISION_FIELDS.has(key))
    ) {
      metadataProtectedIds.add(row.entityId);
    } else {
      strictProtectedIds.add(row.entityId);
    }
  }
  for (const row of decisionRows) {
    const id = row.subject.slice("expense:".length);
    const fieldName = row.field ?? row.slot;
    if (
      fieldName === "importReview" ||
      row.slot.startsWith("work:import-review:")
    ) {
      continue;
    }
    if (
      (fieldName && NON_FINANCIAL_REVISION_FIELDS.has(fieldName)) ||
      (fieldName === "productQuantity" && row.actorKind !== "member")
    ) {
      metadataProtectedIds.add(id);
    } else {
      strictProtectedIds.add(id);
    }
  }
  return { strictProtectedIds, metadataProtectedIds };
}

async function purchaseCapacitySettlementReads(
  q: ReturnType<typeof repositoryQueries>,
  scopedAllocations: readonly (typeof financialTransactionAllocation.$inferSelect)[],
) {
  const txIds = [...new Set(scopedAllocations.map((a) => a.transactionId))];
  const [linkedTxs, allAllocsForTxs] =
    txIds.length > 0
      ? await Promise.all([
          // includes-deleted: capacity checks inspect deleted flag explicitly.
          q
            .select()
            .from(financialTransaction)
            .where(inArray(financialTransaction.id, txIds)),
          readAllocationsFrom(q, txIds),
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
  const txAllocStats = new Map<string, { count: number; totalMinor: bigint }>();
  for (const alloc of allAllocsForTxs) {
    const stats = txAllocStats.get(alloc.transactionId) ?? {
      count: 0,
      totalMinor: 0n,
    };
    stats.count++;
    stats.totalMinor += alloc.amountMinor;
    txAllocStats.set(alloc.transactionId, stats);
  }
  const settlement = (
    alloc: typeof financialTransactionAllocation.$inferSelect,
  ) => {
    const linked = txById.get(alloc.transactionId);
    return {
      transactionId: alloc.transactionId,
      transactionCode: linked?.shortcode ?? "",
      amountMinor: alloc.amountMinor,
      transactionAmountMinor: linked?.amount ?? 0n,
      allocatedMinor: txAllocStats.get(alloc.transactionId)?.totalMinor ?? 0n,
      deleted: !linked || linked.deletedAt !== null,
      accountDeleted: linked
        ? (accountDeletedById.get(linked.accountId) ?? true)
        : true,
      status: linked?.status ?? "void",
      ledgerTransferId: linked?.ledgerTransferId ?? null,
      kind: linked?.kind ?? "other",
      date: linked ? txEffectiveDate(linked) : null,
    };
  };
  return { txById, txAllocStats, accountDeletedById, settlement };
}

async function buildPurchaseCapacities(
  tx: Database,
  purchaseRows: readonly (typeof purchase.$inferSelect)[],
  targetAmountSign: -1 | 1,
  projectReversals = false,
): Promise<Map<string, BankPurchaseMatchCandidate>> {
  const result = new Map<string, BankPurchaseMatchCandidate>();
  if (purchaseRows.length === 0) return result;
  const q = repositoryQueries(tx);
  const purchaseIds = purchaseRows.map((p) => p.id);

  const [expenses, allocations] = await Promise.all([
    readExpensesOf(q, purchaseIds),
    readAllocationsOf(q, purchaseIds),
  ]);

  const { settlement } = await purchaseCapacitySettlementReads(q, allocations);

  const vaPartyById = await loadVendorAccountOwners(
    tx,
    purchaseRows.map((p) => p.vendorAccountId),
  );

  const claimDatesByExpenseId = await loadCreditClaimDates(tx, expenses);

  const expensesByPurchase = groupRows(expenses, "purchaseId");
  const allocationsByPurchase = groupRows(allocations, "purchaseId");
  for (const row of purchaseRows) {
    const pExpenses = expensesByPurchase.get(row.id) ?? [];
    const pAllocs = allocationsByPurchase.get(row.id) ?? [];
    // Evaluate the hypothetical booking before mutating any cancelled order.
    const canRestore =
      projectReversals &&
      row.lifecycleDisposition === "cancelled" &&
      !pAllocs.length &&
      hasCompleteCancellationOffsets(pExpenses);
    const gross = canRestore
      ? pExpenses.filter((e) => !e.offsetsExpenseId)
      : pExpenses;
    const lines = gross.map((e) => ({
      costMinor: e.cost,
      lineKind: e.lineKind,
      future: e.future,
      economicRole: e.economicRole,
      bookingTransactionCode: e.bookingTransactionCode,
      date: e.date,
      sourceCurrency: e.sourceCurrency,
      sourceCostMinor: e.sourceCostMinor,
      claimDates: claimDatesByExpenseId.get(e.id) ?? [],
    }));
    const settlements = pAllocs.map(settlement);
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
      lifecycleDisposition: canRestore ? "active" : row.lifecycleDisposition,
      direction: purchaseSettlementDirection(lines),
      capacity: {
        purchaseDate: row.date,
        statedTotalMinor: row.statedTotal,
        sourceCurrency: row.sourceCurrency,
        sourceStatedTotalMinor: row.sourceStatedTotalMinor,
        lines,
        settlements,
      },
      previouslySettledSameDirectionMinor,
    });
  }
  return result;
}

/** A printed tender proves a charge only if it identifies one posting.
 * Include pending charges and other accounts sharing those digits as competing evidence. */
async function uniquePostingForPayment(
  tx: Database,
  ft: typeof financialTransaction.$inferSelect,
  payment: PaymentEvidenceMatchRead,
) {
  if (ft.status !== "posted" || !payment.chargedAt) return false;
  const date = payment.chargedAt.toISOString().slice(0, 10);
  const rows = await loadPostingWindowTransactions(tx, {
    paymentReads: [payment],
    date,
    kinds: [ft.kind],
  });
  const peers = rows.filter((row) => row.id !== ft.id);
  if (!peers.length) return true;
  const accounts = await repositoryQueries(tx)
    .select({
      id: financialAccount.id,
      cardNumbers: financialAccount.cardNumbers,
      identity: financialAccount.identity,
    })
    .from(financialAccount)
    .where(
      and(
        notDeleted(financialAccount),
        inArray(financialAccount.id, [
          ...new Set(peers.map((row) => row.accountId)),
        ]),
      ),
    );
  const byId = new Map(accounts.map((row) => [row.id, row]));
  return !peers.some((row) => {
    const account = byId.get(row.accountId);
    const day = txEffectiveDate(row);
    if (!account || !day) return false;
    return matchesPaymentEvidenceCharge(
      payment,
      chargeMatchRead(row, account, day),
    );
  });
}

function chargeMatchRead(
  row: Pick<typeof financialTransaction.$inferSelect, "id" | "amount">,
  account: Pick<
    typeof financialAccount.$inferSelect,
    "identity" | "cardNumbers"
  >,
  day: string,
): ChargeMatchRead {
  return {
    id: row.id,
    amountMinor: row.amount,
    occurredAt: new Date(`${day}T12:00:00.000Z`),
    cardLastFours: cardLastFoursOn(account.cardNumbers, day),
    storedValue: account.identity.kind === "stored_value",
  };
}

type StoredPaymentMatch = Omit<
  Parameters<typeof paymentEvidenceTarget>[0],
  "merchant"
> & {
  payment: PaymentEvidenceMatchRead;
  shippedAnchor: Date | null;
  provedAnchor: boolean;
  repair: boolean;
  singlePayment: boolean;
};

/**
 * Stored payment evidence that could settle this bank charge. Undated
 * evidence is dated by its order (`orderedAt`, else its Purchase date) and
 * must still fall inside the posting window; evidence naming another Vendor
 * never matches. Only observations no Purchase holds are offered for
 * re-reconcile; a linked observation contributes its Purchase as a candidate.
 */
async function collectObservationPaymentMatches(
  tx: Database,
  input: {
    ft: typeof financialTransaction.$inferSelect;
    charge: ChargeMatchRead;
    chargeHasMerchantText: boolean;
    resolvedVendor: typeof vendor.$inferSelect | null;
    recordMatch: (match: StoredPaymentMatch) => Promise<void>;
  },
): Promise<void> {
  const { ft, charge, chargeHasMerchantText, resolvedVendor, recordMatch } =
    input;
  if (ft.amount <= 0n) return;
  const q = repositoryQueries(tx);
  const txDay =
    txEffectiveDate(ft) ?? charge.occurredAt.toISOString().slice(0, 10);
  const amountFactKey = paymentAmountKey(ft.amount);
  const postingWindow = sql.raw(String(POSTING_WINDOW_DAYS));
  const extraction = sourceOrderObservation.extraction;
  const orderedAtDate = safeSqlUtcDate(
    sql`${extraction}->'candidate'->>'orderedAt'`,
  );
  const paymentChargedAtDate = safeSqlUtcDate(sql`p->>'chargedAt'`);
  const obsTimeDate = safeSqlUtcDate(sql`obs->'time'->>'value'`);
  const statedShipmentInWindow = sql`(
    jsonb_typeof(${extraction}->'candidate'->'shipments') = 'array'
    AND jsonb_array_length(${extraction}->'candidate'->'payments') <= 1
    AND EXISTS (
      SELECT 1
      FROM jsonb_array_elements(${extraction}->'candidate'->'shipments') s,
           jsonb_array_elements(coalesce(s->'observations', '[]'::jsonb)) obs
      WHERE obs->>'kind' = ${shipmentEventKind.enum.vendor_shipped}
        AND obs->>'timeBasis' = ${shipmentTimeBasis.enum.stated_event}
        AND obs->'time'->>'kind' IN (${"date"}, ${"instant"})
        AND ${obsTimeDate} BETWEEN ${txDay}::date - ${postingWindow} AND ${txDay}::date + ${postingWindow}
    )
  )`;
  const observationPaymentRows = await q
    .select({
      observation: sourceOrderObservation,
      purchaseDate: purchase.date,
      repair: receiptRepairObservationSql,
      purchaseVendorId: purchase.vendorId,
      vendorName: vendor.name,
      vendorAliases: vendor.aliases,
    })
    .from(sourceOrderObservation)
    .leftJoin(purchase, eq(purchase.id, sourceOrderObservation.purchaseId))
    .leftJoin(runTable, eq(runTable.id, sourceOrderObservation.runId))
    .leftJoin(
      vendor,
      sql`${vendor.id} = coalesce(${sourceOrderObservation.vendorId}, ${purchase.vendorId})`,
    )
    .where(
      and(
        sql`${extraction}->>'status' = ${"ready"}`,
        sql`NOT (${extraction} ? 'browserReviewHold')
          AND coalesce(${extraction}->>'reason', '') <> ${importExtractionReviewReason.enum.browser_review_hold}`,
        sql`coalesce(${extraction}->'candidate'->>'sourceEvent', '') NOT IN (${"cancelled"}, ${"refunded"})`,
        sql`(${sourceOrderObservation.factKeys} @> ARRAY[${amountFactKey}]::text[]
          OR cardinality(${sourceOrderObservation.factKeys}) = 0)`,
        sql`jsonb_typeof(${extraction}->'candidate'->'payments') = 'array'`,
        sql`EXISTS (
          SELECT 1 FROM jsonb_array_elements(${extraction}->'candidate'->'payments') p
          WHERE p->>'amount' ~ '^-?[0-9]+(\\.[0-9]+)?$'
            AND round((p->>'amount')::numeric * 100) = ${ft.amount.toString()}::numeric
            AND (
              ${paymentChargedAtDate} BETWEEN ${txDay}::date - ${postingWindow} AND ${txDay}::date + ${postingWindow}
              OR (coalesce(p->>'chargedAt', '') = '' AND (
                ${orderedAtDate} BETWEEN ${txDay}::date - ${postingWindow} AND ${txDay}::date + ${postingWindow}
                OR (${purchase.date} BETWEEN ${txDay}::date - ${postingWindow} AND ${txDay}::date + ${postingWindow})
                OR ${statedShipmentInWindow}
                OR (${orderedAtDate} IS NULL AND ${purchase.date} IS NULL AND coalesce(p->>'cardLastFour', '') <> '')
              ))
            )
        )`,
      ),
    );

  for (const row of observationPaymentRows) {
    if (isBrowserReviewHeld(row.observation.extraction)) continue;
    const candidate = row.observation.extraction.candidate;
    if (
      !candidate ||
      (row.repair && !hasIdentifiedReceiptPayments(candidate.payments))
    )
      continue;
    const fallbackOn =
      candidate.orderedAt?.slice(0, 10) ?? row.purchaseDate ?? null;
    const shippedAnchor =
      candidate.payments.length <= 1 ? shipmentInvoiceDate(candidate) : null;
    const rawEvidenceVendorId =
      row.observation.vendorId ?? row.purchaseVendorId ?? null;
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
      merchantNamesMatch: merchantTextNamesVendor(
        ft.merchant,
        ft.rawDescription,
        [candidate.merchant, row.vendorName, ...(row.vendorAliases ?? [])],
      ),
    });
    for (const p of candidate.payments) {
      const amountMinor = moneyToMinor(p.amount);
      if (amountMinor !== ft.amount) continue;
      const anchor = paymentProofAnchor(p, candidate, fallbackOn);
      const payment: PaymentEvidenceMatchRead = {
        amountMinor,
        chargedAt: p.chargedAt ? new Date(p.chargedAt) : null,
        cardLastFour: p.cardLastFour ?? null,
        tender: p.tender ?? "unknown",
        fallbackDate:
          shippedAnchor ??
          (fallbackOn ? new Date(`${fallbackOn}T12:00:00.000Z`) : null),
        merchant,
      };
      await recordMatch({
        payment,
        paymentPurchaseId: null,
        observationId: row.observation.id,
        observationPurchaseId: row.observation.purchaseId,
        shippedAnchor,
        provedAnchor: anchor?.proved ?? false,
        repair: row.repair,
        singlePayment: candidate.payments.length === 1,
      });
    }
  }
}

async function uniquePostingForAllPaymentAnchors(
  tx: Database,
  ft: typeof financialTransaction.$inferSelect,
  proofs: readonly PaymentEvidenceMatchRead[],
): Promise<boolean> {
  // Distinct anchors must agree. Repeated renditions of one anchor need one check.
  const uniqueProofs = new Map(
    proofs.map((proof) => [
      JSON.stringify([
        proof.chargedAt?.toISOString(),
        proof.cardLastFour,
        proof.tender,
      ]),
      proof,
    ]),
  );
  for (const proof of uniqueProofs.values()) {
    if (!(await uniquePostingForPayment(tx, ft, proof))) return false;
  }
  return uniqueProofs.size > 0;
}

async function findPaymentEvidenceMatches(
  tx: Database,
  ft: typeof financialTransaction.$inferSelect,
  account: typeof financialAccount.$inferSelect,
  txDate: string,
  resolvedVendor: typeof vendor.$inferSelect | null,
): Promise<{
  purchaseIds: PurchaseId[];
  provedPaymentId: string | null;
  provedAnchorPurchaseIds: Set<string>;
  unlinkedObservationIds: string[];
  provesChargeForPurchase: (purchaseId: PurchaseId) => Promise<boolean>;
}> {
  const minDate = new Date(
    `${shiftPlainDate(txDate, -POSTING_WINDOW_DAYS)}T00:00:00.000Z`,
  );
  const maxDate = new Date(
    `${shiftPlainDate(txDate, POSTING_WINDOW_DAYS)}T23:59:59.999Z`,
  );
  const q = repositoryQueries(tx);
  const rows = await q
    .select({
      payment: purchasePaymentEvidence,
      observationId: sourceOrderObservation.id,
      observationPurchaseId: sourceOrderObservation.purchaseId,
      observationVendorId: sourceOrderObservation.vendorId,
      observationExtraction: sourceOrderObservation.extraction,
      repair: receiptRepairObservationSql,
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
    .leftJoin(runTable, eq(runTable.id, sourceOrderObservation.runId))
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
        notDeleted(purchasePaymentEvidence),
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

  const charge = chargeMatchRead(ft, account, txDate);
  const chargeHasMerchantText = Boolean(
    ft.merchant?.trim() || ft.rawDescription?.trim(),
  );
  const ids = new Set<PurchaseId>();
  const provedAnchorPurchaseIds = new Set<string>();
  const matchingObservationIds = new Set<string>();
  const tenderMatches = new Map<string, PaymentEvidenceMatchRead[]>();
  const independentMatches = new Set<string>();
  const repairMatches = new Map<string, PaymentEvidenceMatchRead[]>();
  const recordMatch = async (match: StoredPaymentMatch) => {
    const { payment, shippedAnchor, provedAnchor, repair, singlePayment } =
      match;
    const { merchant } = payment;
    if (!matchesPaymentEvidenceCharge(payment, charge)) return;
    const target = paymentEvidenceTarget({ ...match, merchant });
    if (target.unlinkedObservationId)
      matchingObservationIds.add(target.unlinkedObservationId);
    if (!target.purchaseId) return;
    const canonical = await resolveCanonicalEntityId(tx, target.purchaseId);
    ids.add(parseEntityId("purchase", canonical));
    if (!repair) independentMatches.add(canonical);
    if (merchant !== "same") return;
    if (provedAnchor) provedAnchorPurchaseIds.add(canonical);
    const chargeAnchor = payment.chargedAt ?? shippedAnchor;
    if (chargeAnchor && payment.cardLastFour) {
      const matches = tenderMatches.get(canonical) ?? [];
      matches.push({ ...payment, chargedAt: chargeAnchor });
      tenderMatches.set(canonical, matches);
    }
    const chargedAt = payment.chargedAt ?? payment.fallbackDate;
    if (
      repair &&
      singlePayment &&
      chargedAt &&
      match.observationPurchaseId === target.purchaseId
    ) {
      const matches = repairMatches.get(canonical) ?? [];
      matches.push({ ...payment, chargedAt });
      repairMatches.set(canonical, matches);
    }
  };
  for (const row of rows) {
    if (
      row.observationExtraction &&
      isBrowserReviewHeld(row.observationExtraction)
    )
      continue;
    const candidate = row.observationExtraction?.candidate;
    if (
      ft.amount > 0n &&
      (candidate?.sourceEvent === "cancelled" ||
        candidate?.sourceEvent === "refunded")
    )
      continue;
    if (
      row.repair &&
      (row.observationExtraction?.status !== "ready" ||
        candidate?.sourceEvent === "cancelled" ||
        candidate?.sourceEvent === "refunded" ||
        !hasIdentifiedReceiptPayments([row.payment]) ||
        !hasIdentifiedReceiptPayments(candidate?.payments ?? []))
    )
      continue;
    const fallbackOn =
      candidate?.orderedAt?.slice(0, 10) ?? row.purchaseDate ?? null;
    const shippedAnchor =
      candidate && candidate.payments.length <= 1
        ? shipmentInvoiceDate(candidate)
        : null;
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
      merchantNamesMatch: merchantTextNamesVendor(
        ft.merchant,
        ft.rawDescription,
        [candidate?.merchant, row.vendorName, ...(row.vendorAliases ?? [])],
      ),
    });
    const anchor = paymentProofAnchor(
      { chargedAt: row.payment.chargedAt },
      candidate ?? null,
      fallbackOn,
    );
    const payment: PaymentEvidenceMatchRead = {
      amountMinor: row.payment.amountMinor,
      chargedAt: row.payment.chargedAt,
      cardLastFour: row.payment.cardLastFour,
      tender: row.payment.tender,
      fallbackDate:
        shippedAnchor ??
        (fallbackOn ? new Date(`${fallbackOn}T12:00:00.000Z`) : null),
      merchant,
    };
    await recordMatch({
      payment,
      paymentPurchaseId: row.payment.purchaseId,
      observationId: row.observationId,
      observationPurchaseId: row.observationPurchaseId,
      shippedAnchor,
      provedAnchor: anchor?.proved ?? false,
      repair: row.repair,
      singlePayment: candidate?.payments.length === 1,
    });
  }
  await collectObservationPaymentMatches(tx, {
    ft,
    charge,
    chargeHasMerchantText,
    resolvedVendor,
    recordMatch,
  });
  const [purchaseId] = ids;
  const provedPaymentId =
    ids.size === 1 &&
    purchaseId &&
    !matchingObservationIds.size &&
    (await uniquePostingForAllPaymentAnchors(
      tx,
      ft,
      tenderMatches.get(purchaseId) ?? [],
    ))
      ? purchaseId
      : null;
  return {
    purchaseIds: [...ids],
    provedPaymentId,
    provedAnchorPurchaseIds,
    unlinkedObservationIds: [...matchingObservationIds],
    provesChargeForPurchase: async (purchaseId) => {
      if (independentMatches.has(purchaseId)) return true;
      for (const payment of repairMatches.get(purchaseId) ?? []) {
        if (await uniquePostingForPayment(tx, ft, payment)) return true;
      }
      return false;
    },
  };
}

type CancelledPurchaseBankProofLeg = {
  tx: typeof financialTransaction.$inferSelect;
  amountMinor: bigint;
};

type CancelledPurchaseRestoreResult =
  | { restored: true; restoredTotalMinor: bigint; proofTotalMinor: bigint }
  | {
      restored: false;
      restoredTotalMinor: bigint | null;
      proofTotalMinor: bigint;
    };

async function restoreCancelledPurchaseIfBankProven(
  tx: Database,
  purchaseRow: typeof purchase.$inferSelect,
  proof: readonly CancelledPurchaseBankProofLeg[],
  actor: ActorContext,
): Promise<CancelledPurchaseRestoreResult> {
  const proofTotal = sumMinor(proof.map((leg) => leg.amountMinor));
  if (purchaseRow.lifecycleDisposition !== "cancelled" || proof.length === 0) {
    return {
      restored: false,
      restoredTotalMinor: null,
      proofTotalMinor: proofTotal,
    };
  }
  const proofTxIds = new Set(proof.map((leg) => leg.tx.id));
  if (proofTxIds.size !== proof.length) {
    return {
      restored: false,
      restoredTotalMinor: null,
      proofTotalMinor: proofTotal,
    };
  }
  const q = repositoryQueries(tx);
  const [vendorRow, obsRows, liveExpenses, liveAllocs] = await Promise.all([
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
    readExpensesOf(q, [purchaseRow.id]),
    q
      .select({
        transactionId: financialTransactionAllocation.transactionId,
        amountMinor: financialTransactionAllocation.amountMinor,
      })
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, purchaseRow.id),
          notDeleted(financialTransactionAllocation),
        ),
      ),
  ]);
  const merchantNames = [
    vendorRow?.name,
    ...(vendorRow?.aliases ?? []),
    ...obsRows.map((o) => o.extraction.candidate?.merchant),
  ];
  for (const leg of proof) {
    if (
      leg.tx.status !== "posted" ||
      leg.amountMinor <= 0n ||
      leg.amountMinor !== leg.tx.amount ||
      !merchantTextNamesVendor(
        leg.tx.merchant,
        leg.tx.rawDescription,
        merchantNames,
      )
    ) {
      return {
        restored: false,
        restoredTotalMinor: null,
        proofTotalMinor: proofTotal,
      };
    }
  }
  if (!hasCompleteCancellationOffsets(liveExpenses)) {
    return {
      restored: false,
      restoredTotalMinor: null,
      proofTotalMinor: proofTotal,
    };
  }
  const offsetExpenses = liveExpenses.filter(
    (e) => e.offsetsExpenseId !== null,
  );
  const originalExpenses = liveExpenses.filter((e) => !e.offsetsExpenseId);
  const restoredTotal = sumMinor(originalExpenses.map((e) => e.cost!));
  const existingAllocatedTotal = sumMinor(
    liveAllocs.map((alloc) => alloc.amountMinor),
  );
  const overlapsExistingAlloc = liveAllocs.some((alloc) =>
    proofTxIds.has(alloc.transactionId),
  );
  if (
    overlapsExistingAlloc ||
    existingAllocatedTotal !== 0n ||
    restoredTotal !== proofTotal
  ) {
    return {
      restored: false,
      restoredTotalMinor: restoredTotal,
      proofTotalMinor: proofTotal,
    };
  }

  const now = new Date();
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
  const boundCancelObsSql = acceptedOrdersBoundToSql(
    (purchaseId) => sql`${purchaseId} = ${purchaseRow.id}::uuid`,
  );
  const resolvedCancelObs = await q
    .select({
      id: sql<string>`bound_obs.id`,
      emailId: sql<string | null>`bound_obs."emailId"`,
      extraction: sql<
        typeof sourceOrderObservation.$inferSelect.extraction
      >`bound_obs.extraction`,
    })
    .from(sql`${boundCancelObsSql} bound_obs`)
    .where(
      sql`bound_obs.extraction->'candidate'->>'sourceEvent' = ${mailEvent.enum.cancelled}`,
    );
  const cancelLinkSql = emailLinkDecisionsForPurchasesSql(
    sql`SELECT ${purchaseRow.id}::uuid AS id`,
  );
  const resolvedCancelMail = await q
    .select({ emailId: sql<string>`cancel_link."emailId"` })
    .from(sql`${cancelLinkSql} cancel_link`)
    .innerJoin(
      orderMailEvent,
      eq(orderMailEvent.id, sql`cancel_link."eventId"`),
    )
    .where(
      and(
        sql`cancel_link.decision = ${emailPurchaseLinkState.enum.linked}`,
        sql`cancel_link.active = true`,
        eq(orderMailEvent.event, mailEvent.enum.cancelled),
        isNull(orderMailEvent.supersededAt),
      ),
    );
  const activeBoundCancelObs = resolvedCancelObs.filter(
    (obs) => !isBrowserReviewHeld(obs.extraction),
  );
  const resolvedObservationIds = [
    ...new Set(activeBoundCancelObs.map((obs) => obs.id)),
  ].sort();
  const resolvedEmailIds = [
    ...new Set([
      ...activeBoundCancelObs.flatMap((obs) =>
        obs.emailId ? [String(obs.emailId)] : [],
      ),
      ...resolvedCancelMail.map((row) => row.emailId),
    ]),
  ].sort();
  await q.insert(decision).values({
    channel: "assignment",
    kind: "set",
    subject: `purchase:${purchaseRow.id}`,
    slot: "unappliedOrderCancellation",
    field: "unappliedOrderCancellation",
    value: {
      resolution: "restored_by_posted_charge",
      transactionId: proof[0]!.tx.id,
      transactionIds: proof.map((leg) => leg.tx.id),
      resolvedObservationIds,
      resolvedEmailIds,
    },
    other: null,
    actorKind: "system",
    actorId: null,
  });
  return {
    restored: true,
    restoredTotalMinor: restoredTotal,
    proofTotalMinor: proofTotal,
  };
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

/**
 * Whether a transaction's statement merchant label independently and uniquely
 * confirms `targetVendorId` via a live Vendor's name or aliases without
 * conflicting with another Vendor.
 */
export function merchantTextConfirmsVendor(
  merchant: string | null,
  targetVendorId: string,
  liveVendors: readonly {
    id: string;
    name: string;
    aliases: readonly string[];
  }[],
): boolean {
  if (!merchant) return false;
  const key = statementMerchantKey(merchant);
  if (!key) return false;
  const matches = liveVendors.filter((row) =>
    [row.name, ...row.aliases].some(
      (label) => statementMerchantKey(label) === key,
    ),
  );
  return matches.length === 1 && matches[0]!.id === targetVendorId;
}

async function transactionMerchantConfirmsVendor(
  tx: Database,
  merchant: string | null,
  targetVendorId: VendorId,
): Promise<boolean> {
  if (!merchant || !statementMerchantKey(merchant)) return false;
  const liveVendors = await repositoryQueries(tx)
    .select({ id: vendor.id, name: vendor.name, aliases: vendor.aliases })
    .from(vendor)
    .where(notDeleted(vendor));
  return merchantTextConfirmsVendor(merchant, targetVendorId, liveVendors);
}

async function allocateBankTransactionToPurchase(
  tx: Database,
  input: {
    ft: typeof financialTransaction.$inferSelect;
    targetPurchaseId: PurchaseId;
    targetShortcode: string;
    actor: ActorContext;
    confirmsMerchant: boolean;
    linkOnly?: boolean;
    acknowledgeSettlementConflicts?: boolean;
    shipmentProof?: {
      observationId: string;
      tracking: string;
      incurredTotalMinor: string;
      lineIds: string[];
      lineAmounts: { id: string; amountMinor: string }[];
    };
  },
): Promise<ReconcilePurchaseOrderResult> {
  const {
    ft,
    targetPurchaseId,
    targetShortcode,
    actor,
    confirmsMerchant,
    acknowledgeSettlementConflicts,
    shipmentProof,
  } = input;
  const committed = await commitSettlementAllocations(
    tx,
    [
      {
        transactionId: ft.id,
        next: [
          {
            purchaseId: targetPurchaseId,
            amountMinor: ft.amount,
            confirmsMerchant,
          },
        ],
      },
    ],
    actor,
    {
      merchantConfirmation: "explicit",
      acknowledgeSettlementConflicts,
    },
  );
  const inserted = committed.allocationsByTransaction.get(ft.id)?.[0];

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
    // Unlinking this payment cannot restore a dismissed question or proof tier.
    input.linkOnly
      ? undefined
      : dismissNeedsYouForRecord(tx, "financialTransaction", ft.id),
  ]);
  if (!shipmentProof && !input.linkOnly)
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
    const obsOutcome = await reconcileOrderObservationTarget(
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
    if (!nowAllocated) {
      const isPendingSettlementSetHold =
        obsOutcome.kind === "conflict" &&
        (obsOutcome.gaps?.some(
          (gap) => gap.cause === "purchaseEvent.payment.settlement-set-hold",
        ) ??
          false);
      if (
        obsOutcome.kind === "conservation_mismatch" ||
        obsOutcome.kind === "ambiguous" ||
        (obsOutcome.kind === "conflict" && !isPendingSettlementSetHold)
      ) {
        return obsOutcome;
      }
      continue;
    }
    if (obsOutcome.kind === "merged_duplicate") {
      return obsOutcome;
    }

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
    bookingDecisions?: Pick<
      BankBookingDecisions,
      "spendingCategoryId" | "costType" | "beneficiaries"
    >;
  },
): Promise<ReconcilePurchaseOrderResult> {
  const { ft, resolvedVendor, purchaserId, txDate, bookingDecisions } = input;
  const actor = { ...input.actor, writeSource: "bank_booking" as const };
  const chargeName = (
    ft.merchant?.trim() ||
    ft.rawDescription?.trim() ||
    resolvedVendor.name
  ).slice(0, 200);
  const confirmsMerchant = await resolveAllocationConfirmsMerchant(tx, {
    merchant: ft.merchant,
    rawDescription: ft.rawDescription,
    targetVendorId: resolvedVendor.id,
  });

  parseShortcodeFor("financialTransaction", ft.shortcode);
  parseShortcodeFor("vendor", resolvedVendor.shortcode);
  const costType = bookingDecisions?.costType ?? "materials";

  const { createdPurchase, createdExpense, createdAllocation } =
    await withTransaction(tx, async (innerTx) => {
      const insertedPurchase = await insertPurchaseWithIdentity(innerTx, {
        vendorId: resolvedVendor.id,
        vendorAccountId: null,
        purchaserOverrideId: purchaserId,
        orderId: null,
        displayLabel: chargeName,
        date: txDate,
        statedTotal: null,
        defaultTrade: "other",
        spendingCategoryId: null,
      });

      const insertedExpense = await insertPayloadWithIdentity(
        innerTx,
        expense,
        "expense",
        {
          purchaseId: insertedPurchase.id,
          name: chargeName,
          cost: ft.amount,
          date: txDate,
          lineKind: "principal",
          lineBasis: "allocation",
          economicRole: "vendor",
          costType,
          trade: "other",
          bookingTransactionCode: ft.shortcode,
          spendingCategoryId: bookingDecisions?.spendingCategoryId ?? null,
          future: false,
        },
      );

      if (bookingDecisions?.beneficiaries?.length) {
        await innerTx.insert(expenseAttribution).values(
          bookingDecisions.beneficiaries.map((share) => ({
            expenseId: insertedExpense.id,
            role: "beneficiary" as const,
            ledgerPartyId: share.partyId,
            weight: share.weight,
          })),
        );
      }

      const committed = await commitSettlementAllocations(
        innerTx,
        [
          {
            transactionId: ft.id,
            next: [
              {
                purchaseId: insertedPurchase.id,
                amountMinor: ft.amount,
                confirmsMerchant,
              },
            ],
          },
        ],
        actor,
        { merchantConfirmation: "explicit" },
      );
      const insertedAllocation = committed.allocationsByTransaction.get(
        ft.id,
      )?.[0];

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
      changes: createdMoneyChanges("purchase", createdPurchase),
    }),
    logAuditEntry(tx, actor, {
      entityKind: "expense",
      entityId: createdExpense.id,
      action: "create",
      changes: createdMoneyChanges("expense", createdExpense),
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

class ExplicitPurchaseTargetAborted extends Error {
  constructor(readonly result: ReconcilePurchaseOrderResult) {
    super("explicit_purchase_target_aborted");
  }
}

/**
 * Settles a bank transaction onto an explicitly chosen Purchase (`booking.purchaseId`).
 * Enforces liveness, allocation-set validity, party/tender settlement conflicts,
 * cancellation restoration proof, direction, and `bookingAction` conservation
 * without ever falling back to creating a bare duplicate Purchase or silently
 * minting additional spend on an already-booked Purchase.
 */
async function reconcileExplicitPurchaseTarget(
  tx: Database,
  input: {
    ft: typeof financialTransaction.$inferSelect;
    txDate: string;
    purchaseChoice: { kind: "set"; value: string; at: Date };
    bookingDecisions: BankBookingDecisions;
    allocationHistory: readonly (typeof financialTransactionAllocation.$inferSelect)[];
    actor: ActorContext;
  },
): Promise<ReconcilePurchaseOrderResult> {
  const {
    ft,
    txDate,
    purchaseChoice,
    bookingDecisions,
    allocationHistory,
    actor,
  } = input;
  const q = repositoryQueries(tx);
  const resolvedId = await resolveLiveEntityId(
    tx,
    "purchase",
    purchaseChoice.value,
  );
  if (!resolvedId) {
    return {
      kind: "conservation_mismatch",
      reason: "The selected Purchase is no longer live.",
      transactionId: ft.id,
      expectedMinor: ft.amount,
      actualMinor: null,
    };
  }
  const targetPurchaseId = parseEntityId("purchase", resolvedId);
  const [targetRow] = await readPurchases(q, [targetPurchaseId]);
  if (!targetRow) {
    return {
      kind: "conservation_mismatch",
      reason: "The selected Purchase is no longer live.",
      transactionId: ft.id,
      expectedMinor: ft.amount,
      actualMinor: null,
    };
  }

  if (
    allocationHistory.some(
      (row) =>
        row.purchaseId === targetRow.id &&
        row.deletedAt !== null &&
        row.deletedAt >= purchaseChoice.at,
    )
  ) {
    return { kind: "noop", reason: "settlement_removed" };
  }

  const allocViolation = allocationSetViolation({
    transactionAmountMinor: ft.amount,
    kind: ft.kind,
    next: [{ purchaseId: targetRow.id, amountMinor: ft.amount }],
  });
  if (allocViolation) {
    return {
      kind: "conservation_mismatch",
      reason: allocViolation,
      purchaseId: targetRow.id,
      transactionId: ft.id,
      expectedMinor: ft.amount,
      actualMinor: null,
    };
  }

  const conflicts = await withTransaction(tx, (inner) =>
    transactionSettlementConflicts(inner, {
      transactionId: ft.id,
      purchaseIds: [targetRow.id],
    }),
  );
  const targetConflicts = conflicts.get(targetRow.id);
  if (targetConflicts?.length) {
    const reasons = targetConflicts.map((kind) =>
      kind === "party"
        ? "its account is not one the order's member could use on that date"
        : "its account is not among the accounts that paid the order",
    );
    return {
      kind: "conservation_mismatch",
      reason: `This charge cannot settle ${targetRow.shortcode}: ${reasons.join("; ")}.`,
      purchaseId: targetRow.id,
      transactionId: ft.id,
      expectedMinor: ft.amount,
      actualMinor: null,
    };
  }

  const targetSign: -1 | 1 = ft.amount < 0n ? -1 : 1;
  const initialCapacity = (
    await buildPurchaseCapacities(tx, [targetRow], targetSign, ft.amount > 0n)
  ).get(targetRow.id)!;

  const executeInScope = async (
    scopeTx: Database,
  ): Promise<ReconcilePurchaseOrderResult> => {
    const scopeQ = repositoryQueries(scopeTx);
    let capacity = initialCapacity;
    let activeTargetRow = targetRow;

    if (targetRow.lifecycleDisposition === "cancelled") {
      if (
        capacity.lifecycleDisposition === "cancelled" ||
        ft.status !== "posted"
      ) {
        return {
          kind: "conservation_mismatch",
          reason:
            "The selected Purchase is cancelled and awaiting restoration proof.",
          purchaseId: targetRow.id,
          transactionId: ft.id,
          expectedMinor: ft.amount,
          actualMinor: null,
        };
      }
      const blockedRestoration =
        await findBlockingCancelledRestorationObservation(
          scopeTx,
          targetRow,
          ft,
        );
      if (blockedRestoration) {
        return blockedRestoration.kind === "conservation_mismatch"
          ? blockedRestoration
          : {
              kind: "conservation_mismatch",
              reason:
                "The selected Purchase is cancelled and awaiting restoration proof.",
              purchaseId: targetRow.id,
              transactionId: ft.id,
              expectedMinor: ft.amount,
              actualMinor: null,
            };
      }
      const restoreResult = await restoreCancelledPurchaseIfBankProven(
        scopeTx,
        targetRow,
        [{ tx: ft, amountMinor: ft.amount }],
        actor,
      );
      if (!restoreResult.restored) {
        return {
          kind: "conservation_mismatch",
          reason:
            "The selected Purchase is cancelled and awaiting restoration proof.",
          purchaseId: targetRow.id,
          transactionId: ft.id,
          expectedMinor: ft.amount,
          actualMinor: null,
        };
      }
      const [restoredRow] = await readPurchases(scopeQ, [targetRow.id]);
      if (!restoredRow) {
        return {
          kind: "conservation_mismatch",
          reason: "The selected Purchase is no longer live.",
          purchaseId: targetRow.id,
          transactionId: ft.id,
          expectedMinor: ft.amount,
          actualMinor: null,
        };
      }
      activeTargetRow = restoredRow;
      capacity = (
        await buildPurchaseCapacities(scopeTx, [restoredRow], targetSign, false)
      ).get(targetRow.id)!;
    }

    if (
      opposesSettlementDirection(capacity.direction, {
        amountMinor: ft.amount,
        kind: ft.kind,
      })
    ) {
      return {
        kind: "conservation_mismatch",
        reason: "This transaction's direction opposes the selected Purchase.",
        purchaseId: targetRow.id,
        transactionId: ft.id,
        expectedMinor: ft.amount,
        actualMinor: null,
      };
    }

    const reimbursements = new Set(
      capacity.capacity.lines
        .filter((line) => line.economicRole === "reimbursement")
        .map((line) => line.bookingTransactionCode),
    );
    const sameSign = (value: bigint) =>
      ft.amount < 0n ? value < 0n : value > 0n;
    const liveOtherSettlements = capacity.capacity.settlements.filter(
      (entry) =>
        entry.transactionId !== ft.id &&
        !entry.deleted &&
        !entry.accountDeleted &&
        entry.status !== "void" &&
        !entry.ledgerTransferId &&
        entry.kind !== "income" &&
        !reimbursements.has(entry.transactionCode),
    );
    const otherSettlements = liveOtherSettlements.filter((entry) =>
      sameSign(entry.amountMinor),
    );
    if (
      liveOtherSettlements.some((entry) => entry.status === "expected") ||
      otherSettlements.some(
        (entry) =>
          !["purchase", "fee", "refund"].includes(entry.kind) ||
          entry.allocatedMinor !== entry.transactionAmountMinor ||
          sameSign(entry.transactionAmountMinor) !==
            sameSign(entry.amountMinor),
      )
    ) {
      return {
        kind: "conservation_mismatch",
        reason:
          "Existing settlement allocations on the selected Purchase require reconciliation before booking.",
        purchaseId: targetRow.id,
        transactionId: ft.id,
        expectedMinor: ft.amount,
        actualMinor: null,
      };
    }
    const previouslySettledMinor = otherSettlements.reduce(
      (sum, entry) => sum + entry.amountMinor,
      0n,
    );

    const targetExpenses = await scopeQ
      .select({
        id: expense.id,
        cost: expense.cost,
        date: expense.date,
        sourceCurrency: expense.sourceCurrency,
        sourceCostMinor: expense.sourceCostMinor,
        lineKind: expense.lineKind,
        future: expense.future,
        economicRole: expense.economicRole,
        bookingTransactionCode: expense.bookingTransactionCode,
      })
      .from(expense)
      .where(and(eq(expense.purchaseId, targetRow.id), notDeleted(expense)));
    const pendingUnpriced = targetExpenses.filter((line) => line.cost === null);
    const carriedElsewhere = new Set(
      pendingUnpriced.length
        ? (
            await scopeQ
              .select({ id: expense.id })
              .from(expense)
              .where(
                and(
                  inArray(
                    expense.id,
                    pendingUnpriced.map((line) => line.id),
                  ),
                  unpricedForeignExpenseSql({
                    id: sql`${expense.id}`,
                    purchaseId: sql`${expense.purchaseId}`,
                    lineKind: sql`${expense.lineKind}`,
                    cost: sql`${expense.cost}`,
                  }),
                ),
              )
          ).map((line) => line.id)
        : [],
    );
    const targetClaimDates = await loadCreditClaimDates(
      scopeTx,
      targetExpenses,
    );

    const action = bookingAction({
      economicRole: "vendor",
      transactionAmountMinor: ft.amount,
      ...capacityBookingFacts(
        capacity.capacity,
        {
          date: activeTargetRow.date,
          statedTotalMinor: activeTargetRow.statedTotal,
          sourceCurrency: activeTargetRow.sourceCurrency,
          sourceStatedTotalMinor: activeTargetRow.sourceStatedTotalMinor,
        },
        targetExpenses.map(({ id, cost, ...line }) => ({
          ...line,
          costMinor: cost,
          claimDates: targetClaimDates.get(id) ?? [],
          carriedElsewhere: carriedElsewhere.has(id),
        })),
      ),
      previouslySettledMinor,
    });

    if (action.kind === "refused") {
      return {
        kind: "conservation_mismatch",
        reason: action.reason,
        purchaseId: targetRow.id,
        transactionId: ft.id,
        expectedMinor: null,
        actualMinor: ft.amount,
      };
    }

    const confirmsMerchant = await resolveAllocationConfirmsMerchant(scopeTx, {
      merchant: ft.merchant,
      rawDescription: ft.rawDescription,
      targetVendorId: activeTargetRow.vendorId,
      requested: await transactionMerchantConfirmsVendor(
        scopeTx,
        ft.merchant,
        activeTargetRow.vendorId,
      ),
    });

    if (action.action === "link_existing") {
      if (bookingDecisions.beneficiaries !== undefined) {
        return {
          kind: "conservation_mismatch",
          reason:
            "Beneficiaries apply only to a new aggregate Expense; preserve existing spending attribution.",
          purchaseId: targetRow.id,
          transactionId: ft.id,
          expectedMinor: null,
          actualMinor: ft.amount,
        };
      }
      const result = await allocateBankTransactionToPurchase(scopeTx, {
        ft,
        targetPurchaseId: targetRow.id,
        targetShortcode: targetRow.shortcode,
        actor,
        confirmsMerchant,
      });
      if (ft.status === "posted") {
        await snapForeignPurchasesFxAfterCommit(scopeTx, [targetRow.id]);
      }
      return result;
    }

    // Never silently mint an aggregate Expense onto a Purchase that already has
    // live Expenses (fully settled, over-settled, reimbursement-only, future-only,
    // carried-foreign, or refund without refund-line capacity), live settlements,
    // a foreign currency, a negative refund, or a conflicting stated total.
    const canCreateAggregate =
      targetExpenses.length === 0 &&
      liveOtherSettlements.length === 0 &&
      ft.amount > 0n &&
      activeTargetRow.sourceCurrency === null &&
      (activeTargetRow.statedTotal === null ||
        activeTargetRow.statedTotal === ft.amount);
    if (!canCreateAggregate) {
      return {
        kind: "conservation_mismatch",
        reason:
          action.existingBookedMinor !== 0n && previouslySettledMinor !== 0n
            ? "The selected Purchase has no remaining unsettled capacity for this transaction; record any additional Expense explicitly before linking settlement."
            : "The selected Purchase has no matching unsettled vendor Expense capacity for this transaction; review or record its Expenses before linking settlement.",
        purchaseId: targetRow.id,
        transactionId: ft.id,
        expectedMinor: action.remainingBookedMinor,
        actualMinor: ft.amount,
      };
    }

    const chargeName = (
      ft.merchant?.trim() ||
      ft.rawDescription?.trim() ||
      activeTargetRow.displayLabel?.trim() ||
      "Reviewed spending"
    ).slice(0, 200);
    const { createdExpense, createdAllocation } = await withTransaction(
      scopeTx,
      async (innerTx) => {
        const insertedExpense = await insertPayloadWithIdentity(
          innerTx,
          expense,
          "expense",
          {
            purchaseId: targetRow.id,
            name: chargeName,
            cost: ft.amount,
            date: txDate,
            lineKind: "principal",
            lineBasis: "allocation",
            economicRole: "vendor",
            costType: bookingDecisions.costType ?? "materials",
            trade: activeTargetRow.defaultTrade ?? "other",
            bookingTransactionCode: ft.shortcode,
            spendingCategoryId: bookingDecisions.spendingCategoryId ?? null,
            future: false,
          },
        );
        if (bookingDecisions.beneficiaries?.length) {
          await innerTx.insert(expenseAttribution).values(
            bookingDecisions.beneficiaries.map((share) => ({
              expenseId: insertedExpense.id,
              role: "beneficiary" as const,
              ledgerPartyId: share.partyId,
              weight: share.weight,
            })),
          );
        }
        const committed = await commitSettlementAllocations(
          innerTx,
          [
            {
              transactionId: ft.id,
              next: [
                {
                  purchaseId: targetRow.id,
                  amountMinor: ft.amount,
                  confirmsMerchant,
                },
              ],
            },
          ],
          actor,
          { merchantConfirmation: "explicit" },
        );
        const insertedAllocation = committed.allocationsByTransaction.get(
          ft.id,
        )?.[0];
        return {
          createdExpense: insertedExpense,
          createdAllocation: insertedAllocation!,
        };
      },
    );

    await Promise.all([
      logAuditEntry(scopeTx, actor, {
        entityKind: "expense",
        entityId: createdExpense.id,
        action: "create",
        changes: createdMoneyChanges("expense", createdExpense),
      }),
      logAuditEntry(scopeTx, actor, {
        entityKind: "purchase",
        entityId: targetRow.id,
        action: "update",
        changes: {
          allocationAdded: {
            from: null,
            to: {
              transactionId: ft.id,
              transactionShortcode: ft.shortcode,
              amountMinor: ft.amount.toString(),
            },
          },
        },
      }),
      logAuditEntry(scopeTx, actor, {
        entityKind: "financialTransaction",
        entityId: ft.id,
        action: "update",
        changes: {
          allocatedPurchaseId: { from: null, to: targetRow.id },
        },
      }),
      dismissNeedsYouForRecord(scopeTx, "financialTransaction", ft.id),
    ]);
    await promoteOrderProvenTransactions(scopeTx, {
      purchaseId: targetRow.id,
      transactions: [ft],
      actor,
    });
    if (ft.status === "posted") {
      await snapForeignPurchasesFxAfterCommit(scopeTx, [targetRow.id]);
    }
    return {
      kind: "allocated_existing",
      purchaseId: targetRow.id,
      purchaseShortcode: targetRow.shortcode,
      transactionId: ft.id,
      allocationId: createdAllocation.id,
    };
  };

  if (targetRow.lifecycleDisposition !== "cancelled") {
    return executeInScope(tx);
  }

  // Wrap cancelled-Purchase restoration + post-restoration validation in a
  // savepoint so any refusal rolls back the restoration and preserves all
  // cancellation offsets atomically.
  try {
    return await repositoryTransactionDatabase(tx, async (spTx) => {
      const outcome = await executeInScope(spTx);
      if (outcome.kind !== "allocated_existing") {
        throw new ExplicitPurchaseTargetAborted(outcome);
      }
      return outcome;
    });
  } catch (error) {
    if (error instanceof ExplicitPurchaseTargetAborted) {
      return error.result;
    }
    throw error;
  }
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
    completeSets.length === 0 ||
    new Set(
      completeSets.map(({ ledgerPartyId, extraction }) => {
        const c = extraction.candidate!;
        return JSON.stringify([
          ledgerPartyId,
          c.currency,
          c.printedGrandTotal == null
            ? null
            : moneyToMinor(c.printedGrandTotal).toString(),
          normalizedPaymentsSignature(c.payments),
        ]);
      }),
    ).size !== 1
  )
    return null;
  const source = [...completeSets].sort((left, right) =>
    left.id.localeCompare(right.id),
  )[0]!;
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
async function findPromotedSiblingOrderOwner(
  tx: Database,
  input: {
    vendorRow: typeof vendor.$inferSelect;
    orderId: string;
    purchaserId: LedgerPartyId | null;
  },
): Promise<Awaited<ReturnType<typeof findVendorOrderOwner>>> {
  if (!isLessSpecificSiblingVendor(input.vendorRow) || !input.purchaserId)
    return { kind: "none" };
  const siblingIds = await loadSiblingVendorIds(tx, input.vendorRow);
  if (!siblingIds.length) return { kind: "none" };
  const siblingMatches = await repositoryQueries(tx)
    .select()
    .from(purchase)
    .where(
      and(
        notDeleted(purchase),
        inArray(purchase.vendorId, siblingIds),
        vendorOrderIdsSql(purchase.orderId, [input.orderId]),
        sql`EXISTS (
          SELECT 1 FROM ${sourceOrderObservation} obs
          WHERE obs."purchaseId" = ${purchase.id}
            AND obs."vendorId" = ${input.vendorRow.id}
            AND obs."ledgerPartyId" = ${input.purchaserId}
        )`,
        or(
          sql`EXISTS (
            SELECT 1 FROM ${vendorAccount} va
            WHERE va.id = ${purchase.vendorAccountId}
              AND va."ledgerPartyId" = ${input.purchaserId}
              AND ${notDeleted("va")}
          )`,
          and(
            isNull(purchase.vendorAccountId),
            eq(purchase.purchaserOverrideId, input.purchaserId),
          ),
        ),
      ),
    );
  if (siblingMatches.length === 1) {
    return { kind: "one", purchase: siblingMatches[0]! };
  }
  if (siblingMatches.length > 1) {
    return { kind: "ambiguous", purchases: siblingMatches };
  }
  return { kind: "none" };
}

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
    provesChargeForPurchase: (purchaseId: PurchaseId) => Promise<boolean>;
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

  let owner = await findVendorOrderOwner(tx, {
    vendorId: resolvedVendor.id,
    orderId: orderRef,
  });
  if (owner.kind === "none") {
    owner = await findPromotedSiblingOrderOwner(tx, {
      vendorRow: resolvedVendor,
      orderId: orderRef,
      purchaserId,
    });
  }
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
  const [boundObservations, scopeObservations, lines, reverted] =
    await Promise.all([
      loadBoundOrderObservations(tx, [target.id]),
      orderObservationsNaming(tx, [
        `order:vendor:${resolvedVendor.id}:${orderRef}`,
        `order-identity:${resolvedVendor.id}:${orderRef}`,
        ...(target.vendorId !== resolvedVendor.id
          ? [
              `order:vendor:${target.vendorId}:${orderRef}`,
              `order-identity:${target.vendorId}:${orderRef}`,
            ]
          : []),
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
  const observations = boundObservations.map(({ observation }) => observation);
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

  const accepted = boundObservations.filter(
    ({ observation: row, repair }) =>
      (!repair ||
        hasIdentifiedReceiptPayments(
          row.extraction.candidate?.payments ?? [],
        )) &&
      row.extraction.status === "ready" &&
      row.vendorId === resolvedVendor.id &&
      row.extraction.candidate?.orderId != null &&
      normalizeOrderKey(row.extraction.candidate.orderId) === orderRef,
  );
  const completeSets = accepted
    .map(({ observation }) => observation)
    .filter(({ extraction }) => {
      const candidate = extraction.candidate!;
      return (
        (candidate.sourceEvent ?? "confirmation") === "confirmation" &&
        (candidate.payments.length > 1 ||
          candidate.payments.some(
            (payment) => payment.tender === "stored_value",
          ))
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
  const isConfirmation = (candidate: ExtractedOrderCandidate) =>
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
    accepted.some(({ observation: row }) => {
      const candidate = row.extraction.candidate!;
      return (
        row.ledgerPartyId === purchaserId &&
        isConfirmation(candidate) &&
        candidate.currency === "USD" &&
        candidate.printedGrandTotal != null &&
        moneyToMinor(candidate.printedGrandTotal) === incurredTotalMinor
      );
    });
  const fullOrderEvidence = accepted.filter(({ observation: row }) => {
    const candidate = row.extraction.candidate!;
    const hasProvedPaymentAnchor =
      candidate.payments.length > 0 &&
      candidate.payments.every(
        (payment) =>
          paymentProofAnchor(payment, candidate, null)?.proved === true,
      );
    return (
      row.ledgerPartyId === purchaserId &&
      isConfirmation(candidate) &&
      candidate.currency === "USD" &&
      candidate.printedGrandTotal != null &&
      moneyToMinor(candidate.printedGrandTotal) === ft.amount &&
      candidate.orderedAt != null &&
      (hasProvedPaymentAnchor ||
        Math.abs(
          plainDateDaysBetween(candidate.orderedAt.slice(0, 10), txDate),
        ) <= POSTING_WINDOW_DAYS) &&
      candidate.payments.every((payment) =>
        matchesPaymentCharge(
          orderPaymentReads(
            [payment],
            candidate.orderedAt!.slice(0, 10),
            candidate,
          )[0]!,
          charge,
        ),
      )
    );
  });
  const fullOrder =
    fullOrderEvidence.some(({ repair }) => !repair) ||
    (fullOrderEvidence.length > 0 &&
      (await input.provesChargeForPurchase(target.id)));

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
  const eligible = [
    ...namedInvoices,
    ...accepted.map(({ observation }) => observation),
  ].flatMap((row) => {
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
  const conflict = async (
    prompt: string,
  ): Promise<ReconcilePurchaseOrderResult> => {
    await upsertNeedsYouQuestion(tx, {
      dedupeKey: `settlement:shipment:${ft.id}`,
      clusterKey: `settlement:shipment:${target.id}`,
      prompt,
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
  if (matches.size > 1)
    return conflict(
      "Charge left unallocated because multiple shipments match.",
    );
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
      return conflict(
        "Charge left unallocated because another bank posting matches the shipment.",
      );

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
    const lineProof = z.object({
      tracking: z.string().min(1),
      lineIds: z.array(z.string().min(1)).min(1),
    });
    const priorProofs = prior.flatMap(({ transactionId, changes }) => {
      const proof = lineProof.safeParse(changes?.allocationAdded?.to);
      return proof.success ? [{ transactionId, ...proof.data }] : [];
    });
    const explained = new Set<string>(
      priorProofs.map((row) => row.transactionId),
    );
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
    const overlap = priorProofs.some(
      (proof) =>
        proof.tracking === match.proof.tracking ||
        lineIds.some((id) => proof.lineIds.includes(id)),
    );
    if (overlap) return waiting;

    return allocateBankTransactionToPurchase(tx, {
      ft,
      targetPurchaseId: target.id,
      targetShortcode: target.shortcode,
      actor,
      confirmsMerchant: false,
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

  const confirmsMerchant = await resolveAllocationConfirmsMerchant(tx, {
    merchant: ft.merchant,
    rawDescription: ft.rawDescription,
    targetVendorId: target.vendorId,
    requested: resolvedVendor.id === target.vendorId,
  });
  return allocateBankTransactionToPurchase(tx, {
    ft,
    targetPurchaseId: target.id,
    targetShortcode: target.shortcode,
    actor,
    confirmsMerchant,
  });
}

/** Validate other open claims against current evidence before trusting a sole candidate. */
async function hasCompetingClaim(
  tx: Database,
  transactionId: string,
  purchaseId: string,
  actor: ActorContext,
  windowDays: number,
) {
  for (const other of await purchaseSettlementReviews(tx, purchaseId)) {
    if (other.transactionId === transactionId) continue;
    const live = await reconcileBankTransactionTarget(
      tx,
      other.transactionId,
      actor,
      windowDays,
      { allocateCandidateIds: [], probe: true },
    );
    if (
      (live.kind === "ambiguous" &&
        live.candidatePurchaseIds.includes(purchaseId)) ||
      (live.kind === "noop" &&
        live.reason === "settlement_review_unique" &&
        live.purchaseId === purchaseId)
    )
      return true;
  }
  return false;
}

async function settlementReviewChoices(
  tx: Database,
  match: ReturnType<typeof matchBankTransactionToPurchases>,
  transactionId: string,
  actor: ActorContext,
  windowDays: number,
  probe = false,
) {
  if (match.kind === "ambiguous") return match.purchases;
  if (match.kind !== "unique" || probe) return null;
  return (await hasCompetingClaim(
    tx,
    transactionId,
    match.purchase.id,
    actor,
    windowDays,
  ))
    ? [match.purchase]
    : null;
}
async function offerSettlementChoices(
  tx: Database,
  input: {
    ft: typeof financialTransaction.$inferSelect;
    txDate: string;
    matchVendorId: string;
    purchaserId: LedgerPartyId | null;
    conflicting: boolean;
    reviewChoices: BankPurchaseMatchCandidate[];
    candidateRows: (typeof purchase.$inferSelect)[];
    settlementReview: ReconcilePurchaseOrderOptions["settlementReview"];
    unranked?: boolean;
  },
): Promise<ReconcilePurchaseOrderResult> {
  const {
    ft,
    txDate,
    matchVendorId,
    purchaserId,
    conflicting,
    reviewChoices,
    candidateRows,
    settlementReview,
    unranked = false,
  } = input;
  const choices = reviewChoices.toSorted((a, b) => a.id.localeCompare(b.id));
  const candidatePurchaseIds = choices.map((row) => row.id);
  if (settlementReview?.probe)
    return {
      kind: "ambiguous",
      transactionId: ft.id,
      candidatePurchaseIds,
    };
  const settlementReviewKey = digestValue({
    transaction: ft.id,
    account: ft.accountId,
    amount: ft.amount.toString(),
    date: txDate,
    kind: ft.kind,
    status: ft.status,
    vendor: matchVendorId,
    conflicting,
    purchaserId,
    choices: choices.map((row) => [
      row.id,
      row.purchaserId,
      row.date,
      row.statedTotal?.toString(),
      candidateRows.find((candidate) => candidate.id === row.id)
        ?.lifecycleDisposition,
    ]),
  });
  const key = `settlement:purchase:${ft.id}`;
  await upsertNeedsYouQuestion(tx, {
    dedupeKey: key,
    clusterKey: key,
    kind: "duplicate_or_conflict",
    primaryEntity: "financialTransaction",
    primaryEntityId: ft.id,
    primaryShortcode: ft.shortcode,
    memberPartyId: purchaserId,
    prompt: conflicting
      ? "Previous links disagree. Which purchase should keep this transaction?"
      : "Which purchase does this transaction settle?",
    actions: [
      ...choices.map((row) => ({
        id: `link:${row.id}:${settlementReviewKey}`,
        kind: "merge_same" as const,
        label: `Link to ${row.shortcode}`,
        payload: {
          secondaryEntity: "purchase",
          secondaryId: row.id,
          secondaryShortcode: row.shortcode,
        },
      })),
      {
        id: `distinct:${settlementReviewKey}`,
        kind: "keep_distinct",
        label: "None of these",
        payload: { candidateIds: candidatePurchaseIds },
      },
    ],
    metadata: {
      settlementReviewKey,
      conflicting,
      ...(unranked || choices.length > 1 ? { unrankedActions: true } : {}),
      candidates: choices.map((row) => ({
        entity: "purchase",
        id: row.id,
        shortcode: row.shortcode,
        label: row.date,
      })),
    },
  });
  return {
    kind: "ambiguous",
    transactionId: ft.id,
    candidatePurchaseIds,
    settlementReviewKey,
  };
}

async function tryReconsiderObservationForBankLump(
  tx: Database,
  input: {
    obs: typeof sourceOrderObservation.$inferSelect;
    lumpPurchaseId: PurchaseId;
    ft: typeof financialTransaction.$inferSelect;
    actor: ActorContext;
    windowDays: number;
  },
): Promise<ReconcilePurchaseOrderResult | null> {
  const { obs, lumpPurchaseId, ft, actor, windowDays } = input;
  if (isBrowserReviewHeld(obs.extraction)) return null;
  const ctx = await loadObservationReconcileContext(tx, obs);
  if (ctx.kind !== "ready" || ctx.candidate.payments.length < 2) return null;

  const link = await loadPreLinkedOrderState(tx, { ...ctx, observation: obs });
  if (link.kind !== "ready" || link.reimportPriorPurchaseId !== null)
    return null;
  const { linkedPurchaseId, linkedPurchaseIsImplicit, preLinkedPurchase } =
    link;

  const initialBooking = orderBookingInput(ctx.effectiveObs, {
    purchaseDate: preLinkedPurchase?.date ?? null,
    receivedAt: ctx.linkedEmail?.receivedAt ?? null,
  });
  if (
    initialBooking.cancelled ||
    isIncompleteOrderBooking(initialBooking) ||
    initialBooking.policy.unpriced ||
    isForeignCurrency(initialBooking.sourceCurrency) ||
    validateOrderBooking(obs.id, initialBooking)
  ) {
    return null;
  }

  const canonOrderId = canonicalOrderId(ctx.candidate.orderId);
  const sourceOwnership = resolveOrderSourceOwnership({
    ...ctx,
    observation: obs,
    isCancellationEvent: false,
  });
  const provedChargeAnchors = provedOrderChargeAnchors(ctx.candidate);
  const graph = await loadOrderCandidateGraph(tx, {
    observation: obs,
    effectiveVendorId: ctx.effectiveVendorId,
    eventKey: ctx.eventKey,
    linkedPurchaseId,
    canonOrderId,
    orderDate: initialBooking.date,
    provedChargeAnchors,
    windowDays,
    siblingVendorIds: ctx.siblingVendorIds,
  });
  const matchTotalMinor = await resolveOrderMatchTotalMinor(
    tx,
    initialBooking,
    preLinkedPurchase,
  );
  const matched = matchOrderObservation(
    {
      vendorId: ctx.effectiveVendorId,
      siblingVendorIds: ctx.siblingVendorIds,
      canonicalOrderId: canonOrderId,
      date: initialBooking.date,
      totalMinor: matchTotalMinor,
      sourceCurrency: initialBooking.sourceCurrency,
      payments: ctx.candidate.payments,
      provedChargeAnchors,
      purchaserId: sourceOwnership.purchaserId,
      linkedPurchaseId,
      linkedPurchaseIsImplicit,
      distinctPurchaseIds: graph.distinctPurchaseIds,
    },
    graph.matchCandidates,
    windowDays,
    sourceOwnership,
    ctx.scopeDecisions.hasExplicitReceiptTarget,
  );
  if (
    !matched ||
    (matched.match.kind !== "existing_order" &&
      matched.match.kind !== "create_new")
  ) {
    return null;
  }

  let existingSurvivor: BankOrderSetFoldInput["existingSurvivor"] = null;
  if (matched.match.kind === "existing_order") {
    const survivorRow =
      graph.purchaseRowById.get(matched.match.purchase.id) ?? null;
    if (
      !survivorRow ||
      survivorRow.id === lumpPurchaseId ||
      survivorRow.lifecycleDisposition !== "active" ||
      !matched.match.purchase.hasItemizedLines
    ) {
      return null;
    }
    existingSurvivor = {
      row: survivorRow,
      expenses: graph.expensesByPurchase.get(survivorRow.id) ?? [],
      allocs: graph.allocsByPurchase.get(survivorRow.id) ?? [],
    };
  }

  const booking =
    existingSurvivor && existingSurvivor.row.id !== preLinkedPurchase?.id
      ? orderBookingInput(ctx.effectiveObs, {
          purchaseDate: existingSurvivor.row.date,
          receivedAt: ctx.linkedEmail?.receivedAt ?? null,
        })
      : initialBooking;
  if (booking.cancelled || validateOrderBooking(obs.id, booking)) return null;

  const evaluated = await evaluateOrderSettlementSetForObservation(tx, {
    observation: obs,
    effectiveVendorId: ctx.effectiveVendorId,
    vendorRow: ctx.vendorRow,
    eventKey: ctx.eventKey,
    booking,
    candidate: ctx.candidate,
    purchaserId: matched.purchaserId,
    existingSurvivor,
    requiredTransactionId: ft.id,
  });
  if (
    evaluated.plan.kind !== "proved" ||
    !evaluated.orderDate ||
    evaluated.orderTotalMinor === null
  ) {
    return null;
  }

  return foldBankOrderSet(tx, {
    windowDays,
    observation: obs,
    effectiveVendorId: ctx.effectiveVendorId,
    vendorRow: ctx.vendorRow,
    eventKey: ctx.eventKey,
    scopeDecisions: ctx.scopeDecisions,
    vendorAccountId: matched.vendorAccountId,
    purchaserId: matched.purchaserId,
    purchaserOverrideId: matched.purchaserOverrideId,
    canonOrderId,
    booking,
    candidate: ctx.candidate,
    orderDate: evaluated.orderDate,
    orderTotalMinor: evaluated.orderTotalMinor,
    existingSurvivor,
    plan: evaluated.plan,
    actor,
  });
}

async function tryReconsiderBankLumpAllocation(
  tx: Database,
  input: {
    ft: typeof financialTransaction.$inferSelect;
    txDate: string;
    allocation: typeof financialTransactionAllocation.$inferSelect;
    existingAllocCount: number;
    actor: ActorContext;
    windowDays: number;
  },
): Promise<ReconcilePurchaseOrderResult | null> {
  const { ft, txDate, allocation, existingAllocCount, actor, windowDays } =
    input;
  if (
    existingAllocCount !== 1 ||
    ft.status !== "posted" ||
    ft.kind !== "purchase" ||
    ft.amount <= 0n ||
    allocation.amountMinor !== ft.amount
  ) {
    return null;
  }
  const q = repositoryQueries(tx);
  const [lumpPurchase] = await readPurchases(q, [allocation.purchaseId]);
  if (
    !lumpPurchase ||
    lumpPurchase.orderId !== null ||
    lumpPurchase.lifecycleDisposition !== "active"
  ) {
    return null;
  }
  const lumpExpenses = await readExpensesOf(q, [lumpPurchase.id]);
  if (
    lumpExpenses.length !== 1 ||
    lumpExpenses[0]!.lineBasis !== "allocation" ||
    lumpExpenses[0]!.bookingTransactionCode !== ft.shortcode
  ) {
    return null;
  }

  const [account] = await q
    .select()
    .from(financialAccount)
    .where(
      and(eq(financialAccount.id, ft.accountId), notDeleted(financialAccount)),
    )
    .limit(1);
  if (!account) return null;

  const resolvedVendor = await resolveTransactionVendor(tx, ft, account);
  const evidence = await findPaymentEvidenceMatches(
    tx,
    ft,
    account,
    txDate,
    resolvedVendor,
  );
  const targetPurchaseIds = evidence.purchaseIds.filter(
    (id) => id !== lumpPurchase.id,
  );
  const obsFilters = [];
  if (evidence.unlinkedObservationIds.length > 0) {
    obsFilters.push(
      inArray(sourceOrderObservation.id, evidence.unlinkedObservationIds),
    );
  }
  if (targetPurchaseIds.length > 0) {
    obsFilters.push(
      inArray(sourceOrderObservation.purchaseId, targetPurchaseIds),
    );
  }
  if (obsFilters.length === 0) return null;

  const candidateObs = await q
    .select()
    .from(sourceOrderObservation)
    .where(or(...obsFilters));
  for (const obs of candidateObs) {
    const folded = await tryReconsiderObservationForBankLump(tx, {
      obs,
      lumpPurchaseId: lumpPurchase.id,
      ft,
      actor,
      windowDays,
    });
    if (folded) return folded;
  }
  return null;
}

async function tryConvergeUnallocatedBankTxForMultiLegOrder(
  tx: Database,
  input: {
    ft: typeof financialTransaction.$inferSelect;
    account: typeof financialAccount.$inferSelect;
    txDate: string;
    purchaserId: LedgerPartyId | null;
    candidates: readonly BankPurchaseMatchCandidate[];
    candidateRows: readonly (typeof purchase.$inferSelect)[];
    distinctPurchaseIds: ReadonlySet<string>;
    actor: ActorContext;
    windowDays: number;
  },
): Promise<ReconcilePurchaseOrderResult | null> {
  const {
    ft,
    account,
    txDate,
    purchaserId,
    candidates,
    candidateRows,
    distinctPurchaseIds,
    actor,
    windowDays,
  } = input;
  if (ft.kind !== "purchase" || ft.amount <= 0n || candidateRows.length === 0) {
    return null;
  }

  const eligibleCandidates = candidates.filter(
    (c) =>
      !distinctPurchaseIds.has(c.id) &&
      c.lifecycleDisposition === "active" &&
      arePurchasersCompatible(c.purchaserId, purchaserId) &&
      (availableSpendingMinor(c.capacity, ft.amount, ft.id) ?? 0n) >= ft.amount,
  );
  if (eligibleCandidates.length === 0) return null;

  const q = repositoryQueries(tx);
  const eligibleIds = eligibleCandidates.map((c) =>
    parseEntityId("purchase", c.id),
  );
  const boundObs = await loadBoundOrderObservations(tx, eligibleIds);
  if (boundObs.length === 0) return null;

  const charge = chargeMatchRead(ft, account, txDate);
  const rowById = new Map(candidateRows.map((row) => [row.id, row]));
  const matchingByPurchase = new Map<
    PurchaseId,
    {
      purchaseRow: typeof purchase.$inferSelect;
      observation: typeof sourceOrderObservation.$inferSelect;
      signature: string;
    }
  >();
  const inconsistent = new Set<PurchaseId>();

  for (const { observation: obs, repair } of boundObs) {
    if (!obs.purchaseId || isBrowserReviewHeld(obs.extraction)) continue;
    if (obs.extraction.status !== "ready") continue;
    const cand = obs.extraction.candidate;
    if (
      !cand ||
      cand.payments.length < 2 ||
      (repair && !hasIdentifiedReceiptPayments(cand.payments)) ||
      cand.sourceEvent === "cancelled" ||
      cand.sourceEvent === "refunded"
    ) {
      continue;
    }
    const pRow = rowById.get(obs.purchaseId);
    if (!pRow) continue;
    const orderDate = cand.orderedAt?.slice(0, 10) ?? pRow.date;
    if (!orderDate) continue;
    const reads = orderPaymentReads(cand.payments, orderDate, cand);
    if (!reads.some((leg) => matchesPaymentCharge(leg, charge))) continue;
    const signature = JSON.stringify([
      obs.ledgerPartyId,
      cand.currency,
      cand.printedGrandTotal ?? null,
      normalizedPaymentsSignature(cand.payments),
      reads.map(({ chargedAt }) => chargedAt?.toISOString() ?? "").sort(),
    ]);
    const previous = matchingByPurchase.get(pRow.id);
    if (previous && previous.signature !== signature) inconsistent.add(pRow.id);
    if (!previous || obs.id < previous.observation.id) {
      matchingByPurchase.set(pRow.id, {
        purchaseRow: pRow,
        observation: obs,
        signature,
      });
    }
  }

  if (matchingByPurchase.size === 0) return null;
  if (matchingByPurchase.size > 1) {
    return {
      kind: "ambiguous",
      transactionId: ft.id,
      candidatePurchaseIds: [...matchingByPurchase.keys()],
    };
  }

  const matchedEntry = [...matchingByPurchase.values()][0]!;
  const { purchaseRow, observation } = matchedEntry;
  if (inconsistent.has(purchaseRow.id)) {
    return { kind: "noop", reason: "awaiting_complete_payment_proof" };
  }
  const ctx = await loadObservationReconcileContext(tx, observation);
  if (ctx.kind !== "ready") {
    // An undone order explains nothing, so the charge books by its own rules.
    if (ctx.kind === "conflict" || ctx.reason === ITEMIZATION_UNDONE)
      return null;
    return { kind: "noop", reason: "awaiting_complete_payment_proof" };
  }
  const [survivorExpenses, survivorAllocs] = await Promise.all([
    readExpensesOf(q, [purchaseRow.id]),
    readAllocationsOf(q, [purchaseRow.id]),
  ]);
  const existingSurvivor = {
    row: purchaseRow,
    expenses: survivorExpenses,
    allocs: survivorAllocs,
  };
  const booking = orderBookingInput(ctx.effectiveObs, {
    purchaseDate: purchaseRow.date,
    receivedAt: ctx.linkedEmail?.receivedAt ?? null,
  });
  if (validateOrderBooking(observation.id, booking)) {
    return { kind: "noop", reason: "awaiting_complete_payment_proof" };
  }

  const canonOrderId = canonicalOrderId(ctx.candidate.orderId);
  const sourceOwnership = resolveOrderSourceOwnership({
    ...ctx,
    observation: observation,
    isCancellationEvent: false,
  });

  const evaluated = await evaluateOrderSettlementSetForObservation(tx, {
    observation,
    effectiveVendorId: ctx.effectiveVendorId,
    vendorRow: ctx.vendorRow,
    eventKey: ctx.eventKey,
    booking,
    candidate: ctx.candidate,
    purchaserId: sourceOwnership.purchaserId,
    existingSurvivor,
    requiredTransactionId: ft.id,
  });

  if (evaluated.plan.kind === "incomplete") {
    return { kind: "noop", reason: "awaiting_complete_payment_proof" };
  }
  if (evaluated.plan.kind === "ambiguous") {
    return {
      kind: "ambiguous",
      transactionId: ft.id,
      candidatePurchaseIds: [purchaseRow.id],
    };
  }
  if (evaluated.plan.kind === "conflict") {
    return {
      kind: "conservation_mismatch",
      reason: evaluated.plan.reason,
      purchaseId: purchaseRow.id,
      transactionId: ft.id,
      expectedMinor: evaluated.orderTotalMinor,
      actualMinor: ft.amount,
    };
  }
  if (!evaluated.orderDate || evaluated.orderTotalMinor === null) {
    return { kind: "noop", reason: "awaiting_complete_payment_proof" };
  }

  const result = await foldBankOrderSet(tx, {
    windowDays,
    observation,
    effectiveVendorId: ctx.effectiveVendorId,
    vendorRow: ctx.vendorRow,
    eventKey: ctx.eventKey,
    scopeDecisions: ctx.scopeDecisions,
    vendorAccountId: sourceOwnership.vendorAccountId,
    purchaserId: sourceOwnership.purchaserId,
    purchaserOverrideId: sourceOwnership.purchaserOverrideId,
    canonOrderId,
    booking,
    candidate: ctx.candidate,
    orderDate: evaluated.orderDate,
    orderTotalMinor: evaluated.orderTotalMinor,
    existingSurvivor,
    plan: evaluated.plan,
    actor,
  });
  if (result.kind === "allocated_existing") {
    const [txAlloc] = await q
      .select({ id: financialTransactionAllocation.id })
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, ft.id),
          eq(financialTransactionAllocation.purchaseId, purchaseRow.id),
          notDeleted(financialTransactionAllocation),
        ),
      )
      .limit(1);
    return {
      ...result,
      transactionId: ft.id,
      allocationId: txAlloc?.id ?? result.allocationId,
    };
  }
  return result;
}

async function bankTxConfirmsPurchaseMerchant(
  tx: Database,
  ft: typeof financialTransaction.$inferSelect,
  resolvedVendor: typeof vendor.$inferSelect | null,
  purchaseVendorId: VendorId,
): Promise<boolean> {
  if (resolvedVendor?.id === purchaseVendorId) return true;
  const [targetVendor] = await repositoryQueries(tx)
    .select({ name: vendor.name, aliases: vendor.aliases })
    .from(vendor)
    .where(and(eq(vendor.id, purchaseVendorId), notDeleted(vendor)))
    .limit(1);
  return (
    targetVendor !== undefined &&
    merchantTextNamesVendor(ft.merchant, ft.rawDescription, [
      targetVendor.name,
      ...(targetVendor.aliases ?? []),
    ])
  );
}

async function loadPurchaseAndOrderObservations(
  tx: Database,
  purchaseId: PurchaseId,
  purchaseRow: typeof purchase.$inferSelect | null,
): Promise<Array<typeof sourceOrderObservation.$inferSelect>> {
  const linkedObs = await repositoryQueries(tx)
    .select()
    .from(sourceOrderObservation)
    .where(eq(sourceOrderObservation.purchaseId, purchaseId));
  const orderToken = purchaseRow?.orderId
    ? normalizeOrderKey(purchaseRow.orderId)
    : null;
  if (!purchaseRow || !orderToken) return linkedObs;
  const siblingVendorIds = await loadSiblingVendorIds(tx, purchaseRow.vendorId);
  const vendorIds = [purchaseRow.vendorId, ...siblingVendorIds];
  const orderKeys = vendorIds.flatMap((vendorId) => [
    `order:vendor:${vendorId}:${orderToken}`,
    `order-identity:${vendorId}:${orderToken}`,
  ]);
  const named = await orderObservationsNaming(tx, orderKeys);
  const byId = new Map<string, typeof sourceOrderObservation.$inferSelect>(
    linkedObs.map((obs) => [obs.id, obs]),
  );
  for (const { observation } of named) {
    if (
      observation.purchaseId !== null &&
      observation.purchaseId !== purchaseId
    ) {
      continue;
    }
    byId.set(observation.id, observation);
  }
  return [...byId.values()];
}

async function findBlockingCancelledRestorationObservation(
  tx: Database,
  row: typeof purchase.$inferSelect,
  ft: typeof financialTransaction.$inferSelect,
): Promise<ReconcilePurchaseOrderResult | null> {
  const orderObs = await loadPurchaseAndOrderObservations(tx, row.id, row);
  for (const obs of orderObs) {
    if (isBrowserReviewHeld(obs.extraction)) {
      return { kind: "noop", reason: "awaiting_restoration_proof" };
    }
    if (obs.extraction.status !== "ready") continue;
    const candidate = obs.extraction.candidate;
    if (
      !candidate ||
      candidate.sourceEvent === "cancelled" ||
      candidate.sourceEvent === "refunded"
    ) {
      continue;
    }
    const paymentSum = sumMinor(
      candidate.payments.map((payment) => moneyToMinor(payment.amount)),
    );
    const multiplePayments = candidate.payments.length >= 2;
    if (multiplePayments && paymentSum === ft.amount)
      return { kind: "noop", reason: "awaiting_restoration_proof" };
    const obsTotalMinor = multiplePayments
      ? null
      : orderBookingInput(obs, { purchaseDate: row.date, receivedAt: null })
          .totalMinor;
    const conflictingMinor =
      candidate.payments.length > 0 && paymentSum !== ft.amount
        ? paymentSum
        : obsTotalMinor !== null && obsTotalMinor !== ft.amount
          ? obsTotalMinor
          : null;
    if (conflictingMinor !== null) {
      return {
        kind: "conservation_mismatch",
        reason: "cancelled_order_reinstatement_mismatch",
        purchaseId: row.id,
        transactionId: ft.id,
        observationId: obs.id,
        expectedMinor: ft.amount,
        actualMinor: conflictingMinor,
      };
    }
  }
  return null;
}

async function tryRouteUniqueBankMatchThroughMultiLegPlanner(
  tx: Database,
  input: {
    ft: typeof financialTransaction.$inferSelect;
    account: typeof financialAccount.$inferSelect;
    txDate: string;
    purchaserId: LedgerPartyId | null;
    target: BankPurchaseMatchCandidate;
    candidateRows: readonly (typeof purchase.$inferSelect)[];
    distinctPurchaseIds: ReadonlySet<string>;
    actor: ActorContext;
    windowDays: number;
  },
): Promise<ReconcilePurchaseOrderResult | null> {
  const {
    ft,
    account,
    txDate,
    purchaserId,
    target,
    candidateRows,
    distinctPurchaseIds,
    actor,
    windowDays,
  } = input;
  if (ft.amount <= 0n) return null;
  const targetId = parseEntityId("purchase", target.id);
  const targetRow = candidateRows.find((r) => r.id === target.id) ?? null;
  const hasExistingSameDirectionAlloc =
    target.previouslySettledSameDirectionMinor > 0n;
  const targetObs = await loadPurchaseAndOrderObservations(
    tx,
    targetId,
    targetRow,
  );
  const multiLegObservations = targetObs.filter(
    (obs) =>
      !isBrowserReviewHeld(obs.extraction) &&
      obs.extraction.status === "ready" &&
      obs.extraction.candidate != null &&
      obs.extraction.candidate.payments.length >= 2 &&
      obs.extraction.candidate.sourceEvent !== "cancelled" &&
      obs.extraction.candidate.sourceEvent !== "refunded",
  );
  const hasMultiLegObs = (
    await Promise.all(
      multiLegObservations.map(
        async (obs) =>
          hasIdentifiedReceiptPayments(obs.extraction.candidate!.payments) ||
          !(await isReceiptRepairObservation(tx, obs)),
      ),
    )
  ).some(Boolean);
  if (!hasMultiLegObs && !hasExistingSameDirectionAlloc) return null;
  if (ft.kind !== "purchase") {
    return {
      kind: "noop",
      reason: "unsupported_multi_leg_transaction_kind",
    };
  }
  if (targetRow?.lifecycleDisposition === "cancelled") {
    const blocked = await findBlockingCancelledRestorationObservation(
      tx,
      targetRow,
      ft,
    );
    if (blocked) return blocked;
  }
  const multiLegOutcome = await tryConvergeUnallocatedBankTxForMultiLegOrder(
    tx,
    {
      ft,
      account,
      txDate,
      purchaserId,
      candidates: [target],
      candidateRows: candidateRows.filter((r) => r.id === target.id),
      distinctPurchaseIds,
      actor,
      windowDays,
    },
  );
  return (
    multiLegOutcome ?? {
      kind: "noop",
      reason: "awaiting_complete_payment_proof",
    }
  );
}

const GROUPED_DUPLICATE_DEDUPE_PREFIX = "settlement:order-duplicates:";
const GROUPED_DUPLICATE_RECONCILE_SLOT_PREFIX = `${DUPLICATE_FOLD_FIELD}:`;

export const groupedDuplicateDedupeKey = (
  orderPurchaseId: string,
  reviewDigest: string,
): string =>
  `${GROUPED_DUPLICATE_DEDUPE_PREFIX}${orderPurchaseId}:${reviewDigest.slice(0, 16)}`;

export type GroupedDuplicateSettlementReviewResult =
  | { kind: "noop"; reason: "no_duplicate_settlement_candidates" }
  | {
      kind: "review_opened";
      orderPurchaseId: string;
      reviewDigest: string;
      dedupeKey: string;
      opened: boolean;
      candidateCount: number;
      offeredCandidateKeys: string[];
      subsetSearchOverflow: boolean;
    };

function openGroupedReviewForOrder(orderPurchaseId: string) {
  const legacyKey = `${GROUPED_DUPLICATE_DEDUPE_PREFIX}${orderPurchaseId}`;
  const versionedPrefix = `${GROUPED_DUPLICATE_DEDUPE_PREFIX}${orderPurchaseId}:%`;
  return and(
    eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
    or(
      eq(needsYouQuestion.dedupeKey, legacyKey),
      like(needsYouQuestion.dedupeKey, versionedPrefix),
    ),
  );
}

function isDelegatedSettlement(actor: ActorContext) {
  return actor.agentId?.startsWith("pi:") === true && !!piPublicationCheck();
}

// A bank allocation changes the remaining order balance. Recompute an open
// review under the money lock so partial payments retain valid choices.
export async function refreshAllocatedOrderReview(
  tx: Database,
  orderPurchaseId: string,
  directOnly = false,
) {
  const [open] = await repositoryQueries(tx)
    .select({ id: needsYouQuestion.id })
    .from(needsYouQuestion)
    .where(openGroupedReviewForOrder(orderPurchaseId))
    .limit(1);
  if (!open) return;
  // A Mail claim cannot decide which competing payments funded the order.
  // Refuse inside the money transaction so the allocation rolls back too.
  if (directOnly)
    throw createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      "Review the competing payments before linking this charge.",
    );
  await openGroupedDuplicateSettlementReview(tx, orderPurchaseId);
}

async function deleteOpenGroupedDuplicateReviewsForOrder(
  tx: Database,
  orderPurchaseId: string,
): Promise<void> {
  await repositoryQueries(tx)
    .delete(needsYouQuestion)
    .where(openGroupedReviewForOrder(orderPurchaseId));
}

async function dismissOpenGroupedDuplicateReviewsForOrder(
  tx: Database,
  orderPurchaseId: string,
  keepDedupeKey?: string,
): Promise<void> {
  const conditions = [openGroupedReviewForOrder(orderPurchaseId)];
  if (keepDedupeKey) {
    conditions.push(ne(needsYouQuestion.dedupeKey, keepDedupeKey));
  }
  await repositoryQueries(tx)
    .update(needsYouQuestion)
    .set({
      status: needsYouQuestionStatus.enum.dismissed,
      updatedAt: new Date(),
    })
    .where(and(...conditions));
}

/**
 * Dismisses open grouped duplicate-settlement cards whose order no longer has
 * live grouped candidates or whose live digest moved to a newer version.
 */
export async function dismissStaleGroupedDuplicateSettlementReviews(
  db: Database,
): Promise<number> {
  const q = repositoryQueries(db);
  const openRows = await q
    .select({
      id: needsYouQuestion.id,
      dedupeKey: needsYouQuestion.dedupeKey,
      primaryEntityId: needsYouQuestion.primaryEntityId,
    })
    .from(needsYouQuestion)
    .where(
      and(
        eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        like(needsYouQuestion.dedupeKey, `${GROUPED_DUPLICATE_DEDUPE_PREFIX}%`),
      ),
    );
  if (openRows.length === 0) return 0;

  const liveGroups = await findUnsettledOrdersWithBankDuplicatesDetailed(db);
  const expectedKeyByOrder = new Map(
    liveGroups.map((group) => [
      group.orderUuid,
      groupedDuplicateDedupeKey(group.orderUuid, group.item.reviewDigest),
    ]),
  );
  const staleIds = openRows
    .filter(
      (row) => expectedKeyByOrder.get(row.primaryEntityId) !== row.dedupeKey,
    )
    .map((row) => row.id);
  if (staleIds.length === 0) return 0;

  const dismissed = await q
    .update(needsYouQuestion)
    .set({
      status: needsYouQuestionStatus.enum.dismissed,
      updatedAt: new Date(),
    })
    .where(
      and(
        inArray(needsYouQuestion.id, staleIds),
        eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
      ),
    )
    .returning({ id: needsYouQuestion.id });
  return dismissed.length;
}

/**
 * Materializes or refreshes grouped duplicate-settlement review cards for any
 * unsettled itemized order that references `lumpPurchaseId` as a candidate.
 */
async function materializeGroupedDuplicateReviewsForLump(
  tx: Database,
  lumpPurchaseId: string,
): Promise<void> {
  const groups = await findUnsettledOrdersWithBankDuplicatesDetailed(tx);
  for (const group of groups) {
    const referencesLump =
      [...group.lumpUuidsByShortcode.values()].includes(lumpPurchaseId) ||
      group.overflowLumps.some((lump) => lump.id === lumpPurchaseId);
    if (referencesLump) {
      await openGroupedDuplicateSettlementReview(tx, group.orderUuid, {
        group,
      });
    }
  }
}

/**
 * Opens or refreshes a digest-validated `NeedsYouQuestion` for an unsettled or
 * partially settled order Purchase with grouped duplicate-settlement candidates.
 * Uses a graph-scoped dedupe key so materially new candidate graphs can open a
 * fresh review while answered/dismissed identical graphs stay quiet. Offers
 * final-receipt retrieval, evidence-backed reconciliation (for exact-capacity
 * candidates only — never manufacturing USD adjustments), per-group keep
 * distinct (when multiple candidates exist), and keep all distinct.
 */
export async function openGroupedDuplicateSettlementReview(
  tx: Database,
  orderPurchaseId: string,
  options?: {
    config?: GroupedDuplicateSettlementConfig;
    probe?: boolean;
    /** The order's group, when the caller has just read them all. */
    group?: GroupedDuplicateSettlementResult;
  },
): Promise<GroupedDuplicateSettlementReviewResult> {
  const group =
    options?.group ??
    (
      await findUnsettledOrdersWithBankDuplicatesDetailed(tx, {
        orderPurchaseId,
        config: options?.config,
      })
    )[0];
  if (!group) {
    if (!options?.probe) {
      await dismissOpenGroupedDuplicateReviewsForOrder(tx, orderPurchaseId);
    }
    return { kind: "noop", reason: "no_duplicate_settlement_candidates" };
  }
  const { item } = group;
  const dedupeKey = groupedDuplicateDedupeKey(
    group.orderUuid,
    item.reviewDigest,
  );

  let offeredCandidates = item.candidates;
  let corroboratedBlocked = false;
  if (group.isEmpty) {
    const corroboratedCandidates = item.candidates.filter((candidate) =>
      candidate.evidenceReasons.includes("order_corroborated"),
    );
    const otherCandidates = item.candidates.filter(
      (candidate) => !candidate.evidenceReasons.includes("order_corroborated"),
    );
    const rehearsalPassed = new Set<string>();
    for (const candidate of corroboratedCandidates) {
      if (
        await wouldReconcile(tx, group, candidate.candidateKey, {
          config: options?.config,
        })
      ) {
        rehearsalPassed.add(candidate.candidateKey);
      } else {
        corroboratedBlocked = true;
      }
    }
    // If a corroborated candidate is blocked from folding, never silently
    // promote weaker uncorroborated charges in its place.
    if (!corroboratedBlocked) {
      for (const candidate of otherCandidates) {
        if (
          await wouldReconcile(tx, group, candidate.candidateKey, {
            corroboratedAlternativesVerified: true,
            config: options?.config,
          })
        ) {
          rehearsalPassed.add(candidate.candidateKey);
        }
      }
    }
    offeredCandidates = item.candidates.filter((candidate) =>
      rehearsalPassed.has(candidate.candidateKey),
    );
    if (!offeredCandidates.length) {
      if (!options?.probe) {
        await deleteOpenGroupedDuplicateReviewsForOrder(tx, orderPurchaseId);
      }
      return { kind: "noop", reason: "no_duplicate_settlement_candidates" };
    }
  }

  const offeredSubsetOverflow = corroboratedBlocked
    ? false
    : item.subsetSearchOverflow;
  const offeredCompetingCount =
    offeredCandidates.length === item.candidates.length && !corroboratedBlocked
      ? item.competingCandidateCount
      : offeredCandidates.length;
  const offeredAmbiguityReasons = summarizeAmbiguityAndActions(
    offeredCandidates,
    offeredCompetingCount,
    offeredSubsetOverflow,
  ).ambiguityReasons;

  const result = {
    kind: "review_opened" as const,
    orderPurchaseId: group.orderUuid,
    reviewDigest: item.reviewDigest,
    dedupeKey,
    candidateCount: offeredCandidates.length,
    offeredCandidateKeys: offeredCandidates.map(
      (candidate) => candidate.candidateKey,
    ),
    subsetSearchOverflow: offeredSubsetOverflow,
  };
  if (options?.probe) return { ...result, opened: false };

  const singleCorroboratedEmptyMatch =
    group.isEmpty &&
    offeredCandidates.length === 1 &&
    offeredCandidates[0]!.evidenceReasons.includes("order_corroborated");
  const unrankedActions =
    (group.isEmpty && !singleCorroboratedEmptyMatch) ||
    offeredCandidates.length > 1;

  const [orderHeader] = await repositoryQueries(tx)
    .select({
      purchaserOverrideId: purchase.purchaserOverrideId,
      vendorAccountId: purchase.vendorAccountId,
    })
    .from(purchase)
    .where(
      and(
        eq(purchase.id, parseEntityId("purchase", group.orderUuid)),
        notDeleted(purchase),
      ),
    )
    .limit(1);
  let memberPartyId: LedgerPartyId | null =
    orderHeader?.purchaserOverrideId ?? null;
  if (!memberPartyId && orderHeader?.vendorAccountId) {
    const owners = await loadVendorAccountOwners(tx, [
      orderHeader.vendorAccountId,
    ]);
    memberPartyId = owners.get(orderHeader.vendorAccountId) ?? null;
  }

  const { candidateRecords, actions } = buildGroupedDuplicateReviewActions(
    group,
    offeredCandidates,
  );

  await dismissOpenGroupedDuplicateReviewsForOrder(
    tx,
    group.orderUuid,
    dedupeKey,
  );
  const upserted = await upsertNeedsYouQuestion(tx, {
    dedupeKey,
    clusterKey: `${GROUPED_DUPLICATE_DEDUPE_PREFIX}${group.orderUuid}`,
    kind: "duplicate_or_conflict",
    primaryEntity: "purchase",
    primaryEntityId: group.orderUuid,
    primaryShortcode: item.orderPurchaseId,
    memberPartyId,
    prompt: item.description,
    actions,
    metadata: {
      duplicateSettlementReviewKey: item.reviewDigest,
      orderTotalMinor: item.orderTotalMinor,
      settledMinor: item.settledMinor,
      remainingCapacityMinor: item.remainingCapacityMinor,
      isPartiallySettled: item.isPartiallySettled,
      subsetSearchOverflow: offeredSubsetOverflow,
      ambiguityReasons: offeredAmbiguityReasons,
      ...(unrankedActions ? { unrankedActions: true } : {}),
      candidates: candidateRecords,
      candidateGroups: offeredCandidates,
    },
  });

  return { ...result, opened: upserted !== null };
}

/**
 * Pure builder for grouped duplicate-settlement `NeedsYouQuestion` actions and
 * candidate record metadata. Offers per-group `Keep <codes> distinct` whenever
 * >= 2 enumerated groups compete OR 1 enumerated group coexists with overflow
 * lumps, alongside `"Keep all distinct"` (or `"Keep distinct"` for a single
 * non-overflow lump).
 */
export function buildGroupedDuplicateReviewActions(
  group: GroupedDuplicateSettlementResult,
  offeredCandidates = group.item.candidates,
): {
  candidateRecords: {
    entity: "purchase";
    id: string;
    shortcode: string;
    label: string;
  }[];
  actions: [...Parameters<typeof upsertNeedsYouQuestion>[1]["actions"]];
} {
  const { item, lumpUuidsByShortcode, overflowLumps } = group;
  const uniqueLumps = new Map<
    string,
    { entity: "purchase"; id: string; shortcode: string; label: string }
  >();
  const addLump = (
    id: string,
    shortcode: string,
    lump: { vendorName: string; amountMinor: number; date: string },
  ) => {
    if (uniqueLumps.has(id)) return;
    uniqueLumps.set(id, {
      entity: "purchase",
      id,
      shortcode,
      label: `${lump.vendorName} · ${formatCurrency(lump.amountMinor / 100, 2, { fixedCents: true })} · ${lump.date}`,
    });
  };
  for (const candidate of offeredCandidates) {
    for (const lump of candidate.lumps) {
      const uuid = lumpUuidsByShortcode.get(lump.purchaseId);
      if (uuid) addLump(uuid, lump.purchaseId, lump);
    }
  }
  // An empty order's member refuses only what the card shows.
  if (!group.isEmpty)
    for (const lump of overflowLumps) addLump(lump.id, lump.shortcode, lump);
  const candidateRecords = [...uniqueLumps.values()].toSorted((a, b) =>
    a.shortcode.localeCompare(b.shortcode),
  );
  const allLumpUuids = candidateRecords.map((c) => c.id);

  const actions: [...Parameters<typeof upsertNeedsYouQuestion>[1]["actions"]] =
    group.isEmpty
      ? []
      : [
          {
            id: `receipt:${group.orderUuid}:${item.reviewDigest}`,
            kind: "upload_evidence",
            label: "Retrieve final receipt",
            payload: {
              orderPurchaseId: item.orderPurchaseId,
              reviewDigest: item.reviewDigest,
            },
          },
        ];

  const paidBy = ({
    bankTotalMinor,
    lumps,
    evidenceReasons,
  }: (typeof offeredCandidates)[number]) => {
    const base = `Paid by ${formatCurrency(bankTotalMinor / 100, 2, { fixedCents: true })} on ${lumps[0]!.date}`;
    if (evidenceReasons.includes("exact_amount")) {
      return `${base}, the total in its mail`;
    }
    if (
      evidenceReasons.includes("order_corroborated") &&
      item.orderTotalMinor !== null &&
      bankTotalMinor !== item.orderTotalMinor
    ) {
      return `${base} (mail says ${formatCurrency(item.orderTotalMinor / 100, 2, { fixedCents: true })})`;
    }
    if (evidenceReasons.includes("order_corroborated")) {
      return `${base}, matching this order`;
    }
    return base;
  };
  const equals = countBy(offeredCandidates, paidBy);
  for (const candidate of offeredCandidates) {
    if (candidate.signedDeltaMinor !== 0) continue;
    const lumpUuids = candidate.bankPurchaseIds.flatMap((code) => {
      const uuid = lumpUuidsByShortcode.get(code);
      return uuid ? [uuid] : [];
    });
    if (lumpUuids.length !== candidate.bankPurchaseIds.length) continue;
    const codes = candidate.bankPurchaseIds.join(" + ");
    const label = group.isEmpty
      ? `${paidBy(candidate)}${equals[paidBy(candidate)]! > 1 ? ` (${codes})` : ""}`
      : candidate.requiresNonConfirmingMerchant
        ? `Link cross-vendor ${codes} (keep Vendors separate)`
        : candidate.isMultiLump
          ? `Reconcile ${candidate.bankPurchaseIds.length} lumps (${codes})`
          : `Reconcile with ${codes}`;
    actions.push({
      id: `reconcile:${candidate.candidateKey}:${item.reviewDigest}`,
      kind: "merge_same",
      label,
      payload: {
        secondaryEntity: "purchase",
        secondaryId: lumpUuids[0]!,
        secondaryShortcode: candidate.bankPurchaseIds[0]!,
        candidateKey: candidate.candidateKey,
        candidatePurchaseIds: lumpUuids,
        candidateShortcodes: candidate.bankPurchaseIds,
        requiresNonConfirmingMerchant: candidate.requiresNonConfirmingMerchant,
        reviewDigest: item.reviewDigest,
      },
    });
  }

  const offerPerGroupDistinct =
    !group.isEmpty &&
    (offeredCandidates.length >= 2 ||
      (offeredCandidates.length === 1 && overflowLumps.length > 0));
  if (offerPerGroupDistinct) {
    for (const candidate of offeredCandidates) {
      const lumpUuids = candidate.bankPurchaseIds.flatMap((code) => {
        const uuid = lumpUuidsByShortcode.get(code);
        return uuid ? [uuid] : [];
      });
      if (lumpUuids.length === 0) continue;
      const codes = candidate.bankPurchaseIds.join(" + ");
      actions.push({
        id: `distinct:${candidate.candidateKey}:${item.reviewDigest}`,
        kind: "keep_distinct",
        label: `Keep ${codes} distinct`,
        payload: {
          candidateIds: lumpUuids,
          candidateKey: candidate.candidateKey,
          reviewDigest: item.reviewDigest,
        },
      });
    }
  }

  if (allLumpUuids.length > 0) {
    const offeredTag = digestValue(
      offeredCandidates
        .map((candidate) => candidate.candidateKey)
        .toSorted((a, b) => a.localeCompare(b)),
    ).slice(0, 12);
    actions.push({
      id: `distinct:${group.orderUuid}:${item.reviewDigest}:${offeredTag}`,
      kind: "keep_distinct",
      label: group.isEmpty
        ? "None of these"
        : offerPerGroupDistinct || allLumpUuids.length > 1
          ? "Keep all distinct"
          : "Keep distinct",
      payload: {
        candidateIds: allLumpUuids,
        reviewDigest: item.reviewDigest,
      },
    });
  }

  return { candidateRecords, actions };
}

/** The program a fold receipt recorded for its survivor; undefined on an older receipt. */
const restoredPointsAccountId = (id: string | null | undefined) =>
  id ? parseEntityId("financialAccount", id) : id === null ? null : undefined;

const groupedReconcileUndoReceiptSchema = z.object({
  reconcileId: z.uuid(),
  orderPurchaseId: z.uuid(),
  orderShortcode: z.string().min(1),
  afterDigest: z.hash("sha256"),
  orderBefore: z.object({
    vendorAccountId: z.string().nullable(),
    purchaserOverrideId: z.string().nullable(),
    defaultProjectId: z.string().nullable(),
    defaultTrade: tradeSchema.nullable(),
    spendingCategoryId: z.string().nullable(),
    spendingCategoryOrigin: z.enum(["legacy", "manual", "source"]),
    itemizationExpectation: z
      .enum(["required", "not_expected", "unknown"])
      .nullable(),
    statedTotalMinor: z.string().nullable(),
    displayLabel: z.string().nullable(),
    notes: z.string().nullable(),
    date: z.string().nullable(),
    sourceCurrency: z.string().nullable(),
    sourceStatedTotalMinor: z.number().int().nullable(),
    fxStatus: fxStatusSchema.nullable(),
    fxRate: z.number().nullable(),
    fxRateDate: z.string().nullable(),
    // Absent on receipts from before Purchases recorded points.
    pointsAccountId: z.string().nullable().optional(),
    pointsUsed: z.number().int().nullable().optional(),
  }),
  orderExpensesBefore: z
    .array(
      z.object({
        id: z.uuid(),
        costMinor: z.string().nullable(),
        retiredByFxSnap: z.boolean().optional(),
        attributionIds: z.array(z.string()).optional(),
      }),
    )
    .optional(),
  survivorExistingImageIds: z.array(z.string()),
  /** What the fold may write on the line that an empty order takes over. */
  joinedLineBefore: z
    .object({
      projectId: z
        .uuid()
        .transform((id) => parseEntityId("project", id))
        .nullable(),
      outingId: z
        .uuid()
        .transform((id) => parseEntityId("outing", id))
        .nullable(),
      trade: tradeSchema.nullable(),
    })
    .optional(),
  donors: z.array(
    z.object({
      lumpId: z.uuid(),
      lumpShortcode: z.string().min(1),
      expenseId: z.uuid(),
      expenseAttributionIds: z.array(z.uuid()).default([]),
      allocationId: z.uuid(),
      transactionId: z.uuid(),
      originalConfirmsMerchant: z.boolean(),
      nextConfirmsMerchant: z.boolean(),
      amountMinor: z.string(),
      attachmentIds: z.array(z.string()),
      attachmentImageIds: z.array(z.string()),
      emailLinkIds: z.array(z.string()),
      shipmentIds: z.array(z.uuid()).optional(),
      redirectedEntityIds: z.array(z.uuid()).default([]),
      identityDecisionId: z.uuid().optional(),
    }),
  ),
});

const groupedReconcileUndoneResultSchema = z.object({
  reconcileId: z.uuid(),
  orderPurchaseId: z.uuid(),
  orderShortcode: z.string().min(1),
  restoredBankPurchaseIds: z.array(z.string()),
  restoredAllocations: z.number().int().nonnegative(),
});

const groupedReconcileUndoneReceiptSchema = z.object({
  reconcileId: z.uuid(),
  undone: z.literal(true),
  result: groupedReconcileUndoneResultSchema,
});

type PreFoldSurvivorExpense = NonNullable<
  z.infer<typeof groupedReconcileUndoReceiptSchema>["orderExpensesBefore"]
>[number];

/**
 * Diff pre-fold survivor/order Expenses against post-FX-snap state so undo
 * receipts record ONLY expenses whose cost changed or that were retired by
 * the inline FX snap — never touching unaffected expenses or resurrecting
 * superseded attributions on live expenses.
 */
async function captureFxAffectedSurvivorExpenses(
  q: ReturnType<typeof repositoryQueries>,
  preExpenses: readonly { id: ExpenseId; cost: bigint | null }[],
  preAttributions: readonly { id: string; expenseId: ExpenseId }[],
): Promise<PreFoldSurvivorExpense[]> {
  if (preExpenses.length === 0) return [];
  const ids = preExpenses.map((row) => row.id);
  const postRows = await q
    .select({
      id: expense.id,
      cost: expense.cost,
      deletedAt: expense.deletedAt,
    })
    .from(expense)
    .where(inArray(expense.id, ids));
  const postById = new Map(postRows.map((row) => [row.id, row]));
  const result: PreFoldSurvivorExpense[] = [];
  for (const pre of preExpenses) {
    const post = postById.get(pre.id);
    if (!post) continue;
    const retiredByFxSnap = post.deletedAt !== null;
    const costChanged = post.cost !== pre.cost;
    if (!retiredByFxSnap && !costChanged) continue;
    result.push({
      id: pre.id,
      costMinor: pre.cost === null ? null : pre.cost.toString(),
      ...(retiredByFxSnap
        ? {
            retiredByFxSnap: true,
            attributionIds: preAttributions
              .filter((attr) => attr.expenseId === pre.id)
              .map((attr) => attr.id),
          }
        : {}),
    });
  }
  return result;
}

/**
 * Restore pre-fold survivor/order Expenses after undoing a fold whose inline
 * FX snap re-priced foreign lines or retired redundant USD lump lines.
 * Only rows explicitly flagged `retiredByFxSnap` are un-retired (`Expense`,
 * `Entity`, `SearchDocument`, and `ExpenseAttribution`); non-retired expenses
 * only have their `cost` restored so post-fold attribution edits on live
 * expenses are never resurrected.
 */
async function restorePreFoldSurvivorExpenses(
  tx: RepositoryQueryInput,
  priorExpenses: readonly PreFoldSurvivorExpense[],
  now: Date,
): Promise<void> {
  if (priorExpenses.length === 0) return;
  const q = repositoryQueries(tx);
  const retiredIds: ExpenseId[] = [];
  const retiredAttributionIds: string[] = [];
  for (const prior of priorExpenses) {
    const expenseId = parseEntityId("expense", prior.id);
    if (prior.retiredByFxSnap) {
      retiredIds.push(expenseId);
      if (prior.attributionIds?.length) {
        retiredAttributionIds.push(...prior.attributionIds);
      }
    }
    await q
      .update(expense)
      .set({
        cost: prior.costMinor === null ? null : BigInt(prior.costMinor),
        updatedAt: now,
        ...(prior.retiredByFxSnap ? { deletedAt: null } : {}),
      })
      .where(eq(expense.id, expenseId));
  }
  if (retiredIds.length > 0) {
    await restoreEntityIdentities(tx, retiredIds);
    await q
      .update(searchDocument)
      .set({ deletedAt: null })
      .where(
        and(
          eq(searchDocument.entityKind, "expense"),
          inArray(searchDocument.entityId, retiredIds),
        ),
      );
  }
  if (retiredAttributionIds.length > 0) {
    await q
      .update(expenseAttribution)
      .set({ deletedAt: null, updatedAt: now })
      .where(
        sql`${expenseAttribution.id} = ANY(${columnArrayParam(retiredAttributionIds)})`,
      );
  }
}

/** Keep a line in the outing it is in, before another Purchase takes it over. */
async function pinEffectiveOuting(
  tx: DrizzleTransaction,
  expenseId: ExpenseId,
  order: Pick<typeof purchase.$inferSelect, "defaultOutingId">,
) {
  const isLine = eq(expense.id, expenseId);
  const [line] = await tx
    .select({ outingId: effectiveExpenseOutingSql() })
    .from(expense)
    .where(isLine);
  if (line?.outingId)
    await updatePurchaseEventWhere(tx, "expense", line, isLine);
  else if (order.defaultOutingId)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "This order belongs to an outing and the charge does not. Give the charge the same outing first.",
    );
}

async function computeGroupedReconcileUndoDigest(
  tx: Database,
  ids: {
    orderId: PurchaseId;
    lumpIds: readonly PurchaseId[];
    expenseIds: readonly ExpenseId[];
    allocationIds: readonly string[];
    transactionIds: readonly FinancialTransactionId[];
    emailLinkIds: readonly string[];
    shipmentIds?: readonly ShipmentId[];
    redirectedEntityIds: readonly string[];
  },
): Promise<string> {
  const q = repositoryQueries(tx);
  const allPurchaseIds = [ids.orderId, ...ids.lumpIds];
  const shipmentIds = ids.shipmentIds ?? [];
  const allEntityIds = [
    ...new Set([
      ...allPurchaseIds,
      ...ids.expenseIds,
      ...ids.redirectedEntityIds,
      ...shipmentIds,
    ]),
  ];
  const identitySubjects = [
    `purchase:${ids.orderId}`,
    ...ids.lumpIds.map((id) => `purchase:${id}`),
    ...ids.transactionIds.map((id) => `financialTransaction:${id}`),
  ];
  const shipmentSubjects = shipmentIds.map((id) => `shipment:${id}`);
  const [
    purchaseRows,
    orderExpenses,
    donorExpenses,
    donorExpenseAttributions,
    orderAllocs,
    movedTransactions,
    orderAttachments,
    donorAttachments,
    emailLinks,
    entityRows,
    identityDecisions,
    movedShipments,
    movedShipmentItems,
    movedShipmentDecisions,
  ] = await Promise.all([
    q
      .select()
      .from(purchase)
      .where(inArray(purchase.id, allPurchaseIds))
      .orderBy(asc(purchase.id)),
    q
      .select()
      .from(expense)
      .where(eq(expense.purchaseId, ids.orderId))
      .orderBy(asc(expense.id)),
    ids.expenseIds.length > 0
      ? q
          .select()
          .from(expense)
          .where(inArray(expense.id, [...ids.expenseIds]))
          .orderBy(asc(expense.id))
      : [],
    ids.expenseIds.length > 0
      ? q
          .select()
          .from(expenseAttribution)
          .where(inArray(expenseAttribution.expenseId, [...ids.expenseIds]))
          .orderBy(asc(expenseAttribution.id))
      : [],
    q
      .select()
      .from(financialTransactionAllocation)
      .where(
        or(
          eq(financialTransactionAllocation.purchaseId, ids.orderId),
          ids.allocationIds.length > 0
            ? inArray(financialTransactionAllocation.id, [...ids.allocationIds])
            : sql`false`,
          ids.transactionIds.length > 0
            ? inArray(financialTransactionAllocation.transactionId, [
                ...ids.transactionIds,
              ])
            : sql`false`,
        ),
      )
      .orderBy(asc(financialTransactionAllocation.id)),
    ids.transactionIds.length > 0
      ? q
          .select({
            id: financialTransaction.id,
            status: financialTransaction.status,
            kind: financialTransaction.kind,
            amountMinor: financialTransaction.amount,
            accountId: financialTransaction.accountId,
            ledgerTransferId: financialTransaction.ledgerTransferId,
            deletedAt: financialTransaction.deletedAt,
            updatedAt: financialTransaction.updatedAt,
          })
          .from(financialTransaction)
          .where(inArray(financialTransaction.id, [...ids.transactionIds]))
          .orderBy(asc(financialTransaction.id))
      : [],
    q
      .select()
      .from(entityAttachment)
      .where(eq(entityAttachment.entityId, ids.orderId))
      .orderBy(asc(entityAttachment.id)),
    q
      .select()
      .from(entityAttachment)
      .where(inArray(entityAttachment.entityId, [...ids.lumpIds]))
      .orderBy(asc(entityAttachment.id)),
    ids.emailLinkIds.length > 0
      ? q
          .select()
          .from(emailPurchaseLink)
          .where(inArray(emailPurchaseLink.id, [...ids.emailLinkIds]))
          .orderBy(asc(emailPurchaseLink.id))
      : [],
    q
      .select({
        id: entityIdentity.id,
        deletedAt: entityIdentity.deletedAt,
        mergedIntoId: entityIdentity.mergedIntoId,
      })
      .from(entityIdentity)
      .where(inArray(entityIdentity.id, allEntityIds))
      .orderBy(asc(entityIdentity.id)),
    q
      .select({
        subject: decisionCurrentState.subject,
        slot: decisionCurrentState.slot,
        decisionId: decisionCurrentState.decisionId,
        field: decisionCurrentState.field,
        kind: decisionCurrentState.kind,
        other: decisionCurrentState.other,
        actorKind: decisionCurrentState.actorKind,
        actorId: decisionCurrentState.actorId,
        at: decisionCurrentState.at,
      })
      .from(decisionCurrentState)
      .where(
        and(
          eq(decisionCurrentState.channel, "identity"),
          or(
            inArray(decisionCurrentState.subject, identitySubjects),
            inArray(decisionCurrentState.other, identitySubjects),
          ),
        ),
      )
      .orderBy(
        asc(decisionCurrentState.subject),
        asc(decisionCurrentState.slot),
      ),
    shipmentIds.length > 0
      ? q
          .select({
            id: shipment.id,
            purchaseId: shipment.purchaseId,
            orderId: shipment.orderId,
            purpose: shipment.purpose,
            purchaseAssociationReviewed: shipment.purchaseAssociationReviewed,
            deletedAt: shipment.deletedAt,
            updatedAt: shipment.updatedAt,
          })
          .from(shipment)
          .where(inArray(shipment.id, [...shipmentIds]))
          .orderBy(asc(shipment.id))
      : [],
    shipmentIds.length > 0
      ? q
          .select({
            id: shipmentItem.id,
            shipmentId: shipmentItem.shipmentId,
            productId: shipmentItem.productId,
            expenseId: shipmentItem.expenseId,
            quantity: shipmentItem.quantity,
          })
          .from(shipmentItem)
          .where(inArray(shipmentItem.shipmentId, [...shipmentIds]))
          .orderBy(asc(shipmentItem.id))
      : [],
    shipmentSubjects.length > 0
      ? q
          .select({
            subject: decisionCurrentState.subject,
            channel: decisionCurrentState.channel,
            slot: decisionCurrentState.slot,
            decisionId: decisionCurrentState.decisionId,
            kind: decisionCurrentState.kind,
            value: decisionCurrentState.value,
            at: decisionCurrentState.at,
          })
          .from(decisionCurrentState)
          .where(inArray(decisionCurrentState.subject, shipmentSubjects))
          .orderBy(
            asc(decisionCurrentState.subject),
            asc(decisionCurrentState.channel),
            asc(decisionCurrentState.slot),
          )
      : [],
  ]);

  return sha256CanonicalJson(
    jsonSnapshot.parse({
      purchaseRows: purchaseRows.map(purchaseDigestRow),
      orderExpenses: orderExpenses.map(expenseReceiptRow),
      donorExpenses: donorExpenses.map(expenseReceiptRow),
      donorExpenseAttributions,
      orderAllocs,
      movedTransactions,
      orderAttachments,
      donorAttachments,
      emailLinks,
      entityRows,
      identityDecisions,
      ...(shipmentIds.length > 0
        ? { movedShipments, movedShipmentItems, movedShipmentDecisions }
        : {}),
    }),
  );
}

/** Whether records that no undo here could put back name these Purchases. */
export async function hasUnsupportedDonorDependencies(
  tx: Database,
  lumpIds: readonly PurchaseId[],
  lumpExpenseIds: readonly ExpenseId[],
  options?: { allowDonorShipments?: boolean },
): Promise<boolean> {
  const q = repositoryQueries(tx);
  const [
    donorShipments,
    donorShopOrders,
    donorImportOrders,
    donorInventory,
    donorExpenseOffsets,
    donorEntityLinks,
    donorExternalIds,
    donorPaymentEvidence,
    donorUtilityBills,
  ] = await Promise.all([
    options?.allowDonorShipments
      ? []
      : q
          .select({ purchaseId: shipment.purchaseId })
          .from(shipment)
          .where(
            and(
              inArray(shipment.purchaseId, [...lumpIds]),
              notDeleted(shipment),
            ),
          )
          .limit(1),
    q
      .select({ linkedPurchaseId: shopOrder.linkedPurchaseId })
      .from(shopOrder)
      .where(
        and(
          inArray(shopOrder.linkedPurchaseId, [...lumpIds]),
          notDeleted(shopOrder),
        ),
      )
      .limit(1),
    q
      .select({ purchaseId: importSourceOrder.purchaseId })
      .from(importSourceOrder)
      .where(
        and(
          inArray(importSourceOrder.purchaseId, [...lumpIds]),
          notDeleted(importSourceOrder),
        ),
      )
      .limit(1),
    q
      .select({ id: inventoryEntry.id })
      .from(inventoryEntry)
      .where(
        and(
          notDeleted(inventoryEntry),
          or(
            inArray(inventoryEntry.sourcePurchaseId, [...lumpIds]),
            inArray(inventoryEntry.sourceExpenseId, [...lumpExpenseIds]),
          ),
        ),
      )
      .limit(1),
    lumpExpenseIds.length > 0
      ? q
          .select({ offsetsExpenseId: expense.offsetsExpenseId })
          .from(expense)
          .where(
            and(
              inArray(expense.offsetsExpenseId, [...lumpExpenseIds]),
              notDeleted(expense),
            ),
          )
          .limit(1)
      : [],
    q
      .select({ fromEntityId: entityLink.fromEntityId })
      .from(entityLink)
      .where(
        and(
          inArray(entityLink.fromEntityId, [...lumpIds]),
          notDeleted(entityLink),
        ),
      )
      .limit(1),
    q
      .select({ entityId: entityExternalId.entityId })
      .from(entityExternalId)
      .where(
        and(
          inArray(entityExternalId.entityId, [...lumpIds]),
          notDeleted(entityExternalId),
        ),
      )
      .limit(1),
    q
      .select({ purchaseId: purchasePaymentEvidence.purchaseId })
      .from(purchasePaymentEvidence)
      .where(
        and(
          inArray(purchasePaymentEvidence.purchaseId, [...lumpIds]),
          notDeleted(purchasePaymentEvidence),
        ),
      )
      .limit(1),
    q
      .select({ purchaseId: utilityBill.purchaseId })
      .from(utilityBill)
      .where(inArray(utilityBill.purchaseId, [...lumpIds]))
      .limit(1),
  ]);
  return (
    donorShipments.length > 0 ||
    donorShopOrders.length > 0 ||
    donorImportOrders.length > 0 ||
    donorInventory.length > 0 ||
    donorExpenseOffsets.length > 0 ||
    donorEntityLinks.length > 0 ||
    donorExternalIds.length > 0 ||
    donorPaymentEvidence.length > 0 ||
    donorUtilityBills.length > 0
  );
}

/**
 * Validate donor shipments before an empty-order fold moves them onto the order:
 * reject contradictory order numbers, incompatible source ownership, explicit
 * member purchaseId assignments, or expense-backed ShipmentItem rows that do not
 * travel with the donor's expense.
 */
async function validateDonorShipmentsForEmptyOrderFold(
  tx: Database,
  orderRow: typeof purchase.$inferSelect,
  lumpIds: readonly PurchaseId[],
  lumpExpenseIdsByPurchase: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<(typeof shipment.$inferSelect)[]> {
  const q = repositoryQueries(tx);
  const rows = await q
    .select()
    .from(shipment)
    .where(
      and(inArray(shipment.purchaseId, [...lumpIds]), notDeleted(shipment)),
    )
    .orderBy(asc(shipment.id));
  if (rows.length === 0) return [];

  const orderKey = orderRow.orderId ? normalizeOrderKey(orderRow.orderId) : "";
  const shipmentSubjects = rows.map((row) => `shipment:${row.id}`);
  const [memberAssignments, items] = await Promise.all([
    q
      .select({ id: decisionCurrentState.decisionId })
      .from(decisionCurrentState)
      .where(
        and(
          inArray(decisionCurrentState.subject, shipmentSubjects),
          eq(decisionCurrentState.channel, "assignment"),
          eq(decisionCurrentState.field, "purchaseId"),
          eq(decisionCurrentState.kind, "set"),
          eq(decisionCurrentState.actorKind, "member"),
        ),
      )
      .limit(1),
    q
      .select({
        shipmentId: shipmentItem.shipmentId,
        expenseId: shipmentItem.expenseId,
      })
      .from(shipmentItem)
      .where(
        and(
          inArray(
            shipmentItem.shipmentId,
            rows.map((row) => row.id),
          ),
          isNotNull(shipmentItem.expenseId),
        ),
      ),
  ]);

  if (memberAssignments.length > 0) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "A candidate shipment has an explicit member purchase assignment and cannot be folded here.",
    );
  }

  const itemsByShipment = groupRows(items, "shipmentId");

  for (const row of rows) {
    if (
      row.orderId &&
      orderKey &&
      normalizeOrderKey(row.orderId) !== orderKey
    ) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "A candidate shipment carries a different order number and cannot be folded into this order.",
      );
    }
    await assertMemberShipmentAssociation(tx, row, orderRow.id);
    const movingExpenses = row.purchaseId
      ? lumpExpenseIdsByPurchase.get(row.purchaseId)
      : undefined;
    for (const item of itemsByShipment.get(row.id) ?? []) {
      if (!movingExpenses?.has(item.expenseId!)) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "A candidate shipment item references an expense outside the folded charge.",
        );
      }
    }
  }

  return rows;
}

async function prepareDonorShipmentsForFold(
  tx: Database,
  isEmptyOrder: boolean,
  orderRow: typeof purchase.$inferSelect,
  lumpIds: readonly PurchaseId[],
  lumpExpenses: readonly { id: ExpenseId; purchaseId: PurchaseId | null }[],
): Promise<(typeof shipment.$inferSelect)[]> {
  if (!isEmptyOrder) return [];
  const byPurchase = new Map<string, Set<string>>();
  for (const exp of lumpExpenses) {
    if (!exp.purchaseId) continue;
    const set = byPurchase.get(exp.purchaseId) ?? new Set();
    set.add(exp.id);
    byPurchase.set(exp.purchaseId, set);
  }
  return validateDonorShipmentsForEmptyOrderFold(
    tx,
    orderRow,
    lumpIds,
    byPurchase,
  );
}

/**
 * Throws if any moved shipment fails item-quantity or expense-purchase integrity.
 */
async function assertMovedShipmentItemsValid(
  db: Database,
  shipmentIds: readonly ShipmentId[],
): Promise<void> {
  if (shipmentIds.length === 0) return;
  const itemIssues = await parcelItemProblems(db, shipmentIds);
  if (itemIssues.size > 0) {
    throw createAppError("CONSTRAINT_VIOLATION", [...itemIssues.values()][0]!);
  }
}

function readLiveExpenseAttributionIds(
  q: ReturnType<typeof repositoryQueries>,
  ids: ExpenseId[],
) {
  if (!ids.length) return [];
  return q
    .select({
      id: expenseAttribution.id,
      expenseId: expenseAttribution.expenseId,
    })
    .from(expenseAttribution)
    .where(
      and(
        inArray(expenseAttribution.expenseId, ids),
        notDeleted(expenseAttribution),
      ),
    )
    .orderBy(asc(expenseAttribution.id));
}

type GroupedReconcileInput = {
  orderPurchaseId: string;
  candidateKey: string;
  expectedReviewDigest: string;
  config?: GroupedDuplicateSettlementConfig;
};

/**
 * Applies a digest-validated grouped duplicate-settlement reconciliation under
 * the money lock and transaction.
 *
 * Re-verifies full money-graph digest, authoritative `availableSpendingMinor`
 * survivor capacity, single-transaction unsplit positive posted `purchase`
 * donors with pure bank-lump provenance and no `distinct` decisions, folds
 * donors via `purchase-fold.ts` (preserving member notes, attachments, and
 * email links while refusing unsupported donor dependencies), applies the
 * centralized `confirmsMerchant` policy, and records a dependency-tested undo
 * receipt.
 */
export async function applyGroupedDuplicateSettlementReconcile(
  db: Database,
  actor: ActorContext,
  input: GroupedReconcileInput,
) {
  return reconcileGroupedDuplicateInternal(db, actor, input);
}

async function reconcileGroupedDuplicateInternal(
  db: Database,
  actor: ActorContext,
  input: GroupedReconcileInput,
  internalOptions?: { corroboratedAlternativesVerified?: boolean },
): Promise<{
  reconcileId: string;
  orderPurchaseId: PurchaseId;
  orderShortcode: string;
  reconciledBankPurchaseIds: string[];
  transferredAllocations: number;
  confirmsMerchant: boolean;
}> {
  return withMoneyLock(db, async (tx) => {
    const { liveGroup, candidate } = await resolveLiveGroupedCandidate(
      tx,
      input,
    );
    await assertNoBlockedCorroboratedAlternative(
      tx,
      liveGroup,
      candidate,
      internalOptions?.corroboratedAlternativesVerified,
      input.config,
    );

    const orderId = parseEntityId("purchase", liveGroup.orderUuid);
    const lumpIds = resolveCandidateLumpIds(liveGroup, candidate);

    const q = repositoryQueries(tx);
    const [
      livePurchases,
      orderExpenses,
      lumpExpenses,
      orderAllocs,
      lumpAllocs,
      distinctDecisionRows,
    ] = await Promise.all([
      readPurchases(q, [orderId, ...lumpIds]),
      readExpensesOf(q, [orderId]),
      readExpensesOf(q, lumpIds),
      readAllocationsOf(q, [orderId]),
      readAllocationsOf(q, lumpIds),
      q
        .select({
          subject: decisionCurrentState.subject,
          other: decisionCurrentState.other,
        })
        .from(decisionCurrentState)
        .where(
          and(
            eq(decisionCurrentState.channel, "identity"),
            eq(decisionCurrentState.kind, "distinct"),
            isNotNull(decisionCurrentState.other),
            or(
              eq(decisionCurrentState.subject, `purchase:${orderId}`),
              eq(decisionCurrentState.other, `purchase:${orderId}`),
            ),
          ),
        ),
    ]);

    const orderRow = livePurchases.find((row) => row.id === orderId);
    if (!orderRow || orderRow.lifecycleDisposition === "cancelled") {
      throw createAppError(
        "PURCHASE_NOT_FOUND",
        `Order Purchase ${liveGroup.item.orderPurchaseId} is no longer live.`,
      );
    }
    const lumpRowsById = new Map(
      livePurchases
        .filter((row) => row.id !== orderId)
        .map((row) => [row.id, row]),
    );
    if (lumpRowsById.size !== lumpIds.length) {
      throw createAppError(
        "PURCHASE_NOT_FOUND",
        "One or more candidate bank lump Purchases are no longer live.",
      );
    }

    const distinctPairs = new Set(
      distinctDecisionRows.map((row) =>
        row.subject < row.other!
          ? `${row.subject}|${row.other}`
          : `${row.other}|${row.subject}`,
      ),
    );

    const { txById, txAllocStats, accountDeletedById, settlement } =
      await purchaseCapacitySettlementReads(q, [...orderAllocs, ...lumpAllocs]);

    const orderClaimDates = await loadCreditClaimDates(tx, orderExpenses);

    // Recompute authoritative survivor capacity under the money lock.
    const liveCapacity = computeAuthoritativeOrderCapacity({
      purchaseDate: orderRow.date,
      statedTotalMinor: orderRow.statedTotal,
      sourceCurrency: orderRow.sourceCurrency,
      sourceStatedTotalMinor: orderRow.sourceStatedTotalMinor,
      lines: orderExpenses.map((row) => ({
        costMinor: row.cost,
        lineKind: row.lineKind,
        future: row.future,
        economicRole: row.economicRole,
        bookingTransactionCode: row.bookingTransactionCode,
        date: row.date,
        sourceCurrency: row.sourceCurrency,
        sourceCostMinor: row.sourceCostMinor,
        claimDates: orderClaimDates.get(row.id) ?? [],
        offsetsExpenseId: row.offsetsExpenseId,
      })),
      settlements: orderAllocs.map(settlement),
    });
    const isEmptyOrder = liveGroup.isEmpty;
    if (
      !isEmptyOrder &&
      liveCapacity?.remainingCapacityMinor !==
        liveGroup.item.remainingCapacityMinor
    ) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Order capacity is unavailable or changed before reconciliation.",
      );
    }

    const protectedExpenseIds = await loadProtectedExpenseIds(
      tx,
      lumpExpenses.map((row) => row.id),
    );
    const orderTxIds = new Set(orderAllocs.map((row) => row.transactionId));

    // Member notes, linked documents, attributions and validated empty-order shipments survive the fold.
    if (
      await hasUnsupportedDonorDependencies(
        tx,
        lumpIds,
        lumpExpenses.map((row) => row.id),
        { allowDonorShipments: isEmptyOrder },
      )
    )
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "One or more candidate bank lumps carry unsupported linked dependencies and cannot be folded here.",
      );

    const donorShipments = await prepareDonorShipmentsForFold(
      tx,
      isEmptyOrder,
      orderRow,
      lumpIds,
      lumpExpenses,
    );

    const validatedDonors: {
      lumpRow: typeof purchase.$inferSelect;
      soleExpense: typeof expense.$inferSelect;
      soleAlloc: typeof financialTransactionAllocation.$inferSelect;
      linkedTx: typeof financialTransaction.$inferSelect;
    }[] = [];

    for (const lumpId of lumpIds) {
      const lumpRow = lumpRowsById.get(lumpId)!;
      if (
        lumpRow.orderId !== null ||
        lumpRow.lifecycleDisposition === "cancelled"
      ) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `Candidate ${lumpRow.shortcode} is no longer a replaceable bank lump.`,
        );
      }
      if (distinctPairs.has(purchasePairKey(orderId, lumpId))) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `Candidate ${lumpRow.shortcode} is marked distinct from ${orderRow.shortcode}.`,
        );
      }

      const ownAllocs = lumpAllocs.filter((row) => row.purchaseId === lumpId);
      if (ownAllocs.length !== 1) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `Candidate ${lumpRow.shortcode} must hold exactly one live settlement allocation.`,
        );
      }
      const soleAlloc = ownAllocs[0]!;
      if (soleAlloc.amountMinor <= 0n) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `Candidate ${lumpRow.shortcode} must hold a positive purchase allocation.`,
        );
      }
      if (
        distinctPairs.has(txPurchasePairKey(soleAlloc.transactionId, orderId))
      ) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `Transaction on ${lumpRow.shortcode} is marked distinct from ${orderRow.shortcode}.`,
        );
      }
      if (orderTxIds.has(soleAlloc.transactionId)) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `Transaction on ${lumpRow.shortcode} is already allocated to ${orderRow.shortcode}.`,
        );
      }

      const linkedTx = txById.get(soleAlloc.transactionId);
      if (
        !linkedTx ||
        linkedTx.deletedAt !== null ||
        accountDeletedById.get(linkedTx.accountId) !== false ||
        !countsAsPosted(linkedTx) ||
        linkedTx.kind !== "purchase" ||
        linkedTx.ledgerTransferId !== null ||
        linkedTx.amount <= 0n ||
        linkedTx.amount !== soleAlloc.amountMinor
      ) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `Candidate ${lumpRow.shortcode} is not backed by a single live posted purchase transaction.`,
        );
      }
      const txStats = txAllocStats.get(linkedTx.id);
      if (
        !txStats ||
        txStats.count !== 1 ||
        txStats.totalMinor !== linkedTx.amount
      ) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `Transaction ${linkedTx.shortcode} on ${lumpRow.shortcode} is split across another Purchase.`,
        );
      }

      const ownExpenses = lumpExpenses.filter(
        (row) => row.purchaseId === lumpId,
      );
      if (
        ownExpenses.length !== 1 ||
        // An edit moves along with the spending, so an empty order loses none.
        (!isEmptyOrder &&
          !isReplaceableBankLumpPurchase(ownExpenses, protectedExpenseIds))
      ) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `Candidate ${lumpRow.shortcode} has edited or non-replaceable expenses.`,
        );
      }
      const soleExpense = ownExpenses[0]!;
      if (
        soleExpense.economicRole !== "vendor" ||
        soleExpense.future ||
        soleExpense.offsetsExpenseId !== null ||
        soleExpense.cost !== soleAlloc.amountMinor ||
        soleExpense.bookingTransactionCode !== linkedTx.shortcode
      ) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `Candidate ${lumpRow.shortcode} expense does not match pure bank-lump provenance.`,
        );
      }

      validatedDonors.push({ lumpRow, soleExpense, soleAlloc, linkedTx });
    }

    const totalMovingMinor = sumMinor(
      validatedDonors.map((donor) => donor.soleAlloc.amountMinor),
    );
    if (
      !isEmptyOrder &&
      totalMovingMinor !== BigInt(liveCapacity!.remainingCapacityMinor)
    ) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Candidate bank lump total no longer matches remaining order capacity.",
      );
    }

    // Snapshot pre-fold survivor metadata, attachments, email links, donor
    // ExpenseAttribution children, and transitive merge redirects for undo.
    const validatedExpenseIds = validatedDonors.map(
      (donor) => donor.soleExpense.id,
    );
    const [
      survivorAttachments,
      donorAttachments,
      donorEmailLinks,
      donorExpenseAttributions,
      transitiveRedirects,
      merchantCtx,
    ] = await Promise.all([
      q
        .select({
          imageId: entityAttachment.imageId,
          documentKind: entityAttachment.documentKind,
        })
        .from(entityAttachment)
        .where(
          and(
            eq(entityAttachment.entityId, orderId),
            notDeleted(entityAttachment),
          ),
        ),
      q
        .select({
          id: entityAttachment.id,
          entityId: entityAttachment.entityId,
          imageId: entityAttachment.imageId,
          documentKind: entityAttachment.documentKind,
        })
        .from(entityAttachment)
        .where(
          and(
            inArray(entityAttachment.entityId, lumpIds),
            notDeleted(entityAttachment),
          ),
        ),
      q
        .select({
          id: emailPurchaseLink.id,
          purchaseId: emailPurchaseLink.purchaseId,
        })
        .from(emailPurchaseLink)
        .where(inArray(emailPurchaseLink.purchaseId, lumpIds)),
      readLiveExpenseAttributionIds(q, validatedExpenseIds),
      q
        .select({
          id: entityIdentity.id,
          mergedIntoId: entityIdentity.mergedIntoId,
        })
        .from(entityIdentity)
        .where(inArray(entityIdentity.mergedIntoId, lumpIds))
        .orderBy(asc(entityIdentity.id)),
      loadMerchantConfirmationContext(tx),
    ]);

    // The fold keeps the order's copy of a shared document, and only its kind.
    if (
      isEmptyOrder &&
      donorAttachments.some(
        ({ imageId, documentKind }) =>
          (documentKind ?? "other") !== "other" &&
          survivorAttachments.some(
            (own) =>
              own.imageId === imageId && own.documentKind !== documentKind,
          ),
      )
    )
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "The charge and the order file the same document as different kinds. Give both the same kind first.",
      );

    const orderBefore: z.infer<
      typeof groupedReconcileUndoReceiptSchema
    >["orderBefore"] = {
      vendorAccountId: orderRow.vendorAccountId,
      purchaserOverrideId: orderRow.purchaserOverrideId,
      defaultProjectId: orderRow.defaultProjectId,
      defaultTrade: orderRow.defaultTrade,
      spendingCategoryId: orderRow.spendingCategoryId,
      spendingCategoryOrigin: orderRow.spendingCategoryOrigin,
      itemizationExpectation: orderRow.itemizationExpectation,
      statedTotalMinor:
        orderRow.statedTotal === null ? null : orderRow.statedTotal.toString(),
      displayLabel: orderRow.displayLabel,
      notes: orderRow.notes,
      date: orderRow.date,
      sourceCurrency: orderRow.sourceCurrency,
      sourceStatedTotalMinor: orderRow.sourceStatedTotalMinor,
      fxStatus: orderRow.fxStatus,
      fxRate: orderRow.fxRate,
      fxRateDate: orderRow.fxRateDate,
      pointsAccountId: orderRow.pointsAccountId,
      pointsUsed: orderRow.pointsUsed,
    };

    const orderExpenseIds = orderExpenses.map((row) => row.id);
    const orderExpenseAttributionsBefore = await readLiveExpenseAttributionIds(
      q,
      orderExpenseIds,
    );
    const reconcileId = randomUUID();
    const donorReceipts: z.infer<
      typeof groupedReconcileUndoReceiptSchema
    >["donors"] = [];

    const actualConfirmsMerchant = await withTransaction(
      tx,
      async (innerTx) => {
        const innerDb = databaseForTransaction(innerTx);
        const innerQ = repositoryQueries(innerDb);

        const { purchaseIds: fxPurchaseIds } =
          await collectForeignPurchaseFxSnaps(async () => {
            for (const donor of validatedDonors) {
              const isCrossVendor =
                candidate.requiresNonConfirmingMerchant ||
                donor.lumpRow.vendorId !== orderRow.vendorId;
              const nextConfirmsMerchant =
                await resolveAllocationConfirmsMerchant(innerDb, {
                  merchant: donor.linkedTx.merchant,
                  rawDescription: donor.linkedTx.rawDescription,
                  targetVendorId: orderRow.vendorId,
                  requested: isCrossVendor
                    ? false
                    : donor.soleAlloc.confirmsMerchant,
                  context: merchantCtx,
                });
              if (donor.soleAlloc.confirmsMerchant !== nextConfirmsMerchant) {
                await restoreSettlementAllocations(
                  innerTx,
                  {
                    updates: [
                      {
                        allocationId: donor.soleAlloc.id,
                        confirmsMerchant: nextConfirmsMerchant,
                      },
                    ],
                  },
                  actor,
                );
              }

              // Retire the donor's replaceable bank-lump Expense before folding so
              // spend is never double-counted, then reuse `foldChargeInto` to
              // preserve member notes, attachments, email links, and merge redirects.
              // Pass `internalStep` for the internal lump-tombstone audit entry so
              // undoing this reconciliation does not falsely flag the restored lump
              // Expense as member-edited.
              // An empty order has no spending of its own, so there it moves.
              if (isEmptyOrder)
                await pinEffectiveOuting(
                  innerTx,
                  donor.soleExpense.id,
                  orderRow,
                );
              else
                await retireMatchingBankLumpBeforeFold(
                  innerDb,
                  orderId,
                  donor.lumpRow.id,
                  internalStep(actor),
                  { matchTotalMinor: donor.soleAlloc.amountMinor },
                );
              const remainingDonorExpenses = await innerQ
                .select({ id: expense.id })
                .from(expense)
                .where(
                  and(
                    eq(expense.purchaseId, donor.lumpRow.id),
                    notDeleted(expense),
                  ),
                )
                .limit(1);
              if (!isEmptyOrder && remainingDonorExpenses.length > 0) {
                throw createAppError(
                  "CONSTRAINT_VIOLATION",
                  `Candidate ${donor.lumpRow.shortcode} still has a live expense before fold.`,
                );
              }

              await foldChargeInto(
                innerTx,
                donor.lumpRow.id,
                orderId,
                isEmptyOrder ? internalStep(actor) : actor,
              );

              await dismissNeedsYouForRecord(
                innerDb,
                "financialTransaction",
                donor.linkedTx.id,
              );
              await dismissNeedsYouForRecord(
                innerDb,
                "purchase",
                donor.lumpRow.id,
                {
                  includeAlerts: true,
                  includeMissingFacts: true,
                },
              );

              const [subject, other] = [
                `purchase:${orderId}`,
                `purchase:${donor.lumpRow.id}`,
              ].sort();
              const [writtenIdentityDecision] = await innerQ
                .insert(decision)
                .values({
                  channel: "identity",
                  subject: subject!,
                  slot: other!,
                  field: other!,
                  kind: "same",
                  ...decisionActor(actor),
                  other: other!,
                })
                .returning({ id: decision.id });

              const ownAttachments = donorAttachments.filter(
                (row) => row.entityId === donor.lumpRow.id,
              );
              const ownEmailLinks = donorEmailLinks.filter(
                (row) => row.purchaseId === donor.lumpRow.id,
              );
              const ownShipments = donorShipments.filter(
                (row) => row.purchaseId === donor.lumpRow.id,
              );
              const ownExpenseAttributions = donorExpenseAttributions.filter(
                (row) => row.expenseId === donor.soleExpense.id,
              );
              const ownTransitiveRedirects = transitiveRedirects.filter(
                (row) => row.mergedIntoId === donor.lumpRow.id,
              );
              donorReceipts.push({
                lumpId: donor.lumpRow.id,
                lumpShortcode: donor.lumpRow.shortcode,
                expenseId: donor.soleExpense.id,
                expenseAttributionIds: ownExpenseAttributions.map(
                  (row) => row.id,
                ),
                allocationId: donor.soleAlloc.id,
                transactionId: donor.linkedTx.id,
                originalConfirmsMerchant: donor.soleAlloc.confirmsMerchant,
                nextConfirmsMerchant,
                amountMinor: donor.soleAlloc.amountMinor.toString(),
                attachmentIds: ownAttachments.map((row) => row.id),
                attachmentImageIds: ownAttachments.map((row) => row.imageId),
                emailLinkIds: ownEmailLinks.map((row) => row.id),
                ...(ownShipments.length > 0
                  ? { shipmentIds: ownShipments.map((row) => row.id) }
                  : {}),
                redirectedEntityIds: ownTransitiveRedirects.map(
                  (row) => row.id,
                ),
                identityDecisionId: writtenIdentityDecision!.id,
              });
            }
          });

        // Snap foreign-currency FX inside this transaction BEFORE capturing the
        // undo digest so a post-commit FX snap cannot mutate Purchase/Expense
        // rows after `afterDigest` is sealed and self-invalidate undo.
        await snapForeignPurchasesFxInTransaction(
          innerDb,
          fxPurchaseIds,
          internalStep(actor),
        );
        const orderExpensesBefore = await captureFxAffectedSurvivorExpenses(
          innerQ,
          orderExpenses,
          orderExpenseAttributionsBefore,
        );

        await validateProductPolicy(innerTx, { purchaseId: orderId });
        const movedShipmentIds = donorShipments.map((row) => row.id);
        await assertMovedShipmentItemsValid(innerDb, movedShipmentIds);
        await dismissOpenGroupedDuplicateReviewsForOrder(innerDb, orderId);
        await refreshPurchaseReadSnapshots(innerTx, [orderId, ...lumpIds]);

        // Derive audit and return `confirmsMerchant` from actual resulting rows.
        const movedAllocRows = await innerQ
          .select({
            confirmsMerchant: financialTransactionAllocation.confirmsMerchant,
          })
          .from(financialTransactionAllocation)
          .where(
            and(
              inArray(
                financialTransactionAllocation.id,
                validatedDonors.map((donor) => donor.soleAlloc.id),
              ),
              notDeleted(financialTransactionAllocation),
            ),
          );
        const resultingConfirmsMerchant = movedAllocRows.some(
          (row) => row.confirmsMerchant,
        );

        await logAuditEntry(innerDb, actor, {
          entityKind: "purchase",
          entityId: orderId,
          action: "update",
          changes: {
            reconcileId: { from: null, to: reconcileId },
            reconciledBankLumpIds: {
              from: null,
              to: candidate.bankPurchaseIds,
            },
            confirmsMerchant: {
              from: null,
              to: resultingConfirmsMerchant,
            },
          },
        });

        const afterDigest = await computeGroupedReconcileUndoDigest(innerDb, {
          orderId,
          lumpIds,
          expenseIds: validatedExpenseIds,
          allocationIds: validatedDonors.map((donor) => donor.soleAlloc.id),
          transactionIds: validatedDonors.map((donor) => donor.linkedTx.id),
          emailLinkIds: donorEmailLinks.map((row) => row.id),
          shipmentIds: movedShipmentIds,
          redirectedEntityIds: transitiveRedirects.map((row) => row.id),
        });
        const receipt = groupedReconcileUndoReceiptSchema.parse({
          reconcileId,
          orderPurchaseId: orderId,
          orderShortcode: orderRow.shortcode,
          afterDigest,
          orderBefore,
          ...(orderExpensesBefore.length > 0 ? { orderExpensesBefore } : {}),
          ...(isEmptyOrder && {
            joinedLineBefore: validatedDonors[0]!.soleExpense,
          }),
          survivorExistingImageIds: survivorAttachments.map(
            (row) => row.imageId,
          ),
          donors: donorReceipts,
        });
        await innerQ.insert(decision).values({
          channel: "assignment",
          subject: `purchase:${orderId}`,
          slot: `${GROUPED_DUPLICATE_RECONCILE_SLOT_PREFIX}${reconcileId}`,
          field: DUPLICATE_FOLD_FIELD,
          kind: "set",
          value: receipt,
          ...decisionActor(actor),
        });

        return resultingConfirmsMerchant;
      },
    );

    return {
      reconcileId,
      orderPurchaseId: orderId,
      orderShortcode: orderRow.shortcode,
      reconciledBankPurchaseIds: [...candidate.bankPurchaseIds],
      transferredAllocations: validatedDonors.length,
      confirmsMerchant: actualConfirmsMerchant,
    };
  });
}

const EXPECTED_REHEARSAL_REFUSAL_REASONS = new Set([
  "CONSTRAINT_VIOLATION",
  "PURCHASE_NOT_FOUND",
  "RECORD_WORK_STALE",
]);

async function resolveLiveGroupedCandidate(
  tx: Database,
  input: GroupedReconcileInput,
) {
  const groups = await findUnsettledOrdersWithBankDuplicatesDetailed(tx, {
    orderPurchaseId: input.orderPurchaseId,
    config: input.config,
  });
  const liveGroup = groups[0];
  if (
    !liveGroup ||
    liveGroup.item.reviewDigest !== input.expectedReviewDigest
  ) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "The duplicate-settlement candidates changed. Refresh before reconciling.",
    );
  }
  const candidate = liveGroup.item.candidates.find(
    (entry) => entry.candidateKey === input.candidateKey,
  );
  if (!candidate) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "The selected duplicate-settlement candidate is no longer available.",
    );
  }
  if (candidate.signedDeltaMinor !== 0) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Cannot reconcile a non-zero USD delta without final receipt evidence. Retrieve the final receipt first or keep the records distinct.",
    );
  }
  return { liveGroup, candidate };
}

function resolveCandidateLumpIds(
  liveGroup: GroupedDuplicateSettlementResult,
  candidate: GroupedDuplicateSettlementResult["item"]["candidates"][number],
): PurchaseId[] {
  return candidate.bankPurchaseIds.map((code) => {
    const uuid = liveGroup.lumpUuidsByShortcode.get(code);
    if (!uuid) {
      throw createAppError(
        "PURCHASE_NOT_FOUND",
        `Candidate bank lump ${code} is no longer live.`,
      );
    }
    return parseEntityId("purchase", uuid);
  });
}

async function assertNoBlockedCorroboratedAlternative(
  tx: Database,
  liveGroup: GroupedDuplicateSettlementResult,
  candidate: GroupedDuplicateSettlementResult["item"]["candidates"][number],
  corroboratedAlternativesVerified?: boolean,
  config?: GroupedDuplicateSettlementConfig,
): Promise<void> {
  if (
    corroboratedAlternativesVerified ||
    !liveGroup.isEmpty ||
    candidate.evidenceReasons.includes("order_corroborated")
  ) {
    return;
  }
  for (const other of liveGroup.item.candidates) {
    if (!other.evidenceReasons.includes("order_corroborated")) continue;
    if (
      !(await wouldReconcile(tx, liveGroup, other.candidateKey, { config }))
    ) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "A charge corroborated for this order cannot fold right now. Resolve that blocker before choosing another charge.",
      );
    }
  }
}

async function assertNoReturningExpenseParcelConflicts(
  q: ReturnType<typeof repositoryQueries>,
  receipt: z.infer<typeof groupedReconcileUndoReceiptSchema>,
  expenseIds: readonly ExpenseId[],
): Promise<void> {
  if (expenseIds.length === 0) return;
  const expectedDonorByExpense = new Map<ExpenseId, PurchaseId>();
  const expectedDonorByShipment = new Map<ShipmentId, PurchaseId>();
  for (const donor of receipt.donors) {
    const donorLumpId = parseEntityId("purchase", donor.lumpId);
    expectedDonorByExpense.set(
      parseEntityId("expense", donor.expenseId),
      donorLumpId,
    );
    for (const rawShipmentId of donor.shipmentIds ?? []) {
      expectedDonorByShipment.set(
        parseEntityId("shipment", rawShipmentId),
        donorLumpId,
      );
    }
  }
  const referencingParcelItems = await q
    .select({
      shipmentId: shipmentItem.shipmentId,
      expenseId: shipmentItem.expenseId,
    })
    .from(shipmentItem)
    .innerJoin(
      shipment,
      and(eq(shipment.id, shipmentItem.shipmentId), notDeleted(shipment)),
    )
    .where(inArray(shipmentItem.expenseId, [...expenseIds]));
  const hasConflict = referencingParcelItems.some((row) => {
    const returningOwner = expectedDonorByExpense.get(row.expenseId!);
    const shipmentReturningOwner = expectedDonorByShipment.get(row.shipmentId);
    return (
      !returningOwner ||
      !shipmentReturningOwner ||
      returningOwner !== shipmentReturningOwner
    );
  });
  if (hasConflict) {
    throw createAppError(
      "RECORD_WORK_STALE",
      "This duplicate-settlement reconciliation cannot be undone because a shipment parcel now references one of the folded expenses.",
    );
  }
}

/** Whether a press on this charge would go through: the press itself, rolled
 * back, so a card never offers what the writer refuses. */
async function wouldReconcile(
  db: Database,
  { orderUuid, item }: GroupedDuplicateSettlementResult,
  candidateKey: string,
  options?: {
    corroboratedAlternativesVerified?: boolean;
    config?: GroupedDuplicateSettlementConfig;
  },
): Promise<boolean> {
  const rolledBack = new Error("The rehearsed press is rolled back.");
  try {
    return await withTransaction(db, async (tx): Promise<never> => {
      await reconcileGroupedDuplicateInternal(
        databaseForTransaction(tx),
        systemActor(),
        {
          orderPurchaseId: orderUuid,
          candidateKey,
          expectedReviewDigest: item.reviewDigest,
          config: options?.config,
        },
        options,
      );
      throw rolledBack;
    });
  } catch (error) {
    if (error === rolledBack) return true;
    if (
      error instanceof AppError &&
      EXPECTED_REHEARSAL_REFUSAL_REASONS.has(error.reason)
    )
      return false;
    throw error;
  }
}

/**
 * Dependency-tested undo for `applyGroupedDuplicateSettlementReconcile`.
 * Re-verifies the full post-reconciliation dependency digest under the money
 * lock so later edits to the order, allocations, attachments, or folded donors
 * are never silently overwritten; otherwise atomically restores the retired
 * bank lumps, expenses, allocations, attachments, email links, survivor
 * metadata, and identity decisions.
 */
export async function undoGroupedDuplicateSettlementReconcile(
  db: Database,
  actor: ActorContext,
  input: {
    orderPurchaseId: string;
    reconcileId: string;
  },
): Promise<{
  reconcileId: string;
  orderPurchaseId: PurchaseId;
  orderShortcode: string;
  restoredBankPurchaseIds: string[];
  restoredAllocations: number;
  replayed: boolean;
}> {
  return withMoneyLock(db, async (tx) =>
    withTransaction(tx, async (innerTx) => {
      const innerDb = databaseForTransaction(innerTx);
      const innerQ = repositoryQueries(innerDb);
      const orderId = parseEntityId("purchase", input.orderPurchaseId);
      const slot = `${GROUPED_DUPLICATE_RECONCILE_SLOT_PREFIX}${input.reconcileId}`;

      const [latest] = await innerQ
        .select()
        .from(decisionCurrentState)
        .where(
          and(
            eq(decisionCurrentState.channel, "assignment"),
            eq(decisionCurrentState.subject, `purchase:${orderId}`),
            eq(decisionCurrentState.slot, slot),
          ),
        )
        .limit(1);

      if (latest?.kind === "none") {
        const undone = groupedReconcileUndoneReceiptSchema.safeParse(
          latest.value,
        );
        if (undone.success && undone.data.reconcileId === input.reconcileId) {
          return {
            ...undone.data.result,
            orderPurchaseId: parseEntityId(
              "purchase",
              undone.data.result.orderPurchaseId,
            ),
            replayed: true,
          };
        }
      }

      if (latest?.kind !== "set") {
        throw createAppError(
          "RECORD_WORK_STALE",
          "No live grouped duplicate-settlement reconciliation receipt exists to undo.",
        );
      }

      const receipt = groupedReconcileUndoReceiptSchema.parse(latest.value);
      const lumpIds = receipt.donors.map((d) =>
        parseEntityId("purchase", d.lumpId),
      );
      const expenseIds = receipt.donors.map((d) =>
        parseEntityId("expense", d.expenseId),
      );
      const expenseAttributionIds = receipt.donors.flatMap(
        (d) => d.expenseAttributionIds,
      );
      const allocationIds = receipt.donors.map((d) => d.allocationId);
      const transactionIds = receipt.donors.map((d) =>
        parseEntityId("financialTransaction", d.transactionId),
      );
      const emailLinkIds = receipt.donors.flatMap((d) => d.emailLinkIds);
      const shipmentIds = receipt.donors.flatMap((d) =>
        (d.shipmentIds ?? []).map((id) => parseEntityId("shipment", id)),
      );
      const redirectedEntityIds = receipt.donors.flatMap(
        (d) => d.redirectedEntityIds,
      );

      const currentDigest = await computeGroupedReconcileUndoDigest(innerDb, {
        orderId,
        lumpIds,
        expenseIds,
        allocationIds,
        transactionIds,
        emailLinkIds,
        shipmentIds,
        redirectedEntityIds,
      });
      if (currentDigest !== receipt.afterDigest) {
        throw createAppError(
          "RECORD_WORK_STALE",
          "This duplicate-settlement reconciliation cannot be undone because the order, its transactions, allocations, identity decisions, attachments, or folded records changed afterward.",
        );
      }

      // Verify that every identity decision written by this fold is still the
      // live current decision before releasing it, so undo never clobbers a
      // newer identity decision.
      for (const donor of receipt.donors) {
        if (!donor.identityDecisionId) continue;
        const [subject, other] = [
          `purchase:${orderId}`,
          `purchase:${donor.lumpId}`,
        ].sort();
        const [currentIdentity] = await innerQ
          .select({ decisionId: decisionCurrentState.decisionId })
          .from(decisionCurrentState)
          .where(
            and(
              eq(decisionCurrentState.channel, "identity"),
              eq(decisionCurrentState.subject, subject!),
              eq(decisionCurrentState.slot, other!),
            ),
          )
          .limit(1);
        if (currentIdentity?.decisionId !== donor.identityDecisionId) {
          throw createAppError(
            "RECORD_WORK_STALE",
            "This duplicate-settlement reconciliation cannot be undone because a newer identity decision supersedes the folded pair.",
          );
        }
      }

      // Reject undo if any live parcel outside a returning donor's own moved
      // shipments now references a returning expense (even for older receipts
      // without `shipmentIds`).
      await assertNoReturningExpenseParcelConflicts(
        innerQ,
        receipt,
        expenseIds,
      );

      const now = new Date();
      // 1. Restore retired donor Purchases, clear their merge redirects, and
      // restore any transitive merge redirects that previously targeted each donor.
      await restorePurchasesWithOrderIdentity(innerTx, lumpIds, now);
      await restoreEntityIdentities(innerTx, lumpIds, {
        clearMergedIntoId: true,
      });
      for (const donor of receipt.donors) {
        if (donor.redirectedEntityIds.length === 0) continue;
        await repointEntityMergeRedirects(
          innerTx,
          donor.redirectedEntityIds,
          donor.lumpId,
        );
      }

      // 2. Restore retired donor bank-lump Expenses and their ExpenseAttribution children.
      // A line that an empty order took over goes back as it was.
      const line = receipt.joinedLineBefore;
      await innerQ
        .update(expense)
        .set({
          deletedAt: null,
          updatedAt: now,
          ...(line && {
            purchaseId: lumpIds[0]!,
            ...line,
          }),
        })
        .where(inArray(expense.id, expenseIds));
      await restoreEntityIdentities(innerTx, expenseIds);
      if (expenseAttributionIds.length > 0) {
        await innerQ
          .update(expenseAttribution)
          .set({ deletedAt: null, updatedAt: now })
          .where(
            sql`${expenseAttribution.id} = ANY(${columnArrayParam(expenseAttributionIds)})`,
          );
      }

      // 3. Move each allocation back to its donor Purchase with original confirmsMerchant.
      // Suppress post-commit FX snap so restoring `orderBefore` / `orderExpensesBefore`
      // is authoritative and never overwritten after commit.
      await collectForeignPurchaseFxSnaps(() =>
        restoreSettlementAllocations(
          innerTx,
          {
            updates: receipt.donors.map((donor) => ({
              allocationId: donor.allocationId,
              purchaseId: parseEntityId("purchase", donor.lumpId),
              confirmsMerchant: donor.originalConfirmsMerchant,
            })),
          },
          actor,
        ),
      );
      const existingSurvivorImages = new Set(receipt.survivorExistingImageIds);
      const addedImageIdsToRemove = new Set<string>();
      for (const donor of receipt.donors) {
        const donorLumpId = parseEntityId("purchase", donor.lumpId);

        // 4. Restore moved donor attachments & email links.
        if (donor.attachmentIds.length > 0) {
          await innerQ
            .update(entityAttachment)
            .set({ deletedAt: null })
            .where(inArray(entityAttachment.id, donor.attachmentIds));
        }
        for (const imageId of donor.attachmentImageIds) {
          if (!existingSurvivorImages.has(imageId)) {
            addedImageIdsToRemove.add(imageId);
          }
        }
        if (donor.emailLinkIds.length > 0) {
          await innerQ
            .update(emailPurchaseLink)
            .set({ purchaseId: donorLumpId, updatedAt: now })
            .where(inArray(emailPurchaseLink.id, donor.emailLinkIds));
        }
        if (donor.shipmentIds?.length) {
          await innerQ
            .update(shipment)
            .set({ purchaseId: donorLumpId, updatedAt: now })
            .where(
              inArray(
                shipment.id,
                donor.shipmentIds.map((id) => parseEntityId("shipment", id)),
              ),
            );
        }

        // 5. Clear the identity `same` decision between order and donor. An empty
        // order would be asked about the same charge again, so there they part.
        const [subject, other] = [
          `purchase:${orderId}`,
          `purchase:${donorLumpId}`,
        ].sort();
        await innerQ.insert(decision).values({
          channel: "identity",
          subject: subject!,
          slot: other!,
          field: other!,
          kind: line ? "distinct" : "none",
          other: other!,
          actorKind:
            actor.channel === "system" || actor.runId !== null
              ? "agent"
              : "member",
          actorId: actor.userId ?? actor.agentId ?? null,
        });
      }

      if (addedImageIdsToRemove.size > 0) {
        await innerQ
          .update(entityAttachment)
          .set({ deletedAt: now })
          .where(
            and(
              eq(entityAttachment.entityId, orderId),
              inArray(
                entityAttachment.imageId,
                [...addedImageIdsToRemove].map((id) =>
                  parseEntityId("image", id),
                ),
              ),
              notDeleted(entityAttachment),
            ),
          );
      }

      // 6. Restore survivor Purchase header metadata (including merged notes).
      const { orderBefore } = receipt;
      await innerQ
        .update(purchase)
        .set({
          vendorAccountId: orderBefore.vendorAccountId
            ? parseEntityId("vendorAccount", orderBefore.vendorAccountId)
            : null,
          purchaserOverrideId: orderBefore.purchaserOverrideId
            ? parseEntityId("ledgerParty", orderBefore.purchaserOverrideId)
            : null,
          defaultProjectId: orderBefore.defaultProjectId
            ? parseEntityId("project", orderBefore.defaultProjectId)
            : null,
          defaultTrade: orderBefore.defaultTrade,
          spendingCategoryId: orderBefore.spendingCategoryId
            ? parseEntityId("spendingCategory", orderBefore.spendingCategoryId)
            : null,
          spendingCategoryOrigin: orderBefore.spendingCategoryOrigin,
          itemizationExpectation: orderBefore.itemizationExpectation,
          statedTotal:
            orderBefore.statedTotalMinor === null
              ? null
              : BigInt(orderBefore.statedTotalMinor),
          displayLabel: orderBefore.displayLabel,
          notes: orderBefore.notes,
          date: orderBefore.date,
          sourceCurrency: orderBefore.sourceCurrency,
          sourceStatedTotalMinor: orderBefore.sourceStatedTotalMinor,
          fxStatus: orderBefore.fxStatus,
          fxRate: orderBefore.fxRate,
          fxRateDate: orderBefore.fxRateDate,
          pointsAccountId: restoredPointsAccountId(orderBefore.pointsAccountId),
          pointsUsed: orderBefore.pointsUsed,
          updatedAt: now,
        })
        .where(eq(purchase.id, orderId));

      if (receipt.orderExpensesBefore?.length) {
        await restorePreFoldSurvivorExpenses(
          innerTx,
          receipt.orderExpensesBefore,
          now,
        );
      }

      await assertMovedShipmentItemsValid(innerDb, shipmentIds);
      await refreshPurchaseReadSnapshots(innerTx, [orderId, ...lumpIds]);

      const restoredBankPurchaseIds = receipt.donors.map(
        (d) => d.lumpShortcode,
      );
      await logAuditEntry(innerDb, actor, {
        entityKind: "purchase",
        entityId: orderId,
        action: "update",
        changes: {
          undoGroupedDuplicateReconcile: {
            from: null,
            to: {
              reconcileId: receipt.reconcileId,
              restoredBankPurchaseIds,
            },
          },
        },
      });

      const result = {
        reconcileId: receipt.reconcileId,
        orderPurchaseId: orderId,
        orderShortcode: receipt.orderShortcode,
        restoredBankPurchaseIds,
        restoredAllocations: receipt.donors.length,
      };
      await innerQ.insert(decision).values({
        channel: "assignment",
        subject: `purchase:${orderId}`,
        slot,
        field: DUPLICATE_FOLD_FIELD,
        kind: "none",
        value: {
          reconcileId: receipt.reconcileId,
          undone: true,
          result,
        },
        other: null,
        actorKind:
          actor.channel === "system" || actor.runId !== null
            ? "agent"
            : "member",
        actorId: actor.userId ?? actor.agentId ?? null,
      });

      // The pair counts twice again, so ask now instead of at the next sweep.
      await openGroupedDuplicateSettlementReview(innerDb, orderId);

      return { ...result, replayed: false };
    }),
  );
}

async function checkExistingBankAllocation(
  tx: Database,
  input: {
    ft: typeof financialTransaction.$inferSelect;
    txDate: string;
    existingAllocs: readonly (typeof financialTransactionAllocation.$inferSelect)[];
    existingBookedExpenses: readonly (typeof expense.$inferSelect)[];
    bookingDecisions: BankBookingDecisions;
    settlementReview: ReconcilePurchaseOrderOptions["settlementReview"];
    actor: ActorContext;
    windowDays: number;
  },
): Promise<ReconcilePurchaseOrderResult | null> {
  const {
    ft,
    txDate,
    existingAllocs,
    existingBookedExpenses,
    bookingDecisions,
    settlementReview,
    actor,
    windowDays,
  } = input;
  const explicitTargetPurchaseId =
    bookingDecisions.purchaseChoice?.kind === "set"
      ? await resolveLiveEntityId(
          tx,
          "purchase",
          bookingDecisions.purchaseChoice.value,
        )
      : null;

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
    if (bookingDecisions.purchaseChoice?.kind === "none") {
      return {
        kind: "conservation_mismatch",
        reason:
          "This transaction already settles an existing Purchase. Review that allocation before creating a standalone Purchase.",
        transactionId: ft.id,
        expectedMinor: ft.amount,
        actualMinor: sumMinor(existingAllocs.map((a) => a.amountMinor)),
      };
    }
    if (bookingDecisions.purchaseChoice?.kind === "set") {
      if (!explicitTargetPurchaseId) {
        return {
          kind: "conservation_mismatch",
          reason: "The selected Purchase is no longer live.",
          transactionId: ft.id,
          expectedMinor: ft.amount,
          actualMinor: sumMinor(existingAllocs.map((a) => a.amountMinor)),
        };
      }
      if (
        !existingAllocs.every((a) => a.purchaseId === explicitTargetPurchaseId)
      ) {
        return {
          kind: "conservation_mismatch",
          reason:
            "This transaction already settles another Purchase. Review that allocation before booking.",
          purchaseId: explicitTargetPurchaseId,
          transactionId: ft.id,
          expectedMinor: ft.amount,
          actualMinor: sumMinor(existingAllocs.map((a) => a.amountMinor)),
        };
      }
    }
    if (!settlementReview) {
      if (!bookingDecisions.purchaseChoice) {
        const converged = await tryReconsiderBankLumpAllocation(tx, {
          ft,
          txDate,
          allocation: existingAllocs[0]!,
          existingAllocCount: existingAllocs.length,
          actor,
          windowDays,
        });
        if (converged) return converged;
      }
      await dismissNeedsYouForRecord(tx, "financialTransaction", ft.id);
    }
    return {
      kind: "noop",
      reason: "already_allocated",
      purchaseIds: existingAllocs.map((a) => a.purchaseId),
    };
  }

  if (existingBookedExpenses.length > 0) {
    if (bookingDecisions.purchaseChoice?.kind === "none") {
      return {
        kind: "conservation_mismatch",
        reason:
          "This transaction already has booked Expenses on an existing Purchase.",
        transactionId: ft.id,
        expectedMinor: ft.amount,
        actualMinor: null,
      };
    }
    if (
      bookingDecisions.purchaseChoice?.kind === "set" &&
      (!explicitTargetPurchaseId ||
        existingBookedExpenses.some(
          (row) => row.purchaseId !== explicitTargetPurchaseId,
        ))
    ) {
      return {
        kind: "conservation_mismatch",
        reason: explicitTargetPurchaseId
          ? "This transaction already has booked Expenses on another Purchase."
          : "The selected Purchase is no longer live.",
        ...(explicitTargetPurchaseId
          ? { purchaseId: explicitTargetPurchaseId }
          : {}),
        transactionId: ft.id,
        expectedMinor: ft.amount,
        actualMinor: null,
      };
    }
    return { kind: "noop", reason: "already_booked" };
  }

  return null;
}

function bankTransactionSkipReason(
  ft: typeof financialTransaction.$inferSelect | undefined,
): string | null {
  if (!ft) return "missing_transaction";
  if (ft.status === "void" || ft.status === "expected") {
    return "transaction_not_settleable";
  }
  if (ft.ledgerTransferId !== null) return "linked_to_transfer";
  if (!BANK_SPENDING_KINDS.has(ft.kind)) return "non_spending_kind";
  if (ft.amount === 0n) return "zero_amount";
  const signViolation = financialTransactionSettlementViolation({
    linked: true,
    kind: ft.kind,
    amount: ft.amount < 0n ? -1 : 1,
  });
  if (signViolation) return "invalid_settlement_sign";
  if (!txEffectiveDate(ft)) return "missing_date";
  return null;
}

async function applyPurchaseRejectionPrecedence(
  tx: Database,
  bookingDecisions: BankBookingDecisions,
  distinctAtById: ReadonlyMap<string, { at: Date; id: string }>,
): Promise<BankBookingDecisions> {
  if (bookingDecisions.purchaseChoice?.kind !== "set") return bookingDecisions;
  const chosenPurchaseId = await resolveLiveEntityId(
    tx,
    "purchase",
    bookingDecisions.purchaseChoice.value,
  );
  const distinctRecord = chosenPurchaseId
    ? distinctAtById.get(chosenPurchaseId)
    : undefined;
  const overriddenByDistinct =
    distinctRecord !== undefined &&
    (distinctRecord.at > bookingDecisions.purchaseChoice.at ||
      (distinctRecord.at.getTime() ===
        bookingDecisions.purchaseChoice.at.getTime() &&
        distinctRecord.id > bookingDecisions.purchaseChoice.decisionId));
  return overriddenByDistinct
    ? { ...bookingDecisions, purchaseChoice: null }
    : bookingDecisions;
}

async function loadBankTransactionCandidatePurchases(
  tx: Database,
  input: {
    resolvedVendor: typeof vendor.$inferSelect | null;
    isRefundCredit: boolean;
    minDate: string;
    maxDate: string;
    evidencePurchaseIds: readonly PurchaseId[];
    samePurchaseIds: ReadonlySet<string>;
  },
): Promise<{
  rows: (typeof purchase.$inferSelect)[];
  promotedSiblingOriginPurchaseIds: Set<string>;
}> {
  const q = repositoryQueries(tx);
  const {
    resolvedVendor,
    isRefundCredit,
    minDate,
    maxDate,
    evidencePurchaseIds,
    samePurchaseIds,
  } = input;
  const purchaseFilters = [];
  const siblingVendorIds =
    resolvedVendor && isLessSpecificSiblingVendor(resolvedVendor)
      ? await loadSiblingVendorIds(tx, resolvedVendor)
      : [];
  if (resolvedVendor) {
    purchaseFilters.push(
      and(
        eq(purchase.vendorId, resolvedVendor.id),
        gte(purchase.date, minDate),
        lte(purchase.date, maxDate),
      ),
    );
    if (siblingVendorIds.length > 0) {
      // Only include a more-specific sibling Purchase (Whole Foods Market)
      // when it already carries an accepted observation originating on this
      // platform Vendor (Amazon), never an unrelated in-store Purchase.
      purchaseFilters.push(
        and(
          inArray(purchase.vendorId, siblingVendorIds),
          gte(purchase.date, minDate),
          lte(purchase.date, maxDate),
          sql`EXISTS (
            SELECT 1 FROM ${sourceOrderObservation} obs
            WHERE obs."purchaseId" = ${purchase.id}
              AND obs."vendorId" = ${resolvedVendor.id}
          )`,
        ),
      );
    }
    if (isRefundCredit) {
      const refundWindowRows = await q
        .selectDistinct({ purchaseId: expense.purchaseId })
        .from(expense)
        .innerJoin(purchase, eq(purchase.id, expense.purchaseId))
        .where(
          and(
            notDeleted(expense),
            notDeleted(purchase),
            eq(purchase.vendorId, resolvedVendor.id),
            ne(purchase.lifecycleDisposition, "cancelled"),
            eq(expense.future, false),
            eq(expense.economicRole, "vendor"),
            ne(expense.lineKind, "discount"),
            lt(expense.cost, 0n),
            gte(expense.date, minDate),
            lte(expense.date, maxDate),
            sql`(
              ${expense.bookingTransactionCode} IS NULL
              OR NOT EXISTS (
                SELECT 1
                FROM "FinancialTransactionAllocation" fta
                JOIN "FinancialTransaction" ft ON ft.id = fta."transactionId"
                WHERE fta."purchaseId" = ${purchase.id}
                  AND ${notDeleted("fta")}
                  AND ${notDeleted("ft")}
                  AND ft.status <> ${financialTransactionStatus.enum.void}
                  AND ft.shortcode = ${expense.bookingTransactionCode}
                  AND fta."amountMinor" < 0
              )
            )`,
          ),
        );
      const refundWindowPurchaseIds = refundWindowRows
        .map((r) => r.purchaseId)
        .filter((id): id is PurchaseId => id !== null);
      if (refundWindowPurchaseIds.length > 0) {
        purchaseFilters.push(inArray(purchase.id, refundWindowPurchaseIds));
      }
    }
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
  if (purchaseFilters.length === 0)
    return { rows: [], promotedSiblingOriginPurchaseIds: new Set() };
  const rows = await q
    .select()
    .from(purchase)
    .where(and(notDeleted(purchase), or(...purchaseFilters)));
  const promotedSiblingOriginPurchaseIds = new Set<string>();
  if (resolvedVendor && siblingVendorIds.length > 0) {
    const siblingSet = new Set<string>(siblingVendorIds);
    const siblingCandidateIds = rows
      .filter((row) => siblingSet.has(row.vendorId))
      .map((row) => row.id);
    if (siblingCandidateIds.length > 0) {
      const originObs = await q
        .selectDistinct({ purchaseId: sourceOrderObservation.purchaseId })
        .from(sourceOrderObservation)
        .where(
          and(
            inArray(sourceOrderObservation.purchaseId, siblingCandidateIds),
            eq(sourceOrderObservation.vendorId, resolvedVendor.id),
          ),
        );
      for (const obs of originObs) {
        if (obs.purchaseId)
          promotedSiblingOriginPurchaseIds.add(obs.purchaseId);
      }
    }
  }
  return { rows, promotedSiblingOriginPurchaseIds };
}

async function createStandaloneBankPurchaseOrHoldRefund(
  tx: Database,
  input: {
    ft: typeof financialTransaction.$inferSelect;
    isRefundCredit: boolean;
    resolvedVendor: typeof vendor.$inferSelect | null;
    purchaserId: LedgerPartyId | null;
    txDate: string;
    actor: ActorContext;
    bookingDecisions: BankBookingDecisions;
  },
): Promise<ReconcilePurchaseOrderResult> {
  if (input.isRefundCredit) {
    return { kind: "noop", reason: "unmatched_refund_credit" };
  }
  if (!input.resolvedVendor) {
    return { kind: "noop", reason: "unresolved_vendor" };
  }
  return createPurchaseFromBankTransaction(tx, {
    ft: input.ft,
    resolvedVendor: input.resolvedVendor,
    purchaserId: input.purchaserId,
    txDate: input.txDate,
    actor: input.actor,
    bookingDecisions: input.bookingDecisions,
  });
}

async function bankSettlementContext(
  tx: Database,
  ft: typeof financialTransaction.$inferSelect,
  actor: ActorContext,
) {
  const q = repositoryQueries(tx);
  const [
    allocationHistory,
    existingBookedExpenses,
    rawBookingDecisions,
    identityDecisions,
  ] = await Promise.all([
    // includes-deleted: removing a reviewed link supersedes its original identity decision.
    q
      .select()
      .from(financialTransactionAllocation)
      .where(eq(financialTransactionAllocation.transactionId, ft.id)),
    q
      .select()
      .from(expense)
      .where(
        and(
          eq(expense.bookingTransactionCode, ft.shortcode),
          notDeleted(expense),
        ),
      ),
    loadBankBookingDecisions(tx, ft.id),
    loadPurchaseIdentityDecisions(tx, [
      `financialTransaction:${ft.id}`,
      `purchaseEvent:${ft.id}`,
    ]),
  ]);

  const bookingDecisions = await applyPurchaseRejectionPrecedence(
    tx,
    rawBookingDecisions,
    identityDecisions.distinctAtById,
  );

  // A delegated receipt proves one link. Never replay a different receipt,
  // restore a cancelled order or create spending to make that link fit.
  const directOnly = isDelegatedSettlement(actor);
  const blocked =
    directOnly &&
    !!(
      allocationHistory.length ||
      existingBookedExpenses.length ||
      bookingDecisions.purchaseChoice ||
      identityDecisions.sameIds.size ||
      identityDecisions.distinctIds.size
    );
  return {
    allocationHistory,
    existingBookedExpenses,
    bookingDecisions,
    identityDecisions,
    directOnly,
    blocked,
  };
}

/** Join the one order without a total this charge pays, ask when it is not the
 * only fit, or return null to book the charge by itself when none is near. */
async function settleOpenOrder(
  tx: Database,
  {
    resolvedVendor,
    distinctPurchaseIds,
    candidates,
    allocateSelected,
    ...review
  }: Pick<
    Parameters<typeof offerSettlementChoices>[1],
    "ft" | "txDate" | "purchaserId" | "candidateRows" | "settlementReview"
  > & {
    resolvedVendor: { id: VendorId } | null;
    distinctPurchaseIds: ReadonlySet<string>;
    candidates: readonly BankPurchaseMatchCandidate[];
    allocateSelected: (
      target: BankPurchaseMatchCandidate,
    ) => Promise<ReconcilePurchaseOrderResult>;
  },
): Promise<ReconcilePurchaseOrderResult | null> {
  const { ft, txDate, purchaserId, settlementReview } = review;
  const none = settlementReview
    ? { kind: "noop" as const, reason: "settlement_no_match" }
    : null;
  if (!resolvedVendor) return none;
  const { joins, orders } = await matchOpenOrder(tx, {
    id: ft.id,
    kind: ft.kind,
    amountMinor: ft.amount,
    merchant: ft.merchant,
    date: txDate,
    vendorId: resolvedVendor.id,
    purchaserId,
    notThese: distinctPurchaseIds,
  });
  const open = candidates.filter(({ id }) =>
    orders.some((order) => order.id === id),
  );
  const [only] = open;
  if (!only) return none;
  if (!joins)
    return offerSettlementChoices(tx, {
      ...review,
      matchVendorId: resolvedVendor.id,
      conflicting: false,
      reviewChoices: open,
      unranked: true,
    });
  if (
    settlementReview &&
    !settlementReview.allocateCandidateIds.includes(only.id)
  )
    return {
      kind: "noop",
      reason: "settlement_review_unique",
      purchaseId: only.id,
    };
  return allocateSelected(only);
}

async function reconcileBankTransactionTarget(
  tx: Database,
  transactionId: string,
  actor: ActorContext,
  windowDays: number,
  settlementReview?: ReconcilePurchaseOrderOptions["settlementReview"],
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

  const skipReason = bankTransactionSkipReason(ft);
  if (skipReason || !ft)
    return { kind: "noop", reason: skipReason ?? "missing_transaction" };
  const txDate = txEffectiveDate(ft)!;

  const {
    allocationHistory,
    existingBookedExpenses,
    bookingDecisions,
    identityDecisions,
    directOnly,
    blocked,
  } = await bankSettlementContext(tx, ft, actor);
  if (blocked) return { kind: "noop", reason: "settlement_context_changed" };
  const existingAllocs = allocationHistory.filter((row) => !row.deletedAt);
  const existingOutcome = await checkExistingBankAllocation(tx, {
    ft,
    txDate,
    existingAllocs,
    existingBookedExpenses,
    bookingDecisions,
    settlementReview,
    actor,
    windowDays,
  });
  if (existingOutcome) return existingOutcome;

  const [account] = await q
    .select()
    .from(financialAccount)
    .where(
      and(eq(financialAccount.id, ft.accountId), notDeleted(financialAccount)),
    )
    .limit(1);
  if (!account) return { kind: "noop", reason: "missing_account" };

  if (bookingDecisions.purchaseChoice?.kind === "set") {
    if (settlementReview)
      return { kind: "noop", reason: "settlement_context_changed" };
    return reconcileExplicitPurchaseTarget(tx, {
      ft,
      txDate,
      purchaseChoice: bookingDecisions.purchaseChoice,
      bookingDecisions,
      allocationHistory,
      actor,
    });
  }

  const purchaserId = await resolveAccountPurchaserId(tx, account, txDate);
  const resolvedVendor = await resolveTransactionVendor(tx, ft, account);

  const isRefundCredit = ft.kind === "refund" || ft.amount < 0n;

  if (bookingDecisions.purchaseChoice?.kind === "none") {
    if (settlementReview)
      return { kind: "noop", reason: "settlement_no_match" };
    return createStandaloneBankPurchaseOrHoldRefund(tx, {
      ft,
      isRefundCredit,
      resolvedVendor,
      purchaserId,
      txDate,
      actor,
      bookingDecisions,
    });
  }
  const paymentEvidenceMatches = await findPaymentEvidenceMatches(
    tx,
    ft,
    account,
    txDate,
    resolvedVendor,
  );
  const { purchaseIds: evidencePurchaseIds, unlinkedObservationIds } =
    paymentEvidenceMatches;
  const { distinctIds: distinctPurchaseIds, sameIds: samePurchaseIds } =
    identityDecisions;
  if (allocationHistory.some((row) => samePurchaseIds.has(row.purchaseId)))
    return { kind: "noop", reason: "settlement_removed" };
  const orderRef =
    ft.kind === "purchase" ? statementOrderReference(ft.rawDescription) : null;
  if (
    (settlementReview || directOnly) &&
    (orderRef || samePurchaseIds.size === 1 || unlinkedObservationIds.length)
  )
    return { kind: "noop", reason: "settlement_context_changed" };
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
      provesChargeForPurchase: paymentEvidenceMatches.provesChargeForPurchase,
      actor,
    });

  // If an unlinked revision observation's payment matches this bank charge,
  // try reconciling that observation first (it will apply the bank-proven
  // revision and allocate this transaction atomically if merchant & amount prove it).
  const revAllocated =
    !directOnly &&
    !settlementReview &&
    (await tryReconcileUnlinkedObservationForBankTx(tx, {
      unlinkedObservationIds,
      ft,
      actor,
      windowDays,
    }));
  if (revAllocated) return revAllocated;

  const minDate = shiftPlainDate(txDate, -windowDays);
  const maxDate = shiftPlainDate(txDate, windowDays);
  const { rows: candidateRows, promotedSiblingOriginPurchaseIds } =
    await loadBankTransactionCandidatePurchases(tx, {
      resolvedVendor,
      isRefundCredit,
      minDate,
      maxDate,
      evidencePurchaseIds,
      samePurchaseIds,
    });

  const targetSign: -1 | 1 = ft.amount < 0n ? -1 : 1;
  const capacityMap = await buildPurchaseCapacities(
    tx,
    candidateRows,
    targetSign,
    ft.amount > 0n,
  );
  const candidates = [...capacityMap.values()];

  const allocateSelected = async (
    target: BankPurchaseMatchCandidate,
  ): Promise<ReconcilePurchaseOrderResult> => {
    const row = candidateRows.find((r) => r.id === target.id);
    if (!row) throw new Error("Selected settlement is missing its purchase");
    // A bound receipt still contends by amount. The selected Purchase needs
    // payment proof before an automatic debit, even when the receipt reused it.
    if (
      !isRefundCredit &&
      !samePurchaseIds.has(row.id) &&
      (await loadBoundOrderObservations(tx, [row.id])).some(
        ({ observation, repair }) =>
          repair &&
          observation.extraction.status === "ready" &&
          !isBrowserReviewHeld(observation.extraction) &&
          observation.extraction.candidate != null &&
          observation.extraction.candidate.sourceEvent !== "cancelled" &&
          observation.extraction.candidate.sourceEvent !== "refunded",
      ) &&
      !(await paymentEvidenceMatches.provesChargeForPurchase(row.id))
    ) {
      return {
        kind: "noop",
        reason: "awaiting_receipt_payment_proof",
        purchaseId: row.id,
      };
    }
    if (row.lifecycleDisposition === "cancelled") {
      if (
        directOnly ||
        settlementReview ||
        target.lifecycleDisposition === "cancelled" ||
        ft.status !== "posted"
      )
        return { kind: "noop", reason: "awaiting_restoration_proof" };
      const blockedRestoration =
        await findBlockingCancelledRestorationObservation(tx, row, ft);
      if (blockedRestoration) return blockedRestoration;
      const restoreResult = await restoreCancelledPurchaseIfBankProven(
        tx,
        row,
        [{ tx: ft, amountMinor: ft.amount }],
        actor,
      );
      if (!restoreResult.restored) {
        if (isRefundCredit)
          return { kind: "noop", reason: "unmatched_refund_credit" };
        if (!resolvedVendor || samePurchaseIds.size)
          return { kind: "noop", reason: "awaiting_restoration_proof" };
        return createPurchaseFromBankTransaction(tx, {
          ft,
          resolvedVendor,
          purchaserId,
          txDate,
          actor,
          bookingDecisions,
        });
      }
    }
    // An order without a total holds no spending yet, so the charge brings it.
    if (!target.capacity.lines.length && row.statedTotal === null) {
      const joined = await reconcileExplicitPurchaseTarget(tx, {
        ft,
        txDate,
        purchaseChoice: { kind: "set", value: row.id, at: new Date() },
        bookingDecisions,
        allocationHistory,
        actor,
      });
      if (joined.kind === "allocated_existing")
        await recordOpenOrderJoin(tx, actor, row.id);
      return joined;
    }
    const bankConfirmsMerchant = await bankTxConfirmsPurchaseMerchant(
      tx,
      ft,
      resolvedVendor,
      row.vendorId,
    );
    const confirmsMerchant = await resolveAllocationConfirmsMerchant(tx, {
      merchant: ft.merchant,
      rawDescription: ft.rawDescription,
      targetVendorId: row.vendorId,
      requested: bankConfirmsMerchant,
    });
    return allocateBankTransactionToPurchase(tx, {
      ft,
      targetPurchaseId: row.id,
      targetShortcode: row.shortcode,
      actor,
      confirmsMerchant: directOnly ? false : confirmsMerchant,
      linkOnly: directOnly,
      acknowledgeSettlementConflicts: samePurchaseIds.has(row.id),
    });
  };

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

  if (confirmedSameTargets.length === 1 && samePurchaseIds.size === 1)
    return allocateSelected(confirmedSameTargets[0]!);
  const conflicting = confirmedSameTargets.length > 1;

  const matchVendorId =
    resolvedVendor?.id ??
    (candidates.length === 1 || conflicting ? candidates[0]!.vendorId : null);

  if (matchVendorId) {
    const match = conflicting
      ? { kind: "ambiguous" as const, purchases: confirmedSameTargets }
      : matchBankTransactionToPurchases(
          {
            id: ft.id,
            vendorId: matchVendorId,
            kind: ft.kind,
            amountMinor: ft.amount,
            date: txDate,
            purchaserId,
            distinctPurchaseIds,
            provedPaymentId: paymentEvidenceMatches.provedPaymentId,
            provedAnchorPurchaseIds:
              paymentEvidenceMatches.provedAnchorPurchaseIds,
            promotedSiblingOriginPurchaseIds,
          },
          candidates,
          windowDays,
        );

    if (directOnly)
      return match.kind === "unique"
        ? allocateSelected(match.purchase)
        : { kind: "noop", reason: "settlement_no_match" };
    const reviewChoices = await settlementReviewChoices(
      tx,
      match,
      ft.id,
      actor,
      windowDays,
      settlementReview?.probe,
    );
    if (reviewChoices) {
      return offerSettlementChoices(tx, {
        ft,
        txDate,
        matchVendorId,
        purchaserId,
        conflicting,
        reviewChoices,
        candidateRows,
        settlementReview,
      });
    }
    if (match.kind === "unique") {
      const target = match.purchase;
      if (
        settlementReview &&
        !settlementReview.allocateCandidateIds.includes(target.id)
      )
        return {
          kind: "noop",
          reason: "settlement_review_unique",
          purchaseId: target.id,
        };
      if (!settlementReview) {
        const routed = await tryRouteUniqueBankMatchThroughMultiLegPlanner(tx, {
          ft,
          account,
          txDate,
          purchaserId,
          target,
          candidateRows,
          distinctPurchaseIds,
          actor,
          windowDays,
        });
        if (routed) return routed;
      }
      return allocateSelected(target);
    }
  }

  if (directOnly) return { kind: "noop", reason: "settlement_no_match" };
  if (!settlementReview) {
    const multiLegOutcome = await tryConvergeUnallocatedBankTxForMultiLegOrder(
      tx,
      {
        ft,
        account,
        txDate,
        purchaserId,
        candidates,
        candidateRows,
        distinctPurchaseIds,
        actor,
        windowDays,
      },
    );
    if (multiLegOutcome) return multiLegOutcome;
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

  const openOrder = await settleOpenOrder(tx, {
    ft,
    txDate,
    resolvedVendor,
    purchaserId,
    distinctPurchaseIds,
    candidates,
    candidateRows,
    settlementReview,
    allocateSelected,
  });
  if (openOrder) return openOrder;
  return createStandaloneBankPurchaseOrHoldRefund(tx, {
    ft,
    isRefundCredit,
    resolvedVendor,
    purchaserId,
    txDate,
    actor,
    bookingDecisions,
  });
}

export async function softDeleteEntityRows(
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
    await redirectAndTombstoneEntityIdentities(tx, mergedIntoId, ids, now);
  } else {
    await tombstoneEntityIdentities(tx, ids, now, { pruneSnapshots: false });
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
  headerDefaultOutingId: EntityId<"outing"> | null;
  headerPurchaserId: LedgerPartyId | null;
  headerSpendingCategoryId: EntityId<"spendingCategory"> | null;
  lineChoices: Map<string, OrderLineDecisionChoice>;
  lineRecordChoices: Map<string, typeof decision.$inferSelect>;
  sourceHead: { observationId: string; supersedes: string[] } | null;
  supersededByObservationId: Map<string, string>;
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

export async function syncObservationFactKeys(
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
  const rawOuting = stringField("defaultOutingId");
  const headerDefaultOutingId = rawOuting
    ? parseEntityId("outing", rawOuting)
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
  const supersededByObservationId = new Map<string, string>();
  const headField = orderSourceHeadField(observation);
  for (const [field, row] of latestAssignment) {
    if (!field.startsWith("source-head:") || row.kind !== "set") continue;
    const parsed = reviewedOrderHead.safeParse(row.value);
    if (!parsed.success) continue;
    if (field === headField) sourceHead = parsed.data;
    for (const supersededId of parsed.data.supersedes) {
      supersededByObservationId.set(supersededId, parsed.data.observationId);
    }
  }

  const reimport = parseReimportDecision(latestAssignment.get("reimport"));

  return {
    explicitPurchaseId,
    explicitPurchaseNone,
    hasExplicitReceiptTarget,
    headerVendorAccountId,
    headerDefaultTrade,
    headerDefaultProjectId,
    headerDefaultOutingId,
    headerPurchaserId,
    headerSpendingCategoryId,
    lineChoices,
    lineRecordChoices,
    sourceHead,
    supersededByObservationId,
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
    tender?: PaymentTender;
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
    /** Of the line these replace. */
    kept?: Awaited<ReturnType<typeof loadKeptFields>>;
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
          productQuantityUnit: receiptProductQuantityUnit(line, validQuantity),
          url: line.productUrl ?? null,
          bookingTransactionCode: null,
          outingId: input.kept?.outingId,
          future: false,
        },
      );
      if (input.kept?.shares.length)
        await innerTx.insert(expenseAttribution).values(
          input.kept.shares.map((share) => ({
            ...share,
            expenseId: inserted.id,
          })),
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
        changes: createdMoneyChanges("expense", row),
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
        changes: createdMoneyChanges("expense", inserted),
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
    /** Only a bank-proven revision can replace an existing total. */
    revisionTotalMinor?: bigint | null;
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
  if (patch.vendorAccountId) {
    const [lockedAccount] = await repositoryQueries(tx)
      .select({ id: vendorAccount.id, vendorId: vendorAccount.vendorId })
      .from(vendorAccount)
      .where(
        and(
          eq(vendorAccount.id, patch.vendorAccountId),
          notDeleted(vendorAccount),
        ),
      )
      .for("share");
    if (!lockedAccount || lockedAccount.vendorId !== existing.vendorId) {
      delete patch.vendorAccountId;
    }
  }
  const values = {
    ...(options?.revisionTotalMinor !== undefined
      ? { statedTotal: options.revisionTotalMinor }
      : {}),
    ...patch,
    ...(nextNotes !== undefined ? { notes: nextNotes } : {}),
  };
  if (!Object.keys(values).length) return false;
  await updatePurchaseRowWithOrderIdentity(tx, existing.id, {
    ...values,
    updatedAt: new Date(),
  });
  const changes = purchaseEventAuditDiff(existing, Object.entries(values));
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
    await dismissNeedsYouByDedupeKey(tx, `order:purchase:${observation.id}`);
  }
  await syncObservationFactKeys(tx, observation, {
    effectiveVendorId: effectiveVendorId ?? observation.vendorId,
    purchaseId: observation.purchaseId,
  });
}

/** An order's stated payments as match reads; anchors to proved chargedAt / shipment date, else noon UTC on the order date. */
function orderPaymentReads(
  payments: readonly {
    amount: number;
    chargedAt?: string | null;
    cardLastFour?: string | null;
    tender?: PaymentTender;
  }[],
  orderDate: string,
  candidate?: Pick<ExtractedOrderCandidate, "shipments" | "sourceEvent"> | null,
): PaymentMatchRead[] {
  return payments.map((p) => {
    const anchor = paymentProofAnchor(p, candidate ?? null, orderDate);
    return {
      amountMinor: moneyToMinor(p.amount),
      chargedAt: anchor?.date ?? new Date(`${orderDate}T12:00:00.000Z`),
      cardLastFour: p.cardLastFour ?? null,
      tender: p.tender ?? "unknown",
    };
  });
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
  const anchorDates = [
    input.date,
    ...input.paymentReads.flatMap((p) =>
      p.chargedAt ? [p.chargedAt.toISOString().slice(0, 10)] : [],
    ),
  ].sort();
  const minDate = shiftPlainDate(anchorDates[0]!, -POSTING_WINDOW_DAYS);
  const maxDate = shiftPlainDate(
    anchorDates[anchorDates.length - 1]!,
    POSTING_WINDOW_DAYS,
  );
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
    candidate: ExtractedOrderCandidate;
    booking: ReturnType<typeof orderBookingInput>;
    purchaserId: LedgerPartyId | null;
    ownPurchaseId: PurchaseId | null;
    observation?: typeof sourceOrderObservation.$inferSelect;
    eventKey?: string;
  },
): Promise<Array<{
  tx: typeof financialTransaction.$inferSelect;
  amountMinor: bigint;
  confirmsMerchant: boolean;
}> | null> {
  const {
    effectiveVendorId,
    vendorRow,
    candidate,
    booking,
    purchaserId,
    ownPurchaseId,
    observation,
    eventKey,
  } = input;
  if (
    candidate.payments.length === 0 ||
    booking.totalMinor === null ||
    !booking.date
  ) {
    return null;
  }

  // Multi-leg bank proof MUST go through `planOrderSettlementSet` so equal-amount
  // independent provider identities, distinct billed units, posted-purchase status,
  // competing orders, and exact conservation are enforced before rewriting or allocating.
  if (candidate.payments.length >= 2) {
    if (!observation || !eventKey || ownPurchaseId === null) return null;
    const paymentLegs: SettlementPaymentLeg[] = candidate.payments.map(
      (p, index) => {
        const anchor = paymentProofAnchor(p, candidate, booking.date);
        return {
          paymentIndex: index,
          amountMinor: moneyToMinor(p.amount),
          chargedAt: anchor?.date ?? null,
          cardLastFour: p.cardLastFour ?? null,
          tender: p.tender ?? "unknown",
          reference: p.description ?? null,
          hasExplicitChargedAt: p.chargedAt != null,
          explicit: true,
        };
      },
    );
    const paidSum = sumMinor(paymentLegs.map((p) => p.amountMinor));
    if (paidSum !== booking.totalMinor) return null;

    const loaded = await loadOrderSettlementCandidates(tx, {
      observation,
      effectiveVendorId,
      vendorRow,
      candidateMerchant: candidate.merchant ?? vendorRow.name,
      eventKey,
      purchaseId: ownPurchaseId,
      orderDate: booking.date,
      orderTotalMinor: booking.totalMinor,
      purchaserId,
      paymentReads: paymentLegs,
      kinds: ["purchase"],
      includeBankLumps: false,
    });
    const merchantConfirmedCandidates = loaded.candidates.filter(
      (c) => c.confirmsMerchant,
    );
    if (merchantConfirmedCandidates.length < paymentLegs.length) return null;

    const competingOrdersByTransactionId = await findCompetingOrdersForCharges(
      tx,
      {
        observation,
        effectiveVendorId,
        eventKey,
        purchaseId: ownPurchaseId,
        purchaserId,
        charges: merchantConfirmedCandidates,
      },
    );
    const plan = planOrderSettlementSet({
      order: {
        accepted: true,
        vendorId: effectiveVendorId,
        purchaserId,
        orderTotalMinor: booking.totalMinor,
        remainingCapacityMinor: booking.totalMinor,
        payments: paymentLegs,
        billedUnitsByAmountMinor: billedUnitsByAmountMinor(candidate),
        existingAllocations: [],
      },
      candidates: merchantConfirmedCandidates,
      competingOrdersByTransactionId,
    });
    if (
      plan.kind !== "proved" ||
      plan.unbackedStoredValueMinor !== 0n ||
      plan.legs.length !== paymentLegs.length ||
      plan.legs.some(
        (leg) => leg.source !== "unallocated" || !leg.confirmsMerchant,
      )
    ) {
      return null;
    }
    const result: Array<{
      tx: typeof financialTransaction.$inferSelect;
      amountMinor: bigint;
      confirmsMerchant: boolean;
    }> = [];
    for (const leg of plan.legs) {
      const matchedTx = loaded.txById.get(leg.transactionId);
      if (
        !matchedTx ||
        matchedTx.status !== "posted" ||
        matchedTx.kind !== "purchase"
      ) {
        return null;
      }
      result.push({
        tx: matchedTx,
        amountMinor: leg.amountMinor,
        confirmsMerchant: leg.confirmsMerchant,
      });
    }
    return result;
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
    readAllocationsFrom(q, txIds),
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
  const allocsByTx = groupRows(allocs, "transactionId");

  const merchantNames = [
    candidate.merchant,
    vendorRow.name,
    ...(vendorRow.aliases ?? []),
  ];
  const chargeCandidates: ChargeMatchRead[] = [];
  const txById = new Map<string, typeof financialTransaction.$inferSelect>();
  for (const row of rawTxs) {
    const rowAllocs = allocsByTx.get(row.id) ?? [];
    // During a tie, include competing charges even if already claimed elsewhere.
    if (
      ownPurchaseId !== null &&
      rowAllocs.some((a) => a.purchaseId !== ownPurchaseId)
    )
      continue;
    // Bank proof always requires the row's merchant text to name the seller.
    const charge = await sellerCompatibleCharge(tx, {
      row,
      account: accountById.get(row.accountId),
      effectiveVendorId,
      purchaserId,
      merchantAccepts: () =>
        merchantTextNamesVendor(
          row.merchant,
          row.rawDescription,
          merchantNames,
        ),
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
    confirmsMerchant: boolean;
  }> = [];
  for (const leg of matched) {
    const matchedTx = txById.get(leg.transactionId);
    if (!matchedTx) return null;
    if (ownPurchaseId === null) {
      const allocations = allocsByTx.get(matchedTx.id);
      if (
        matchedTx.status !== "posted" ||
        allocations?.length !== 1 ||
        allocations[0]?.amountMinor !== leg.amountMinor
      )
        return null;
    }
    result.push({
      tx: matchedTx,
      amountMinor: leg.amountMinor,
      confirmsMerchant: true,
    });
  }
  return result;
}

function billedUnitsByAmountMinor(
  candidate: ExtractedOrderCandidate,
): Map<bigint, number> {
  const counts = new Map<bigint, number>();
  for (const line of candidate.lines) {
    if (line.lineKind !== "principal") continue;
    if (
      line.amount == null ||
      !Number.isFinite(line.amount) ||
      line.amount <= 0
    )
      continue;
    const lineMinor = moneyToMinor(line.amount);
    const qty =
      line.quantity != null &&
      Number.isInteger(line.quantity) &&
      line.quantity > 1
        ? line.quantity
        : 1;
    if (qty === 1) {
      counts.set(lineMinor, (counts.get(lineMinor) ?? 0) + 1);
    } else if (lineMinor % BigInt(qty) === 0n) {
      const unitMinor = lineMinor / BigInt(qty);
      counts.set(unitMinor, (counts.get(unitMinor) ?? 0) + qty);
    }
  }
  return counts;
}

function provedOrderChargeAnchors(
  candidate: ExtractedOrderCandidate,
): ProvedChargeAnchor[] {
  const anchors: ProvedChargeAnchor[] = [];
  const seen = new Set<string>();
  const addAnchor = (anchor: ProvedChargeAnchor) => {
    const key = `${anchor.date}|${anchor.amountMinor}|${anchor.tender}`;
    if (seen.has(key)) return;
    seen.add(key);
    anchors.push(anchor);
  };
  if (candidate.payments.length > 0) {
    for (const payment of candidate.payments) {
      const anchor = paymentProofAnchor(payment, candidate, null);
      if (anchor?.proved && payment.amount > 0) {
        addAnchor({
          date: anchor.date.toISOString().slice(0, 10),
          amountMinor: moneyToMinor(payment.amount),
          tender: payment.tender ?? "unknown",
        });
      }
    }
    return anchors;
  }
  if (
    candidate.sourceEvent === "shipped" &&
    candidate.printedGrandTotal != null &&
    candidate.printedGrandTotal > 0
  ) {
    const shipped = shipmentInvoiceDate(candidate);
    if (shipped) {
      addAnchor({
        date: shipped.toISOString().slice(0, 10),
        amountMinor: moneyToMinor(candidate.printedGrandTotal),
        tender: "unknown",
      });
    }
  }
  return anchors;
}

/** Purchase defaults the parts of one order may share with the Purchase they
 * join. Any other member edit keeps a part from joining. */
const SHARED_DEFAULTS = [
  "spendingCategoryId",
  "spendingCategoryOrigin",
  "defaultTrade",
  "defaultProjectId",
  "purchaserOverrideId",
];

/** The Purchases a member edited, counting no edit of only `ignored` fields,
 * nor with `exceptItemizing` what an itemization or its undo wrote. */
async function loadEditedPurchaseIds(
  tx: Database,
  purchaseIds: readonly PurchaseId[],
  ignored: readonly string[],
  exceptItemizing = false,
): Promise<Set<string>> {
  const q = repositoryQueries(tx);
  // Rows of one write share its transaction's time.
  const itemizing = alias(auditLog, "itemizing");
  const [updates, decisions] = await Promise.all([
    q
      .select({ entityId: auditLog.entityId })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "purchase"),
          inArray(auditLog.entityId, [...purchaseIds]),
          eq(auditLog.action, "update"),
          ne(auditLog.channel, "system"),
          ignored.length
            ? sql`coalesce(${auditLog.changes} - ${textArrayParam(ignored)} <> '{}'::jsonb, true)`
            : undefined,
          exceptItemizing
            ? notExists(
                q
                  .select({ id: itemizing.id })
                  .from(itemizing)
                  .where(
                    and(
                      eq(itemizing.entityKind, "purchase"),
                      eq(itemizing.entityId, auditLog.entityId),
                      eq(itemizing.createdAt, auditLog.createdAt),
                      sql`${itemizing.changes} ?| ${textArrayParam(["itemized", "itemizationUndone"])}`,
                    ),
                  ),
              )
            : undefined,
        ),
      ),
    q
      .select({ subject: decisionCurrentState.subject })
      .from(decisionCurrentState)
      .where(
        and(
          eq(decisionCurrentState.channel, "assignment"),
          inArray(
            decisionCurrentState.subject,
            purchaseIds.map((id) => `purchase:${id}`),
          ),
          ne(decisionCurrentState.kind, "release"),
          ignored.length
            ? notInArray(decisionCurrentState.slot, [...ignored])
            : undefined,
        ),
      ),
  ]);
  return new Set([
    ...updates.map((row) => row.entityId),
    ...decisions.map((row) => row.subject.slice("purchase:".length)),
  ]);
}

/** Whether an order may replace this Purchase's one booked line: no member
 * edited more of the line than the choices its items take over, or more of the
 * Purchase than its shared defaults. An undone itemization counts as an edit
 * until a member chooses the Purchase again. */
export async function isUneditedBankLump(
  tx: Database,
  purchaseId: PurchaseId,
  memberChose: boolean,
): Promise<boolean> {
  const lines = await readExpensesOf(repositoryQueries(tx), [purchaseId]);
  const [line] = lines;
  if (!line) return false;
  const [edited, editedLines, choices] = await Promise.all([
    loadEditedPurchaseIds(tx, [purchaseId], SHARED_DEFAULTS, memberChose),
    loadProtectedExpenseIds(
      tx,
      lines.map((row) => row.id),
      line.id,
      memberChose ? [line.id] : [],
      CARRIED_CHOICES,
    ),
    loadCarriedChoices(tx, line.id),
  ]);
  const hasProject = choices.some(({ slot }) => slot === "projectId");
  const checked = lines.map((row) =>
    hasProject ? { ...row, projectId: null } : row,
  );
  return !edited.size && isReplaceableBankLumpPurchase(checked, editedLines);
}

/** Set, and not the value of the Purchase a part joins. */
const ownValue = (value: string | null, joined: string | null | undefined) =>
  value !== null && value !== joined;

async function loadCandidateBankLumpGraphs(
  tx: Database,
  candidateLumpPurchaseIds: readonly PurchaseId[],
  distinctPurchaseIds: ReadonlySet<string>,
  joinInto?: typeof purchase.$inferSelect,
): Promise<{
  lumpCandidateByPurchaseId: Map<string, SettlementBankLumpCandidate>;
  lumpRowById: Map<string, typeof purchase.$inferSelect>;
  lumpExpensesById: Map<string, (typeof expense.$inferSelect)[]>;
  lumpAllocsById: Map<
    string,
    (typeof financialTransactionAllocation.$inferSelect)[]
  >;
}> {
  const lumpCandidateByPurchaseId = new Map<
    string,
    SettlementBankLumpCandidate
  >();
  const lumpRowById = new Map<string, typeof purchase.$inferSelect>();
  const lumpExpensesById = new Map<string, (typeof expense.$inferSelect)[]>();
  const lumpAllocsById = new Map<
    string,
    (typeof financialTransactionAllocation.$inferSelect)[]
  >();
  if (candidateLumpPurchaseIds.length === 0) {
    return {
      lumpCandidateByPurchaseId,
      lumpRowById,
      lumpExpensesById,
      lumpAllocsById,
    };
  }

  const q = repositoryQueries(tx);
  const [
    lumpPurchases,
    lumpExpenses,
    lumpAllocs,
    lumpObs,
    lumpImportOrders,
    lumpEmailLinks,
  ] = await Promise.all([
    readPurchases(q, [...candidateLumpPurchaseIds]),
    readExpensesOf(q, [...candidateLumpPurchaseIds]),
    readAllocationsOf(q, [...candidateLumpPurchaseIds]),
    q
      .select({ purchaseId: sourceOrderObservation.purchaseId })
      .from(sourceOrderObservation)
      .where(
        inArray(sourceOrderObservation.purchaseId, [
          ...candidateLumpPurchaseIds,
        ]),
      ),
    q
      .select({ purchaseId: importSourceOrder.purchaseId })
      .from(importSourceOrder)
      .where(
        inArray(importSourceOrder.purchaseId, [...candidateLumpPurchaseIds]),
      ),
    q
      .select({ purchaseId: emailPurchaseLink.purchaseId })
      .from(emailPurchaseLink)
      .where(
        inArray(emailPurchaseLink.purchaseId, [...candidateLumpPurchaseIds]),
      ),
  ]);

  const lumpVaIds = [
    ...new Set(
      lumpPurchases
        .map((p) => p.vendorAccountId)
        .filter((id): id is EntityId<"vendorAccount"> => id !== null),
    ),
  ];
  const [
    protectedIds,
    bookingFacts,
    lumpVas,
    reviewPairs,
    lumpPurchaseAttachments,
    purchaseMemberEditedSet,
    lumpShipments,
  ] = await Promise.all([
    loadProtectedExpenseIds(
      tx,
      lumpExpenses.map((e) => e.id),
    ),
    readBookingLineFacts(
      q,
      lumpExpenses.map((e) => e.id),
      [...candidateLumpPurchaseIds],
    ),
    lumpVaIds.length > 0
      ? q
          .select({
            id: vendorAccount.id,
            ledgerPartyId: vendorAccount.ledgerPartyId,
          })
          .from(vendorAccount)
          .where(
            and(
              inArray(vendorAccount.id, lumpVaIds),
              notDeleted(vendorAccount),
            ),
          )
      : Promise.resolve([]),
    Promise.all(
      lumpPurchases
        .filter((row) => row.orderId === null)
        .map(
          async (row) =>
            [
              row.id,
              (await purchaseSettlementReviews(tx, row.id)).length > 0,
            ] as const,
        ),
    ),
    q
      .select({ purchaseId: entityAttachment.entityId })
      .from(entityAttachment)
      .where(
        and(
          inArray(entityAttachment.entityId, [...candidateLumpPurchaseIds]),
          notDeleted(entityAttachment),
        ),
      ),
    loadEditedPurchaseIds(
      tx,
      candidateLumpPurchaseIds,
      joinInto ? SHARED_DEFAULTS : [],
    ),
    q
      .select({ purchaseId: shipment.purchaseId })
      .from(shipment)
      .where(
        and(
          inArray(shipment.purchaseId, [...candidateLumpPurchaseIds]),
          notDeleted(shipment),
        ),
      ),
  ]);

  const lumpVaParty = new Map(lumpVas.map((va) => [va.id, va.ledgerPartyId]));
  const hasReviewByPurchase = new Map(reviewPairs);
  const purchaseAttachmentSet = new Set(
    lumpPurchaseAttachments.map((row) => row.purchaseId),
  );
  const purchaseShipmentSet = new Set(
    lumpShipments
      .map((row) => row.purchaseId)
      .filter((id): id is PurchaseId => id !== null),
  );
  const obsPurchaseSet = new Set(
    lumpObs
      .map((row) => row.purchaseId)
      .filter((id): id is PurchaseId => id !== null),
  );
  const importOrderPurchaseSet = new Set(
    lumpImportOrders
      .map((row) => row.purchaseId)
      .filter((id): id is PurchaseId => id !== null),
  );
  const emailLinkPurchaseSet = new Set(
    lumpEmailLinks.map((row) => row.purchaseId),
  );

  for (const exp of lumpExpenses) {
    if (!exp.purchaseId) continue;
    const list = lumpExpensesById.get(exp.purchaseId) ?? [];
    list.push(exp);
    lumpExpensesById.set(exp.purchaseId, list);
  }
  for (const alloc of lumpAllocs) {
    const list = lumpAllocsById.get(alloc.purchaseId) ?? [];
    list.push(alloc);
    lumpAllocsById.set(alloc.purchaseId, list);
  }

  const targetId = joinInto?.id;
  const joinedLine = targetId && lumpExpensesById.get(targetId)?.[0];
  for (const row of lumpPurchases) {
    lumpRowById.set(row.id, row);
    if (row.orderId !== null && row.id !== targetId) continue;
    const pExpenses = lumpExpensesById.get(row.id) ?? [];
    const pAllocs = lumpAllocsById.get(row.id) ?? [];
    if (pExpenses.some((e) => e.lineBasis === "item_line")) continue;
    const singleLump = pExpenses.length === 1 ? pExpenses[0]! : null;
    const replaceable =
      isReplaceableBankLumpPurchase(pExpenses, protectedIds) &&
      singleLump !== null &&
      singleLump.economicRole === "vendor" &&
      !singleLump.future;
    const hasRefundOrOffset =
      pExpenses.some(
        (e) => e.offsetsExpenseId !== null || (e.cost !== null && e.cost < 0n),
      ) || pAllocs.some((a) => a.amountMinor < 0n);
    const hasCompetingClaim =
      obsPurchaseSet.has(row.id) ||
      importOrderPurchaseSet.has(row.id) ||
      (hasReviewByPurchase.get(row.id) ?? false);
    const hasUnexpectedDependencies =
      ownValue(row.defaultProjectId, joinInto?.defaultProjectId) ||
      ownValue(row.spendingCategoryId, joinInto?.spendingCategoryId) ||
      (row.defaultTrade !== "other" &&
        ownValue(row.defaultTrade, joinInto?.defaultTrade)) ||
      row.vendorAccountId !== null ||
      Boolean(row.notes) ||
      emailLinkPurchaseSet.has(row.id) ||
      purchaseAttachmentSet.has(row.id) ||
      purchaseMemberEditedSet.has(row.id) ||
      purchaseShipmentSet.has(row.id) ||
      pExpenses.some(
        (e) =>
          ownValue(e.spendingCategoryId, joinedLine?.spendingCategoryId) ||
          (e.trade !== "other" && ownValue(e.trade, joinedLine?.trade)) ||
          Boolean(e.notes) ||
          Boolean(e.url) ||
          (bookingFacts.shares[e.id]?.length ?? 0) > 0 ||
          (bookingFacts.decisions[e.id]?.length ?? 0) > 0 ||
          (bookingFacts.blockers[e.id]?.length ?? 0) > 0,
      );
    const lumpPurchaserId =
      row.purchaserOverrideId ??
      (row.vendorAccountId
        ? (lumpVaParty.get(row.vendorAccountId) ?? null)
        : null);

    lumpCandidateByPurchaseId.set(row.id, {
      purchaseId: row.id,
      shortcode: row.shortcode,
      vendorId: row.vendorId,
      // Only the Purchase the others join may have a number: this order's own.
      orderId: null,
      purchaserId: lumpPurchaserId,
      lifecycleDisposition: row.lifecycleDisposition,
      isReplaceableBankLump: replaceable,
      lumpExpenseId: singleLump?.id ?? null,
      lumpCostMinor: singleLump?.cost ?? null,
      liveExpenseCount: pExpenses.length,
      liveAllocationCount: pAllocs.length,
      hasRefundOrOffset,
      isDistinctFromOrder: distinctPurchaseIds.has(row.id),
      hasCompetingClaim,
      // The Purchase the others join keeps its own facts, as in any itemization.
      hasUnexpectedDependencies:
        hasUnexpectedDependencies && row.id !== targetId,
    });
  }

  return {
    lumpCandidateByPurchaseId,
    lumpRowById,
    lumpExpensesById,
    lumpAllocsById,
  };
}

async function loadCurrentSourceOccurrencesByTx(
  tx: Database,
  txIds: readonly EntityId<"financialTransaction">[],
): Promise<Map<string, SourceTransactionIdentityRecord[]>> {
  const recordsByTx = new Map<string, SourceTransactionIdentityRecord[]>();
  if (txIds.length === 0) return recordsByTx;
  const q = repositoryQueries(tx);
  const rows = await q
    .select({
      id: sourceTransactionRecord.id,
      transactionId: sourceTransactionRecord.acceptedTransactionId,
      source: sourceTransactionRecord.source,
      identityKind: sourceTransactionRecord.identityKind,
      identityScope: sourceTransactionRecord.identityScope,
      providerIdentity: sourceTransactionRecord.providerIdentity,
      providerTransactionId: sourceTransactionRecord.providerTransactionId,
      physicalImportId: sourceTransactionRecord.physicalImportId,
      physicalPosition: sourceTransactionRecord.physicalPosition,
      providerStatus: sourceTransactionRecord.providerStatus,
      deletedAt: sourceTransactionRecord.deletedAt,
      withdrawnAt: sourceTransactionRecord.withdrawnAt,
      retiredAt: sourceTransactionRecord.retiredAt,
      supersededByEventId: sourceTransactionRecord.supersededByEventId,
      replacementObservationId:
        sourceTransactionRecord.replacementObservationId,
      disposition: sourceTransactionRecord.disposition,
      reviewState: sourceTransactionRecord.reviewState,
      currentObservationId: sourceTransactionRecord.currentObservationId,
    })
    .from(sourceTransactionRecord)
    .where(
      and(
        inArray(sourceTransactionRecord.acceptedTransactionId, [...txIds]),
        notDeleted(sourceTransactionRecord),
        isNull(sourceTransactionRecord.withdrawnAt),
        isNull(sourceTransactionRecord.retiredAt),
        isNull(sourceTransactionRecord.supersededByEventId),
        isNull(sourceTransactionRecord.replacementObservationId),
      ),
    );

  const separateHeadIds = [
    ...new Set(
      rows
        .map((r) => r.currentObservationId)
        .filter(
          (id): id is EntityId<"sourceTransactionRecord"> =>
            id !== null && !rows.some((r) => r.id === id),
        ),
    ),
  ];
  const headById = new Map<
    string,
    { deletedAt: Date | null; providerStatus: string | null }
  >();
  for (const r of rows) {
    headById.set(r.id, {
      deletedAt: r.deletedAt,
      providerStatus: r.providerStatus,
    });
  }
  if (separateHeadIds.length > 0) {
    const heads = await q
      .select({
        id: sourceTransactionRecord.id,
        deletedAt: sourceTransactionRecord.deletedAt,
        providerStatus: sourceTransactionRecord.providerStatus,
      })
      .from(sourceTransactionRecord)
      .where(inArray(sourceTransactionRecord.id, separateHeadIds));
    for (const h of heads) {
      headById.set(h.id, {
        deletedAt: h.deletedAt,
        providerStatus: h.providerStatus,
      });
    }
  }

  for (const rec of rows) {
    if (!rec.transactionId) continue;
    const head = rec.currentObservationId
      ? headById.get(rec.currentObservationId)
      : { deletedAt: rec.deletedAt, providerStatus: rec.providerStatus };
    if (!head || head.deletedAt != null || head.providerStatus === "pending") {
      continue;
    }
    const list = recordsByTx.get(rec.transactionId) ?? [];
    list.push({
      id: rec.id,
      source: rec.source,
      identityKind: rec.identityKind,
      identityScope: rec.identityScope,
      providerIdentity: rec.providerIdentity,
      providerTransactionId: rec.providerTransactionId,
      physicalImportId: rec.physicalImportId,
      physicalPosition: rec.physicalPosition,
      providerStatus: head.providerStatus,
      deletedAt: head.deletedAt,
      withdrawnAt: rec.withdrawnAt,
      retiredAt: rec.retiredAt,
      supersededByEventId: rec.supersededByEventId,
      replacementObservationId: rec.replacementObservationId,
      disposition: rec.disposition,
      reviewState: rec.reviewState,
    });
    recordsByTx.set(rec.transactionId, list);
  }
  return recordsByTx;
}

async function buildSettlementCandidateCharge(
  tx: Database,
  input: {
    row: typeof financialTransaction.$inferSelect;
    account: typeof financialAccount.$inferSelect | undefined;
    observation: typeof sourceOrderObservation.$inferSelect;
    effectiveVendorId: VendorId;
    purchaseId: PurchaseId | null;
    orderTotalMinor: bigint;
    paymentReads: readonly PaymentMatchRead[];
    allPaymentsHaveCardLastFour: boolean;
    merchantNames: readonly (string | null | undefined)[];
    includeBankLumps: boolean;
    liveTxAllocs: readonly (typeof financialTransactionAllocation.$inferSelect)[];
    lumpCandidateByPurchaseId: ReadonlyMap<string, SettlementBankLumpCandidate>;
    bookedRows: readonly { id: ExpenseId; purchaseId: PurchaseId | null }[];
    sourceRecords: readonly SourceTransactionIdentityRecord[];
    isDistinctFromOrder: boolean;
    hasRemovedSettlement: boolean;
  },
): Promise<SettlementCandidateCharge | null> {
  const {
    row,
    account,
    observation,
    effectiveVendorId,
    purchaseId,
    orderTotalMinor,
    paymentReads,
    allPaymentsHaveCardLastFour,
    merchantNames,
    includeBankLumps,
    liveTxAllocs,
    lumpCandidateByPurchaseId,
    bookedRows,
    sourceRecords,
    isDistinctFromOrder,
    hasRemovedSettlement,
  } = input;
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
    return null;

  const date = txEffectiveDate(row);
  if (!account || !date) return null;
  const txVendor = await resolveTransactionVendor(tx, row, account);
  if (txVendor && txVendor.id !== effectiveVendorId) return null;
  const merchantMatchesVendor =
    txVendor !== null ||
    merchantTextNamesVendor(row.merchant, row.rawDescription, merchantNames);
  const merchantAccepted =
    merchantMatchesVendor ||
    allPaymentsHaveCardLastFour ||
    !(row.merchant?.trim() || row.rawDescription?.trim());
  if (!merchantAccepted) return null;
  const txPurchaser = await resolveAccountPurchaserId(tx, account, date);

  let allocation: SettlementCandidateCharge["allocation"];
  let expectedLumpExpenseId: string | null = null;
  if (liveTxAllocs.length === 0) {
    allocation = { kind: "unallocated" };
  } else if (
    includeBankLumps &&
    liveTxAllocs.length === 1 &&
    liveTxAllocs[0]!.purchaseId !== purchaseId &&
    lumpCandidateByPurchaseId.has(liveTxAllocs[0]!.purchaseId)
  ) {
    const lump = lumpCandidateByPurchaseId.get(liveTxAllocs[0]!.purchaseId)!;
    expectedLumpExpenseId = lump.lumpExpenseId;
    allocation = {
      kind: "bank_lump",
      allocationAmountMinor: liveTxAllocs[0]!.amountMinor,
      transactionAllocationCount: liveTxAllocs.length,
      lump,
    };
  } else {
    allocation = {
      kind: "other_purchase",
      purchaseId: liveTxAllocs[0]!.purchaseId,
    };
  }

  return {
    id: row.id,
    accountId: row.accountId,
    amountMinor: row.amount,
    occurredAt: new Date(`${date}T12:00:00.000Z`),
    cardLastFours: cardLastFoursOn(account.cardNumbers, date),
    storedValue: account.identity.kind === "stored_value",
    status: row.status,
    kind: row.kind,
    purchaserId: txPurchaser,
    confirmsMerchant: merchantMatchesVendor,
    providerIdentityKeys: extractVerifiedProviderIdentityKeys(sourceRecords),
    sourceOccurrences: [...sourceRecords],
    isDistinctFromOrder,
    hasRemovedSettlement,
    hasExternalBooking: bookedRows.some((b) => b.id !== expectedLumpExpenseId),
    allocation,
  };
}

async function loadOrderSettlementCandidates(
  tx: Database,
  input: {
    observation: typeof sourceOrderObservation.$inferSelect;
    effectiveVendorId: VendorId;
    vendorRow: typeof vendor.$inferSelect;
    candidateMerchant: string;
    eventKey: string;
    purchaseId: PurchaseId | null;
    orderDate: string;
    orderTotalMinor: bigint;
    purchaserId: LedgerPartyId | null;
    paymentReads: readonly PaymentMatchRead[];
    kinds: readonly (typeof financialTransaction.$inferSelect)["kind"][];
    includeBankLumps: boolean;
    joinInto?: typeof purchase.$inferSelect;
    distinctFrom?: readonly PurchaseId[];
  },
): Promise<{
  candidates: SettlementCandidateCharge[];
  txById: Map<string, typeof financialTransaction.$inferSelect>;
  lumpRowById: Map<string, typeof purchase.$inferSelect>;
  lumpExpensesById: Map<string, (typeof expense.$inferSelect)[]>;
  lumpAllocsById: Map<
    string,
    (typeof financialTransactionAllocation.$inferSelect)[]
  >;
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
    paymentReads,
    kinds,
    includeBankLumps,
  } = input;
  const empty = {
    candidates: [] as SettlementCandidateCharge[],
    txById: new Map<string, typeof financialTransaction.$inferSelect>(),
    lumpRowById: new Map<string, typeof purchase.$inferSelect>(),
    lumpExpensesById: new Map<string, (typeof expense.$inferSelect)[]>(),
    lumpAllocsById: new Map<
      string,
      (typeof financialTransactionAllocation.$inferSelect)[]
    >(),
  };
  if (paymentReads.length === 0) return empty;

  const rawTxs = await loadPostingWindowTransactions(tx, {
    paymentReads,
    date: orderDate,
    kinds,
  });
  if (rawTxs.length === 0) return empty;

  const q = repositoryQueries(tx);
  const txIds = rawTxs.map((t) => t.id);
  const txShortcodes = rawTxs.map((t) => t.shortcode);
  const accountIds = [...new Set(rawTxs.map((t) => t.accountId))];
  const purchaseSubject = purchaseId ? `purchase:${purchaseId}` : null;
  const identitySubjects = [
    ...(purchaseSubject ? [purchaseSubject] : []),
    eventKey,
  ];
  const [
    allocRows,
    bookedExpenses,
    accounts,
    distinctTxDecisions,
    recordsByTx,
    distinctPurchaseIds,
  ] = await Promise.all([
    // includes-deleted: a previously removed edge to this order is excluded from replay.
    q
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          inArray(financialTransactionAllocation.transactionId, txIds),
          purchaseId
            ? or(
                notDeleted(financialTransactionAllocation),
                eq(financialTransactionAllocation.purchaseId, purchaseId),
              )
            : notDeleted(financialTransactionAllocation),
        ),
      ),
    q
      .select({
        id: expense.id,
        purchaseId: expense.purchaseId,
        code: expense.bookingTransactionCode,
      })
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
            inArray(decision.subject, identitySubjects),
            inArray(decision.other, identitySubjects),
          ),
        ),
      )
      .orderBy(desc(decision.at), desc(decision.id)),
    loadCurrentSourceOccurrencesByTx(tx, txIds),
    includeBankLumps
      ? loadDistinctPurchaseIds(tx, [
          `orderObservation:${observation.id}`,
          eventKey,
          `purchaseEvent:${eventKey}`,
          ...(purchaseSubject ? [purchaseSubject] : []),
        ])
      : Promise.resolve(new Set<string>()),
  ]);

  const distinctTxIds = new Set<string>();
  const seenTxDecision = new Set<string>();
  for (const rowDecision of distinctTxDecisions) {
    const isSubjectMine =
      (purchaseSubject !== null && rowDecision.subject === purchaseSubject) ||
      rowDecision.subject === eventKey;
    const peer = isSubjectMine
      ? (rowDecision.other ?? rowDecision.field)
      : rowDecision.subject;
    if (!peer || !peer.startsWith("financialTransaction:")) continue;
    const tid = peer.slice("financialTransaction:".length);
    if (seenTxDecision.has(tid)) continue;
    seenTxDecision.add(tid);
    if (rowDecision.kind === "distinct") distinctTxIds.add(tid);
  }

  const liveAllocsByTx = new Map<
    string,
    (typeof financialTransactionAllocation.$inferSelect)[]
  >();
  const removedSettlementTxIds = new Set<string>();
  for (const alloc of allocRows) {
    if (alloc.deletedAt) {
      if (purchaseId && alloc.purchaseId === purchaseId) {
        removedSettlementTxIds.add(alloc.transactionId);
      }
      continue;
    }
    const list = liveAllocsByTx.get(alloc.transactionId) ?? [];
    list.push(alloc);
    liveAllocsByTx.set(alloc.transactionId, list);
  }

  const bookedByCode = new Map<
    string,
    Array<{ id: ExpenseId; purchaseId: PurchaseId | null }>
  >();
  for (const row of bookedExpenses) {
    if (!row.code) continue;
    const list = bookedByCode.get(row.code) ?? [];
    list.push({ id: row.id, purchaseId: row.purchaseId });
    bookedByCode.set(row.code, list);
  }

  const candidateLumpPurchaseIds = includeBankLumps
    ? [
        ...new Set(
          rawTxs.flatMap((row) => {
            const txAllocs = liveAllocsByTx.get(row.id) ?? [];
            if (txAllocs.length !== 1) return [];
            const targetId = txAllocs[0]!.purchaseId;
            return targetId !== purchaseId ? [targetId] : [];
          }),
        ),
      ]
    : [];
  const {
    lumpCandidateByPurchaseId,
    lumpRowById,
    lumpExpensesById,
    lumpAllocsById,
  } = await loadCandidateBankLumpGraphs(
    tx,
    candidateLumpPurchaseIds,
    new Set([...distinctPurchaseIds, ...(input.distinctFrom ?? [])]),
    input.joinInto,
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
  const candidates: SettlementCandidateCharge[] = [];
  const txById = new Map<string, typeof financialTransaction.$inferSelect>();

  for (const row of rawTxs) {
    const built = await buildSettlementCandidateCharge(tx, {
      row,
      account: accountById.get(row.accountId),
      observation,
      effectiveVendorId,
      purchaseId,
      orderTotalMinor,
      paymentReads,
      allPaymentsHaveCardLastFour,
      merchantNames,
      includeBankLumps,
      liveTxAllocs: liveAllocsByTx.get(row.id) ?? [],
      lumpCandidateByPurchaseId,
      bookedRows: bookedByCode.get(row.shortcode) ?? [],
      sourceRecords: recordsByTx.get(row.id) ?? [],
      isDistinctFromOrder: distinctTxIds.has(row.id),
      hasRemovedSettlement: removedSettlementTxIds.has(row.id),
    });
    if (!built) continue;
    txById.set(row.id, row);
    candidates.push(built);
  }

  return {
    candidates,
    txById,
    lumpRowById,
    lumpExpensesById,
    lumpAllocsById,
  };
}

async function findCompetingOrdersForCharges(
  tx: Database,
  input: {
    observation: typeof sourceOrderObservation.$inferSelect;
    effectiveVendorId: VendorId;
    eventKey: string;
    purchaseId: PurchaseId | null;
    purchaserId: LedgerPartyId | null;
    charges: readonly ChargeMatchRead[];
  },
): Promise<Map<string, string[]>> {
  const {
    observation,
    effectiveVendorId,
    eventKey,
    purchaseId,
    purchaserId,
    charges,
  } = input;
  const competing = new Map<string, string[]>();
  if (charges.length === 0) return competing;

  const ownerPartyId = purchaserId ?? observation.ledgerPartyId ?? null;
  const q = repositoryQueries(tx);
  const chargeAmountKeys = [
    ...new Set(charges.map((c) => paymentAmountKey(c.amountMinor))),
  ];
  const ownershipFilter = ownerPartyId
    ? or(
        eq(sourceOrderObservation.ledgerPartyId, ownerPartyId),
        isNull(sourceOrderObservation.ledgerPartyId),
      )
    : undefined;
  const partyObservations = await q
    .select()
    .from(sourceOrderObservation)
    .where(
      and(
        ne(sourceOrderObservation.id, observation.id),
        ownershipFilter,
        sql`${sourceOrderObservation.extraction}->>'status' = ${"ready"}`,
        or(
          arrayOverlaps(sourceOrderObservation.factKeys, chargeAmountKeys),
          eq(sourceOrderObservation.vendorId, effectiveVendorId),
          sql`cardinality(${sourceOrderObservation.factKeys}) = 0`,
        ),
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
  const otherPurchasePurchaser = new Map<string, LedgerPartyId | null>();
  if (otherPurchaseIds.length) {
    const [allocRows, otherPurchaseRows] = await Promise.all([
      q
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
        ),
      q
        .select({
          id: purchase.id,
          purchaserOverrideId: purchase.purchaserOverrideId,
        })
        .from(purchase)
        .where(
          and(inArray(purchase.id, otherPurchaseIds), notDeleted(purchase)),
        ),
    ]);
    for (const row of allocRows)
      allocated.set(row.id, (allocated.get(row.id) ?? 0n) + row.amount);
    for (const row of otherPurchaseRows)
      otherPurchasePurchaser.set(row.id, row.purchaserOverrideId);
  }

  for (const charge of charges) {
    const contenderKeys: string[] = [];
    for (const other of partyObservations) {
      if (purchaseId && other.purchaseId === purchaseId) continue;
      if (isBrowserReviewHeld(other.extraction)) continue;
      const otherPartyId =
        other.ledgerPartyId ??
        (other.purchaseId
          ? (otherPurchasePurchaser.get(other.purchaseId) ?? null)
          : null);
      if (!arePurchasersCompatible(ownerPartyId, otherPartyId)) continue;
      const otherCand = other.extraction.candidate;
      if (
        other.purchaseId &&
        allocated.has(other.purchaseId) &&
        (otherCand?.printedGrandTotal == null ||
          allocated.get(other.purchaseId) ===
            moneyToMinor(otherCand.printedGrandTotal))
      )
        continue;
      if (
        !otherCand ||
        otherCand.sourceEvent === "cancelled" ||
        otherCand.sourceEvent === "refunded"
      )
        continue;
      const otherKey = orderEventKey(other);
      if (otherKey === eventKey) continue;
      const otherOrderDate = otherCand.orderedAt?.slice(0, 10) ?? null;
      const matchesPaymentLeg =
        otherCand.payments.length > 0 &&
        otherCand.payments.some((p) => {
          const anchor = paymentProofAnchor(p, otherCand, otherOrderDate);
          const read: PaymentMatchRead = {
            amountMinor: moneyToMinor(p.amount),
            chargedAt: anchor?.date ?? null,
            cardLastFour: p.cardLastFour ?? null,
            tender: p.tender ?? "unknown",
          };
          return matchesPaymentCharge(read, charge);
        });
      const matchesSameVendorTotal =
        otherCand.payments.length === 0 &&
        other.vendorId === effectiveVendorId &&
        otherCand.printedGrandTotal != null &&
        otherOrderDate !== null &&
        matchesPaymentCharge(
          {
            amountMinor: moneyToMinor(otherCand.printedGrandTotal),
            chargedAt: new Date(`${otherOrderDate}T12:00:00.000Z`),
            cardLastFour: null,
            tender: "unknown",
          },
          charge,
        );
      if (matchesPaymentLeg || matchesSameVendorTotal) {
        contenderKeys.push(otherKey);
      }
    }
    if (contenderKeys.length > 0) {
      competing.set(charge.id, contenderKeys);
    }
  }
  return competing;
}

async function loadSettlementExistingAllocations(
  tx: Database,
  grossAllocs: readonly (typeof financialTransactionAllocation.$inferSelect)[],
): Promise<
  | { ok: true; allocations: SettlementExistingAllocation[] }
  | { ok: false; detail: string }
> {
  if (grossAllocs.length === 0) {
    return { ok: true, allocations: [] };
  }
  const grossAllocTxIds = [...new Set(grossAllocs.map((a) => a.transactionId))];
  const [allocTxRows, recordsByTx] = await Promise.all([
    repositoryQueries(tx)
      .select({
        tx: financialTransaction,
        account: financialAccount,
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
          inArray(financialTransaction.id, grossAllocTxIds),
          notDeleted(financialTransaction),
          ne(financialTransaction.status, "void"),
        ),
      ),
    loadCurrentSourceOccurrencesByTx(tx, grossAllocTxIds),
  ]);
  const byTxId = new Map(allocTxRows.map((row) => [row.tx.id, row]));
  const allocations: SettlementExistingAllocation[] = [];
  for (const alloc of grossAllocs) {
    const row = byTxId.get(alloc.transactionId);
    const date = row ? txEffectiveDate(row.tx) : null;
    if (!row || !date) {
      return {
        ok: false,
        detail: `existing allocation ${alloc.id} references unavailable transaction`,
      };
    }
    const sourceRecords = recordsByTx.get(alloc.transactionId) ?? [];
    allocations.push({
      transactionId: alloc.transactionId,
      accountId: row.tx.accountId,
      amountMinor: alloc.amountMinor,
      occurredAt: new Date(`${date}T12:00:00.000Z`),
      cardLastFours: cardLastFoursOn(row.account.cardNumbers, date),
      storedValue:
        row.account.identity.kind ===
        financialAccountIdentityKind.enum.stored_value,
      status: row.tx.status,
      kind: row.tx.kind,
      providerIdentityKeys: extractVerifiedProviderIdentityKeys(sourceRecords),
      sourceOccurrences: sourceRecords,
    });
  }
  return { ok: true, allocations };
}

type AttachUnallocatedOrderPaymentsInput = {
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
    tender?: PaymentTender;
    description?: string | null;
  }[];
  actor: ActorContext;
  requiredTransactionId?: string;
};

const noCharges = (): Awaited<
  ReturnType<typeof loadOrderSettlementCandidates>
> => ({
  candidates: [],
  txById: new Map(),
  lumpRowById: new Map(),
  lumpExpensesById: new Map(),
  lumpAllocsById: new Map(),
});

/**
 * Load the charges that could pay an order. `plan` then reads what else claims
 * them; it also converts billed lines, which throws on a fraction of a cent, so
 * a caller with nothing to attach must return before calling it.
 */
async function loadOrderCharges(
  tx: Database,
  input: Omit<
    Parameters<typeof loadOrderSettlementCandidates>[1],
    "paymentReads" | "kinds"
  > &
    Pick<
      Parameters<typeof planOrderSettlementSet>[0]["order"],
      "accepted" | "remainingCapacityMinor" | "existingAllocations"
    > & {
      candidate: ExtractedOrderCandidate | null;
      payments: AttachUnallocatedOrderPaymentsInput["payments"];
      requiredTransactionId?: string;
    },
) {
  const { candidate, orderDate, ...order } = input;
  const payments = input.payments.map(
    (p, paymentIndex): SettlementPaymentLeg => ({
      paymentIndex,
      amountMinor: moneyToMinor(p.amount),
      chargedAt: paymentProofAnchor(p, candidate, orderDate)?.date ?? null,
      cardLastFour: p.cardLastFour ?? null,
      tender: p.tender ?? "unknown",
      reference: p.description ?? null,
      hasExplicitChargedAt: p.chargedAt != null,
      explicit: true,
    }),
  );
  const loaded = payments.length
    ? await loadOrderSettlementCandidates(tx, {
        ...input,
        paymentReads: payments,
        kinds: ["purchase"],
      })
    : noCharges();
  const plan = async () => {
    const competingOrdersByTransactionId = loaded.candidates.length
      ? await findCompetingOrdersForCharges(tx, {
          ...input,
          charges: loaded.candidates,
        })
      : new Map<string, string[]>();
    return planOrderSettlementSet({
      order: {
        ...order,
        vendorId: input.effectiveVendorId,
        payments,
        billedUnitsByAmountMinor: candidate
          ? billedUnitsByAmountMinor(candidate)
          : undefined,
      },
      candidates: input.joinInto
        ? await withOldObservedCharges(tx, loaded.candidates)
        : loaded.candidates,
      competingOrdersByTransactionId,
      requiredTransactionId: input.requiredTransactionId,
    });
  };
  return { loaded, plan };
}

async function tryAttachMultiLegUnallocatedTransactionsForOrder(
  tx: Database,
  input: AttachUnallocatedOrderPaymentsInput & {
    orderDate: string;
    orderTotalMinor: bigint;
    primaryPaymentKey: string;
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
    primaryPaymentKey,
    actor,
  } = input;
  const q = repositoryQueries(tx);
  const candidate = observation.extraction.candidate ?? null;
  const [existingPurchaseRows, existingExpenses, existingAllocs] =
    await Promise.all([
      readPurchases(q, [purchaseId]),
      readExpensesOf(q, [purchaseId]),
      readAllocationsOf(q, [purchaseId]),
    ]);
  const targetPurchase = existingPurchaseRows[0];
  if (!targetPurchase || targetPurchase.lifecycleDisposition !== "active")
    return nothingAttached();
  const { expenseIds: refundExpIds, allocationIds: refundAllocIds } =
    await refundPairedGraphIds(tx, existingExpenses, existingAllocs);
  const grossAllocs = existingAllocs.filter((a) => !refundAllocIds.has(a.id));
  const grossVendorExpenses = existingExpenses.filter(
    (e) =>
      !refundExpIds.has(e.id) &&
      !e.future &&
      e.economicRole === "vendor" &&
      e.cost !== null,
  );
  const effectiveOrderTotalMinor =
    grossVendorExpenses.length > 0
      ? sumMinor(grossVendorExpenses.map((e) => e.cost!))
      : orderTotalMinor;
  const existingAllocLoaded = await loadSettlementExistingAllocations(
    tx,
    grossAllocs,
  );
  if (!existingAllocLoaded.ok) return nothingAttached();
  const existingTotalMinor = sumMinor(
    existingAllocLoaded.allocations.map((a) => a.amountMinor),
  );
  const remainingCapacityMinor = effectiveOrderTotalMinor - existingTotalMinor;

  const fullCandidatePayments =
    candidate &&
    candidate.payments.length >= input.payments.length &&
    sumMinor(candidate.payments.map((p) => moneyToMinor(p.amount))) ===
      effectiveOrderTotalMinor
      ? candidate.payments
      : input.payments;

  const { loaded, plan: planCharges } = await loadOrderCharges(tx, {
    observation,
    effectiveVendorId,
    vendorRow,
    candidate,
    candidateMerchant,
    eventKey,
    purchaseId,
    purchaserId,
    payments: fullCandidatePayments,
    orderDate,
    orderTotalMinor: effectiveOrderTotalMinor,
    remainingCapacityMinor,
    existingAllocations: existingAllocLoaded.allocations,
    requiredTransactionId: input.requiredTransactionId,
    accepted:
      observation.extraction.status === "ready" &&
      !isBrowserReviewHeld(observation.extraction) &&
      candidate?.sourceEvent !== "cancelled" &&
      candidate?.sourceEvent !== "refunded",
    includeBankLumps: false,
  });
  if (loaded.candidates.length === 0) return nothingAttached();

  const plan = await planCharges();
  if (plan.kind === "ambiguous") {
    const isContended = plan.reason === "competing_order";
    return paymentChoice(
      eventKey,
      primaryPaymentKey,
      isContended ? "ownerChoice" : "chargeChoice",
      plan.candidateTransactionIds.slice(0, isContended ? 1 : undefined),
    );
  }

  if (plan.kind !== "proved") return nothingAttached();

  return attachMatchedCharges(
    tx,
    { purchaseId, txById: loaded.txById, actor },
    plan.legs.filter((leg) => leg.source === "unallocated"),
  );
}

async function tryAttachUnallocatedTransactionsForOrder(
  tx: Database,
  input: AttachUnallocatedOrderPaymentsInput,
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
  if (!orderDate || orderTotalMinor === null || orderTotalMinor === 0n)
    return nothingAttached();
  if (
    !hasIdentifiedReceiptPayments(input.payments) &&
    (await isReceiptRepairObservation(tx, observation))
  )
    return nothingAttached();
  const effectiveObs = { ...observation, orderVendorId: effectiveVendorId };
  const primaryPaymentKey =
    orderPaymentKeys(effectiveObs)[0] ?? `payment:source:${eventKey}`;

  if (input.payments.length >= 2) {
    return tryAttachMultiLegUnallocatedTransactionsForOrder(tx, {
      ...input,
      orderDate,
      orderTotalMinor,
      primaryPaymentKey,
    });
  }

  const paymentReads: PaymentMatchRead[] =
    input.payments.length > 0
      ? orderPaymentReads(
          input.payments,
          orderDate,
          observation.extraction.candidate ?? null,
        )
      : [
          {
            amountMinor: orderTotalMinor,
            chargedAt: new Date(`${orderDate}T12:00:00.000Z`),
            cardLastFour: null,
            tender: "unknown",
          },
        ];

  const loaded = await loadOrderSettlementCandidates(tx, {
    observation,
    effectiveVendorId,
    vendorRow,
    candidateMerchant,
    eventKey,
    purchaseId,
    orderDate,
    orderTotalMinor,
    purchaserId,
    paymentReads,
    kinds: ["purchase", "fee", "refund"],
    includeBankLumps: false,
  });
  if (loaded.candidates.length === 0) return nothingAttached();

  const chargeCandidates: ChargeMatchRead[] = [];
  const candidateById = new Map<string, SettlementCandidateCharge>();
  for (const cand of loaded.candidates) {
    if (cand.allocation.kind !== "unallocated") continue;
    if (cand.hasExternalBooking) continue;
    if (cand.isDistinctFromOrder) continue;
    if (cand.hasRemovedSettlement) continue;
    if (!arePurchasersCompatible(purchaserId, cand.purchaserId)) continue;
    candidateById.set(cand.id, cand);
    chargeCandidates.push(cand);
  }
  const { txById } = loaded;

  const matched = completePaymentMatches(paymentReads, chargeCandidates);
  if (!matched || matched.length === 0) {
    // Check for ambiguous multiple matching charges for 1 order.
    if (paymentReads.length === 1 && input.payments.length > 0) {
      const compatible = chargeCandidates.filter((c) =>
        matchesPaymentCharge(paymentReads[0]!, c),
      );
      if (compatible.length > 1)
        return paymentChoice(
          eventKey,
          primaryPaymentKey,
          "chargeChoice",
          compatible.map((c) => c.id),
        );
    }
    return nothingAttached();
  }

  if (
    input.requiredTransactionId &&
    !matched.some((leg) => leg.transactionId === input.requiredTransactionId)
  )
    return nothingAttached();

  // Check if another distinct compatible order contends for any matched charge.
  if (input.payments.length > 0) {
    const matchedChargeReads = matched.flatMap((leg) => {
      const charge = candidateById.get(leg.transactionId);
      return charge ? [charge] : [];
    });
    const competing = await findCompetingOrdersForCharges(tx, {
      observation,
      effectiveVendorId,
      eventKey,
      purchaseId,
      purchaserId,
      charges: matchedChargeReads,
    });
    const contended = matched.find(
      (leg) => (competing.get(leg.transactionId)?.length ?? 0) > 0,
    );
    if (contended)
      return paymentChoice(eventKey, primaryPaymentKey, "ownerChoice", [
        contended.transactionId,
      ]);
  }

  return attachMatchedCharges(
    tx,
    { purchaseId, txById, actor },
    matched.map((leg) => ({
      ...leg,
      confirmsMerchant:
        candidateById.get(leg.transactionId)?.confirmsMerchant ?? false,
    })),
  );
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
      tender?: PaymentTender;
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

// Retiring the lump and moving its evidence must fail together. Translate
// expected policy refusals only after the savepoint has rolled back.
async function foldInSavepoint(
  tx: Database,
  observationId: string,
  survivor: typeof purchase.$inferSelect | undefined,
  fold: (inner: Database) => Promise<ReconcilePurchaseOrderResult>,
): Promise<ReconcilePurchaseOrderResult> {
  try {
    return await repositoryTransactionDatabase(tx, fold);
  } catch (error) {
    if (
      !(error instanceof AppError) ||
      (error.reason !== "CONSTRAINT_VIOLATION" &&
        error.reason !== "PURCHASE_SOURCE_CONVERGENCE_REFUSED")
    )
      throw error;
    return {
      kind: "conflict",
      reason: error.message,
      observationId,
      purchaseId: survivor?.id,
      purchaseShortcode: survivor?.shortcode,
      gaps: [
        makeGap(
          "decision",
          error.message,
          "purchaseEvent.order.fold-conflict",
          { actor: "member", workClass: "member_hold" },
        ),
      ],
    };
  }
}

/** Binds the order and every source of the folded Purchases to the survivor. The caller verifies. */
async function bindFoldSources(
  tx: Database,
  input: {
    observation: typeof sourceOrderObservation.$inferSelect;
    survivorRow: typeof purchase.$inferSelect;
    effectiveVendorId: VendorId;
    enrichment: PurchaseEnrichmentIncoming;
    sources: Awaited<ReturnType<typeof readFoldSources>>;
    supersededIds?: ReadonlySet<string>;
    windowDays: number;
    actor: ActorContext;
  },
) {
  const { observation, survivorRow, sources, actor } = input;
  await linkObservationToPurchase(
    tx,
    observation,
    survivorRow.id,
    input.effectiveVendorId,
  );
  if (input.enrichment.orderId || survivorRow.orderId)
    await writeExactOrderEmailLinks(tx, survivorRow.id);
  for (const { id } of sources) {
    if (id === observation.id || input.supersededIds?.has(id)) continue;
    assertFoldResult(
      await reconcileOrderObservationTarget(tx, id, actor, input.windowDays),
    );
  }
}

async function closeFoldedPurchases(
  tx: Database,
  survivorId: PurchaseId,
  foldedIds: readonly PurchaseId[],
) {
  for (const id of foldedIds)
    await dismissNeedsYouForRecord(tx, "purchase", id, {
      includeAlerts: true,
      includeMissingFacts: true,
    });
  await withTransaction(tx, (inner) =>
    refreshPurchaseReadSnapshots(inner, [survivorId, ...foldedIds]),
  );
}

const foldBankOrder = (
  tx: Database,
  input: Parameters<typeof applyBankOrderFold>[1],
) =>
  foldInSavepoint(tx, input.observation.id, input.survivorRow, (inner) =>
    applyBankOrderFold(inner, input),
  );

async function writeOrderSourceHeadDecision(
  tx: Database,
  input: {
    eventKey: string;
    observation: typeof sourceOrderObservation.$inferSelect;
    supersedes: readonly string[];
    actor: ActorContext;
  },
): Promise<void> {
  const { eventKey, observation, supersedes, actor } = input;
  if (supersedes.length === 0) return;
  const q = repositoryQueries(tx);
  const subject = `purchaseEvent:${eventKey}`;
  const slot = orderSourceHeadField(observation);
  const [prev] = await q
    .select()
    .from(decision)
    .where(
      and(
        eq(decision.subject, subject),
        eq(decision.channel, "assignment"),
        eq(decision.slot, slot),
      ),
    )
    .orderBy(desc(decision.at), desc(decision.id))
    .limit(1);
  const prevParsed = reviewedOrderHead.safeParse(
    prev?.kind === "set" ? prev.value : null,
  );
  const mergedSupersedes = [
    ...new Set([
      ...(prevParsed.success ? prevParsed.data.supersedes : []),
      ...supersedes,
    ]),
  ];
  if (
    prevParsed.success &&
    prevParsed.data.observationId === observation.id &&
    prevParsed.data.supersedes.length === mergedSupersedes.length
  ) {
    return;
  }
  await q.insert(decision).values({
    channel: "assignment",
    subject,
    slot,
    field: slot,
    kind: "set",
    value: {
      observationId: observation.id,
      supersedes: mergedSupersedes,
    },
    actorKind: "system",
    actorId: actor.userId ?? null,
  });
}

async function rewriteOrderExpensesFromRevision(
  tx: Database,
  input: {
    observation: typeof sourceOrderObservation.$inferSelect;
    eventKey: string;
    scopeDecisions: OrderScopeDecisions;
    existingRow: typeof purchase.$inferSelect;
    existingItemLines: readonly (typeof expense.$inferSelect)[];
    metadataProtectedIds?: ReadonlySet<string>;
    priorOtherObs: readonly (typeof sourceOrderObservation.$inferSelect)[];
    booking: ReturnType<typeof orderBookingInput>;
    enrichment: PurchaseEnrichmentIncoming;
    orderDate: string | null;
    orderTotalMinor: bigint | null;
    provenance: AuditProvenance;
    actor: ActorContext;
  },
): Promise<boolean> {
  const {
    observation,
    eventKey,
    scopeDecisions,
    existingRow,
    existingItemLines,
    metadataProtectedIds = new Set<string>(),
    priorOtherObs,
    booking,
    enrichment,
    orderDate,
    orderTotalMinor,
    provenance,
    actor,
  } = input;

  const usedIds = new Set<string>();
  const matchedPairs: Array<{
    stableLine: string;
    line: (typeof booking.lines)[number];
    matched: typeof expense.$inferSelect;
    resolvedProductId: EntityId<"product"> | null;
  }> = [];
  const newLinesToInsert: typeof booking.lines = [];

  for (const line of booking.lines) {
    const stableLine = line.binding?.stableLineId ?? String(line.lineIndex);
    const choice = scopeDecisions.lineChoices.get(stableLine);
    const incomingProductId =
      choice?.kind === "existing" && choice.productId
        ? parseEntityId("product", choice.productId)
        : choice?.kind !== "expense_only" && line.productId
          ? parseEntityId(
              "product",
              await resolveCanonicalEntityId(tx, line.productId),
            )
          : null;
    const candidates = existingItemLines.filter(
      (e) =>
        !usedIds.has(e.id) &&
        e.lineKind === line.lineKind &&
        sameLineTitle(e.name, line.title) &&
        (incomingProductId === null ||
          e.productId === null ||
          e.productId === incomingProductId),
    );
    // Avoid matching arbitrarily when duplicate-titled lines carry distinct product bindings.
    const distinctBindings = new Set(
      candidates.map((c) => c.productId ?? "__none__"),
    );
    const matched =
      candidates.length === 1 || distinctBindings.size === 1
        ? candidates[0]
        : undefined;
    if (matched) {
      usedIds.add(matched.id);
      matchedPairs.push({
        stableLine,
        line,
        matched,
        resolvedProductId: matched.productId ?? incomingProductId,
      });
    } else {
      newLinesToInsert.push(line);
    }
  }
  const removedIds = existingItemLines
    .filter((e) => !usedIds.has(e.id))
    .map((e) => e.id);

  // Refuse to soft-delete or alter product bindings on lines carrying member metadata edits/assignments.
  if (
    removedIds.some((id) => metadataProtectedIds.has(id)) ||
    matchedPairs.some(
      ({ matched, resolvedProductId }) =>
        metadataProtectedIds.has(matched.id) &&
        resolvedProductId !== matched.productId,
    )
  ) {
    return false;
  }

  const q = repositoryQueries(tx);
  // Refuse to soft-delete any line that already backs received InventoryEntry rows.
  if (removedIds.length > 0) {
    const [linkedInventory] = await q
      .select({ id: inventoryEntry.id })
      .from(inventoryEntry)
      .where(
        and(
          inArray(inventoryEntry.sourceExpenseId, removedIds),
          notDeleted(inventoryEntry),
        ),
      )
      .limit(1);
    if (linkedInventory) return false;
  }

  const now = new Date();
  await applyPurchaseEnrichment(tx, existingRow, enrichment, actor, {
    revisionTotalMinor: orderTotalMinor,
    provenance,
  });

  const lineEntries: Array<{ stableLine: string; expenseId: string }> = [];
  for (const { stableLine, line, matched, resolvedProductId } of matchedPairs) {
    lineEntries.push({ stableLine, expenseId: matched.id });
    const nextProductId = resolvedProductId;
    const nextQty =
      nextProductId !== null
        ? line.quantity !== undefined && line.quantity !== null
          ? line.quantity
          : (matched.productQuantity ?? 1)
        : null;
    const costChanged = matched.cost !== line.amountMinor;
    const productChanged = nextProductId !== matched.productId;
    const qtyChanged = nextQty !== matched.productQuantity;
    const nextUnit =
      receiptProductQuantityUnit(line, nextQty) ??
      (!productChanged && !qtyChanged ? matched.productQuantityUnit : null);
    const unitChanged = nextUnit !== matched.productQuantityUnit;
    const futureChanged = matched.future;
    const nextName = matched.future ? line.title.slice(0, 200) : matched.name;
    const nameChanged = nextName !== matched.name;
    const nextDate =
      matched.future && orderDate !== null ? orderDate : matched.date;
    const dateChanged = nextDate !== matched.date;
    if (
      costChanged ||
      productChanged ||
      qtyChanged ||
      unitChanged ||
      futureChanged ||
      nameChanged ||
      dateChanged
    ) {
      await q
        .update(expense)
        .set({
          cost: line.amountMinor,
          productId: nextProductId,
          productQuantity: nextQty,
          productQuantityUnit: nextUnit,
          ...(futureChanged ? { future: false } : {}),
          ...(nameChanged ? { name: nextName } : {}),
          ...(dateChanged ? { date: nextDate } : {}),
          updatedAt: now,
        })
        .where(eq(expense.id, matched.id));
      await withKernelApply(provenance, () =>
        logAuditEntry(tx, actor, {
          entityKind: "expense",
          entityId: matched.id,
          action: "update",
          changes: {
            ...(costChanged
              ? {
                  cost: {
                    from: matched.cost?.toString() ?? null,
                    to: line.amountMinor?.toString() ?? null,
                  },
                }
              : {}),
            ...(productChanged
              ? {
                  productId: {
                    from: matched.productId ?? null,
                    to: nextProductId ?? null,
                  },
                }
              : {}),
            ...(qtyChanged
              ? {
                  productQuantity: {
                    from: matched.productQuantity ?? null,
                    to: nextQty ?? null,
                  },
                }
              : {}),
            ...(unitChanged
              ? {
                  productQuantityUnit: {
                    from: matched.productQuantityUnit,
                    to: nextUnit,
                  },
                }
              : {}),
            ...(futureChanged
              ? {
                  future: {
                    from: true,
                    to: false,
                  },
                }
              : {}),
            ...(nameChanged
              ? {
                  name: {
                    from: matched.name,
                    to: nextName,
                  },
                }
              : {}),
            ...(dateChanged
              ? {
                  date: {
                    from: matched.date,
                    to: nextDate,
                  },
                }
              : {}),
          },
        }),
      );
    }
  }

  if (removedIds.length > 0) {
    await q
      .update(expense)
      .set({ deletedAt: now, updatedAt: now })
      .where(inArray(expense.id, removedIds));
    await softDeleteEntityRows(tx, "expense", removedIds, now);
    await withKernelApply(provenance, () =>
      Promise.all(
        removedIds.map((removedId) =>
          logAuditEntry(tx, actor, {
            entityKind: "expense",
            entityId: removedId,
            action: "update",
            changes: {
              deletedAt: { from: null, to: now.toISOString() },
            },
          }),
        ),
      ),
    );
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

  await writeLineRecordDecisions(tx, {
    eventKey,
    entries: lineEntries,
    actor,
  });
  await writeOrderSourceHeadDecision(tx, {
    eventKey,
    observation,
    supersedes: priorOtherObs.map((p) => p.id),
    actor,
  });
  return true;
}

async function loadAllocationAccountsForAllocations(
  tx: Database,
  allocs: readonly (typeof financialTransactionAllocation.$inferSelect)[],
): Promise<OrderPurchaseMatchCandidate["allocationAccounts"]> {
  if (allocs.length === 0) return [];
  const txIds = [...new Set(allocs.map((a) => a.transactionId))];
  const rows = await repositoryQueries(tx)
    .select({
      id: financialTransaction.id,
      accountId: financialTransaction.accountId,
      identityKind: sql<string | null>`${financialAccount.identity}->>'kind'`,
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
        inArray(financialTransaction.id, txIds),
        notDeleted(financialTransaction),
        ne(financialTransaction.status, "void"),
      ),
    );
  const byTxId = new Map(
    rows.map((row) => [
      row.id,
      {
        accountId: row.accountId,
        storedValue:
          row.identityKind === financialAccountIdentityKind.enum.stored_value,
      },
    ]),
  );
  return allocs.flatMap((alloc) => {
    const account = byTxId.get(alloc.transactionId);
    return account ? [{ ...account, amountMinor: alloc.amountMinor }] : [];
  });
}

function classifyBankOrderAmountMismatch(input: {
  survivorRow: typeof purchase.$inferSelect;
  bankDuplicateRow: typeof purchase.$inferSelect;
  survivorExpenses: readonly (typeof expense.$inferSelect)[];
  survivorRefundIds: ReadonlySet<string>;
  grossSurvivorAllocs: readonly (typeof financialTransactionAllocation.$inferSelect)[];
  survivorAllocAccounts: OrderPurchaseMatchCandidate["allocationAccounts"];
  grossBankAllocs: readonly (typeof financialTransactionAllocation.$inferSelect)[];
  bankDuplicateAllocAccounts: OrderPurchaseMatchCandidate["allocationAccounts"];
  bookingSourceCurrency: string | null;
  bookingTotalMinor: bigint | null;
  survivorTotalMinor: bigint;
  bankSettledMinor: bigint;
  payments: readonly { tender?: string | null; amount: number }[];
}): {
  hasDisqualifyingSurvivorGraph: boolean;
  effectiveCurrency: string | null;
  foreignCoverageComplete: boolean;
  allowDirectMismatchFold: boolean;
  preFoldRefusal: {
    reason: string;
    expectedMinor: bigint;
    actualMinor: bigint;
  } | null;
} {
  const {
    survivorRow,
    bankDuplicateRow,
    survivorExpenses,
    survivorRefundIds,
    grossSurvivorAllocs,
    survivorAllocAccounts,
    grossBankAllocs,
    bankDuplicateAllocAccounts,
    bookingSourceCurrency,
    bookingTotalMinor,
    survivorTotalMinor,
    bankSettledMinor,
    payments,
  } = input;
  const hasDisqualifyingSurvivorGraph =
    survivorRefundIds.size > 0 ||
    survivorExpenses.some(
      (e) => e.economicRole === "vendor" && (e.cost === null || e.future),
    );
  const effectiveCurrency = survivorRow.sourceCurrency ?? bookingSourceCurrency;
  const allLiveVendorExpenses = survivorExpenses.filter(
    (e) => !survivorRefundIds.has(e.id) && e.economicRole === "vendor",
  );
  const allForeignLinesPriced =
    allLiveVendorExpenses.length > 0 &&
    allLiveVendorExpenses.every(
      (e) =>
        !e.future &&
        e.cost !== null &&
        e.sourceCurrency === effectiveCurrency &&
        e.sourceCostMinor !== null,
    );
  const foreignSourceSum = allForeignLinesPriced
    ? allLiveVendorExpenses.reduce((sum, e) => sum + e.sourceCostMinor!, 0)
    : 0;
  const foreignCoverageComplete =
    allForeignLinesPriced &&
    foreignSourceSum > 0 &&
    (survivorRow.sourceStatedTotalMinor === null ||
      foreignSourceSum === survivorRow.sourceStatedTotalMinor);
  if (
    isForeignCurrency(effectiveCurrency) &&
    bankSettledMinor !== 0n &&
    !foreignCoverageComplete
  ) {
    return {
      hasDisqualifyingSurvivorGraph,
      effectiveCurrency,
      foreignCoverageComplete,
      allowDirectMismatchFold: false,
      preFoldRefusal: {
        reason: "bank_duplicate_amount_mismatch",
        expectedMinor: survivorTotalMinor,
        actualMinor: bankSettledMinor,
      },
    };
  }
  const combinedPositiveAllocMinor = sumMinor(
    [...grossSurvivorAllocs, ...grossBankAllocs]
      .filter((a) => a.amountMinor > 0n)
      .map((a) => a.amountMinor),
  );
  if (
    bankSettledMinor > 0n &&
    combinedPositiveAllocMinor > survivorTotalMinor &&
    (grossSurvivorAllocs.length > 0 || survivorTotalMinor === bankSettledMinor)
  ) {
    return {
      hasDisqualifyingSurvivorGraph,
      effectiveCurrency,
      foreignCoverageComplete,
      allowDirectMismatchFold: false,
      preFoldRefusal: {
        reason: "bank_duplicate_amount_mismatch",
        expectedMinor: survivorTotalMinor,
        actualMinor: combinedPositiveAllocMinor,
      },
    };
  }
  const receiptSplitResidual =
    bookingTotalMinor !== null
      ? splitStoredValueCardResidual(payments, bookingTotalMinor)
      : null;
  if (
    bankSettledMinor > 0n &&
    receiptSplitResidual !== null &&
    bookingTotalMinor !== null &&
    survivorTotalMinor !== bookingTotalMinor &&
    survivorTotalMinor === bankSettledMinor
  ) {
    return {
      hasDisqualifyingSurvivorGraph,
      effectiveCurrency,
      foreignCoverageComplete,
      allowDirectMismatchFold: false,
      preFoldRefusal: {
        reason: "bank_duplicate_amount_mismatch",
        expectedMinor: bookingTotalMinor,
        actualMinor: survivorTotalMinor,
      },
    };
  }
  if (
    hasDisqualifyingSurvivorGraph ||
    bankDuplicateRow.orderId !== null ||
    grossBankAllocs.length === 0
  ) {
    return {
      hasDisqualifyingSurvivorGraph,
      effectiveCurrency,
      foreignCoverageComplete,
      allowDirectMismatchFold: false,
      preFoldRefusal: null,
    };
  }
  const isForeignFxFold =
    isForeignCurrency(effectiveCurrency) &&
    survivorRow.fxStatus !== "manual" &&
    grossSurvivorAllocs.length === 0 &&
    bankSettledMinor > 0n &&
    survivorTotalMinor > 0n &&
    isWithinForeignFxTolerance(bankSettledMinor, survivorTotalMinor) &&
    foreignCoverageComplete;
  const splitCardResidual = splitStoredValueCardResidual(
    payments,
    bookingTotalMinor ?? survivorTotalMinor,
  );
  const combinedAllocAccounts = [
    ...survivorAllocAccounts,
    ...bankDuplicateAllocAccounts,
  ];
  const combinedPositiveMinor = sumMinor(
    combinedAllocAccounts
      .filter((a) => a.amountMinor > 0n)
      .map((a) => a.amountMinor),
  );
  const isSplitCardResidualFold =
    splitCardResidual !== null &&
    (bookingTotalMinor === null || survivorTotalMinor === bookingTotalMinor) &&
    bankSettledMinor === splitCardResidual.cardResidualMinor &&
    survivorTotalMinor ===
      bankSettledMinor + splitCardResidual.storedValueMinor &&
    bankDuplicateAllocAccounts.length === grossBankAllocs.length &&
    survivorAllocAccounts.length === grossSurvivorAllocs.length &&
    !bankDuplicateAllocAccounts.some((a) => a.storedValue) &&
    combinedPositiveMinor <= survivorTotalMinor &&
    allocationsAgreeWithTenders(combinedAllocAccounts, payments);
  return {
    hasDisqualifyingSurvivorGraph,
    effectiveCurrency,
    foreignCoverageComplete,
    allowDirectMismatchFold: isForeignFxFold || isSplitCardResidualFold,
    preFoldRefusal: null,
  };
}

async function applyBankOrderFold(
  tx: Database,
  input: {
    windowDays: number;
    observation: typeof sourceOrderObservation.$inferSelect;
    effectiveVendorId: VendorId;
    vendorRow: typeof vendor.$inferSelect;
    eventKey: string;
    scopeDecisions: OrderScopeDecisions;
    survivorRow: typeof purchase.$inferSelect;
    bankDuplicateRow: typeof purchase.$inferSelect;
    bankDuplicateExpenses: readonly (typeof expense.$inferSelect)[];
    bankDuplicateAllocs: readonly (typeof financialTransactionAllocation.$inferSelect)[];
    survivorExpenses: readonly (typeof expense.$inferSelect)[];
    survivorAllocs?: readonly (typeof financialTransactionAllocation.$inferSelect)[];
    priorAcceptedObs: readonly (typeof sourceOrderObservation.$inferSelect)[];
    memberEditedExpenseIds: ReadonlySet<string>;
    booking: ReturnType<typeof orderBookingInput>;
    candidate: ExtractedOrderCandidate;
    enrichment: PurchaseEnrichmentIncoming;
    orderDate: string | null;
    orderTotalMinor: bigint | null;
    purchaserId: LedgerPartyId | null;
    actor: ActorContext;
  },
): Promise<ReconcilePurchaseOrderResult> {
  const {
    observation,
    effectiveVendorId,
    vendorRow,
    eventKey,
    scopeDecisions,
    survivorRow,
    bankDuplicateRow,
    bankDuplicateExpenses,
    bankDuplicateAllocs,
    survivorExpenses,
    survivorAllocs = [],
    priorAcceptedObs,
    booking,
    candidate,
    enrichment,
    orderDate,
    orderTotalMinor,
    purchaserId,
    actor,
  } = input;

  const { expenseIds: bankRefundIds, allocationIds: bankRefundAllocIds } =
    await refundPairedGraphIds(tx, bankDuplicateExpenses, bankDuplicateAllocs);
  const {
    expenseIds: survivorRefundIds,
    allocationIds: survivorRefundAllocIds,
  } = await refundPairedGraphIds(tx, survivorExpenses, survivorAllocs);
  const grossSurvivorAllocs = survivorAllocs.filter(
    (a) => !survivorRefundAllocIds.has(a.id),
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

  // Never fold a cancelled Purchase or an offset-bearing graph into a live charge.
  if (
    survivorRow.lifecycleDisposition === "cancelled" ||
    bankDuplicateRow.lifecycleDisposition === "cancelled" ||
    survivorExpenses.some((e) => e.offsetsExpenseId !== null) ||
    bankDuplicateExpenses.some((e) => e.offsetsExpenseId !== null)
  ) {
    return {
      kind: "conservation_mismatch",
      reason: "bank_duplicate_cancelled_or_offset",
      observationId: observation.id,
      purchaseId: survivorRow.id,
      expectedMinor: survivorTotalMinor,
      actualMinor: bankSettledMinor,
    };
  }

  let activeSurvivorExpenses: readonly (typeof expense.$inferSelect)[] =
    survivorExpenses;
  let promotedTransactions: (typeof financialTransaction.$inferSelect)[] = [];
  let supersededIds = new Set<string>();
  let appliedFoldRevision = false;

  const [verifiedSurvivorAllocAccounts, verifiedBankAllocAccounts] =
    await Promise.all([
      loadAllocationAccountsForAllocations(tx, grossSurvivorAllocs),
      loadAllocationAccountsForAllocations(tx, grossBankAllocs),
    ]);
  const {
    hasDisqualifyingSurvivorGraph,
    effectiveCurrency,
    foreignCoverageComplete,
    allowDirectMismatchFold,
    preFoldRefusal,
  } = classifyBankOrderAmountMismatch({
    survivorRow,
    bankDuplicateRow,
    survivorExpenses,
    survivorRefundIds,
    grossSurvivorAllocs,
    survivorAllocAccounts: verifiedSurvivorAllocAccounts,
    grossBankAllocs,
    bankDuplicateAllocAccounts: verifiedBankAllocAccounts,
    bookingSourceCurrency: booking.sourceCurrency,
    bookingTotalMinor: booking.totalMinor,
    survivorTotalMinor,
    bankSettledMinor,
    payments: candidate.payments,
  });

  if (preFoldRefusal) {
    return {
      kind: "conservation_mismatch",
      reason: preFoldRefusal.reason,
      observationId: observation.id,
      purchaseId: survivorRow.id,
      expectedMinor: preFoldRefusal.expectedMinor,
      actualMinor: preFoldRefusal.actualMinor,
    };
  }

  if (
    bankSettledMinor !== 0n &&
    survivorTotalMinor !== bankSettledMinor &&
    !allowDirectMismatchFold
  ) {
    const q = repositoryQueries(tx);
    const revisionProtection = await loadExpenseRevisionProtection(
      tx,
      survivorVendorExpenses.map((e) => e.id),
    );
    const priorOtherObs = priorAcceptedObs.filter(
      (o) =>
        o.id !== observation.id &&
        !scopeDecisions.supersededByObservationId.has(o.id),
    );
    const canTryBankRevision =
      !hasDisqualifyingSurvivorGraph &&
      booking.totalMinor === bankSettledMinor &&
      booking.date !== null &&
      candidate.payments.length > 0 &&
      survivorAllocs.length === 0 &&
      bankDuplicateRow.orderId === null &&
      grossBankAllocs.length > 0 &&
      priorOtherObs.length > 0 &&
      priorOtherObs.every(
        (p) =>
          p.sourceKind === observation.sourceKind &&
          p.checksum !== observation.checksum,
      ) &&
      survivorVendorExpenses.every(
        (e) => !revisionProtection.strictProtectedIds.has(e.id),
      );

    let verifiedBankTxs: (typeof financialTransaction.$inferSelect)[] | null =
      null;
    if (canTryBankRevision && booking.date) {
      const paymentReads = orderPaymentReads(candidate.payments, booking.date);
      const paidSum = sumMinor(paymentReads.map((p) => p.amountMinor));
      if (paidSum === booking.totalMinor) {
        // Check the FULL posting window (unallocated + bankDuplicateRow rows) so an
        // equally plausible unallocated posting makes the match ambiguous instead of
        // blindly promoting the selected lump.
        const rawWindowTxs = await loadPostingWindowTransactions(tx, {
          paymentReads,
          date: booking.date,
          kinds: ["purchase"],
        });
        const windowTxIds = rawWindowTxs.map((row) => row.id);
        const windowAccountIds = [
          ...new Set(rawWindowTxs.map((row) => row.accountId)),
        ];
        const [windowAllocs, windowAccounts] =
          windowTxIds.length > 0
            ? await Promise.all([
                readAllocationsFrom(q, windowTxIds),
                q
                  .select()
                  .from(financialAccount)
                  .where(
                    and(
                      inArray(financialAccount.id, windowAccountIds),
                      notDeleted(financialAccount),
                    ),
                  ),
              ])
            : [[], []];
        const allocsByTx = groupRows(windowAllocs, "transactionId");
        const accountById = new Map(windowAccounts.map((a) => [a.id, a]));
        const merchantNames = [
          candidate.merchant,
          vendorRow.name,
          ...(vendorRow.aliases ?? []),
        ];
        const chargeCandidates: ChargeMatchRead[] = [];
        const txById = new Map<
          string,
          typeof financialTransaction.$inferSelect
        >();
        for (const row of rawWindowTxs) {
          const rowAllocs = allocsByTx.get(row.id) ?? [];
          // Include unallocated postings AND postings allocated to bankDuplicateRow.
          if (rowAllocs.some((a) => a.purchaseId !== bankDuplicateRow.id)) {
            continue;
          }
          const charge = await sellerCompatibleCharge(tx, {
            row,
            account: accountById.get(row.accountId),
            effectiveVendorId,
            purchaserId,
            merchantAccepts: () =>
              merchantTextNamesVendor(
                row.merchant,
                row.rawDescription,
                merchantNames,
              ),
          });
          if (!charge) continue;
          txById.set(row.id, row);
          chargeCandidates.push(charge);
        }

        const matched = completePaymentMatches(paymentReads, chargeCandidates);
        const expectedTxIds = new Set<string>(
          grossBankAllocs.map((a) => a.transactionId),
        );
        if (
          matched &&
          matched.length === paymentReads.length &&
          matched.length === grossBankAllocs.length &&
          matched.length === expectedTxIds.size &&
          matched.every((leg) => {
            const matchedTx = txById.get(leg.transactionId);
            const txAllocs = allocsByTx.get(leg.transactionId) ?? [];
            return (
              expectedTxIds.has(leg.transactionId) &&
              matchedTx !== undefined &&
              matchedTx.status === "posted" &&
              matchedTx.kind === "purchase" &&
              matchedTx.amount === leg.amountMinor &&
              txAllocs.length === 1 &&
              txAllocs[0]!.purchaseId === bankDuplicateRow.id &&
              txAllocs[0]!.amountMinor === leg.amountMinor
            );
          })
        ) {
          verifiedBankTxs = matched.map((leg) =>
            txById.get(leg.transactionId)!,
          );
        }
      }
    }

    if (!verifiedBankTxs) {
      return {
        kind: "conservation_mismatch",
        reason: "bank_duplicate_amount_mismatch",
        observationId: observation.id,
        purchaseId: survivorRow.id,
        expectedMinor: survivorTotalMinor,
        actualMinor: bankSettledMinor,
      };
    }

    const rewritten = await rewriteOrderExpensesFromRevision(tx, {
      observation,
      eventKey,
      scopeDecisions,
      existingRow: survivorRow,
      existingItemLines: survivorVendorExpenses,
      metadataProtectedIds: revisionProtection.metadataProtectedIds,
      priorOtherObs,
      booking,
      enrichment,
      orderDate,
      orderTotalMinor,
      provenance: buildOrderProvenance(eventKey, observation.id),
      actor,
    });
    if (!rewritten) {
      return {
        kind: "conservation_mismatch",
        reason: "bank_duplicate_amount_mismatch",
        observationId: observation.id,
        purchaseId: survivorRow.id,
        expectedMinor: survivorTotalMinor,
        actualMinor: bankSettledMinor,
      };
    }

    activeSurvivorExpenses = await readExpensesOf(q, [survivorRow.id]);
    promotedTransactions = verifiedBankTxs;
    supersededIds = new Set(priorOtherObs.map((p) => p.id));
    appliedFoldRevision = true;
  }

  const sources = await readFoldSources(tx, [
    survivorRow.id,
    bankDuplicateRow.id,
  ]);
  // Only the gross lump is replaced. The shared fold carries the paired
  // credit, allocations, accepted source links and metadata atomically.
  const gross = bankDuplicateExpenses.filter(
    (row) => !bankRefundIds.has(row.id),
  );
  const retired = await retireMatchingBankLumpFromLoaded(
    tx,
    activeSurvivorExpenses.filter((row) => !survivorRefundIds.has(row.id)),
    gross,
    actor,
    allowDirectMismatchFold ? { matchTotalMinor: bankSettledMinor } : undefined,
  );
  if (!retired) {
    if (appliedFoldRevision) {
      // Throw inside the foldBankOrder savepoint so the revision rolls back atomically.
      throw createAppError(
        "PURCHASE_SOURCE_CONVERGENCE_REFUSED",
        "Bank duplicate lump could not be retired after applying the revised order receipt.",
      );
    }
    return {
      kind: "conservation_mismatch",
      reason: "bank_lump_not_replaceable",
      observationId: observation.id,
      purchaseId: survivorRow.id,
      expectedMinor: survivorTotalMinor,
      actualMinor: sumMinor(gross.map((row) => row.cost ?? 0n)),
    };
  }
  await withTransaction(tx, async (inner) => {
    await foldChargeInto(inner, bankDuplicateRow.id, survivorRow.id, actor);
    await validateProductPolicy(inner, { purchaseId: survivorRow.id });
  });
  if (promotedTransactions.length > 0) {
    await promoteOrderProvenTransactions(tx, {
      purchaseId: survivorRow.id,
      transactions: promotedTransactions,
      actor,
    });
  }
  const [current] = await repositoryQueries(tx)
    .select()
    .from(purchase)
    .where(eq(purchase.id, survivorRow.id));
  await applyPurchaseEnrichment(tx, current!, enrichment, actor, {
    provenance: buildOrderProvenance(eventKey, observation.id),
  });
  if (isForeignCurrency(effectiveCurrency) && foreignCoverageComplete) {
    await snapForeignPurchasesFxAfterCommit(tx, [survivorRow.id]);
  }
  await bindFoldSources(tx, {
    observation,
    survivorRow,
    effectiveVendorId,
    enrichment,
    sources,
    supersededIds,
    windowDays: input.windowDays,
    actor,
  });
  await verifyFoldBindings(tx, [...sources, observation], survivorRow.id);
  await closeFoldedPurchases(tx, survivorRow.id, [bankDuplicateRow.id]);

  return {
    kind: "merged_duplicate",
    purchaseId: survivorRow.id,
    purchaseShortcode: survivorRow.shortcode,
    mergedPurchaseId: bankDuplicateRow.id,
    mergedPurchaseShortcode: bankDuplicateRow.shortcode,
    transferredAllocations: bankDuplicateAllocs.length,
  };
}

/** Live charges of one account and amount within the posting window of a day. */
const chargesNear = async (
  tx: Database,
  accountId: string,
  amountMinor: bigint,
  date: string,
) => {
  const read = { chargedAt: null, cardLastFour: null, tender: "card" } as const;
  const rows = await loadPostingWindowTransactions(tx, {
    paymentReads: [{ amountMinor, ...read }],
    date,
    kinds: ["purchase"],
  });
  return rows.filter((row) => row.accountId === accountId);
};

/** A statement row its bank gave no status counts as posted once it is old,
 * unless a posted row may be the same charge. */
async function withOldObservedCharges(
  tx: Database,
  candidates: readonly SettlementCandidateCharge[],
): Promise<SettlementCandidateCharge[]> {
  return Promise.all(
    candidates.map(async (charge) => {
      const day = charge.occurredAt.toISOString().slice(0, 10);
      if (!isOldObserved(charge.status, day) || !charge.accountId)
        return charge;
      const near = await chargesNear(
        tx,
        charge.accountId,
        charge.amountMinor,
        day,
      );
      return near.some(({ status }) => status === "posted")
        ? charge
        : { ...charge, status: "posted" };
    }),
  );
}

async function evaluateOrderSettlementSetForObservation(
  tx: Database,
  input: {
    observation: typeof sourceOrderObservation.$inferSelect;
    effectiveVendorId: VendorId;
    vendorRow: typeof vendor.$inferSelect;
    eventKey: string;
    booking: ReturnType<typeof orderBookingInput>;
    candidate: ExtractedOrderCandidate;
    purchaserId: LedgerPartyId | null;
    existingSurvivor: {
      row: typeof purchase.$inferSelect;
      expenses: readonly (typeof expense.$inferSelect)[];
      allocs: readonly (typeof financialTransactionAllocation.$inferSelect)[];
    } | null;
    requiredTransactionId?: string;
    distinctFrom?: readonly PurchaseId[];
    /** The order's parts join this Purchase, which a repair Run itemizes. */
    joinInto?: typeof purchase.$inferSelect;
  },
): Promise<{
  plan: OrderSettlementSetOutcome;
  loaded: Awaited<ReturnType<typeof loadOrderSettlementCandidates>>;
  orderDate: string | null;
  orderTotalMinor: bigint | null;
}> {
  const {
    observation,
    effectiveVendorId,
    vendorRow,
    eventKey,
    booking,
    candidate,
    purchaserId,
    existingSurvivor,
    requiredTransactionId,
  } = input;
  const accepted =
    observation.extraction.status === "ready" &&
    !isBrowserReviewHeld(observation.extraction) &&
    !booking.cancelled &&
    !isIncompleteOrderBooking(booking) &&
    !booking.policy.unpriced &&
    candidate.sourceEvent !== "refunded" &&
    candidate.sourceEvent !== "cancelled" &&
    !isForeignCurrency(booking.sourceCurrency) &&
    (existingSurvivor === null ||
      existingSurvivor.row.lifecycleDisposition === "active");

  const orderDate = booking.date ?? existingSurvivor?.row.date ?? null;
  const orderTotalMinor =
    booking.totalMinor ?? existingSurvivor?.row.statedTotal ?? null;
  const refuse = (plan: OrderSettlementSetOutcome) => ({
    plan,
    loaded: noCharges(),
    orderDate,
    orderTotalMinor,
  });

  if (!accepted) {
    return refuse({ kind: "incomplete", reason: "order_not_accepted" });
  }
  if (
    !hasIdentifiedReceiptPayments(candidate.payments) &&
    (await isReceiptRepairObservation(tx, observation))
  ) {
    return refuse({ kind: "incomplete", reason: "missing_matching_charges" });
  }
  if (!orderDate || orderTotalMinor === null || orderTotalMinor <= 0n) {
    return refuse({ kind: "incomplete", reason: "missing_remaining_capacity" });
  }

  let existingAllocations: SettlementExistingAllocation[] = [];
  let remainingCapacityMinor = orderTotalMinor;

  if (existingSurvivor) {
    if (existingSurvivor.expenses.some((e) => e.offsetsExpenseId !== null)) {
      return refuse({
        kind: "conflict",
        reason: "capacity_mismatch",
        detail: "survivor has offset expenses",
        purchaseIds: [existingSurvivor.row.id],
      });
    }
    const { expenseIds: refundExpenseIds, allocationIds: refundAllocIds } =
      await refundPairedGraphIds(
        tx,
        existingSurvivor.expenses,
        existingSurvivor.allocs,
      );
    const grossSurvivorExpenses = existingSurvivor.expenses.filter(
      (e) =>
        !refundExpenseIds.has(e.id) &&
        !e.future &&
        e.economicRole === "vendor" &&
        e.cost !== null,
    );
    const hasItemizedLines = grossSurvivorExpenses.some(
      (e) => e.lineBasis === "item_line",
    );
    if (!hasItemizedLines) {
      return refuse({ kind: "incomplete", reason: "order_not_accepted" });
    }
    const survivorVendorTotal = sumMinor(
      grossSurvivorExpenses.map((e) => e.cost!),
    );
    if (survivorVendorTotal !== orderTotalMinor) {
      return refuse({
        kind: "conflict",
        reason: "capacity_mismatch",
        detail: "survivor itemized total differs from order total",
        purchaseIds: [existingSurvivor.row.id],
      });
    }
    const grossAllocs = existingSurvivor.allocs.filter(
      (a) => !refundAllocIds.has(a.id),
    );
    if (grossAllocs.some((a) => a.amountMinor <= 0n)) {
      return refuse({
        kind: "conflict",
        reason: "capacity_mismatch",
        detail: "survivor has non-positive allocation outside paired refund",
        purchaseIds: [existingSurvivor.row.id],
      });
    }
    const existingAllocLoaded = await loadSettlementExistingAllocations(
      tx,
      grossAllocs,
    );
    if (!existingAllocLoaded.ok) {
      return refuse({
        kind: "conflict",
        reason: "capacity_mismatch",
        detail: existingAllocLoaded.detail,
        purchaseIds: [existingSurvivor.row.id],
      });
    }
    existingAllocations = existingAllocLoaded.allocations;
    remainingCapacityMinor =
      orderTotalMinor - sumMinor(grossAllocs.map((a) => a.amountMinor));
  }

  const { loaded, plan } = await loadOrderCharges(tx, {
    observation,
    effectiveVendorId,
    vendorRow,
    candidate,
    candidateMerchant: candidate.merchant ?? vendorRow.name,
    eventKey,
    purchaseId: existingSurvivor?.row.id ?? null,
    purchaserId,
    payments: candidate.payments,
    orderDate,
    orderTotalMinor,
    remainingCapacityMinor,
    existingAllocations,
    requiredTransactionId,
    accepted,
    includeBankLumps: true,
    joinInto: input.joinInto,
    distinctFrom: input.distinctFrom,
  });

  return { plan: await plan(), loaded, orderDate, orderTotalMinor };
}

/**
 * Retires all validated bank-lump allocation Expenses for a proved multi-charge
 * settlement set in one atomic step, verifying whole-set conservation without
 * invoking the single-lump amount exception.
 */
async function retireValidatedSettlementSetLumps(
  tx: Database,
  input: {
    survivorExpenses: readonly (typeof expense.$inferSelect)[];
    lumpExpenses: readonly (typeof expense.$inferSelect)[];
    unallocatedTotalMinor: bigint;
    existingPositiveAllocatedMinor: bigint;
    unbackedStoredValueMinor: bigint;
    actor: ActorContext;
    provenance: AuditProvenance;
  },
): Promise<boolean> {
  const {
    survivorExpenses,
    lumpExpenses,
    unallocatedTotalMinor,
    existingPositiveAllocatedMinor,
    unbackedStoredValueMinor,
    provenance,
  } = input;
  if (lumpExpenses.length === 0) return true;

  const survivorIsItemized = survivorExpenses.some(
    (e) => e.lineBasis === "item_line",
  );
  if (!survivorIsItemized) return false;

  const protectedIds = await loadProtectedExpenseIds(
    tx,
    lumpExpenses.map((e) => e.id),
  );
  for (const lump of lumpExpenses) {
    if (
      !isReplaceableBankLumpPurchase([lump], protectedIds) ||
      lump.economicRole !== "vendor" ||
      lump.future ||
      lump.cost === null ||
      lump.cost <= 0n
    ) {
      return false;
    }
  }

  const survivorVendorTotal = sumMinor(
    survivorExpenses
      .filter(
        (e) => !e.future && e.economicRole === "vendor" && e.cost !== null,
      )
      .map((e) => e.cost!),
  );
  const lumpsTotal = sumMinor(lumpExpenses.map((e) => e.cost!));
  if (
    lumpsTotal +
      unallocatedTotalMinor +
      existingPositiveAllocatedMinor +
      unbackedStoredValueMinor !==
    survivorVendorTotal
  ) {
    return false;
  }

  const q = repositoryQueries(tx);
  const now = new Date();
  const lumpIds = lumpExpenses.map((e) => e.id);
  await q
    .update(expense)
    .set({ deletedAt: now, updatedAt: now })
    .where(inArray(expense.id, lumpIds));
  await softDeleteEntityRows(tx, "expense", lumpIds, now);
  await withKernelApply(provenance, () =>
    Promise.all(
      lumpIds.map((lumpId) =>
        logAuditEntry(tx, internalStep(input.actor), {
          entityKind: "expense",
          entityId: lumpId,
          action: "update",
          changes: {
            deletedAt: { from: null, to: now.toISOString() },
            replacedBySettlementSet: { from: false, to: true },
          },
        }),
      ),
    ),
  );
  return true;
}

type BankOrderSetFoldInput = {
  windowDays: number;
  observation: typeof sourceOrderObservation.$inferSelect;
  effectiveVendorId: VendorId;
  vendorRow: typeof vendor.$inferSelect;
  eventKey: string;
  scopeDecisions: OrderScopeDecisions;
  vendorAccountId: EntityId<"vendorAccount"> | null;
  purchaserId: LedgerPartyId | null;
  purchaserOverrideId: LedgerPartyId | null;
  canonOrderId: string | null;
  booking: ReturnType<typeof orderBookingInput>;
  candidate: ExtractedOrderCandidate;
  orderDate: string;
  orderTotalMinor: bigint;
  existingSurvivor: {
    row: typeof purchase.$inferSelect;
    expenses: readonly (typeof expense.$inferSelect)[];
    allocs: readonly (typeof financialTransactionAllocation.$inferSelect)[];
  } | null;
  plan: Extract<OrderSettlementSetOutcome, { kind: "proved" }>;
  actor: ActorContext;
};

async function validateSettlementSetPreconditions(
  tx: Database,
  input: BankOrderSetFoldInput,
): Promise<
  | {
      ok: true;
      lumpPurchaseIds: PurchaseId[];
      allLegTxIds: EntityId<"financialTransaction">[];
      txById: Map<string, typeof financialTransaction.$inferSelect>;
      liveLumpPurchases: (typeof purchase.$inferSelect)[];
      validatedLumpExpenses: (typeof expense.$inferSelect)[];
      liveLumpAllocs: (typeof financialTransactionAllocation.$inferSelect)[];
    }
  | { ok: false; refusal: ReconcilePurchaseOrderResult }
> {
  const {
    observation,
    effectiveVendorId,
    orderTotalMinor,
    existingSurvivor,
    plan,
  } = input;
  const q = repositoryQueries(tx);
  const lumpPurchaseIds = plan.bankLumpsToFold.map((l) =>
    parseEntityId("purchase", l.purchaseId),
  );
  const allLegTxIds = plan.legs.map((l) =>
    parseEntityId("financialTransaction", l.transactionId),
  );
  const unallocatedTxIds = plan.unallocatedTransactionIds.map((id) =>
    parseEntityId("financialTransaction", id),
  );

  const [
    liveTxs,
    liveAllocsForTxs,
    liveLumpPurchases,
    liveLumpExpenses,
    liveLumpAllocs,
  ] = await Promise.all([
    q
      .select()
      .from(financialTransaction)
      .where(
        and(
          inArray(financialTransaction.id, allLegTxIds),
          notDeleted(financialTransaction),
        ),
      ),
    readAllocationsFrom(q, allLegTxIds),
    lumpPurchaseIds.length > 0 ? readPurchases(q, lumpPurchaseIds) : [],
    lumpPurchaseIds.length > 0 ? readExpensesOf(q, lumpPurchaseIds) : [],
    lumpPurchaseIds.length > 0 ? readAllocationsOf(q, lumpPurchaseIds) : [],
  ]);

  const unallocatedIdSet = new Set<string>(unallocatedTxIds);
  const unallocatedShortcodes = liveTxs
    .filter((row) => unallocatedIdSet.has(row.id))
    .map((row) => row.shortcode);
  const liveBookedForUnalloc =
    unallocatedShortcodes.length > 0
      ? await q
          .select({ code: expense.bookingTransactionCode })
          .from(expense)
          .where(
            and(
              inArray(expense.bookingTransactionCode, unallocatedShortcodes),
              notDeleted(expense),
            ),
          )
      : [];

  const txById = new Map<string, typeof financialTransaction.$inferSelect>(
    liveTxs.map((row) => [row.id, row]),
  );
  const allocsByTx = groupRows(liveAllocsForTxs, "transactionId");
  const bookedCodes = new Set(
    liveBookedForUnalloc
      .map((row) => row.code)
      .filter((code): code is string => code !== null),
  );

  const mismatch = (
    reason: string,
    actualMinor: bigint | null,
  ): { ok: false; refusal: ReconcilePurchaseOrderResult } => ({
    ok: false,
    refusal: {
      kind: "conservation_mismatch",
      reason,
      observationId: observation.id,
      purchaseId: existingSurvivor?.row.id,
      expectedMinor: orderTotalMinor,
      actualMinor,
    },
  });

  for (const leg of plan.legs) {
    const row = txById.get(leg.transactionId);
    if (
      !row ||
      row.status !== "posted" ||
      row.kind !== "purchase" ||
      row.ledgerTransferId !== null ||
      row.amount !== leg.amountMinor ||
      row.amount <= 0n
    ) {
      return mismatch(
        "settlement_set_transaction_invalid",
        row?.amount ?? null,
      );
    }
    const txAllocs = allocsByTx.get(row.id) ?? [];
    if (leg.source === "unallocated") {
      if (txAllocs.length > 0 || bookedCodes.has(row.shortcode)) {
        return mismatch(
          "settlement_set_unallocated_already_claimed",
          row.amount,
        );
      }
      if (
        allocationSetViolation({
          transactionAmountMinor: row.amount,
          kind: row.kind,
          next: [
            {
              purchaseId: existingSurvivor?.row.id ?? "pending-survivor",
              amountMinor: leg.amountMinor,
            },
          ],
        }) !== null
      ) {
        return mismatch("settlement_set_allocation_violation", row.amount);
      }
    }
  }

  const lumpRowById = new Map(liveLumpPurchases.map((row) => [row.id, row]));
  const lumpExpensesByPurchase = groupRows(liveLumpExpenses, "purchaseId");
  const lumpAllocsByPurchase = groupRows(liveLumpAllocs, "purchaseId");

  const validatedLumpExpenses: (typeof expense.$inferSelect)[] = [];
  for (const lump of plan.bankLumpsToFold) {
    const lumpId = parseEntityId("purchase", lump.purchaseId);
    const lumpRow = lumpRowById.get(lumpId);
    const pExpenses = lumpExpensesByPurchase.get(lumpId) ?? [];
    const pAllocs = lumpAllocsByPurchase.get(lumpId) ?? [];
    const txAllocs = allocsByTx.get(lump.transactionId) ?? [];
    const matchedTx = txById.get(lump.transactionId);
    if (
      !lumpRow ||
      lumpRow.vendorId !== effectiveVendorId ||
      lumpRow.orderId !== null ||
      lumpRow.lifecycleDisposition !== "active" ||
      pExpenses.length !== 1 ||
      pExpenses[0]!.id !== lump.lumpExpenseId ||
      pExpenses[0]!.cost !== lump.amountMinor ||
      pExpenses[0]!.offsetsExpenseId !== null ||
      pExpenses[0]!.bookingTransactionCode !== matchedTx?.shortcode ||
      pAllocs.length !== 1 ||
      pAllocs[0]!.transactionId !== lump.transactionId ||
      pAllocs[0]!.amountMinor !== lump.amountMinor ||
      txAllocs.length !== 1 ||
      txAllocs[0]!.purchaseId !== lumpId
    ) {
      return mismatch(
        "settlement_set_lump_changed",
        pExpenses[0]?.cost ?? null,
      );
    }
    validatedLumpExpenses.push(pExpenses[0]!);
  }

  return {
    ok: true,
    lumpPurchaseIds,
    allLegTxIds,
    txById,
    liveLumpPurchases,
    validatedLumpExpenses,
    liveLumpAllocs,
  };
}

async function resolveOrCreateSettlementSetSurvivor(
  tx: Database,
  input: BankOrderSetFoldInput,
  liveLumpPurchases: readonly (typeof purchase.$inferSelect)[],
  provenance: AuditProvenance,
): Promise<
  | {
      ok: true;
      survivorRow: typeof purchase.$inferSelect;
      survivorExpenses: readonly (typeof expense.$inferSelect)[];
      existingPositiveAllocatedMinor: bigint;
      createdExpenseIds: ExpenseId[];
      createdNewSurvivor: boolean;
    }
  | { ok: false; refusal: ReconcilePurchaseOrderResult }
> {
  const {
    observation,
    effectiveVendorId,
    vendorRow,
    eventKey,
    scopeDecisions,
    vendorAccountId,
    purchaserOverrideId,
    canonOrderId,
    booking,
    candidate,
    orderDate,
    orderTotalMinor,
    existingSurvivor,
    actor,
  } = input;
  const q = repositoryQueries(tx);

  if (existingSurvivor) {
    const [freshSurvivor] = await readPurchases(q, [existingSurvivor.row.id]);
    if (!freshSurvivor || freshSurvivor.lifecycleDisposition === "cancelled") {
      return {
        ok: false,
        refusal: {
          kind: "conservation_mismatch",
          reason: "settlement_set_survivor_unavailable",
          observationId: observation.id,
          purchaseId: existingSurvivor.row.id,
          expectedMinor: orderTotalMinor,
          actualMinor: null,
        },
      };
    }
    const [freshExpenses, freshAllocs] = await Promise.all([
      readExpensesOf(q, [freshSurvivor.id]),
      readAllocationsOf(q, [freshSurvivor.id]),
    ]);
    if (freshExpenses.some((e) => e.offsetsExpenseId !== null)) {
      return {
        ok: false,
        refusal: {
          kind: "conservation_mismatch",
          reason: "bank_duplicate_cancelled_or_offset",
          observationId: observation.id,
          purchaseId: freshSurvivor.id,
          expectedMinor: orderTotalMinor,
          actualMinor: null,
        },
      };
    }
    if (liveLumpPurchases.length > 0) {
      const mergeViolations = checkPurchaseMergeSet(
        [
          {
            id: freshSurvivor.id,
            vendorId: freshSurvivor.vendorId,
            orderId: freshSurvivor.orderId,
          },
          ...liveLumpPurchases.map((row) => ({
            id: row.id,
            vendorId: row.vendorId,
            orderId: row.orderId,
          })),
        ],
        {
          id: freshSurvivor.id,
          vendorId: freshSurvivor.vendorId,
        },
      );
      if (mergeViolations.length > 0) {
        return {
          ok: false,
          refusal: {
            kind: "conservation_mismatch",
            reason: "settlement_set_merge_violation",
            observationId: observation.id,
            purchaseId: freshSurvivor.id,
            expectedMinor: orderTotalMinor,
            actualMinor: null,
          },
        };
      }
    }
    const { expenseIds: refundExpIds, allocationIds: refundAllocIds } =
      await refundPairedGraphIds(tx, freshExpenses, freshAllocs);
    const grossAllocs = freshAllocs.filter((a) => !refundAllocIds.has(a.id));
    return {
      ok: true,
      survivorRow: freshSurvivor,
      survivorExpenses: freshExpenses.filter((e) => !refundExpIds.has(e.id)),
      existingPositiveAllocatedMinor: sumMinor(
        grossAllocs.map((a) => a.amountMinor),
      ),
      createdExpenseIds: [],
      createdNewSurvivor: false,
    };
  }

  if (
    !booking.policy.writesLines ||
    booking.policy.unpriced ||
    booking.lines.length === 0
  ) {
    return {
      ok: false,
      refusal: {
        kind: "conservation_mismatch",
        reason: "settlement_set_incomplete_booking",
        observationId: observation.id,
        expectedMinor: orderTotalMinor,
        actualMinor: null,
      },
    };
  }
  if (canonOrderId) {
    const existingOwner = await findVendorOrderOwner(tx, {
      vendorId: effectiveVendorId,
      orderId: canonOrderId,
    });
    if (existingOwner.kind !== "none") {
      return {
        ok: false,
        refusal: orderNumberReused(observation.id),
      };
    }
  }

  const displayLabel =
    candidate.lines.length === 1
      ? candidate.lines[0]!.title.slice(0, 200)
      : vendorRow.name;
  const notes = booking.dateFromReceipt ? RECEIPT_DATE_NOTE : null;
  const survivorRow = await repositoryTransaction(tx, async (innerTx) =>
    insertPurchaseWithIdentity(innerTx, {
      vendorId: effectiveVendorId,
      vendorAccountId,
      purchaserOverrideId,
      orderId: canonOrderId,
      displayLabel,
      date: orderDate,
      statedTotal: orderTotalMinor,
      sourceCurrency: booking.sourceCurrency,
      sourceStatedTotalMinor: booking.sourceStatedTotalMinor,
      fxStatus: booking.sourceCurrency ? "estimated" : null,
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
      entityId: survivorRow.id,
      action: "create",
      changes: createdMoneyChanges("purchase", survivorRow),
    }),
  );
  const receiptProducts = await receiptProductDefaults(
    tx,
    booking,
    scopeDecisions.lineChoices,
  );
  if (
    await hasUnlinkedOrderSpending(
      tx,
      booking,
      scopeDecisions,
      orderDate,
      receiptProducts,
    )
  ) {
    throw createAppError(
      "PURCHASE_SOURCE_CONVERGENCE_REFUSED",
      "Existing unlinked itemized spending conflicts with multi-charge settlement set.",
    );
  }
  const createdEntries = await insertOrderLineRecords(tx, {
    receiptProducts,
    purchaseId: survivorRow.id,
    date: orderDate,
    defaultTrade: survivorRow.defaultTrade,
    booking,
    eventKey,
    observationId: observation.id,
    lineChoices: scopeDecisions.lineChoices,
    actor,
  });
  if (candidate.orderAliases?.length) {
    await retainOrderAliases(tx, survivorRow.id, candidate.orderAliases);
  }
  await linkObservationToPurchase(
    tx,
    observation,
    survivorRow.id,
    effectiveVendorId,
  );
  if (canonOrderId) {
    await writeExactOrderEmailLinks(tx, survivorRow.id);
  }
  const survivorExpenses = await readExpensesOf(q, [survivorRow.id]);
  return {
    ok: true,
    survivorRow,
    survivorExpenses,
    existingPositiveAllocatedMinor: 0n,
    createdExpenseIds: createdEntries.map((e) => e.expenseId),
    createdNewSurvivor: true,
  };
}

async function verifySettlementSetPostState(
  tx: Database,
  input: {
    survivorId: PurchaseId;
    lumpPurchaseIds: readonly PurchaseId[];
    allLegTxIds: readonly EntityId<"financialTransaction">[];
    txById: ReadonlyMap<string, typeof financialTransaction.$inferSelect>;
    plan: Extract<OrderSettlementSetOutcome, { kind: "proved" }>;
    orderTotalMinor: bigint;
  },
): Promise<(typeof financialTransactionAllocation.$inferSelect)[]> {
  const {
    survivorId,
    lumpPurchaseIds,
    allLegTxIds,
    txById,
    plan,
    orderTotalMinor,
  } = input;
  const q = repositoryQueries(tx);
  const [
    finalSurvivorAllocs,
    finalSurvivorExpenses,
    finalTxAllocs,
    stillLiveLumps,
  ] = await Promise.all([
    readAllocationsOf(q, [survivorId]),
    readExpensesOf(q, [survivorId]),
    readAllocationsFrom(q, [...allLegTxIds]),
    lumpPurchaseIds.length > 0
      ? q
          .select({ id: purchase.id })
          .from(purchase)
          .where(
            and(
              inArray(purchase.id, [...lumpPurchaseIds]),
              notDeleted(purchase),
            ),
          )
      : Promise.resolve([]),
  ]);

  if (stillLiveLumps.length > 0) {
    throw createAppError(
      "PURCHASE_SOURCE_CONVERGENCE_REFUSED",
      "Bank lump Purchase remained live after multi-charge settlement set fold.",
    );
  }
  for (const leg of plan.legs) {
    const legAlloc = finalSurvivorAllocs.find(
      (a) => a.transactionId === leg.transactionId,
    );
    const txRow = txById.get(leg.transactionId)!;
    const perTxAllocs = finalTxAllocs.filter(
      (a) => a.transactionId === leg.transactionId,
    );
    if (
      !legAlloc ||
      legAlloc.amountMinor !== leg.amountMinor ||
      allocationSetViolation({
        transactionAmountMinor: txRow.amount,
        kind: txRow.kind,
        next: perTxAllocs.map((a) => ({
          purchaseId: a.purchaseId,
          amountMinor: a.amountMinor,
        })),
      }) !== null
    ) {
      throw createAppError(
        "PURCHASE_SOURCE_CONVERGENCE_REFUSED",
        "Final allocation verification failed after multi-charge settlement set fold.",
      );
    }
  }
  const { expenseIds: finalRefundExpIds, allocationIds: finalRefundAllocIds } =
    await refundPairedGraphIds(tx, finalSurvivorExpenses, finalSurvivorAllocs);
  const finalGrossVendorMinor = sumMinor(
    finalSurvivorExpenses
      .filter(
        (e) =>
          !finalRefundExpIds.has(e.id) &&
          !e.future &&
          e.economicRole === "vendor" &&
          e.cost !== null,
      )
      .map((e) => e.cost!),
  );
  const finalGrossAllocMinor = sumMinor(
    finalSurvivorAllocs
      .filter((a) => !finalRefundAllocIds.has(a.id))
      .map((a) => a.amountMinor),
  );
  if (
    finalGrossVendorMinor !== orderTotalMinor ||
    finalGrossAllocMinor + plan.unbackedStoredValueMinor !== orderTotalMinor
  ) {
    throw createAppError(
      "PURCHASE_SOURCE_CONVERGENCE_REFUSED",
      "Money conservation verification failed after multi-charge settlement set fold.",
    );
  }
  return finalSurvivorAllocs;
}

const SETTLEMENT_FOLD_SLOT = "settlementSetFold";
const settlementFoldSubject = (purchaseId: string) =>
  `settlementSetFold:${purchaseId}`;

const settlementFoldReceiptSchema = z.object({
  foldId: z.string(),
  survivorPurchaseId: z.string(),
  effectiveVendorId: z.string(),
  createdNewSurvivor: z.boolean(),
  createdExpenseIds: z.array(z.string()),
  survivorBefore: z
    .object({
      vendorId: z.string().optional(),
      orderId: z.string().nullable(),
      statedTotal: z.string().nullable(),
      vendorAccountId: z.string().nullable(),
      date: z.string().nullable(),
      purchaserOverrideId: z.string().nullable(),
      sourceCurrency: z.string().nullable(),
      sourceStatedTotalMinor: z.string().nullable(),
      fxStatus: fxStatusSchema.nullable().optional(),
      fxRate: z.number().nullable().optional(),
      fxRateDate: z.string().nullable().optional(),
      pointsAccountId: z.string().nullable().optional(),
      pointsUsed: z.number().int().nullable().optional(),
      notes: z.string().nullable(),
      defaultTrade: z.string().nullable(),
      defaultProjectId: z.string().nullable(),
      spendingCategoryId: z.string().nullable(),
    })
    .nullable(),
  survivorExpensesBefore: z
    .array(
      z.object({
        id: z.string(),
        costMinor: z.string().nullable(),
        retiredByFxSnap: z.boolean().optional(),
        attributionIds: z.array(z.string()).optional(),
      }),
    )
    .optional(),
  retiredLumps: z.array(
    z.object({
      purchaseId: z.string(),
      lumpExpenseId: z.string(),
      allocationId: z.string(),
      transactionId: z.string(),
      amountMinor: z.string(),
      confirmsMerchant: z.boolean(),
    }),
  ),
  createdAllocations: z.array(
    z.object({
      allocationId: z.string(),
      transactionId: z.string(),
      amountMinor: z.string(),
    }),
  ),
  sourceBindingsBefore: z.array(
    z.object({
      observationId: z.string(),
      purchaseIdBefore: z.string().nullable(),
    }),
  ),
  promotedProofTiers: z.array(
    z.object({
      transactionId: z.string(),
      proofTierBefore: z.string(),
    }),
  ),
  transitiveRedirects: z
    .array(
      z.object({
        entityId: z.string(),
        priorMergedIntoId: z.string(),
      }),
    )
    .default([]),
  createdOrderAliasIds: z.array(z.string()).default([]),
  createdEmailLinkDecisions: z
    .array(
      z.object({
        subject: z.string(),
        slot: z.string(),
        emailId: z.string(),
      }),
    )
    .default([]),
  /**
   * True on receipts written with inline FX snapping so undo verifies and
   * restores FX fields (`fxStatus`, `fxRate`, `fxRateDate`) and FX-affected
   * survivor expenses. Absent on legacy pre-M1b receipts, which keep the
   * exact legacy dependency digest without FX keys.
   */
  digestIncludesFx: z.boolean().optional(),
  expenseDigestVersion: z.literal(1).optional(),
  afterDigest: z.string(),
});

const settlementFoldUndoReceiptSchema = z.object({
  foldId: z.string(),
  undone: z.literal(true),
  restoredLumpPurchaseIds: z.array(z.string()),
  restoredLumpExpenseIds: z.array(z.string()),
  removedAllocationIds: z.array(z.string()),
});

export type UndoOrderSettlementSetFoldResult = {
  foldId: string;
  survivorPurchaseId: string;
  restoredLumpPurchaseIds: string[];
  restoredLumpExpenseIds: string[];
  removedAllocationIds: string[];
  replayed: boolean;
};

async function computeSettlementFoldDependencyDigest(
  tx: Database,
  ids: {
    survivorPurchaseId: PurchaseId;
    lumpPurchaseIds: readonly PurchaseId[];
    lumpExpenseIds: readonly ExpenseId[];
    legTransactionIds: readonly EntityId<"financialTransaction">[];
    observationIds: readonly string[];
    transitiveRedirectEntityIds: readonly string[];
    includeFx?: boolean;
    fxAffectedExpenseIds?: readonly ExpenseId[];
    expenseDigestVersion?: 1;
    createdExpenseIds?: readonly ExpenseId[];
  },
): Promise<string> {
  const q = repositoryQueries(tx);
  const allEntityIds = [
    ...new Set([
      ids.survivorPurchaseId,
      ...ids.lumpPurchaseIds,
      ...ids.lumpExpenseIds,
      ...ids.transitiveRedirectEntityIds,
    ]),
  ];
  const emailLinkSlotPrefix = `link:${ids.survivorPurchaseId}:%`;
  const [
    survivorRows,
    survivorExpenses,
    survivorAllocs,
    lumpPurchases,
    lumpExpenses,
    identities,
    txRows,
    txAllocs,
    obsRows,
    survivorShipments,
    survivorAttachments,
    survivorOrderAliases,
    survivorEmailLinks,
    survivorEmailLinkDecisions,
    survivorImportOrders,
  ] = await Promise.all([
    q
      .select()
      .from(purchase)
      .where(eq(purchase.id, ids.survivorPurchaseId))
      .limit(1),
    readExpensesOf(q, [ids.survivorPurchaseId]).orderBy(asc(expense.id)),
    readAllocationsOf(q, [ids.survivorPurchaseId]).orderBy(
      asc(financialTransactionAllocation.id),
    ),
    ids.lumpPurchaseIds.length > 0
      ? q
          .select({
            id: purchase.id,
            deletedAt: purchase.deletedAt,
            vendorId: purchase.vendorId,
            orderId: purchase.orderId,
          })
          .from(purchase)
          .where(inArray(purchase.id, [...ids.lumpPurchaseIds]))
          .orderBy(asc(purchase.id))
      : Promise.resolve([]),
    ids.lumpExpenseIds.length > 0
      ? q
          .select({
            id: expense.id,
            purchaseId: expense.purchaseId,
            deletedAt: expense.deletedAt,
            cost: expense.cost,
          })
          .from(expense)
          .where(inArray(expense.id, [...ids.lumpExpenseIds]))
          .orderBy(asc(expense.id))
      : Promise.resolve([]),
    q
      .select({
        id: entityIdentity.id,
        deletedAt: entityIdentity.deletedAt,
        mergedIntoId: entityIdentity.mergedIntoId,
      })
      .from(entityIdentity)
      .where(
        or(
          inArray(entityIdentity.id, allEntityIds),
          eq(entityIdentity.mergedIntoId, ids.survivorPurchaseId),
        ),
      )
      .orderBy(asc(entityIdentity.id)),
    ids.legTransactionIds.length > 0
      ? q
          .select({
            id: financialTransaction.id,
            status: financialTransaction.status,
            kind: financialTransaction.kind,
            amount: financialTransaction.amount,
            proofTier: financialTransaction.proofTier,
            deletedAt: financialTransaction.deletedAt,
          })
          .from(financialTransaction)
          .where(inArray(financialTransaction.id, [...ids.legTransactionIds]))
          .orderBy(asc(financialTransaction.id))
      : Promise.resolve([]),
    ids.legTransactionIds.length > 0
      ? q
          .select({
            id: financialTransactionAllocation.id,
            transactionId: financialTransactionAllocation.transactionId,
            purchaseId: financialTransactionAllocation.purchaseId,
            amountMinor: financialTransactionAllocation.amountMinor,
            confirmsMerchant: financialTransactionAllocation.confirmsMerchant,
          })
          .from(financialTransactionAllocation)
          .where(
            and(
              inArray(financialTransactionAllocation.transactionId, [
                ...ids.legTransactionIds,
              ]),
              notDeleted(financialTransactionAllocation),
            ),
          )
          .orderBy(asc(financialTransactionAllocation.id))
      : Promise.resolve([]),
    q
      .select({
        id: sourceOrderObservation.id,
        purchaseId: sourceOrderObservation.purchaseId,
      })
      .from(sourceOrderObservation)
      .where(
        ids.observationIds.length > 0
          ? or(
              inArray(sourceOrderObservation.id, [...ids.observationIds]),
              eq(sourceOrderObservation.purchaseId, ids.survivorPurchaseId),
            )
          : eq(sourceOrderObservation.purchaseId, ids.survivorPurchaseId),
      )
      .orderBy(asc(sourceOrderObservation.id)),
    q
      .select({
        id: shipment.id,
        trackingNumber: shipment.trackingNumber,
      })
      .from(shipment)
      .where(
        and(
          eq(shipment.purchaseId, ids.survivorPurchaseId),
          notDeleted(shipment),
        ),
      )
      .orderBy(asc(shipment.id)),
    q
      .select({
        id: entityAttachment.id,
        entityKind: entityAttachment.entityKind,
        imageId: entityAttachment.imageId,
        role: entityAttachment.role,
      })
      .from(entityAttachment)
      .where(
        and(
          eq(entityAttachment.entityId, ids.survivorPurchaseId),
          notDeleted(entityAttachment),
        ),
      )
      .orderBy(asc(entityAttachment.id)),
    q
      .select({
        id: entityExternalId.id,
        source: entityExternalId.source,
        kind: entityExternalId.kind,
        externalId: entityExternalId.externalId,
        isPrimary: entityExternalId.isPrimary,
      })
      .from(entityExternalId)
      .where(
        and(
          eq(entityExternalId.entityKind, "purchase"),
          eq(entityExternalId.entityId, ids.survivorPurchaseId),
          notDeleted(entityExternalId),
        ),
      )
      .orderBy(asc(entityExternalId.id)),
    q
      .select({
        id: emailPurchaseLink.id,
        emailId: emailPurchaseLink.emailId,
        kind: emailPurchaseLink.kind,
        eventId: emailPurchaseLink.eventId,
        decisionId: emailPurchaseLink.decisionId,
        source: emailPurchaseLink.source,
      })
      .from(emailPurchaseLink)
      .where(eq(emailPurchaseLink.purchaseId, ids.survivorPurchaseId))
      .orderBy(asc(emailPurchaseLink.id)),
    q
      .select({
        subject: decisionCurrentState.subject,
        slot: decisionCurrentState.slot,
        decisionId: decisionCurrentState.decisionId,
      })
      .from(decisionCurrentState)
      .where(
        and(
          eq(decisionCurrentState.channel, "assignment"),
          eq(decisionCurrentState.kind, "set"),
          sql`${decisionCurrentState.slot} LIKE ${emailLinkSlotPrefix}`,
        ),
      )
      .orderBy(
        asc(decisionCurrentState.subject),
        asc(decisionCurrentState.slot),
      ),
    q
      .select({
        id: importSourceOrder.id,
        purchaseId: importSourceOrder.purchaseId,
      })
      .from(importSourceOrder)
      .where(eq(importSourceOrder.purchaseId, ids.survivorPurchaseId))
      .orderBy(asc(importSourceOrder.id)),
  ]);

  const fxAffectedExpenseIds =
    ids.includeFx && ids.fxAffectedExpenseIds?.length
      ? [...ids.fxAffectedExpenseIds]
      : [];
  const fxAffectedExpenseAttributions =
    fxAffectedExpenseIds.length > 0
      ? await q
          .select({
            id: expenseAttribution.id,
            expenseId: expenseAttribution.expenseId,
            role: expenseAttribution.role,
            ledgerPartyId: expenseAttribution.ledgerPartyId,
            weight: expenseAttribution.weight,
          })
          .from(expenseAttribution)
          .where(
            and(
              inArray(expenseAttribution.expenseId, fxAffectedExpenseIds),
              notDeleted(expenseAttribution),
            ),
          )
          .orderBy(asc(expenseAttribution.id))
      : [];

  const createdExpenseIds = [...(ids.createdExpenseIds ?? [])];
  const createdExpenseDependencies =
    ids.expenseDigestVersion && createdExpenseIds.length
      ? await Promise.all([
          q
            .select()
            .from(expenseAttribution)
            .where(
              and(
                inArray(expenseAttribution.expenseId, createdExpenseIds),
                notDeleted(expenseAttribution),
              ),
            )
            .orderBy(asc(expenseAttribution.id)),
          q
            .select()
            .from(entityAttachment)
            .where(
              and(
                eq(entityAttachment.entityKind, "expense"),
                inArray(entityAttachment.entityId, createdExpenseIds),
                notDeleted(entityAttachment),
              ),
            )
            .orderBy(asc(entityAttachment.id)),
          q
            .select()
            .from(shipmentItem)
            .innerJoin(
              shipment,
              and(
                eq(shipment.id, shipmentItem.shipmentId),
                notDeleted(shipment),
              ),
            )
            .where(inArray(shipmentItem.expenseId, createdExpenseIds))
            .orderBy(asc(shipmentItem.id)),
          q
            .select({
              id: ledgerSourceClaim.id,
              expenseId: ledgerSourceClaim.expenseId,
              source: ledgerSourceClaim.source,
              sourceKey: ledgerSourceClaim.sourceKey,
              sourceKeyVersion: ledgerSourceClaim.sourceKeyVersion,
              evidence: ledgerSourceClaim.normalizedEvidence,
              targetAmountMinor: sql<string>`${ledgerSourceClaim.targetAmountMinor}::text`,
              reconciliationDecision: ledgerSourceClaim.reconciliationDecision,
              reconciliationNote: ledgerSourceClaim.reconciliationNote,
              updatedAt: ledgerSourceClaim.updatedAt,
            })
            .from(ledgerSourceClaim)
            .where(
              and(
                inArray(ledgerSourceClaim.expenseId, createdExpenseIds),
                notDeleted(ledgerSourceClaim),
              ),
            )
            .orderBy(asc(ledgerSourceClaim.id)),
          q
            .select({ id: decisionCurrentState.decisionId })
            .from(decisionCurrentState)
            .where(
              and(
                inArray(
                  decisionCurrentState.subject,
                  createdExpenseIds.map((id) => `expense:${id}`),
                ),
                eq(decisionCurrentState.channel, "assignment"),
                ne(decisionCurrentState.kind, "release"),
              ),
            )
            .orderBy(asc(decisionCurrentState.decisionId)),
        ])
      : null;

  const surv = survivorRows[0];
  return digestValue({
    survivor: surv
      ? {
          id: surv.id,
          deleted: surv.deletedAt !== null,
          vendorId: surv.vendorId,
          orderId: surv.orderId,
          date: surv.date,
          statedTotal: surv.statedTotal?.toString() ?? null,
          vendorAccountId: surv.vendorAccountId,
          purchaserOverrideId: surv.purchaserOverrideId,
          sourceCurrency: surv.sourceCurrency,
          sourceStatedTotalMinor:
            surv.sourceStatedTotalMinor?.toString() ?? null,
          ...(ids.includeFx
            ? {
                fxStatus: surv.fxStatus,
                fxRate: surv.fxRate,
                fxRateDate: surv.fxRateDate,
              }
            : {}),
          notes: surv.notes,
          defaultTrade: surv.defaultTrade,
          defaultProjectId: surv.defaultProjectId,
          spendingCategoryId: surv.spendingCategoryId,
          lifecycleDisposition: surv.lifecycleDisposition,
          ...(surv.pointsUsed === null
            ? {}
            : {
                pointsAccountId: surv.pointsAccountId,
                pointsUsed: surv.pointsUsed,
              }),
        }
      : null,
    survivorExpenses: survivorExpenses.map((e) => ({
      id: e.id,
      name: e.name,
      cost: e.cost?.toString() ?? null,
      date: e.date,
      lineBasis: e.lineBasis,
      lineKind: e.lineKind,
      productId: e.productId,
      projectId: e.projectId,
      spendingCategoryId: e.spendingCategoryId,
      trade: e.trade,
      notes: e.notes,
    })),
    ...(ids.expenseDigestVersion
      ? {
          survivorExpenseState: survivorExpenses.map(({ cost, ...saved }) => ({
            ...saved,
            cost: cost?.toString() ?? null,
          })),
          createdExpenseDependencies,
        }
      : {}),
    ...(fxAffectedExpenseIds.length > 0
      ? {
          fxAffectedExpenseAttributions: fxAffectedExpenseAttributions.map(
            (attr) => ({
              id: attr.id,
              expenseId: attr.expenseId,
              role: attr.role,
              ledgerPartyId: attr.ledgerPartyId,
              weight: attr.weight,
            }),
          ),
        }
      : {}),
    survivorAllocs: survivorAllocs.map((a) => ({
      id: a.id,
      transactionId: a.transactionId,
      amountMinor: a.amountMinor.toString(),
      confirmsMerchant: a.confirmsMerchant,
    })),
    lumpPurchases: lumpPurchases.map((p) => ({
      id: p.id,
      deleted: p.deletedAt !== null,
      vendorId: p.vendorId,
      orderId: p.orderId,
    })),
    lumpExpenses: lumpExpenses.map((e) => ({
      id: e.id,
      purchaseId: e.purchaseId,
      deleted: e.deletedAt !== null,
      cost: e.cost?.toString() ?? null,
    })),
    identities: identities.map((row) => ({
      id: row.id,
      deleted: row.deletedAt !== null,
      mergedIntoId: row.mergedIntoId,
    })),
    transactions: txRows.map((row) => ({
      id: row.id,
      status: row.status,
      kind: row.kind,
      amount: row.amount.toString(),
      proofTier: row.proofTier,
      deleted: row.deletedAt !== null,
    })),
    txAllocs: txAllocs.map((a) => ({
      id: a.id,
      transactionId: a.transactionId,
      purchaseId: a.purchaseId,
      amountMinor: a.amountMinor.toString(),
      confirmsMerchant: a.confirmsMerchant,
    })),
    observations: obsRows.map((o) => ({
      id: o.id,
      purchaseId: o.purchaseId,
    })),
    survivorShipments: survivorShipments.map((s) => ({
      id: s.id,
      trackingNumber: s.trackingNumber,
    })),
    survivorAttachments: survivorAttachments.map((a) => ({
      id: a.id,
      entityKind: a.entityKind,
      imageId: a.imageId,
      role: a.role,
    })),
    survivorOrderAliases: survivorOrderAliases.map((a) => ({
      id: a.id,
      source: a.source,
      kind: a.kind,
      externalId: a.externalId,
      isPrimary: a.isPrimary,
    })),
    survivorEmailLinks: survivorEmailLinks.map((l) => ({
      id: l.id,
      emailId: l.emailId,
      kind: l.kind,
      eventId: l.eventId,
      decisionId: l.decisionId,
      source: l.source,
    })),
    survivorEmailLinkDecisions: survivorEmailLinkDecisions.map((d) => ({
      subject: d.subject,
      slot: d.slot,
      decisionId: d.decisionId,
    })),
    survivorImportOrders: survivorImportOrders.map((o) => ({
      id: o.id,
      purchaseId: o.purchaseId,
    })),
  });
}

/** Bring folded Purchases and their retired Expenses back to life, and point
 * older merge redirects at them again. */
export async function restoreFoldedPurchases(
  tx: Database,
  input: {
    purchaseIds: readonly PurchaseId[];
    redirects: readonly { entityId: string; priorMergedIntoId: string }[];
    expenseIds: readonly ExpenseId[];
    now: Date;
  },
): Promise<void> {
  const { redirects, now } = input;
  const purchaseIds = [...input.purchaseIds];
  const expenseIds = [...input.expenseIds];
  const q = repositoryQueries(tx);
  if (purchaseIds.length > 0) {
    await restorePurchasesWithOrderIdentity(tx, purchaseIds, now);
    await restoreEntityIdentities(tx, purchaseIds, { clearMergedIntoId: true });
    for (const redirect of redirects)
      await repointEntityMergeRedirects(
        tx,
        [redirect.entityId],
        redirect.priorMergedIntoId,
      );
  }
  if (expenseIds.length > 0) {
    await q
      .update(expense)
      .set({ deletedAt: null, updatedAt: now })
      .where(inArray(expense.id, expenseIds));
    await restoreEntityIdentities(tx, expenseIds);
  }
  for (const [entityKind, ids] of [
    ["purchase", purchaseIds],
    ["expense", expenseIds],
  ] as const)
    if (ids.length > 0)
      await q
        .update(searchDocument)
        .set({ deletedAt: null })
        .where(
          and(
            eq(searchDocument.entityKind, entityKind),
            inArray(searchDocument.entityId, ids),
          ),
        );
}

/**
 * Dependency-tested inverse for a converged multi-charge settlement set fold.
 * Restores retired bank-lump Purchases & Expenses, entity merge redirects,
 * transferred allocations, source bindings, promoted proof tiers, and survivor
 * state atomically under the money lock. Refuses when any dependent state
 * changed after the fold.
 */
export async function undoOrderSettlementSetFold(
  db: Database,
  input: { purchaseId: string; foldId: string },
  actor: ActorContext = systemActor(),
): Promise<UndoOrderSettlementSetFoldResult> {
  const survivorPurchaseId = parseEntityId("purchase", input.purchaseId);
  return withMoneyLock(db, async (tx) => {
    const q = repositoryQueries(tx);
    const [latest] = await q
      .select()
      .from(decision)
      .where(
        and(
          eq(decision.subject, settlementFoldSubject(survivorPurchaseId)),
          eq(decision.channel, "assignment"),
          eq(decision.slot, SETTLEMENT_FOLD_SLOT),
        ),
      )
      .orderBy(desc(decision.at), desc(decision.id))
      .limit(1);

    if (latest?.kind === "none") {
      const undone = settlementFoldUndoReceiptSchema.parse(latest.value);
      if (undone.foldId === input.foldId) {
        return {
          foldId: undone.foldId,
          survivorPurchaseId,
          restoredLumpPurchaseIds: undone.restoredLumpPurchaseIds,
          restoredLumpExpenseIds: undone.restoredLumpExpenseIds,
          removedAllocationIds: undone.removedAllocationIds,
          replayed: true,
        };
      }
    }
    if (latest?.kind !== "set") {
      return constraintViolation(
        "This purchase has no live multi-charge settlement fold to undo.",
      );
    }
    const receipt = settlementFoldReceiptSchema.parse(latest.value);
    if (receipt.foldId !== input.foldId) {
      return constraintViolation(
        "That settlement fold is no longer the latest live fold on this purchase.",
      );
    }

    const lumpPurchaseIds = receipt.retiredLumps.map((l) =>
      parseEntityId("purchase", l.purchaseId),
    );
    const lumpExpenseIds = receipt.retiredLumps.map((l) =>
      parseEntityId("expense", l.lumpExpenseId),
    );
    const legTransactionIds = [
      ...new Set([
        ...receipt.retiredLumps.map((l) =>
          parseEntityId("financialTransaction", l.transactionId),
        ),
        ...receipt.createdAllocations.map((a) =>
          parseEntityId("financialTransaction", a.transactionId),
        ),
      ]),
    ];
    const observationIds = receipt.sourceBindingsBefore.map(
      (b) => b.observationId,
    );

    const createdExpenseIds = receipt.createdExpenseIds.map((id) =>
      parseEntityId("expense", id),
    );
    if (receipt.createdNewSurvivor && createdExpenseIds.length) {
      if (!receipt.expenseDigestVersion) {
        return constraintViolation(
          "This older settlement fold did not record a complete snapshot of its new Expenses. Review the Expenses and their source links before reversing the fold.",
        );
      }
      await q
        .select({ id: expense.id })
        .from(expense)
        .where(inArray(expense.id, createdExpenseIds))
        .orderBy(asc(expense.id))
        .for("update");
    }
    const includeFx = receipt.digestIncludesFx === true;
    const fxAffectedExpenseIds = includeFx
      ? (receipt.survivorExpensesBefore?.map((e) =>
          parseEntityId("expense", e.id),
        ) ?? [])
      : [];
    const currentDigest = await computeSettlementFoldDependencyDigest(tx, {
      survivorPurchaseId,
      lumpPurchaseIds,
      lumpExpenseIds,
      legTransactionIds,
      observationIds,
      transitiveRedirectEntityIds: receipt.transitiveRedirects.map(
        (r) => r.entityId,
      ),
      includeFx,
      fxAffectedExpenseIds,
      expenseDigestVersion: receipt.expenseDigestVersion,
      createdExpenseIds,
    });
    if (currentDigest !== receipt.afterDigest) {
      return constraintViolation(
        "The converged purchase, folded bank lumps, allocations, or sources changed after the fold. Review those changes instead of undoing.",
      );
    }

    const now = new Date();
    const effectiveVendorId = parseEntityId(
      "vendor",
      receipt.effectiveVendorId,
    );
    const actorKind =
      actor.channel === "system"
        ? ("system" as const)
        : actor.agentId
          ? ("agent" as const)
          : ("member" as const);

    // 1–2. Restore the retired bank-lump Purchases with their merge redirects,
    // and their Expenses.
    await restoreFoldedPurchases(tx, {
      purchaseIds: lumpPurchaseIds,
      redirects: receipt.transitiveRedirects,
      expenseIds: lumpExpenseIds,
      now,
    });

    // 3. Restore transferred lump allocations & remove newly attached unallocated allocations.
    // Suppress post-commit FX snap so restoring `survivorBefore` / `survivorExpensesBefore`
    // is authoritative and never races with a post-commit FX mutation.
    const removedAllocationIds = receipt.createdAllocations.map(
      (a) => a.allocationId,
    );
    await collectForeignPurchaseFxSnaps(() =>
      restoreSettlementAllocations(
        tx,
        {
          updates: receipt.retiredLumps.map((lump) => ({
            allocationId: lump.allocationId,
            purchaseId: parseEntityId("purchase", lump.purchaseId),
            confirmsMerchant: lump.confirmsMerchant,
          })),
          removeAllocationIds: removedAllocationIds,
        },
        actor,
      ),
    );

    // 4. Restore promoted proof tiers.
    for (const entry of receipt.promotedProofTiers) {
      const txId = parseEntityId("financialTransaction", entry.transactionId);
      const tier = financialTransactionProofTier.parse(entry.proofTierBefore);
      await q
        .update(financialTransaction)
        .set({ proofTier: tier, updatedAt: now })
        .where(eq(financialTransaction.id, txId));
    }

    // 5. Restore source bindings (`sourceOrderObservation.purchaseId`) and resync factKeys.
    for (const binding of receipt.sourceBindingsBefore) {
      const restoredPurchaseId = binding.purchaseIdBefore
        ? parseEntityId("purchase", binding.purchaseIdBefore)
        : null;
      const [obsRow] = await q
        .update(sourceOrderObservation)
        .set({ purchaseId: restoredPurchaseId })
        .where(eq(sourceOrderObservation.id, binding.observationId))
        .returning();
      if (obsRow) {
        await syncObservationFactKeys(tx, obsRow, {
          effectiveVendorId,
          purchaseId: restoredPurchaseId,
        });
      }
    }

    // 6. Clean up fold-created aliases & email links, and retire a newly created
    // survivor or restore an existing survivor's header fields.
    const touchedEmailIds = new Set<string>(
      receipt.createdEmailLinkDecisions.map((d) => d.emailId),
    );
    if (receipt.createdOrderAliasIds.length > 0) {
      await q
        .update(entityExternalId)
        .set({ deletedAt: now, updatedAt: now })
        .where(inArray(entityExternalId.id, receipt.createdOrderAliasIds));
    }
    if (receipt.createdEmailLinkDecisions.length > 0) {
      await q.insert(decision).values(
        receipt.createdEmailLinkDecisions.map((d) => ({
          channel: "assignment" as const,
          subject: d.subject,
          slot: d.slot,
          field: d.slot,
          kind: "release" as const,
          value: null,
          other: null,
          actorKind,
          actorId: actor.agentId ?? actor.userId,
        })),
      );
    }

    if (receipt.createdNewSurvivor) {
      const existingSurvivorEmailLinks = await q
        .select({ emailId: emailPurchaseLink.emailId })
        .from(emailPurchaseLink)
        .where(eq(emailPurchaseLink.purchaseId, survivorPurchaseId));
      for (const link of existingSurvivorEmailLinks) {
        touchedEmailIds.add(link.emailId);
      }
      await q
        .update(entityExternalId)
        .set({ deletedAt: now, updatedAt: now })
        .where(
          and(
            eq(entityExternalId.entityKind, "purchase"),
            eq(entityExternalId.entityId, survivorPurchaseId),
            notDeleted(entityExternalId),
          ),
        );
      if (createdExpenseIds.length > 0) {
        await q
          .update(expense)
          .set({ deletedAt: now, updatedAt: now })
          .where(inArray(expense.id, createdExpenseIds));
        await softDeleteEntityRows(tx, "expense", createdExpenseIds, now);
      }
      await softDeletePurchasesWithOrderIdentity(tx, [survivorPurchaseId], now);
      await softDeleteEntityRows(tx, "purchase", [survivorPurchaseId], now);
    } else if (receipt.survivorBefore) {
      const b = receipt.survivorBefore;
      await updatePurchaseRowWithOrderIdentity(tx, survivorPurchaseId, {
        ...(b.vendorId
          ? { vendorId: parseEntityId("vendor", b.vendorId) }
          : {}),
        orderId: b.orderId,
        statedTotal: b.statedTotal !== null ? BigInt(b.statedTotal) : null,
        vendorAccountId: b.vendorAccountId
          ? parseEntityId("vendorAccount", b.vendorAccountId)
          : null,
        date: b.date,
        purchaserOverrideId: b.purchaserOverrideId
          ? parseEntityId("ledgerParty", b.purchaserOverrideId)
          : null,
        sourceCurrency: b.sourceCurrency,
        sourceStatedTotalMinor:
          b.sourceStatedTotalMinor !== null
            ? Number(b.sourceStatedTotalMinor)
            : null,
        ...(includeFx && b.fxStatus !== undefined
          ? { fxStatus: b.fxStatus }
          : {}),
        ...(includeFx && b.fxRate !== undefined ? { fxRate: b.fxRate } : {}),
        ...(includeFx && b.fxRateDate !== undefined
          ? { fxRateDate: b.fxRateDate }
          : {}),
        pointsAccountId: restoredPointsAccountId(b.pointsAccountId),
        pointsUsed: b.pointsUsed,
        notes: b.notes,
        defaultTrade: b.defaultTrade ? tradeSchema.parse(b.defaultTrade) : null,
        defaultProjectId: b.defaultProjectId
          ? parseEntityId("project", b.defaultProjectId)
          : null,
        spendingCategoryId: b.spendingCategoryId
          ? parseEntityId("spendingCategory", b.spendingCategoryId)
          : null,
        updatedAt: now,
      });
      if (includeFx && receipt.survivorExpensesBefore?.length) {
        await restorePreFoldSurvivorExpenses(
          tx,
          receipt.survivorExpensesBefore,
          now,
        );
      }
    }

    for (const emailId of touchedEmailIds) {
      await reconcileEmail(tx, parseEntityId("email", emailId));
    }
    if (receipt.createdNewSurvivor) {
      await q
        .delete(emailPurchaseLink)
        .where(eq(emailPurchaseLink.purchaseId, survivorPurchaseId));
    }

    // 7. Refresh read snapshots and persist undo decision + audit entry.
    await withTransaction(tx, (inner) =>
      refreshPurchaseReadSnapshots(inner, [
        survivorPurchaseId,
        ...lumpPurchaseIds,
      ]),
    );
    await q.insert(decision).values({
      channel: "assignment",
      kind: "none",
      subject: settlementFoldSubject(survivorPurchaseId),
      slot: SETTLEMENT_FOLD_SLOT,
      field: SETTLEMENT_FOLD_SLOT,
      value: {
        foldId: receipt.foldId,
        undone: true,
        restoredLumpPurchaseIds: lumpPurchaseIds,
        restoredLumpExpenseIds: lumpExpenseIds,
        removedAllocationIds,
      },
      other: null,
      actorKind,
      actorId: actor.agentId ?? actor.userId,
    });
    await logAuditEntry(tx, actor, {
      entityKind: "purchase",
      entityId: survivorPurchaseId,
      action: "update",
      changes: {
        settlementSetFoldUndone: {
          from: receipt.foldId,
          to: {
            restoredLumpPurchaseIds: lumpPurchaseIds,
            restoredLumpExpenseIds: lumpExpenseIds,
            removedAllocationIds,
          },
        },
      },
    });

    return {
      foldId: receipt.foldId,
      survivorPurchaseId,
      restoredLumpPurchaseIds: lumpPurchaseIds,
      restoredLumpExpenseIds: lumpExpenseIds,
      removedAllocationIds,
      replayed: false,
    };
  });
}

/**
 * Executes ONE atomic multi-charge settlement set fold under the money lock:
 * validates the entire set before retiring any lump, reuses `foldChargeInto`,
 * attaches any unallocated legs, preserves provenance, verifies final
 * allocations and money conservation, refreshes snapshots, records a
 * dependency-checked undo receipt, and audits the complete operation.
 */
async function applyBankOrderSetFold(
  tx: Database,
  input: BankOrderSetFoldInput,
): Promise<ReconcilePurchaseOrderResult> {
  await withTransaction(tx, (inner) => acquireMoneyLock(inner));

  const {
    observation,
    effectiveVendorId,
    eventKey,
    orderTotalMinor,
    plan,
    actor,
  } = input;
  const enrichment: PurchaseEnrichmentIncoming = {
    authority: "order",
    orderId: input.canonOrderId,
    statedTotal: orderTotalMinor,
    vendorAccountId: input.vendorAccountId,
    date: input.orderDate,
    purchaserOverrideId: input.purchaserOverrideId,
    sourceCurrency: input.booking.sourceCurrency,
    sourceStatedTotalMinor: input.booking.sourceStatedTotalMinor,
  };
  const q = repositoryQueries(tx);
  const provenance = buildOrderProvenance(eventKey, observation.id);
  const foldId = randomUUID();
  const observationPurchaseIdBefore = observation.purchaseId;

  // 1. Validate the ENTIRE set under the money lock BEFORE mutating or retiring anything.
  const pre = await validateSettlementSetPreconditions(tx, input);
  if (!pre.ok) return pre.refusal;
  const {
    lumpPurchaseIds,
    allLegTxIds,
    txById,
    liveLumpPurchases,
    validatedLumpExpenses,
    liveLumpAllocs,
  } = pre;

  const lumpAllocByPurchaseId = new Map(
    liveLumpAllocs.map((a) => [a.purchaseId, a]),
  );
  const retiredLumpSnapshots = plan.bankLumpsToFold.map((lump) => {
    const alloc = lumpAllocByPurchaseId.get(
      parseEntityId("purchase", lump.purchaseId),
    )!;
    return {
      purchaseId: lump.purchaseId,
      lumpExpenseId: lump.lumpExpenseId,
      allocationId: alloc.id,
      transactionId: lump.transactionId,
      amountMinor: lump.amountMinor.toString(),
      confirmsMerchant: alloc.confirmsMerchant,
    };
  });
  const proofTierBeforeByTx = new Map(
    allLegTxIds.map((id) => [id, txById.get(id)!.proofTier]),
  );

  // Snapshot transitive merge redirects pointing at any retired donor lump BEFORE
  // `redirectAndTombstoneEntityIdentities` path-compresses them onto the survivor, and snapshot any
  // pre-existing aliases / email link decisions on an existing survivor.
  const lumpPurchaseIdSet = new Set<string>(lumpPurchaseIds);
  const [transitiveRedirectsBefore, aliasesBefore, emailLinkDecisionsBefore] =
    await Promise.all([
      lumpPurchaseIds.length > 0
        ? q
            .select({
              id: entityIdentity.id,
              mergedIntoId: entityIdentity.mergedIntoId,
            })
            .from(entityIdentity)
            .where(inArray(entityIdentity.mergedIntoId, lumpPurchaseIds))
            .orderBy(asc(entityIdentity.id))
        : Promise.resolve([]),
      input.existingSurvivor
        ? q
            .select({ id: entityExternalId.id })
            .from(entityExternalId)
            .where(
              and(
                eq(entityExternalId.entityKind, "purchase"),
                eq(entityExternalId.entityId, input.existingSurvivor.row.id),
                notDeleted(entityExternalId),
              ),
            )
        : Promise.resolve([]),
      input.existingSurvivor
        ? q
            .select({
              subject: decisionCurrentState.subject,
              slot: decisionCurrentState.slot,
            })
            .from(decisionCurrentState)
            .where(
              and(
                eq(decisionCurrentState.channel, "assignment"),
                eq(decisionCurrentState.kind, "set"),
                sql`${decisionCurrentState.slot} LIKE ${`link:${input.existingSurvivor.row.id}:%`}`,
              ),
            )
        : Promise.resolve([]),
    ]);
  const transitiveRedirects = transitiveRedirectsBefore
    .filter(
      (row): row is { id: string; mergedIntoId: string } =>
        row.mergedIntoId !== null && !lumpPurchaseIdSet.has(row.id),
    )
    .map((row) => ({
      entityId: row.id,
      priorMergedIntoId: row.mergedIntoId,
    }));
  const aliasIdsBefore = new Set(aliasesBefore.map((row) => row.id));
  const emailLinkKeysBefore = new Set(
    emailLinkDecisionsBefore.map((row) => `${row.subject}|${row.slot}`),
  );

  const survivorBeforeSnapshot = input.existingSurvivor
    ? {
        vendorId: input.existingSurvivor.row.vendorId,
        orderId: input.existingSurvivor.row.orderId,
        statedTotal: input.existingSurvivor.row.statedTotal?.toString() ?? null,
        vendorAccountId: input.existingSurvivor.row.vendorAccountId,
        date: input.existingSurvivor.row.date,
        purchaserOverrideId: input.existingSurvivor.row.purchaserOverrideId,
        sourceCurrency: input.existingSurvivor.row.sourceCurrency,
        sourceStatedTotalMinor:
          input.existingSurvivor.row.sourceStatedTotalMinor?.toString() ?? null,
        fxStatus: input.existingSurvivor.row.fxStatus,
        fxRate: input.existingSurvivor.row.fxRate,
        fxRateDate: input.existingSurvivor.row.fxRateDate,
        pointsAccountId: input.existingSurvivor.row.pointsAccountId,
        pointsUsed: input.existingSurvivor.row.pointsUsed,
        notes: input.existingSurvivor.row.notes,
        defaultTrade: input.existingSurvivor.row.defaultTrade,
        defaultProjectId: input.existingSurvivor.row.defaultProjectId,
        spendingCategoryId: input.existingSurvivor.row.spendingCategoryId,
      }
    : null;

  const survivor = await resolveOrCreateSettlementSetSurvivor(
    tx,
    input,
    liveLumpPurchases,
    provenance,
  );
  if (!survivor.ok) return survivor.refusal;
  const {
    survivorRow,
    survivorExpenses,
    existingPositiveAllocatedMinor,
    createdExpenseIds,
    createdNewSurvivor,
  } = survivor;

  const survivorExpenseIdsBefore = createdNewSurvivor
    ? []
    : survivorExpenses.map((row) => row.id);
  const survivorExpenseAttributionsBefore = await readLiveExpenseAttributionIds(
    q,
    survivorExpenseIdsBefore,
  );

  // 2. Read fold sources BEFORE retiring or folding any lump.
  const sources =
    lumpPurchaseIds.length > 0
      ? await readFoldSources(tx, [survivorRow.id, ...lumpPurchaseIds])
      : [];
  const sourceBindingsBeforeMap = new Map<string, string | null>();
  sourceBindingsBeforeMap.set(observation.id, observationPurchaseIdBefore);
  for (const source of sources) {
    if (!sourceBindingsBeforeMap.has(source.id)) {
      sourceBindingsBeforeMap.set(source.id, source.purchaseId);
    }
  }
  const sourceBindingsBefore = [...sourceBindingsBeforeMap.entries()].map(
    ([observationId, purchaseIdBefore]) => ({
      observationId,
      purchaseIdBefore,
    }),
  );

  // 3. Retire ALL validated lump expenses in one batch (only after whole-set validation).
  const unallocatedTotalMinor = sumMinor(
    plan.legs
      .filter((l) => l.source === "unallocated")
      .map((l) => l.amountMinor),
  );
  const retired = await retireValidatedSettlementSetLumps(tx, {
    survivorExpenses,
    lumpExpenses: validatedLumpExpenses,
    unallocatedTotalMinor,
    existingPositiveAllocatedMinor,
    unbackedStoredValueMinor: plan.unbackedStoredValueMinor,
    actor,
    provenance,
  });
  if (!retired) {
    throw createAppError(
      "PURCHASE_SOURCE_CONVERGENCE_REFUSED",
      "Bank lump set failed whole-set retirement validation.",
    );
  }

  // 4. Fold every bank lump Purchase into survivorRow via `foldChargeInto` and
  // attach unallocated legs, collecting FX snap enrollments so we execute FX
  // snapping inside the transaction BEFORE sealing `afterDigest`.
  const createdAllocations: Array<{
    allocationId: string;
    transactionId: string;
    amountMinor: string;
  }> = [];
  const { purchaseIds: fxPurchaseIds } = await collectForeignPurchaseFxSnaps(
    async () => {
      if (lumpPurchaseIds.length > 0) {
        await withTransaction(tx, async (inner) => {
          for (const lumpId of lumpPurchaseIds) {
            await foldChargeInto(inner, lumpId, survivorRow.id, actor);
          }
          await validateProductPolicy(inner, { purchaseId: survivorRow.id });
        });
        // Ensure a bank lump never asserts confirmsMerchant=true when unmatched or blocked by policy.
        const confirmsMerchantDowngrades: {
          allocationId: string;
          confirmsMerchant: boolean;
        }[] = [];
        for (const leg of plan.legs) {
          if (leg.source === "bank_lump") {
            const lumpAlloc = lumpAllocByPurchaseId.get(
              parseEntityId("purchase", leg.bankLumpPurchaseId!),
            );
            const matchedTx = txById.get(leg.transactionId);
            if (lumpAlloc && lumpAlloc.confirmsMerchant) {
              const nextConfirmsMerchant = matchedTx
                ? await resolveAllocationConfirmsMerchant(tx, {
                    merchant: matchedTx.merchant,
                    rawDescription: matchedTx.rawDescription,
                    targetVendorId: survivorRow.vendorId,
                    requested: leg.confirmsMerchant,
                  })
                : false;
              if (!nextConfirmsMerchant) {
                confirmsMerchantDowngrades.push({
                  allocationId: lumpAlloc.id,
                  confirmsMerchant: false,
                });
              }
            }
          }
        }
        if (confirmsMerchantDowngrades.length > 0) {
          await restoreSettlementAllocations(
            tx,
            { updates: confirmsMerchantDowngrades },
            actor,
          );
        }
      }

      // 5. Attach all matched unallocated transactions onto survivorRow.
      const unallocatedLegs = plan.legs.filter(
        (leg) => leg.source === "unallocated",
      );
      if (unallocatedLegs.length > 0) {
        const committed = await commitSettlementAllocations(
          tx,
          unallocatedLegs.map((leg) => ({
            transactionId: txById.get(leg.transactionId)!.id,
            next: [
              {
                purchaseId: survivorRow.id,
                amountMinor: leg.amountMinor,
                confirmsMerchant: leg.confirmsMerchant,
              },
            ],
          })),
          actor,
          { merchantConfirmation: "policy" },
        );
        for (const leg of unallocatedLegs) {
          const matchedTx = txById.get(leg.transactionId)!;
          const inserted = committed.allocationsByTransaction.get(
            matchedTx.id,
          )?.[0];
          if (inserted) {
            createdAllocations.push({
              allocationId: inserted.id,
              transactionId: matchedTx.id,
              amountMinor: leg.amountMinor.toString(),
            });
          }
          await Promise.all([
            withKernelApply(provenance, () =>
              logAuditEntry(tx, actor, {
                entityKind: "purchase",
                entityId: survivorRow.id,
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
            ),
            dismissNeedsYouForRecord(tx, "financialTransaction", matchedTx.id),
          ]);
        }
      }
    },
  );

  // 6. Promote all order-proven transactions.
  await promoteOrderProvenTransactions(tx, {
    purchaseId: survivorRow.id,
    transactions: plan.legs.flatMap((leg) => {
      const row = txById.get(leg.transactionId);
      return row ? [row] : [];
    }),
    actor,
  });
  const postPromoteRows = await q
    .select({
      id: financialTransaction.id,
      proofTier: financialTransaction.proofTier,
    })
    .from(financialTransaction)
    .where(inArray(financialTransaction.id, allLegTxIds));
  const promotedProofTiers = postPromoteRows.flatMap((row) => {
    const beforeTier = proofTierBeforeByTx.get(row.id);
    return beforeTier && beforeTier !== row.proofTier
      ? [{ transactionId: row.id, proofTierBefore: beforeTier }]
      : [];
  });

  // 7. Enrich survivor & preserve provenance / source bindings.
  if (!createdNewSurvivor) {
    const [current] = await q
      .select()
      .from(purchase)
      .where(eq(purchase.id, survivorRow.id));
    await applyPurchaseEnrichment(tx, current!, enrichment, actor, {
      provenance,
    });
    await bindFoldSources(tx, {
      observation,
      survivorRow,
      effectiveVendorId,
      enrichment,
      sources,
      windowDays: input.windowDays,
      actor,
    });
    if (sources.length > 0) {
      await verifyFoldBindings(tx, [...sources, observation], survivorRow.id);
    }
  }

  // 8. Verify final allocations, retired lumps, and money conservation inside the savepoint.
  const finalSurvivorAllocs = await verifySettlementSetPostState(tx, {
    survivorId: survivorRow.id,
    lumpPurchaseIds,
    allLegTxIds,
    txById,
    plan,
    orderTotalMinor,
  });

  // 8b. Promote the surviving Purchase to its proven more-specific sibling
  // Vendor inside the fold savepoint BEFORE sealing `afterDigest`, so undo
  // verifies the post-promotion digest and restores the previous Vendor.
  await promoteSettledPurchaseIfProven(tx, {
    purchaseId: survivorRow.id,
    vendorRow: input.vendorRow,
    observation,
    candidate: input.candidate,
    canonOrderId: input.canonOrderId,
    purchaserId: input.purchaserId,
    eventKey,
    actor,
  });

  // 9. Snap any collected foreign-currency FX inside the transaction BEFORE
  // sealing `afterDigest`, dismiss NeedsYou on retired lumps, refresh snapshots,
  // record undo receipt, and audit.
  await snapForeignPurchasesFxInTransaction(
    tx,
    fxPurchaseIds,
    internalStep(actor),
  );
  const survivorExpensesBefore = createdNewSurvivor
    ? undefined
    : await captureFxAffectedSurvivorExpenses(
        q,
        survivorExpenses,
        survivorExpenseAttributionsBefore,
      );
  const fxAffectedExpenseIds =
    survivorExpensesBefore?.map((e) => parseEntityId("expense", e.id)) ?? [];
  await closeFoldedPurchases(tx, survivorRow.id, lumpPurchaseIds);

  const [aliasesAfter, emailLinkDecisionsAfter] = await Promise.all([
    q
      .select({ id: entityExternalId.id })
      .from(entityExternalId)
      .where(
        and(
          eq(entityExternalId.entityKind, "purchase"),
          eq(entityExternalId.entityId, survivorRow.id),
          notDeleted(entityExternalId),
        ),
      )
      .orderBy(asc(entityExternalId.id)),
    q
      .select({
        subject: decisionCurrentState.subject,
        slot: decisionCurrentState.slot,
      })
      .from(decisionCurrentState)
      .where(
        and(
          eq(decisionCurrentState.channel, "assignment"),
          eq(decisionCurrentState.kind, "set"),
          sql`${decisionCurrentState.slot} LIKE ${`link:${survivorRow.id}:%`}`,
        ),
      )
      .orderBy(
        asc(decisionCurrentState.subject),
        asc(decisionCurrentState.slot),
      ),
  ]);
  const createdOrderAliasIds = aliasesAfter
    .filter((row) => !aliasIdsBefore.has(row.id))
    .map((row) => row.id);
  const createdEmailLinkDecisions = emailLinkDecisionsAfter
    .filter(
      (row) =>
        row.subject.startsWith("email:") &&
        !emailLinkKeysBefore.has(`${row.subject}|${row.slot}`),
    )
    .map((row) => ({
      subject: row.subject,
      slot: row.slot,
      emailId: row.subject.slice("email:".length),
    }));

  const afterDigest = await computeSettlementFoldDependencyDigest(tx, {
    survivorPurchaseId: survivorRow.id,
    lumpPurchaseIds,
    lumpExpenseIds: validatedLumpExpenses.map((e) => e.id),
    legTransactionIds: allLegTxIds,
    observationIds: sourceBindingsBefore.map((b) => b.observationId),
    transitiveRedirectEntityIds: transitiveRedirects.map((r) => r.entityId),
    includeFx: true,
    fxAffectedExpenseIds,
    expenseDigestVersion: 1,
    createdExpenseIds: createdExpenseIds.map((id) =>
      parseEntityId("expense", id),
    ),
  });
  const actorKind =
    actor.channel === "system"
      ? ("system" as const)
      : actor.agentId
        ? ("agent" as const)
        : ("member" as const);
  await q.insert(decision).values({
    channel: "assignment",
    kind: "set",
    subject: settlementFoldSubject(survivorRow.id),
    slot: SETTLEMENT_FOLD_SLOT,
    field: SETTLEMENT_FOLD_SLOT,
    value: {
      foldId,
      survivorPurchaseId: survivorRow.id,
      effectiveVendorId,
      createdNewSurvivor,
      createdExpenseIds,
      survivorBefore: survivorBeforeSnapshot,
      ...(survivorExpensesBefore?.length ? { survivorExpensesBefore } : {}),
      retiredLumps: retiredLumpSnapshots,
      createdAllocations,
      sourceBindingsBefore,
      promotedProofTiers,
      transitiveRedirects,
      createdOrderAliasIds,
      createdEmailLinkDecisions,
      digestIncludesFx: true,
      expenseDigestVersion: 1,
      afterDigest,
    },
    other: null,
    actorKind,
    actorId: actor.agentId ?? actor.userId,
  });

  await withKernelApply(provenance, () =>
    logAuditEntry(tx, actor, {
      entityKind: "purchase",
      entityId: survivorRow.id,
      action: "update",
      changes: {
        settlementSetConverged: {
          from: null,
          to: {
            foldId,
            observationId: observation.id,
            foldedPurchaseIds: lumpPurchaseIds,
            attachedTransactionIds: plan.unallocatedTransactionIds,
            settledTransactionIds: plan.legs.map((l) => l.transactionId),
            newlySettledMinor: plan.newlySettledMinor.toString(),
            unbackedStoredValueMinor: plan.unbackedStoredValueMinor.toString(),
          },
        },
      },
    }),
  );

  if (plan.bankLumpsToFold.length > 0) {
    const firstLump = plan.bankLumpsToFold[0]!;
    return {
      kind: "merged_duplicate",
      purchaseId: survivorRow.id,
      purchaseShortcode: survivorRow.shortcode,
      mergedPurchaseId: firstLump.purchaseId,
      mergedPurchaseShortcode: firstLump.shortcode,
      mergedPurchaseIds: lumpPurchaseIds,
      matchedTransactionIds: plan.legs.map((l) => l.transactionId),
      transferredAllocations: plan.legs.length,
      settlementFoldId: foldId,
    };
  }
  if (createdNewSurvivor) {
    return {
      kind: "created_from_order",
      purchaseId: survivorRow.id,
      purchaseShortcode: survivorRow.shortcode,
      createdExpenseIds,
      matchedTransactionIds: plan.legs.map((l) => l.transactionId),
      paymentOutcomes: [],
      settlementFoldId: foldId,
    };
  }
  const firstLeg = plan.legs[0]!;
  const matchedAlloc = finalSurvivorAllocs.find(
    (a) => a.transactionId === firstLeg.transactionId,
  );
  return {
    kind: "allocated_existing",
    purchaseId: survivorRow.id,
    purchaseShortcode: survivorRow.shortcode,
    transactionId: firstLeg.transactionId,
    allocationId: matchedAlloc!.id,
    settlementFoldId: foldId,
  };
}

const foldBankOrderSet = (tx: Database, input: BankOrderSetFoldInput) =>
  foldInSavepoint(
    tx,
    input.observation.id,
    input.existingSurvivor?.row,
    (inner) => applyBankOrderSetFold(inner, input),
  );

async function prepareEnrichBankLumpBooking(
  tx: Database,
  input: {
    booking: ReturnType<typeof orderBookingInput>;
    candidate: ExtractedOrderCandidate;
    lumpCostMinor: bigint | null;
    settledMinor: bigint;
    grossAllocs: readonly (typeof financialTransactionAllocation.$inferSelect)[];
    orderDate: string | null;
  },
): Promise<
  | {
      ok: true;
      effectiveBooking: ReturnType<typeof orderBookingInput>;
      isForeignEnrichment: boolean;
      splitCardResidual: {
        storedValueMinor: bigint;
        cardResidualMinor: bigint;
      } | null;
    }
  | {
      ok: false;
      reason: string;
      expectedMinor: bigint | null;
      actualMinor: bigint | null;
    }
> {
  const {
    booking,
    candidate,
    lumpCostMinor,
    settledMinor,
    grossAllocs,
    orderDate,
  } = input;
  if (
    isForeignCurrency(booking.sourceCurrency) &&
    booking.totalMinor === null &&
    lumpCostMinor !== null &&
    lumpCostMinor > 0n &&
    (settledMinor === 0n || settledMinor === lumpCostMinor) &&
    booking.sourceStatedTotalMinor !== null &&
    booking.sourceStatedTotalMinor > 0 &&
    booking.lines.length > 0 &&
    booking.lines.every((line) => line.sourceCostMinor !== null)
  ) {
    const sourceSum = booking.lines.reduce(
      (sum, line) => sum + (line.sourceCostMinor ?? 0),
      0,
    );
    if (sourceSum === booking.sourceStatedTotalMinor) {
      const cached = await getCachedExchangeRate(tx, {
        baseCurrency: booking.sourceCurrency!,
        date: orderDate ?? booking.date,
      });
      if (cached) {
        const sourceMajor = sourceMinorToMajor(
          booking.sourceStatedTotalMinor,
          booking.sourceCurrency!,
        );
        const referenceUsdMinor = BigInt(
          Math.round(sourceMajor * cached.rate * 100),
        );
        if (isWithinForeignFxTolerance(lumpCostMinor, referenceUsdMinor)) {
          const shares = allocateProportionalMinor(
            lumpCostMinor,
            booking.lines.map((line) => BigInt(line.sourceCostMinor!)),
          );
          return {
            ok: true,
            effectiveBooking: {
              ...booking,
              policy: { ...booking.policy, unpriced: false },
              totalMinor: lumpCostMinor,
              lines: booking.lines.map((line, index) => ({
                ...line,
                amountMinor: shares[index]!,
              })),
            },
            isForeignEnrichment: true,
            splitCardResidual: null,
          };
        }
      }
    }
  }
  const splitCandidate = splitStoredValueCardResidual(
    candidate.payments,
    booking.totalMinor,
  );
  if (splitCandidate !== null) {
    if (grossAllocs.length === 0) {
      return {
        ok: false,
        reason: "split_tender_allocation_mismatch",
        expectedMinor: splitCandidate.cardResidualMinor,
        actualMinor: settledMinor,
      };
    }
    const allocAccounts = await loadAllocationAccountsForAllocations(
      tx,
      grossAllocs,
    );
    if (
      allocAccounts.length === grossAllocs.length &&
      !allocAccounts.some((a) => a.storedValue) &&
      settledMinor === splitCandidate.cardResidualMinor &&
      allocationsAgreeWithTenders(allocAccounts, candidate.payments)
    ) {
      return {
        ok: true,
        effectiveBooking: booking,
        isForeignEnrichment: false,
        splitCardResidual: splitCandidate,
      };
    }
    return {
      ok: false,
      reason: "split_tender_allocation_mismatch",
      expectedMinor: splitCandidate.cardResidualMinor,
      actualMinor: settledMinor,
    };
  }
  const positivePayments = (candidate.payments ?? []).filter(
    (p) => p.amount > 0,
  );
  const hasStoredValuePayment = positivePayments.some(
    (p) => p.tender === "stored_value",
  );
  if (hasStoredValuePayment) {
    if (
      positivePayments.every((p) => p.tender === "stored_value") &&
      grossAllocs.length > 0
    ) {
      const allocAccounts = await loadAllocationAccountsForAllocations(
        tx,
        grossAllocs,
      );
      if (
        allocAccounts.length === grossAllocs.length &&
        allocationsAgreeWithTenders(allocAccounts, candidate.payments)
      ) {
        return {
          ok: true,
          effectiveBooking: booking,
          isForeignEnrichment: false,
          splitCardResidual: null,
        };
      }
    }
    return {
      ok: false,
      reason: "split_tender_allocation_mismatch",
      expectedMinor: booking.totalMinor ?? lumpCostMinor,
      actualMinor: settledMinor,
    };
  }
  return {
    ok: true,
    effectiveBooking: booking,
    isForeignEnrichment: false,
    splitCardResidual: null,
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
    candidate: ExtractedOrderCandidate;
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
    candidate,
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

  if (booking.lines.length === 0) {
    await applyPurchaseEnrichment(tx, bankPurchaseRow, enrichment, actor, {
      appendReceiptDateNote: booking.dateFromReceipt,
      provenance: buildOrderProvenance(eventKey, observation.id),
    });
    await linkObservationToPurchase(
      tx,
      observation,
      bankPurchaseRow.id,
      effectiveVendorId,
    );
    if (candidate.orderAliases?.length) {
      await retainOrderAliases(tx, bankPurchaseRow.id, candidate.orderAliases);
    }
    return {
      kind: "noop",
      reason: "incomplete_order_linked",
      purchaseId: bankPurchaseRow.id,
      purchaseShortcode: bankPurchaseRow.shortcode,
    };
  }

  const settledMinor = sumMinor(grossAllocs.map((a) => a.amountMinor));
  const conservationMismatch = ({
    reason,
    expectedMinor,
    actualMinor,
  }: {
    reason: string;
    expectedMinor: bigint | null;
    actualMinor: bigint | null;
  }) => ({
    kind: "conservation_mismatch" as const,
    reason,
    expectedMinor,
    actualMinor,
    purchaseId: bankPurchaseRow.id,
    observationId: observation.id,
  });
  const prepared = await prepareEnrichBankLumpBooking(tx, {
    booking,
    candidate,
    lumpCostMinor: lumpExpense.cost,
    settledMinor,
    grossAllocs,
    orderDate,
  });
  if (!prepared.ok) return conservationMismatch(prepared);
  const { effectiveBooking, isForeignEnrichment, splitCardResidual } = prepared;
  const conservation = checkLumpReplacementConservation({
    lumpCostMinor: lumpExpense.cost,
    settledAllocationsMinor: settledMinor,
    orderTotalMinor: effectiveBooking.totalMinor,
    newLineAmountsMinor: effectiveBooking.lines.map((l) => l.amountMinor),
    storedValueMinor: splitCardResidual?.storedValueMinor,
  });
  if (!conservation.ok) return conservationMismatch(conservation);

  const now = new Date();
  const q = repositoryQueries(tx);

  // Enrich Purchase (never overwrites non-null orderId/statedTotal/vendorAccountId).
  await applyPurchaseEnrichment(tx, bankPurchaseRow, enrichment, actor, {
    appendReceiptDateNote: effectiveBooking.dateFromReceipt,
    provenance: buildOrderProvenance(eventKey, observation.id),
  });
  if (
    splitCardResidual !== null &&
    effectiveBooking.totalMinor !== null &&
    bankPurchaseRow.statedTotal === splitCardResidual.cardResidualMinor
  ) {
    await q
      .update(purchase)
      .set({ statedTotal: effectiveBooking.totalMinor, updatedAt: now })
      .where(eq(purchase.id, bankPurchaseRow.id));
  }

  const kept = await loadKeptFields(tx, [lumpExpense]);
  // Preserve existing settlement allocations through itemization.
  await q
    .update(expense)
    .set({ deletedAt: now, updatedAt: now })
    .where(eq(expense.id, lumpExpense.id));
  await softDeleteEntityRows(tx, "expense", [lumpExpense.id], now);

  const createdEntries = await insertOrderLineRecords(tx, {
    purchaseId: bankPurchaseRow.id,
    date: orderDate ?? bankPurchaseRow.date,
    defaultTrade:
      scopeDecisions.headerDefaultTrade ?? bankPurchaseRow.defaultTrade,
    booking: effectiveBooking,
    eventKey,
    observationId: observation.id,
    lineChoices: scopeDecisions.lineChoices,
    kept,
    actor,
  });
  if (isForeignEnrichment) {
    await snapForeignPurchasesFxAfterCommit(tx, [bankPurchaseRow.id]);
  }

  const candidateAliases = candidate.orderAliases;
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
    provedChargeAnchors?: readonly ProvedChargeAnchor[];
    windowDays: number;
    siblingVendorIds: readonly VendorId[];
    placeholderId?: string;
    distinctFrom?: readonly PurchaseId[];
  },
) {
  const {
    observation,
    effectiveVendorId,
    eventKey,
    linkedPurchaseId,
    canonOrderId,
    orderDate,
    provedChargeAnchors = [],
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
  for (const anchorDate of new Set(provedChargeAnchors.map((a) => a.date))) {
    vendorScopedFilters.push(
      and(
        gte(purchase.date, shiftPlainDate(anchorDate, -POSTING_WINDOW_DAYS)),
        lte(purchase.date, shiftPlainDate(anchorDate, POSTING_WINDOW_DAYS)),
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
      purchaseIds.length > 0 ? readExpensesOf(q, purchaseIds) : [],
      purchaseIds.length > 0 ? readAllocationsOf(q, purchaseIds) : [],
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

  const candidateLumpIds = allExpenses
    .filter(
      (e) =>
        e.lineBasis === "allocation" &&
        e.lineKind === "principal" &&
        e.productId === null &&
        (e.projectId === null || e.id === input.placeholderId),
    )
    .map((e) => e.id);
  const [memberEditedExpenseIds, lumpProtectedExpenseIds, attributedLumpRows] =
    await Promise.all([
      loadProtectedExpenseIds(
        tx,
        allExpenses.map((e) => e.id),
        input.placeholderId,
      ),
      loadProtectedExpenseIds(
        tx,
        candidateLumpIds,
        input.placeholderId,
        undefined,
        undefined,
        { allowKeptFields: true },
      ),
      candidateLumpIds.length > 0
        ? q
            .select({ expenseId: expenseAttribution.expenseId })
            .from(expenseAttribution)
            .where(
              and(
                inArray(expenseAttribution.expenseId, candidateLumpIds),
                notDeleted(expenseAttribution),
              ),
            )
        : Promise.resolve([]),
    ]);
  const attributedLumpIds = new Set(
    attributedLumpRows.map((row) => row.expenseId),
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

  const expensesByPurchase = groupRows(allExpenses, "purchaseId");
  const allocsByPurchase = groupRows(allAllocs, "purchaseId");
  const allocTxIds = [...new Set(allAllocs.map((a) => a.transactionId))];
  const allocTransactions = allocTxIds.length
    ? await q
        .select({
          id: financialTransaction.id,
          shortcode: financialTransaction.shortcode,
          liveAccountId: financialAccount.id,
          status: financialTransaction.status,
          amount: financialTransaction.amount,
          day: sql<
            string | null
          >`coalesce(${financialTransaction.transactionDate}, ${financialTransaction.postedDate})::text`,
          cardNumbers: financialAccount.cardNumbers,
          accountId: financialTransaction.accountId,
          identityKind: sql<
            string | null
          >`${financialAccount.identity}->>'kind'`,
        })
        .from(financialTransaction)
        .leftJoin(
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
    : [];
  const allocTxById = new Map(allocTransactions.map((row) => [row.id, row]));
  const allocAccountByTx = new Map(
    allocTransactions
      .filter((row) => row.liveAccountId !== null)
      .map((row) => [
        row.id,
        {
          shortcode: row.shortcode,
          postedAmount: row.status === "posted" ? row.amount : null,
          day: row.day,
          cardLastFours: row.day
            ? cardLastFoursOn(row.cardNumbers ?? [], row.day)
            : [],
          accountId: row.accountId,
          storedValue:
            row.identityKind === financialAccountIdentityKind.enum.stored_value,
        },
      ]),
  );
  const observationsByPurchase = groupRows(boundObsRows, "purchaseId");
  const purchaseRowById = new Map<string, typeof purchase.$inferSelect>(
    purchaseRows.map((p) => [p.id, p]),
  );

  for (const id of input.distinctFrom ?? []) distinctPurchaseIds.add(id);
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
      const paired = pairedRefundIds(pExpenses, pAllocs, allocTxById);
      const nonRefundExpenses = pExpenses.filter(
        (e) => !paired.expenseIds.has(e.id),
      );
      const nonRefundAllocs = pAllocs.filter(
        (a) => !paired.allocationIds.has(a.id),
      );
      const lumpCheckExpenses = nonRefundExpenses.map((e) =>
        e.id === input.placeholderId ? { ...e, projectId: null } : e,
      );
      const replaceable = isReplaceableBankLumpPurchase(
        lumpCheckExpenses,
        lumpProtectedExpenseIds,
      );
      const retirable =
        isReplaceableBankLumpPurchase(
          lumpCheckExpenses,
          memberEditedExpenseIds,
        ) &&
        lumpCheckExpenses.every(
          (e) => e.outingId === null && !attributedLumpIds.has(e.id),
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
        sourceCurrency: row.sourceCurrency,
        purchaserId:
          row.purchaserOverrideId ??
          (row.vendorAccountId
            ? (candidateVaParty.get(row.vendorAccountId) ?? null)
            : null),
        hasItemizedLines: itemizedLines.length > 0,
        isReplaceableLump: replaceable,
        isRetirableBankLump: retirable,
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
    allocAccountByTx,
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
    (booking.lines.length === 0 && !booking.policy.openTotal) ||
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
  sourceLines: ReadonlyMap<
    string,
    ReturnType<typeof orderBookingInput>["lines"][number] | undefined
  >,
  actor: ActorContext,
): Promise<void> {
  const q = repositoryQueries(tx);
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
    if (patch.productId === null) patch.productQuantity = null;
    if ("productId" in patch || "productQuantity" in patch) {
      const quantity =
        patch.productQuantity === undefined
          ? row.productQuantity
          : patch.productQuantity;
      patch.productQuantityUnit = receiptProductQuantityUnit(
        sourceLines.get(row.id),
        quantity,
      );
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
            productQuantityUnit: row.productQuantityUnit,
          },
          {
            productId:
              "productId" in patch ? (patch.productId ?? null) : row.productId,
            productQuantity:
              "productQuantity" in patch
                ? (patch.productQuantity ?? null)
                : row.productQuantity,
            productQuantityUnit: patch.productQuantityUnit,
          },
          ["productId", "productQuantity", "productQuantityUnit"],
        ),
      });
    }
  }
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
  const held = await q
    .select({ id: expense.id })
    .from(expense)
    .where(
      and(
        inArray(
          expense.id,
          existingExpenses.map(({ id }) => id),
        ),
        memberHoldsProductLink,
      ),
    );
  const heldIds = new Set<string>(held.map(({ id }) => id));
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
    if (
      line.lineKind === "principal" &&
      matched.productId === null &&
      !heldIds.has(matched.id)
    ) {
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
        const nextUnit = receiptProductQuantityUnit(line, nextQuantity);
        await q
          .update(expense)
          .set({
            productId: nextProductId,
            productQuantity: nextQuantity,
            productQuantityUnit: nextUnit,
            updatedAt: new Date(),
          })
          .where(eq(expense.id, matched.id));
        await logAuditEntry(tx, actor, {
          entityKind: "expense",
          entityId: matched.id,
          action: "update",
          changes: computeChanges(
            {
              productId: null,
              productQuantity: matched.productQuantity,
              productQuantityUnit: null,
            },
            {
              productId: nextProductId,
              productQuantity: nextQuantity,
              productQuantityUnit: nextUnit,
            },
            ["productId", "productQuantity", "productQuantityUnit"],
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

async function handleOrderCancellation(
  tx: Database,
  input: {
    observation: typeof sourceOrderObservation.$inferSelect;
    effectiveVendorId: VendorId;
    eventKey: string;
    existingRow: typeof purchase.$inferSelect | null;
    existingExpenses: readonly (typeof expense.$inferSelect)[];
    existingAllocs: readonly (typeof financialTransactionAllocation.$inferSelect)[];
    priorObservations: readonly (typeof sourceOrderObservation.$inferSelect)[];
    booking: ReturnType<typeof orderBookingInput>;
    candidate: ExtractedOrderCandidate;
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

  if (!existingRow)
    return awaitOrderPurchase(tx, observation, effectiveVendorId);

  const holdConflict = async (
    hold: OrderCancellationHold,
  ): Promise<ReconcilePurchaseOrderResult> => {
    await linkObservationToPurchase(
      tx,
      observation,
      existingRow.id,
      effectiveVendorId,
    );
    return {
      kind: "conflict",
      reason: hold.reason,
      purchaseId: existingRow.id,
      purchaseShortcode: existingRow.shortcode,
      observationId: observation.id,
      gaps: [
        makeGap(
          hold.gapKind,
          hold.reason,
          hold.cause,
          hold.actor || hold.workClass
            ? { actor: hold.actor, workClass: hold.workClass }
            : undefined,
        ),
      ],
    };
  };

  const q = repositoryQueries(tx);
  const refundLink = emailLinkDecisionsForPurchasesSql(
    sql`SELECT ${existingRow.id}::uuid AS id`,
  );
  const [refundMailRow] = await q
    .select({ id: sql<string>`refund_link.id` })
    .from(sql`${refundLink} refund_link`)
    .innerJoin(
      orderMailEvent,
      eq(orderMailEvent.id, sql`refund_link."eventId"`),
    )
    .where(
      and(
        sql`refund_link.decision = ${emailPurchaseLinkState.enum.linked}`,
        sql`refund_link.active = true`,
        eq(orderMailEvent.event, mailEvent.enum.refunded),
        isNull(orderMailEvent.supersededAt),
      ),
    )
    .limit(1);

  const cancellationObservation = {
    id: observation.id,
    sourceKind: observation.sourceKind,
    printedGrandTotal: candidate.printedGrandTotal,
    lineCount: candidate.lines.length,
    paymentCount: candidate.payments.length,
  };
  const preCheck = evaluateOrderCancellationPreChecks({
    observation: cancellationObservation,
    existingPurchase: existingRow,
    existingExpenses,
    hasLiveAllocations: existingAllocs.length > 0,
    hasRefundHistory: Boolean(refundMailRow),
    priorObservations: priorObservations.map((o) => ({
      id: o.id,
      sourceKind: o.sourceKind,
      sourceEvent: o.extraction.candidate?.sourceEvent,
    })),
  });
  if (preCheck.kind === "hold") {
    return holdConflict(preCheck.hold);
  }

  // 3. Check for shipments, reimbursement lines, or blocking member decisions.
  const [shipRows, memberDecisions] = await Promise.all([
    q
      .select({ id: shipment.id })
      .from(shipment)
      .where(and(eq(shipment.purchaseId, existingRow.id), notDeleted(shipment)))
      .limit(1),
    q
      .select({ field: decision.field, slot: decision.slot })
      .from(decision)
      .where(
        and(
          eq(decision.actorKind, "member"),
          // A subsequent writer can replace the current state without
          // reviving an assignment its original member already released.
          or(
            ne(decision.channel, "assignment"),
            and(
              ne(decision.kind, "release"),
              sql`NOT EXISTS (
                SELECT 1 FROM ${decision} AS released
                WHERE released.subject = ${decision.subject}
                  AND released.channel = ${decisionChannel.enum.assignment}
                  AND released.slot = ${decision.slot}
                  AND released."actorKind" = ${decisionActorKind.enum.member}
                  AND released."actorId" = ${decision.actorId}
                  AND released.kind = ${decisionKind.enum.release}
                  AND (released.at, released.id) > (${decision.at}, ${decision.id})
              )`,
            ),
          ),
          inArray(decision.subject, [
            `purchase:${existingRow.id}`,
            ...existingExpenses.map((e) => `expense:${e.id}`),
          ]),
        ),
      ),
  ]);

  const plan = planOrderCancellationPostChecks({
    preCheck,
    observation: cancellationObservation,
    existingPurchase: existingRow,
    existingExpenses,
    hasShipments: shipRows.length > 0,
    memberDecisions,
    bookingDate: booking.date,
  });
  if (plan.kind === "hold") {
    return holdConflict(plan.hold);
  }

  // Apply whole-order cancellation idempotently: keep Purchase live with
  // lifecycleDisposition = 'cancelled', statedTotal = 0n, and signed offset lines.
  const now = new Date();
  const provenance = buildOrderProvenance(eventKey, observation.id);
  if (plan.purchaseUpdate) {
    const { lifecycleDisposition, statedTotal, auditChanges } =
      plan.purchaseUpdate;
    await q
      .update(purchase)
      .set({
        lifecycleDisposition,
        statedTotal,
        updatedAt: now,
      })
      .where(eq(purchase.id, existingRow.id));
    await withKernelApply(provenance, () =>
      logAuditEntry(tx, actor, {
        entityKind: "purchase",
        entityId: existingRow.id,
        action: "update",
        changes: auditChanges,
      }),
    );
  }

  const createdOffsets: (typeof expense.$inferSelect)[] = [];
  await repositoryTransaction(tx, async (innerTx) => {
    for (const offset of plan.offsetLines) {
      const row = offset.source;
      const inserted = await insertPayloadWithIdentity(
        innerTx,
        expense,
        "expense",
        {
          purchaseId: existingRow.id,
          name: offset.name,
          offsetsExpenseId: offset.offsetsExpenseId,
          cost: offset.cost,
          date: offset.date,
          lineKind: row.lineKind,
          lineBasis: row.lineBasis,
          economicRole: "vendor",
          costType: row.costType,
          trade: row.trade,
          projectId: row.projectId,
          spendingCategoryId: row.spendingCategoryId,
          productId: offset.productId,
          productQuantity: offset.productQuantity,
          productQuantityUnit:
            offset.productQuantity === null
              ? null
              : offset.source.productQuantityUnit,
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
        changes: createdMoneyChanges("expense", offsetRow),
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
  isRetirableBankLump: boolean;
  placeholderId?: string;
  recordLumpReplacement?: ReconcilePurchaseOrderOptions["recordLumpReplacement"];
  booking: ReturnType<typeof orderBookingInput>;
  candidate: ExtractedOrderCandidate;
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
  if (existingAllocs.length > 0) return nothingAttached();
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
  input: Pick<
    ExistingOrderPurchaseInput,
    "observation" | "effectiveVendorId" | "existingRow"
  >,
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
  if (!incomplete && candidate.payments.length > 0) {
    const proof = await checkOrderBankProof(tx, {
      effectiveVendorId,
      vendorRow,
      candidate,
      booking,
      purchaserId,
      ownPurchaseId: existingRow.id,
      observation,
      eventKey: input.eventKey,
    });
    if (proof) {
      const restoreResult = await restoreCancelledPurchaseIfBankProven(
        tx,
        existingRow,
        proof,
        actor,
      );
      if (restoreResult.restored) {
        await commitSettlementAllocations(
          tx,
          proof.map((leg) => ({
            transactionId: leg.tx.id,
            next: [
              {
                purchaseId: existingRow.id,
                amountMinor: leg.amountMinor,
                confirmsMerchant: leg.confirmsMerchant,
              },
            ],
          })),
          actor,
          { merchantConfirmation: "policy" },
        );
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
      return {
        kind: "conservation_mismatch",
        reason: "cancelled_order_reinstatement_mismatch",
        purchaseId: existingRow.id,
        observationId: observation.id,
        expectedMinor: restoreResult.restoredTotalMinor,
        actualMinor: restoreResult.proofTotalMinor,
      };
    }
    const paymentSum = sumMinor(
      candidate.payments.map((payment) => moneyToMinor(payment.amount)),
    );
    if (booking.totalMinor !== null && paymentSum !== booking.totalMinor) {
      return {
        kind: "conservation_mismatch",
        reason: "cancelled_order_reinstatement_mismatch",
        purchaseId: existingRow.id,
        observationId: observation.id,
        expectedMinor: booking.totalMinor,
        actualMinor: paymentSum,
      };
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
  return pairedRefundIds(
    credits,
    creditAllocs,
    new Map(transactions.map((t) => [t.id, t])),
  );
}

function pairedRefundIds(
  expenses: readonly (typeof expense.$inferSelect)[],
  allocations: readonly (typeof financialTransactionAllocation.$inferSelect)[],
  byId: ReadonlyMap<
    string,
    Pick<typeof financialTransaction.$inferSelect, "shortcode" | "status">
  >,
): { expenseIds: Set<string>; allocationIds: Set<string> } {
  const creditAllocs = allocations.filter(
    (a) => a.deletedAt === null && a.amountMinor < 0n,
  );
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
  const pairedExpenses = expenses.filter((e) =>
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
  const pricedProducts: { id: EntityId<"product">; amount: bigint }[] = [];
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
    if (rawPid)
      pricedProducts.push({
        id: parseEntityId("product", rawPid),
        amount: line.amountMinor,
      });
  }
  if (pricedProducts.length > 0) {
    const orphanRows = await q
      .select()
      .from(expense)
      .where(
        and(
          notDeleted(expense),
          sql`${expense.purchaseId} IS NULL`,
          inArray(expense.productId, [
            ...new Set(pricedProducts.map(({ id }) => id)),
          ]),
          eq(expense.date, orderDate),
        ),
      );
    return pricedProducts.some(({ id, amount }) =>
      orphanRows.some(
        (row) =>
          row.productId === id &&
          row.cost === amount &&
          (row.productQuantity ?? 1) > 0,
      ),
    );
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

async function bookOrderExpenses(
  tx: Database,
  input: Parameters<typeof insertOrderLineRecords>[1] & {
    aggregateName: string;
    orderTotalMinor: bigint | null;
  },
): Promise<ExpenseId[]> {
  const { aggregateName, orderTotalMinor, ...lines } = input;
  const expenseIds: ExpenseId[] = [];
  if (lines.booking.policy.booksTotal && orderTotalMinor !== null) {
    expenseIds.push(
      await insertUnpricedAllocationExpense(tx, {
        purchaseId: lines.purchaseId,
        name: aggregateName,
        cost: orderTotalMinor,
        date: lines.date,
        defaultTrade: lines.defaultTrade,
        eventKey: lines.eventKey,
        observationId: lines.observationId,
        actor: lines.actor,
      }),
    );
  }
  const created = await insertOrderLineRecords(tx, lines);
  expenseIds.push(...created.map((entry) => entry.expenseId));
  return expenseIds;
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
  await keepRefusedChargesApart(tx, actor, existingRow.id);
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
  const createdExpenseIds = await bookOrderExpenses(tx, {
    aggregateName: candidate.merchant ?? vendorRow.name,
    orderTotalMinor,
    receiptProducts,
    purchaseId: existingRow.id,
    date,
    defaultTrade: scopeDecisions.headerDefaultTrade ?? existingRow.defaultTrade,
    booking,
    eventKey,
    observationId: observation.id,
    lineChoices: scopeDecisions.lineChoices,
    actor,
  });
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
  const lineChoices = booking.lines.map((line) => {
    const stableLine = line.binding?.stableLineId ?? String(line.lineIndex);
    const choice = scopeDecisions.lineRecordChoices.get(stableLine);
    const expenseRow =
      choice?.kind === "set" && typeof choice.value === "string"
        ? expenseById.get(choice.value)
        : undefined;
    if (expenseRow) usedExplicitIds.add(expenseRow.id);
    return { line, stableLine, choice, expenseRow };
  });
  const implicitNonPrincipalMatches = new Map<
    number,
    typeof expense.$inferSelect
  >();
  const allLinesMappedByDecision =
    lineChoices.some(
      ({ choice, expenseRow }) => choice?.kind === "none" || expenseRow,
    ) &&
    lineChoices.every(({ line, choice, expenseRow }) => {
      if (choice) return choice.kind === "none" || expenseRow !== undefined;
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
    lineChoices.every(({ line, choice }) =>
      choice
        ? choice.actorKind === "member" && choice.at >= observation.createdAt
        : implicitNonPrincipalMatches.has(line.lineIndex),
    );
  const anyLineRecordWrittenForThisObs = lineChoices.some(
    ({ choice }) =>
      choice !== undefined &&
      (choice.actorKind === "member" || choice.at >= observation.createdAt),
  );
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
  const mappedSourceLines = new Map<
    string,
    (typeof booking.lines)[number] | undefined
  >();
  for (const { line, stableLine, choice, expenseRow: expRow } of lineChoices) {
    if (choice?.kind === "set" && typeof choice.value === "string") {
      if (expRow) {
        mappedEntries.push({ stableLine, expenseId: expRow.id });
        if (!mappedSourceLines.has(expRow.id)) {
          mappedExpenseRows.push(expRow);
          mappedSourceLines.set(expRow.id, line);
        } else {
          mappedSourceLines.set(expRow.id, undefined);
        }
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
      mappedSourceLines,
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

/** The caller asked to replace this placeholder, and the Purchase has one posted
 * payment and no other order's number. Naming the Purchase for this order then
 * only agrees with the caller. A receipt may print no payment. */
const isOwnPlaceholder = async (
  tx: Database,
  {
    placeholderId,
    existingRow: { orderId },
    existingAllocs: [paid, ...others],
    candidate,
  }: ExistingOrderPurchaseInput,
) =>
  placeholderId !== undefined &&
  (orderId === null ||
    canonicalOrderId(orderId) === canonicalOrderId(candidate.orderId)) &&
  candidate.payments.length <= 1 &&
  paid !== undefined &&
  !others.length &&
  (await repositoryQueries(tx).$count(
    financialTransaction,
    and(
      eq(financialTransaction.id, paid.transactionId),
      eq(financialTransaction.status, "posted"),
      notDeleted(financialTransaction),
    ),
  )) === 1;

/** Naming a Purchase chooses where to file evidence. The posting must
 * independently identify the receipt before its Expense can be replaced. */
async function explicitLumpConflict(
  tx: Database,
  input: ExistingOrderPurchaseInput,
  hasPairedRefund: boolean,
): Promise<string | null> {
  const {
    observation,
    existingRow,
    existingExpenses: [lump],
    existingAllocs: [allocation, ...others],
    scopeDecisions,
    candidate,
    booking,
    orderTotalMinor,
    effectiveVendorId,
    vendorRow,
  } = input;
  if (
    !lump ||
    lump.future ||
    lump.economicRole !== "vendor" ||
    hasPairedRefund ||
    !allocation ||
    others.length > 0 ||
    booking.lines.length === 0 ||
    candidate.payments.length > 1 ||
    (candidate.storedValueRefunds?.length ?? 0) > 0 ||
    booking.refund
  )
    return "Review the recorded spending before replacing it. This receipt can only replace one unedited charge without splits or refunds.";
  if (
    candidate.currency !== "USD" ||
    isForeignCurrency(existingRow.sourceCurrency) ||
    orderTotalMinor === null ||
    orderTotalMinor <= 0n ||
    lump.cost !== orderTotalMinor ||
    allocation.amountMinor !== orderTotalMinor ||
    (existingRow.statedTotal !== null &&
      existingRow.statedTotal !== orderTotalMinor)
  )
    return "Check the receipt currency and total against the recorded charge before itemizing.";

  const targetConflict = await explicitLumpTargetConflict(tx, input);
  if (targetConflict) return targetConflict;

  const q = repositoryQueries(tx);
  const [[posting], chargeAllocations] = await Promise.all([
    q
      .select({ charge: financialTransaction, account: financialAccount })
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
          eq(financialTransaction.id, allocation.transactionId),
          notDeleted(financialTransaction),
        ),
      ),
    readAllocationsFrom(q, [allocation.transactionId]),
  ]);
  const date = posting && txEffectiveDate(posting.charge);
  if (
    !posting ||
    !date ||
    !booking.date ||
    posting.charge.kind !== "purchase" ||
    posting.charge.status !== "posted" ||
    posting.charge.ledgerTransferId !== null ||
    posting.account.identity.kind === "stored_value" ||
    posting.charge.amount !== orderTotalMinor ||
    chargeAllocations.length !== 1 ||
    (lump.bookingTransactionCode !== null &&
      lump.bookingTransactionCode !== posting.charge.shortcode)
  )
    return "Match the receipt to one live posted purchase charge that pays this Purchase in full.";

  const { charge, account } = posting;
  const sourceOwner = observation.ledgerPartyId;
  const vendorAccountOwner = existingRow.vendorAccountId
    ? ((await loadVendorAccountOwners(tx, [existingRow.vendorAccountId])).get(
        existingRow.vendorAccountId,
      ) ?? null)
    : null;
  if (
    !sourceOwner ||
    (existingRow.purchaserOverrideId === null && vendorAccountOwner === null) ||
    (existingRow.vendorAccountId !== null && vendorAccountOwner === null) ||
    !arePurchasersCompatible(sourceOwner, scopeDecisions.headerPurchaserId) ||
    !arePurchasersCompatible(sourceOwner, vendorAccountOwner) ||
    !arePurchasersCompatible(sourceOwner, existingRow.purchaserOverrideId) ||
    sourceOwner !== (await resolveAccountPurchaserId(tx, account, date))
  )
    return "Confirm that the receipt and the posted charge belong to the same member.";
  const matchedCharge = await sellerCompatibleCharge(tx, {
    row: charge,
    account,
    effectiveVendorId,
    purchaserId: sourceOwner,
    merchantAccepts: (resolved) =>
      resolved !== null ||
      merchantTextNamesVendor(charge.merchant, charge.rawDescription, [
        vendorRow.name,
        ...(vendorRow.aliases ?? []),
      ]),
  });
  if (!matchedCharge)
    return "Confirm that the posted charge names the receipt vendor.";
  const proofConflict = await explicitChargeProofConflict(tx, input, {
    date,
    charge,
    matchedCharge,
    orderNumber: normalizeOrderKey(candidate.orderId ?? ""),
    sourceOwner,
    orderDate: booking.date,
  });
  if (proofConflict) return proofConflict;
  const { blockers } = await readBookingLineFacts(
    q,
    [lump.id],
    [existingRow.id],
  );
  if (blockers[lump.id]?.length)
    return "Review the links on the existing Expense before replacing it with receipt items.";
  return null;
}

async function explicitLumpTargetConflict(
  tx: Database,
  input: ExistingOrderPurchaseInput,
) {
  const { observation, existingRow, effectiveVendorId, eventKey } = input;
  const orderId = canonicalOrderId(input.candidate.orderId);
  if (
    existingRow.vendorId !== effectiveVendorId ||
    input.scopeDecisions.explicitPurchaseId !== existingRow.id ||
    (observation.purchaseId !== null &&
      observation.purchaseId !== existingRow.id) ||
    (existingRow.orderId !== null &&
      normalizeOrderKey(existingRow.orderId) !==
        normalizeOrderKey(orderId ?? "")) ||
    input.priorAcceptedObs.some((prior) => orderEventKey(prior) !== eventKey)
  )
    return "Check the selected Purchase. It belongs to a different vendor or order.";
  if (orderId) {
    const owner = await findVendorOrderOwner(tx, {
      vendorId: effectiveVendorId,
      orderId,
    });
    if (
      owner.kind === "ambiguous" ||
      (owner.kind === "one" && owner.purchase.id !== existingRow.id)
    )
      return "Review the other Purchase already using this order number before itemizing.";
  }

  return null;
}

async function explicitChargeProofConflict(
  tx: Database,
  input: ExistingOrderPurchaseInput,
  {
    date,
    charge,
    matchedCharge,
    orderNumber,
    sourceOwner,
    orderDate,
  }: {
    date: string;
    charge: typeof financialTransaction.$inferSelect;
    matchedCharge: ChargeMatchRead;
    orderNumber: string;
    sourceOwner: LedgerPartyId;
    orderDate: string;
  },
): Promise<string | null> {
  const {
    candidate,
    scopeDecisions,
    observation,
    existingRow,
    eventKey,
    effectiveVendorId,
  } = input;
  const ref = statementOrderReference(charge.rawDescription);
  const payment = candidate.payments[0];
  const anchorDate =
    paymentProofAnchor(payment ?? {}, candidate, orderDate)
      ?.date.toISOString()
      .slice(0, 10) ?? orderDate;
  if (
    (ref !== null && ref !== orderNumber) ||
    scopeDecisions.identityDistinctTxIds.has(charge.id) ||
    (scopeDecisions.identitySameTxIds.size > 0 &&
      !(
        scopeDecisions.identitySameTxIds.size === 1 &&
        scopeDecisions.identitySameTxIds.has(charge.id)
      ))
  )
    return "The posted charge identifies a different order or conflicts with a payment decision. Review which charge paid this receipt.";
  if (
    !withinPostingDateWindow(date, anchorDate) ||
    (payment &&
      !matchesPaymentCharge(
        orderPaymentReads([payment], orderDate, candidate)[0]!,
        matchedCharge,
      ))
  )
    return "Check the payment date, amount and tender against the posted charge.";
  if (ref === null && !scopeDecisions.identitySameTxIds.has(charge.id)) {
    const proof =
      payment?.cardLastFour && payment.chargedAt
        ? await checkOrderBankProof(tx, {
            ...input,
            purchaserId: sourceOwner,
            ownPurchaseId: null,
          })
        : null;
    if (
      proof?.[0]?.tx.id !== charge.id ||
      (
        await findCompetingOrdersForCharges(tx, {
          observation,
          effectiveVendorId,
          eventKey,
          purchaseId: existingRow.id,
          purchaserId: sourceOwner,
          charges: [matchedCharge],
        })
      ).size > 0
    )
      return "Confirm which posted charge paid this receipt. Provide a statement order reference or the payment date and card ending from the receipt.";
  }
  return null;
}

/** A charge joined this order before anything printed its total. The same
 * number with exactly that total proves the pair; any other total asks. */
const isOwnJoinedCharge = async (
  tx: Database,
  {
    existingRow,
    existingExpenses,
    candidate,
    orderTotalMinor,
  }: ExistingOrderPurchaseInput,
) =>
  orderTotalMinor !== null &&
  existingExpenses[0]?.cost === orderTotalMinor &&
  canonicalOrderId(existingRow.orderId) ===
    canonicalOrderId(candidate.orderId) &&
  (await joinedCharge(tx, existingRow.id)) !== null;

/** This order's own confirmation booked the aggregate and left its items open,
 * so a later source of the same order may list them, paid or not. */
const isOwnOpenTotal = ({
  existingRow: { orderId },
  priorAcceptedObs,
  candidate,
}: ExistingOrderPurchaseInput) =>
  orderId !== null &&
  canonicalOrderId(orderId) === canonicalOrderId(candidate.orderId) &&
  priorAcceptedObs.some(({ extraction }) => isOpenTotal(extraction));

async function handleAggregateLumpExistingOrderPurchase(
  tx: Database,
  input: ExistingOrderPurchaseInput,
  provenance: AuditProvenance,
  hasPairedRefund: boolean,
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
    candidate,
    enrichment,
    orderDate,
    orderTotalMinor,
    actor,
  } = input;
  if (booking.policy.booksTotal && orderTotalMinor !== null) {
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
      const msg = AGGREGATE_TRANSFER;
      return {
        kind: "conflict",
        reason: msg,
        purchaseId: existingRow.id,
        purchaseShortcode: existingRow.shortcode,
        observationId: observation.id,
        disagreements: ["new source total contradicts recorded spending"],
        gaps: [makeGap("decision", msg, UNPRICED_TOTAL_MISMATCH)],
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

  const apply = (db: Database, source = observation) =>
    executeEnrichBankPurchase(db, {
      observation: source,
      effectiveVendorId,
      eventKey,
      scopeDecisions,
      bankPurchaseRow: existingRow,
      bankExpenses: existingExpenses,
      bankAllocs: existingAllocs,
      booking,
      candidate,
      enrichment,
      orderDate,
      actor,
    });
  const ownOpenTotal = isReplaceableLump && isOwnOpenTotal(input);
  const ownJoined = isReplaceableLump && (await isOwnJoinedCharge(tx, input));
  let conflict = isReplaceableLump ? null : AGGREGATE_TRANSFER;
  if (isReplaceableLump && !ownOpenTotal && !ownJoined) {
    if (hasExplicitTarget && !(await isOwnPlaceholder(tx, input))) {
      conflict = input.placeholderId
        ? AGGREGATE_TRANSFER
        : await explicitLumpConflict(tx, input, hasPairedRefund);
      if (!conflict) {
        const result = await input.recordLumpReplacement?.(
          tx,
          {
            observation,
            purchaseId: existingRow.id,
            effectiveVendorId,
            eventKey,
            actor,
          },
          (db) => apply(db, { ...observation }),
        );
        if (result) return result;
        conflict =
          "Review the existing items, sharing and source links before itemizing. Cubby could not record an undo for this replacement.";
      }
    } else if (existingAllocs.length === 0) {
      conflict = AGGREGATE_TRANSFER;
    }
  }
  if (conflict) {
    await linkObservationToPurchase(
      tx,
      observation,
      existingRow.id,
      effectiveVendorId,
    );
    return {
      kind: "conflict",
      reason: conflict,
      purchaseId: existingRow.id,
      purchaseShortcode: existingRow.shortcode,
      observationId: observation.id,
      gaps: [makeGap("decision", conflict, AGGREGATE_TRANSFER_CAUSE)],
    };
  }

  if (
    (ownJoined || !input.isRetirableBankLump) &&
    booking.lines.length > 0 &&
    !input.placeholderId
  ) {
    const result = await input.recordLumpReplacement?.(
      tx,
      {
        observation,
        purchaseId: existingRow.id,
        effectiveVendorId,
        eventKey,
        actor,
      },
      (db) => apply(db, { ...observation }),
    );
    if (result) return result;
    const undoConflict =
      "Review the existing items, sharing and source links before itemizing. Cubby could not record an undo for this replacement.";
    await linkObservationToPurchase(
      tx,
      observation,
      existingRow.id,
      effectiveVendorId,
    );
    return {
      kind: "conflict",
      reason: undoConflict,
      purchaseId: existingRow.id,
      purchaseShortcode: existingRow.shortcode,
      observationId: observation.id,
      gaps: [makeGap("decision", undoConflict, AGGREGATE_TRANSFER_CAUSE)],
    };
  }

  return apply(tx);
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
    // Lines known only by position cannot move without taking another's Product.
    const factsOf = booking.lines.every((line) => line.binding?.stableLineId)
      ? agreedOrderFacts
      : (order: ExtractedOrderCandidate) =>
          JSON.stringify(originalItemFacts(order));
    const incomingFacts = factsOf(candidate);
    const incomingPaySig = normalizedPaymentsSignature(candidate.payments);
    const cosmeticMatch = priorOtherObs.some((p) => {
      const pc = p.extraction.candidate;
      if (!pc || p.sourceKind !== observation.sourceKind) return false;
      return (
        factsOf(pc) === incomingFacts &&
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
      const paymentAttach = await attachOrderPaymentsWhenUnallocated(tx, input);
      return {
        kind: "noop",
        reason: "cosmetic_source_update",
        purchaseId: existingRow.id,
        purchaseShortcode: existingRow.shortcode,
        paymentOutcomes: paymentAttach.paymentOutcomes,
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

  const existingSettlementAdjustmentId =
    await readSettlementAdjustmentExpenseId(tx, existingRow.id);
  const refinedExistingItemLines = existingSettlementAdjustmentId
    ? existingItemLines.filter((e) => e.id !== existingSettlementAdjustmentId)
    : existingItemLines;
  const refinedExistingTotal =
    refinedExistingItemLines.length === existingItemLines.length
      ? existingItemizedTotal
      : refinedExistingItemLines.every((e) => e.cost !== null)
        ? sumMinor(refinedExistingItemLines.map((e) => e.cost!))
        : null;

  if (
    priorOtherObs.length === 0 ||
    orderTotalMinor === null ||
    refinedExistingTotal !== orderTotalMinor ||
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
  const existingAsRefinementLines = refinedExistingItemLines.map((e) => ({
    lineKind: e.lineKind,
    title: e.name,
    amountMinor: e.cost,
    quantity: e.productQuantity,
  }));

  if (
    incomingRank > highestPriorRank &&
    canRefineOrderPrincipals(existingAsRefinementLines, booking.lines) &&
    refinedExistingItemLines.every((e) => !memberEditedExpenseIds.has(e.id))
  ) {
    await applyPurchaseEnrichment(tx, existingRow, enrichment, actor, {
      provenance,
    });
    const now = new Date();
    const existingPrincipals = refinedExistingItemLines.filter(
      (e) => e.lineKind === "principal",
    );
    const existingAdjustments = refinedExistingItemLines.filter(
      (e) => e.lineKind !== "principal",
    );
    const usedPrincipalIds = new Set<string>();
    const lineEntries: Array<{ stableLine: string; expenseId: string }> = [];

    for (const line of booking.lines) {
      if (line.lineKind !== "principal") continue;
      const stableLine = line.binding?.stableLineId ?? String(line.lineIndex);
      const compatible = existingPrincipals.filter(
        (e) =>
          !usedPrincipalIds.has(e.id) &&
          e.name.trim().toLowerCase() === line.title.trim().toLowerCase() &&
          (e.productQuantity ?? 1) === (line.quantity ?? 1),
      );
      const matched =
        compatible.find((e) => e.cost === line.amountMinor) ??
        compatible.find((e) => e.cost === null);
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
      const nextCost = matched.cost ?? line.amountMinor;
      const nextQuantity =
        nextProductId && matched.productQuantity === null
          ? (line.quantity ?? 1)
          : matched.productQuantity;
      const nextUnit =
        receiptProductQuantityUnit(line, nextQuantity) ??
        matched.productQuantityUnit;
      if (
        nextProductId !== matched.productId ||
        nextCost !== matched.cost ||
        nextQuantity !== matched.productQuantity ||
        nextUnit !== matched.productQuantityUnit
      ) {
        await q
          .update(expense)
          .set({
            cost: nextCost,
            productId: nextProductId,
            productQuantity: nextQuantity,
            productQuantityUnit: nextUnit,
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
    const replaced = existingAdjustments.filter(({ id }) =>
      adjIdsToDelete.includes(id),
    );
    const kept = await loadKeptFields(
      tx,
      replaced.length ? replaced : existingItemLines,
    );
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
        kept,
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
    existingAllocs.length > 0
  )
    return null;
  const revisionProtection = await loadExpenseRevisionProtection(
    tx,
    existingItemLines.map((e) => e.id),
  );
  if (
    existingItemLines.some((e) =>
      revisionProtection.strictProtectedIds.has(e.id),
    )
  )
    return null;

  const bankProof = await checkOrderBankProof(tx, {
    effectiveVendorId,
    vendorRow,
    candidate,
    booking,
    purchaserId,
    ownPurchaseId: existingRow.id,
    observation,
    eventKey,
  });
  if (!bankProof || bankProof.length === 0) return null;

  const rewritten = await rewriteOrderExpensesFromRevision(tx, {
    observation,
    eventKey,
    scopeDecisions,
    existingRow,
    existingItemLines,
    metadataProtectedIds: revisionProtection.metadataProtectedIds,
    priorOtherObs,
    booking,
    enrichment,
    orderDate,
    orderTotalMinor,
    provenance,
    actor,
  });
  if (!rewritten) return null;

  await settleProvenCharges(tx, existingRow.id, bankProof, actor);

  await linkOrderSource(tx, input, { emailLinks: true });
  await withTransaction(tx, (inner) =>
    refreshPurchaseReadSnapshots(inner, [existingRow.id]),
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
  for (const ambiguousLine of booking.lines) {
    const matches = lineMatch.matchingExpenses(
      ambiguousLine,
      ambiguousLine.lineIndex,
    );
    if (matches.length <= 1) continue;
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
    orderTotalMinor !== null && orderTotalMinor === existingItemizedTotal;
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
    incomingVendor: {
      id: VendorId;
      website: string | null;
      browserDomains: readonly string[] | null;
    };
    incomingVendorAccountId: EntityId<"vendorAccount"> | null;
    /** Proven purchaser from the incoming order evidence, pinned when dropping the account. */
    provenPurchaserId?: LedgerPartyId | null;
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
        .orderBy(vendorAccount.id)
        .for("share")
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
  // Hold conflicting member ownership instead of silently moving across members.
  if (
    existingParty !== null &&
    input.provenPurchaserId &&
    existingParty !== input.provenPurchaserId
  )
    return existingRow;
  const effectiveOwner = existingParty ?? input.provenPurchaserId ?? null;
  const vendorAccountId =
    incomingAccount &&
    (effectiveOwner === null ||
      incomingAccount.ledgerPartyId === effectiveOwner)
      ? incomingAccount.id
      : null;
  // Never promote an ownerless Purchase without either a live target account
  // or a proven member owner.
  if (vendorAccountId === null && effectiveOwner === null) return existingRow;
  // Clearing or omitting a VendorAccount must keep the proven owner pinned via
  // purchaserOverrideId rather than dropping ownership.
  const purchaserOverrideId =
    existingRow.purchaserOverrideId ??
    (vendorAccountId === null && effectiveOwner !== null
      ? effectiveOwner
      : null);
  await updatePurchaseRowWithOrderIdentity(tx, existingRow.id, {
    vendorId: incomingVendor.id,
    vendorAccountId,
    purchaserOverrideId,
    updatedAt: new Date(),
  });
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
 * Determine whether an order settled under a less-specific sibling retailer
 * (Amazon) carries unambiguous seller proof for a more-specific sibling
 * (Whole Foods Market), and resolve the target Vendor and the member's sole
 * live VendorAccount there (or null when 0 or >1 accounts exist).
 */
async function resolvePromotedSiblingVendor(
  tx: Database,
  input: {
    vendorRow: typeof vendor.$inferSelect;
    observation: typeof sourceOrderObservation.$inferSelect;
    candidate: ExtractedOrderCandidate;
    canonOrderId: string | null;
    purchaserId: LedgerPartyId | null;
    targetPurchaseId: PurchaseId;
    referenceDate: string | null;
  },
) {
  const { vendorRow, observation, candidate, canonOrderId, purchaserId } =
    input;
  if (
    !isLessSpecificSiblingVendor(vendorRow) ||
    hasExplicitAmazonSubstoreMerchant(candidate.merchant)
  )
    return null;

  // Mail observations MUST prove the sibling seller from authenticated,
  // non-excluded retained mail rather than extracted merchant text alone,
  // and any explicit Amazon Fresh conflict across mail or bound observations
  // blocks promotion across sources.
  const isMailSource =
    observation.sourceKind === "mail_message" ||
    observation.sourceKind === "mail_attachment";
  const mailEvidence = await resolveSiblingDomainFromOrderMails(tx, {
    vendorRow,
    purchaseId: input.targetPurchaseId,
    observationEmailId: observation.emailId,
    canonOrderId,
    purchaserId,
    referenceDate: input.referenceDate,
  });
  if (mailEvidence.conflict) return null;
  const boundObs = await repositoryQueries(tx)
    .select({ extraction: sourceOrderObservation.extraction })
    .from(sourceOrderObservation)
    .where(eq(sourceOrderObservation.purchaseId, input.targetPurchaseId));
  if (
    boundObs.some((row) =>
      hasExplicitAmazonSubstoreMerchant(row.extraction.candidate?.merchant),
    )
  )
    return null;
  const targetDomain = isMailSource
    ? mailEvidence.domain
    : (siblingDomainFromMerchantName(candidate.merchant, vendorRow) ??
      mailEvidence.domain);
  if (!targetDomain) return null;

  const promotedVendor = await resolveMoreSpecificSiblingVendor(
    tx,
    vendorRow,
    targetDomain,
  );
  if (!promotedVendor) return null;

  let promotedVendorAccountId: EntityId<"vendorAccount"> | null = null;
  if (purchaserId) {
    const accounts = await repositoryQueries(tx)
      .select({ id: vendorAccount.id })
      .from(vendorAccount)
      .where(
        and(
          eq(vendorAccount.vendorId, promotedVendor.id),
          eq(vendorAccount.ledgerPartyId, purchaserId),
          notDeleted(vendorAccount),
        ),
      )
      .limit(2);
    if (accounts.length === 1) promotedVendorAccountId = accounts[0]!.id;
  }

  return {
    vendor: promotedVendor,
    vendorAccountId: promotedVendorAccountId,
  };
}

/**
 * Promote a settled Purchase to its proven more-specific sibling Vendor
 * atomically inside the active transaction/savepoint, after same-Vendor
 * matching, enrichment, or multi-charge folding has succeeded.
 */
async function promoteSettledPurchaseIfProven(
  tx: Database,
  input: {
    purchaseId: string | undefined;
    vendorRow: typeof vendor.$inferSelect;
    observation: typeof sourceOrderObservation.$inferSelect;
    candidate: ExtractedOrderCandidate;
    canonOrderId: string | null;
    purchaserId: LedgerPartyId | null;
    eventKey: string;
    actor: ActorContext;
  },
): Promise<void> {
  if (!input.purchaseId) return;
  const targetPurchaseId = parseEntityId("purchase", input.purchaseId);
  const [freshRow] = await readPurchases(repositoryQueries(tx), [
    targetPurchaseId,
  ]);
  if (!freshRow) return;
  const promoted = await resolvePromotedSiblingVendor(tx, {
    vendorRow: input.vendorRow,
    observation: input.observation,
    candidate: input.candidate,
    canonOrderId: input.canonOrderId,
    purchaserId: input.purchaserId,
    targetPurchaseId,
    referenceDate: input.candidate.orderedAt ?? freshRow.date ?? null,
  });
  if (!promoted || freshRow.vendorId === promoted.vendor.id) return;
  await convergeSiblingOrderVendor(tx, {
    existingRow: freshRow,
    incomingVendor: promoted.vendor,
    incomingVendorAccountId: promoted.vendorAccountId,
    provenPurchaserId: input.purchaserId,
    actor: input.actor,
    provenance: buildOrderProvenance(input.eventKey, input.observation.id),
  });
}

function settledPurchaseIdFromOutcome(
  outcome: ReconcilePurchaseOrderResult,
): string | undefined {
  if (
    outcome.kind === "conflict" ||
    outcome.kind === "conservation_mismatch" ||
    outcome.kind === "ambiguous"
  )
    return undefined;
  return "purchaseId" in outcome ? outcome.purchaseId : undefined;
}

async function promoteSettledOutcomeIfProven(
  tx: Database,
  outcome: ReconcilePurchaseOrderResult,
  input: Omit<
    Parameters<typeof promoteSettledPurchaseIfProven>[1],
    "purchaseId"
  >,
): Promise<ReconcilePurchaseOrderResult> {
  const purchaseId = settledPurchaseIdFromOutcome(outcome);
  if (purchaseId) {
    await promoteSettledPurchaseIfProven(tx, { ...input, purchaseId });
  }
  return outcome;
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

function paymentMatchesAccountTender(
  payment: {
    tender?: PaymentTender;
    cardLastFour?: string;
  },
  account: {
    identity: typeof financialAccount.$inferSelect.identity;
    cardNumbers: typeof financialAccount.$inferSelect.cardNumbers;
  },
  evidencedDate: string,
): boolean {
  const isStoredValue = account.identity.kind === "stored_value";
  if (payment.tender === "stored_value") return isStoredValue;
  if (payment.tender === "card" || payment.cardLastFour !== undefined) {
    if (isStoredValue) return false;
    if (payment.cardLastFour) {
      const lastFours = cardLastFoursOn(account.cardNumbers, evidencedDate);
      if (lastFours.length > 0 && !lastFours.includes(payment.cardLastFour))
        return false;
    }
  }
  return true;
}

function parsePaymentChargedOn(chargedAt: string | undefined): string | null {
  if (!chargedAt) return null;
  if (/^\d{4}-\d{2}-\d{2}$/u.test(chargedAt)) return chargedAt;
  const parsed = new Date(chargedAt);
  if (Number.isNaN(parsed.getTime())) return null;
  return householdLocalDate(parsed);
}

async function tryConvergeStatementFirstRefundDate(
  tx: Database,
  input: ExistingOrderPurchaseInput,
  ctx: {
    provenance: AuditProvenance;
    refundPairedIds: ReadonlySet<string>;
  },
): Promise<ReconcilePurchaseOrderResult | null> {
  const {
    observation,
    effectiveVendorId,
    existingRow,
    existingExpenses,
    candidate,
    orderTotalMinor,
    actor,
  } = input;
  const { provenance, refundPairedIds } = ctx;

  if (orderTotalMinor === null || orderTotalMinor >= 0n) {
    return null;
  }

  // `orderedAt` is the original order date and is NEVER a refund issuance
  // timestamp. Derive refund effective date strictly from matching negative
  // payment evidence carrying an explicit `chargedAt`.
  const datedNegativePayments = candidate.payments.flatMap((payment) => {
    const amountMinor = moneyToMinor(payment.amount);
    const evidencedDate = parsePaymentChargedOn(payment.chargedAt);
    if (amountMinor !== orderTotalMinor || !evidencedDate) return [];
    return [{ payment, evidencedDate }];
  });
  if (datedNegativePayments.length === 0) return null;

  const refundPairedCandidates = existingExpenses.filter(
    (e) =>
      !e.future &&
      e.economicRole === "vendor" &&
      refundPairedIds.has(e.id) &&
      e.cost === orderTotalMinor &&
      e.bookingTransactionCode !== null,
  );
  if (refundPairedCandidates.length === 0) return null;

  const q = repositoryQueries(tx);
  const bookingCodes = [
    ...new Set(refundPairedCandidates.map((e) => e.bookingTransactionCode!)),
  ];
  const linkedTxRows = await q
    .select({
      shortcode: financialTransaction.shortcode,
      postedDate: financialTransaction.postedDate,
      transactionDate: financialTransaction.transactionDate,
      accountIdentity: financialAccount.identity,
      accountCardNumbers: financialAccount.cardNumbers,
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
        inArray(financialTransaction.shortcode, bookingCodes),
        notDeleted(financialTransaction),
        ne(financialTransaction.status, "void"),
      ),
    );
  const txByCode = new Map(linkedTxRows.map((row) => [row.shortcode, row]));

  const matchedTargets = new Map<
    string,
    {
      expenseRow: typeof expense.$inferSelect;
      linkedTx: (typeof linkedTxRows)[number];
      evidencedDates: Set<string>;
    }
  >();
  for (const expenseRow of refundPairedCandidates) {
    const linkedTx = txByCode.get(expenseRow.bookingTransactionCode!);
    if (!linkedTx) continue;
    for (const { payment, evidencedDate } of datedNegativePayments) {
      if (
        !paymentMatchesAccountTender(
          payment,
          {
            identity: linkedTx.accountIdentity,
            cardNumbers: linkedTx.accountCardNumbers,
          },
          evidencedDate,
        )
      ) {
        continue;
      }
      const existing = matchedTargets.get(expenseRow.id);
      if (existing) existing.evidencedDates.add(evidencedDate);
      else
        matchedTargets.set(expenseRow.id, {
          expenseRow,
          linkedTx,
          evidencedDates: new Set([evidencedDate]),
        });
    }
  }
  if (matchedTargets.size !== 1) return null;
  const soleMatch = [...matchedTargets.values()][0]!;
  if (soleMatch.evidencedDates.size !== 1) return null;

  const target = soleMatch.expenseRow;
  const linkedTx = soleMatch.linkedTx;
  const evidencedDate = [...soleMatch.evidencedDates][0]!;
  if (target.date === evidencedDate) {
    // Equal-date confirmation on a statement-first allocation aggregate records
    // explicit date provenance so a subsequent conflicting observation cannot
    // rewrite this already-accepted date.
    if (
      target.lineBasis === "allocation" &&
      !(await hasProtectedRefundExpenseDate(tx, target.id))
    ) {
      await withKernelApply(provenance, () =>
        logAuditEntry(tx, actor, {
          entityKind: "expense",
          entityId: target.id,
          action: "update",
          changes: {
            date: {
              from: target.date,
              to: evidencedDate,
            },
          },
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
      reason: "refund_effective_date_converged",
      purchaseId: existingRow.id,
      purchaseShortcode: existingRow.shortcode,
    };
  }

  // Positive bank-fallback provenance: ONLY statement-first allocation
  // aggregates still carrying their bank fallback date with no prior date
  // edit/convergence, Decision, or LedgerSourceClaim may be converged.
  const bankFallbackDate = linkedTx.transactionDate ?? linkedTx.postedDate;
  const isPositiveBankFallback =
    target.lineBasis === "allocation" &&
    (target.date === null ||
      target.date === bankFallbackDate ||
      target.date === linkedTx.postedDate);
  const dateProtected = await hasProtectedRefundExpenseDate(tx, target.id);

  if (!isPositiveBankFallback || dateProtected) {
    await linkObservationToPurchase(
      tx,
      observation,
      existingRow.id,
      effectiveVendorId,
    );
    return {
      kind: "noop",
      reason: "refund_effective_date_preserved",
      purchaseId: existingRow.id,
      purchaseShortcode: existingRow.shortcode,
    };
  }

  const now = new Date();
  await q
    .update(expense)
    .set({ date: evidencedDate, updatedAt: now })
    .where(eq(expense.id, target.id));
  await withKernelApply(provenance, () =>
    logAuditEntry(tx, actor, {
      entityKind: "expense",
      entityId: target.id,
      action: "update",
      changes: {
        date: {
          from: target.date,
          to: evidencedDate,
        },
      },
    }),
  );
  await linkObservationToPurchase(
    tx,
    observation,
    existingRow.id,
    effectiveVendorId,
  );
  await withTransaction(tx, (inner) =>
    refreshPurchaseReadSnapshots(inner, [existingRow.id]),
  );
  return {
    kind: "noop",
    reason: "refund_effective_date_converged",
    purchaseId: existingRow.id,
    purchaseShortcode: existingRow.shortcode,
  };
}

async function hasPostedGrossAllocationsMatchingTotal(
  tx: Database,
  grossAllocs: readonly (typeof financialTransactionAllocation.$inferSelect)[],
  orderTotalMinor: bigint | null,
): Promise<boolean> {
  if (orderTotalMinor === null) return false;
  const positiveAllocs = grossAllocs.filter((a) => a.amountMinor > 0n);
  if (positiveAllocs.length === 0) return false;
  const txIds = [...new Set(positiveAllocs.map((a) => a.transactionId))];
  const postedRows = await repositoryQueries(tx)
    .select({ id: financialTransaction.id })
    .from(financialTransaction)
    .where(
      and(
        inArray(financialTransaction.id, txIds),
        notDeleted(financialTransaction),
        eq(financialTransaction.status, "posted"),
      ),
    );
  const postedIds = new Set(postedRows.map((row) => row.id));
  if (positiveAllocs.some((a) => !postedIds.has(a.transactionId))) {
    return false;
  }
  return sumMinor(positiveAllocs.map((a) => a.amountMinor)) === orderTotalMinor;
}

async function tryHandleFutureEstimateFinalization(
  tx: Database,
  input: ExistingOrderPurchaseInput,
  ctx: {
    provenance: AuditProvenance;
    priorOtherObs: readonly (typeof sourceOrderObservation.$inferSelect)[];
    existingFutureItemLines: readonly (typeof expense.$inferSelect)[];
    grossAllocs: readonly (typeof financialTransactionAllocation.$inferSelect)[];
  },
): Promise<ReconcilePurchaseOrderResult | null> {
  const {
    observation,
    effectiveVendorId,
    vendorRow,
    eventKey,
    scopeDecisions,
    existingRow,
    booking,
    candidate,
    enrichment,
    orderDate,
    orderTotalMinor,
    purchaserId,
    actor,
  } = input;
  const { provenance, priorOtherObs, existingFutureItemLines, grossAllocs } =
    ctx;

  if (
    booking.refund ||
    booking.cancelled ||
    booking.policy.unpriced ||
    booking.lines.length === 0 ||
    existingFutureItemLines.length === 0 ||
    orderTotalMinor === null
  ) {
    return null;
  }

  const canonOrderId = canonicalOrderId(candidate.orderId);
  const matchesOrderId =
    canonOrderId !== null &&
    existingRow.orderId !== null &&
    normalizeOrderKey(existingRow.orderId) === normalizeOrderKey(canonOrderId);
  const hasLineOverlap = existingFutureItemLines.some((e) =>
    booking.lines.some(
      (l) => e.lineKind === l.lineKind && sameLineTitle(e.name, l.title),
    ),
  );
  if (!matchesOrderId && priorOtherObs.length === 0 && !hasLineOverlap) {
    return null;
  }

  // Require verified final evidence before finalizing prospective estimates:
  // either already-posted positive allocations summing to `orderTotalMinor`,
  // or exclusive posted bank proof matching `orderTotalMinor`.
  let bankProof: Awaited<ReturnType<typeof checkOrderBankProof>> = null;
  if (grossAllocs.length > 0) {
    const settledMatches = await hasPostedGrossAllocationsMatchingTotal(
      tx,
      grossAllocs,
      orderTotalMinor,
    );
    if (!settledMatches) return null;
  } else {
    bankProof = await checkOrderBankProof(tx, {
      effectiveVendorId,
      vendorRow,
      candidate,
      booking,
      purchaserId,
      ownPurchaseId: existingRow.id,
      observation,
      eventKey,
    });
    if (
      !bankProof ||
      bankProof.length === 0 ||
      bankProof.some((leg) => leg.tx.status !== "posted") ||
      sumMinor(bankProof.map((leg) => leg.amountMinor)) !== orderTotalMinor
    ) {
      return null;
    }
  }

  const futureLineIds = existingFutureItemLines.map((e) => e.id);
  const [revisionProtection, attributionRows] = await Promise.all([
    loadExpenseRevisionProtection(tx, futureLineIds),
    repositoryQueries(tx)
      .select({ expenseId: expenseAttribution.expenseId })
      .from(expenseAttribution)
      .where(
        and(
          inArray(expenseAttribution.expenseId, futureLineIds),
          notDeleted(expenseAttribution),
        ),
      ),
  ]);
  if (
    existingFutureItemLines.some((e) =>
      revisionProtection.strictProtectedIds.has(e.id),
    )
  ) {
    return null;
  }

  // Protect creation-time household decisions (category, project, notes, or
  // explicit attributions) on prospective estimates so finalization preserves
  // them in place and refuses silent soft-deletion on substitutions.
  const attributedIds = new Set(attributionRows.map((row) => row.expenseId));
  const metadataProtectedIds = new Set(revisionProtection.metadataProtectedIds);
  for (const line of existingFutureItemLines) {
    if (
      line.spendingCategoryId !== null ||
      line.projectId !== null ||
      (line.notes !== null && line.notes.trim() !== "") ||
      attributedIds.has(line.id)
    ) {
      metadataProtectedIds.add(line.id);
    }
  }

  const rewritten = await rewriteOrderExpensesFromRevision(tx, {
    observation,
    eventKey,
    scopeDecisions,
    existingRow,
    existingItemLines: existingFutureItemLines,
    metadataProtectedIds,
    priorOtherObs,
    booking,
    enrichment,
    orderDate,
    orderTotalMinor,
    provenance,
    actor,
  });
  if (!rewritten) return null;

  if (bankProof && bankProof.length > 0) {
    await settleProvenCharges(tx, existingRow.id, bankProof, actor);
  }

  await linkOrderSource(tx, input, { emailLinks: true });
  await withTransaction(tx, (inner) =>
    refreshPurchaseReadSnapshots(inner, [existingRow.id]),
  );
  return {
    kind: "noop",
    reason: "estimated_lines_finalized",
    purchaseId: existingRow.id,
    purchaseShortcode: existingRow.shortcode,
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
    return handleCancelledExistingOrderPurchase(
      tx,
      input,
      incomplete || booking.exchange,
    );
  }

  // Case A0: Already superseded by a newer source-head observation on this Purchase.
  const supersedingObsId = scopeDecisions.supersededByObservationId.get(
    observation.id,
  );
  if (
    supersedingObsId &&
    priorAcceptedObs.some((o) => o.id === supersedingObsId)
  ) {
    await linkObservationToPurchase(
      tx,
      observation,
      existingRow.id,
      effectiveVendorId,
    );
    return {
      kind: "noop",
      reason: "superseded_by_source_head",
      purchaseId: existingRow.id,
      purchaseShortcode: existingRow.shortcode,
    };
  }

  // Refunded observation carrying independent negative payment `chargedAt`
  // evidence may omit `orderedAt` (valid per schema): run refund effective-date
  // convergence BEFORE the `incomplete` early return so `missing_date` does not
  // block convergence.
  if (booking.refund && existingExpenses.length > 0) {
    const { expenseIds: refundPairedIds } = await refundPairedGraphIds(
      tx,
      existingExpenses,
      existingAllocs,
    );
    const refundDateResult = await tryConvergeStatementFirstRefundDate(
      tx,
      input,
      { provenance, refundPairedIds },
    );
    if (refundDateResult) return refundDateResult;
  }

  // Incomplete / identity-only observation onto an existing Purchase:
  // enrich missing header metadata only, never touch existing expenses. An
  // exchange gave money back, so on a booked order it asks below.
  if (incomplete && !(booking.exchange && existingExpenses.length)) {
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
    // Lines this order already booked were moved or deleted since, so booking
    // it again would count its spending twice or undo that change.
    const { rows } = await repositoryQueries(tx).execute<{
      expenseId: string;
    }>(sql`
      SELECT line."expenseId" FROM ${acceptedOrderLinesBoundToSql((id) => sql`${id} = ${existingRow.id}`)} line
      WHERE line."expenseId" IS NOT NULL LIMIT 1`);
    if (rows.length || booking.exchange)
      return linkConflictingOrderSource(tx, input);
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

  if (booking.exchange)
    return (
      (await tryHandleReplayOrCosmeticOrderSource(tx, input, {
        provenance,
        priorOtherObs,
        hasPendingNewProductChoice,
      })) ?? linkConflictingOrderSource(tx, input)
    );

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
      !e.offsetsExpenseId,
  );
  const existingItemLines = grossExpenses.filter(
    (e) =>
      e.lineBasis === "item_line" &&
      !e.future &&
      e.economicRole === "vendor" &&
      !e.offsetsExpenseId,
  );
  const existingFutureItemLines = grossExpenses.filter(
    (e) =>
      e.lineBasis === "item_line" &&
      e.future &&
      e.economicRole === "vendor" &&
      !e.offsetsExpenseId,
  );
  // An open total names no line, so it can only agree with what is recorded.
  if (booking.policy.openTotal) {
    const replayed = await tryHandleReplayOrCosmeticOrderSource(tx, input, {
      provenance,
      priorOtherObs,
      hasPendingNewProductChoice,
    });
    if (replayed) return replayed;
  }
  if (
    booking.policy.openTotal ||
    (recordedLump && existingItemLines.length === 0)
  ) {
    return handleAggregateLumpExistingOrderPurchase(
      tx,
      {
        ...input,
        existingExpenses: grossExpenses,
        existingAllocs: grossAllocs,
      },
      provenance,
      refundPairedIds.size > 0 || refundPairedAllocIds.size > 0,
    );
  }

  // Case D2: Existing Purchase holds only prospective estimated (`future: true`) item lines.
  // Short-circuit to conflict on refusal so we never fall through to replay
  // (`accepted_history_preserved`) or `tryHandleBankProvenOrderRevision` (which
  // would insert duplicate actual lines alongside protected future estimates).
  if (
    !recordedLump &&
    existingItemLines.length === 0 &&
    existingFutureItemLines.length > 0 &&
    grossExpenses.length === existingFutureItemLines.length
  ) {
    const finalizedResult = await tryHandleFutureEstimateFinalization(
      tx,
      input,
      {
        provenance,
        priorOtherObs,
        existingFutureItemLines,
        grossAllocs,
      },
    );
    if (finalizedResult) return finalizedResult;
    return linkConflictingOrderSource(tx, input);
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
    const incomingFacts = JSON.stringify(originalItemFacts(candidate));
    const priorEquivalent = priorOtherObs.some((p) => {
      const pc = p.extraction.candidate;
      return (
        pc !== undefined &&
        pc !== null &&
        JSON.stringify(originalItemFacts(pc)) === incomingFacts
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
  const existingItemizedTotal =
    existingItemLines.length > 0
      ? sumMinor(existingItemLines.map((e) => e.cost!))
      : null;

  if (
    incomingPaymentSig !== null &&
    orderTotalMinor !== null &&
    existingItemizedTotal === orderTotalMinor &&
    priorOtherObs.some((p) => {
      const pc = p.extraction.candidate;
      return (
        !!pc?.payments.length &&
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
    candidate: ExtractedOrderCandidate;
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

  if (booking.cancelled || booking.restatesOrder)
    return awaitOrderPurchase(tx, observation, effectiveVendorId);

  const incomplete = isIncompleteOrderBooking(booking);

  const displayLabel =
    candidate.lines.length === 1
      ? candidate.lines[0]!.title.slice(0, 200)
      : vendorRow.name;
  const notes = booking.dateFromReceipt ? RECEIPT_DATE_NOTE : null;
  const provenance = buildOrderProvenance(eventKey, observation.id);

  const createdPurchase = await repositoryTransaction(tx, async (innerTx) =>
    insertPurchaseWithIdentity(innerTx, {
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
      defaultOutingId: scopeDecisions.headerDefaultOutingId,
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
      changes: createdMoneyChanges("purchase", createdPurchase),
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
    createdExpenseIds.push(
      ...(await bookOrderExpenses(tx, {
        aggregateName: candidate.merchant ?? vendorRow.name,
        orderTotalMinor,
        receiptProducts,
        purchaseId: createdPurchase.id,
        date: orderDate,
        defaultTrade: createdPurchase.defaultTrade,
        booking,
        eventKey,
        observationId: observation.id,
        lineChoices: scopeDecisions.lineChoices,
        actor,
      })),
    );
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
    : nothingAttached();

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
    observationDate?: string | null;
  },
): Promise<
  | { kind: "member_deleted" }
  | { kind: "reimport"; priorPurchaseId: PurchaseId }
  | {
      kind: "resolved";
      linkedPurchaseId: PurchaseId | null;
      isImplicit: boolean;
    }
> {
  const {
    observation,
    priorScopeObservations,
    aliasPurchaseIdRaw,
    scopeDecisions,
    observationDate = null,
  } = input;
  const q = repositoryQueries(tx);
  let linkedPurchaseId: PurchaseId | null = scopeDecisions.explicitPurchaseId;
  let isImplicit = false;

  const reimportIds = scopeDecisions.reimportPurchases
    .filter((r) => r.observationId === observation.id)
    .map((r) => r.purchaseId);

  const outsideReuseWindow = (purchaseDate: string | null): boolean =>
    observationDate !== null &&
    purchaseDate !== null &&
    Math.abs(plainDateDaysBetween(purchaseDate, observationDate)) >
      ORDER_ID_REUSE_DAYS;

  if (!linkedPurchaseId && !scopeDecisions.explicitPurchaseNone) {
    const candidateLinks: Array<{ id: string; implicit: boolean }> = [
      ...reimportIds.map((id) => ({ id, implicit: false })),
      ...(observation.purchaseId
        ? [{ id: observation.purchaseId, implicit: false }]
        : []),
      ...priorScopeObservations.flatMap((o) =>
        o.purchaseId ? [{ id: o.purchaseId, implicit: true }] : [],
      ),
      ...(aliasPurchaseIdRaw
        ? [{ id: aliasPurchaseIdRaw, implicit: false }]
        : []),
    ];
    for (const candidateLink of candidateLinks) {
      const canonical = parseEntityId(
        "purchase",
        await resolveCanonicalEntityId(tx, candidateLink.id),
      );
      const [live] = await q
        .select({ id: purchase.id, date: purchase.date })
        .from(purchase)
        .where(and(eq(purchase.id, canonical), notDeleted(purchase)))
        .limit(1);
      if (live) {
        if (candidateLink.implicit && outsideReuseWindow(live.date)) {
          continue;
        }
        linkedPurchaseId = live.id;
        isImplicit = candidateLink.implicit;
        break;
      }
    }
  }

  // Member-deleted Purchase protection: if a prior observation (or prior
  // reimport replacement) in this order scope points to a soft-deleted
  // Purchase that was NOT merged into a live Purchase, never silently
  // re-create a new Purchase unless an explicit `reimport` Decision authorizes
  // replacing that exact deleted Purchase.
  if (!linkedPurchaseId) {
    const directDeletedIds = new Set<string>(
      [...reimportIds, observation.purchaseId].filter(
        (id): id is PurchaseId => id !== null,
      ),
    );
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
          date: purchase.date,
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
          (row) =>
            row &&
            row.deletedAt !== null &&
            row.mergedIntoId === null &&
            (directDeletedIds.has(row.id) || !outsideReuseWindow(row.date)),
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

  return { kind: "resolved", linkedPurchaseId, isImplicit };
}

/** The store printed this order number before, on a clearly other day. */
const orderNumberReused = (observationId: string) => ({
  kind: "conflict" as const,
  reason: "order_id_reused_outside_window",
  observationId,
  gaps: [
    makeGap(
      "decision",
      "This Vendor and printed order ID already have a Purchase outside the reuse window. Confirm whether the two orders are distinct before booking.",
      "purchaseEvent.order.order-id-reuse-conflict",
    ),
  ],
});

async function loadObservationReconcileContext(
  tx: Database,
  observation: typeof sourceOrderObservation.$inferSelect,
  { askedPurchaseId, distinctFrom }: ReviewedOrderOptions = {},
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
          .select({
            id: email.id,
            shortcode: email.shortcode,
            receivedAt: email.receivedAt,
          })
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
    orderObservationsNaming(tx, identityKeysToSearch, [
      observation.ledgerPartyId,
    ]),
    candidate.sourceEvent === mailEvent.enum.cancelled
      ? Promise.resolve(null)
      : purchaseForOrderAliases(tx, candidate.orderAliases).catch(
          (error: unknown) => {
            if (
              error instanceof AppError &&
              error.reason === "EXTERNAL_ID_CONFLICT"
            )
              return error;
            throw error;
          },
        ),
  ]);
  if (aliasPurchaseIdRaw instanceof AppError)
    return {
      kind: "conflict" as const,
      reason: "order_alias_conflict",
      observationId: observation.id,
      gaps: [
        makeGap(
          "decision",
          aliasPurchaseIdRaw.message,
          "purchaseEvent.order.alias-conflict",
        ),
      ],
    };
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
        .for("share")
        .then((rows) => rows[0] ?? null)
    : null;

  // A cancellation books nothing, so it may still reach an undone order.
  const undone =
    candidate.sourceEvent === mailEvent.enum.cancelled
      ? null
      : await matchUndoneOrder(tx, {
          vendorIds: [
            effectiveVendorId,
            observation.vendorId,
            ...siblingVendorIds,
          ],
          ledgerPartyId: observation.ledgerPartyId,
          candidate,
          booking: orderBookingInput(effectiveObs, {
            purchaseDate: null,
            receivedAt: linkedEmail?.receivedAt ?? null,
          }),
          hasMemberTarget:
            scopeDecisions.explicitPurchaseId !== null ||
            scopeDecisions.explicitPurchaseNone,
          linkedPurchaseId: observation.purchaseId ?? askedPurchaseId ?? null,
          distinctFrom,
        });
  if (undone === "reused") return orderNumberReused(observation.id);
  if (undone === "undone")
    return { kind: "noop" as const, reason: ITEMIZATION_UNDONE };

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
    candidate: ExtractedOrderCandidate;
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

function orderMatchPurchaseId(match: OrderMatchDecision): string | null {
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
  promotedSiblingTarget = false,
): Promise<ReconcilePurchaseOrderResult> {
  if (
    !target ||
    !observation.ledgerPartyId ||
    (target.vendorId !== observation.vendorId && !promotedSiblingTarget) ||
    target.lifecycleDisposition === "cancelled" ||
    normalizeOrderKey(target.orderId ?? "") !== proof.orderRef ||
    (observation.purchaseId && observation.purchaseId !== target.id)
  ) {
    return { kind: "noop", reason: "awaiting_shipment_invoice_order" };
  }
  if (promotedSiblingTarget) {
    const capacity = (await buildPurchaseCapacities(tx, [target], 1)).get(
      target.id,
    );
    if (!capacity || capacity.purchaserId !== observation.ledgerPartyId) {
      return { kind: "noop", reason: "awaiting_shipment_invoice_order" };
    }
  }
  const scope = await orderObservationsNaming(tx, [
    `order:vendor:${target.vendorId}:${proof.orderRef}`,
    `order-identity:${target.vendorId}:${proof.orderRef}`,
    ...(target.vendorId !== observation.vendorId
      ? [
          `order:vendor:${observation.vendorId}:${proof.orderRef}`,
          `order-identity:${observation.vendorId}:${proof.orderRef}`,
        ]
      : []),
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

type ReviewedOrderOptions = Pick<
  ReconcilePurchaseOrderOptions,
  "placeholderId" | "askedPurchaseId" | "distinctFrom" | "recordLumpReplacement"
>;

async function reconcileOrderObservationTarget(
  tx: Database,
  observationId: string,
  actor: ActorContext,
  windowDays: number,
  /** Set when a bank charge, not the observation, started this reconcile. */
  bankTrigger?: { bankTransactionId: string },
  options: ReviewedOrderOptions = {},
): Promise<ReconcilePurchaseOrderResult> {
  const loaded = await loadReconcilableObservation(tx, observationId);
  if (loaded.kind === "noop") return loaded;
  const { observation } = loaded;

  const ctx = await loadObservationReconcileContext(tx, observation, options);
  if (ctx.kind !== "ready") return ctx;
  const invoice =
    observation.extraction.status === "ready"
      ? shipmentCharge(ctx.candidate)
      : null;
  if (invoice) {
    if (ctx.scopeDecisions.explicitPurchaseNone)
      return { kind: "noop", reason: "shipment_invoice_explicit_target" };
    let owner = await findVendorOrderOwner(tx, {
      vendorId: ctx.effectiveVendorId,
      orderId: invoice.orderRef,
    });
    let promotedSiblingTarget = false;
    if (owner.kind === "none") {
      const siblingOwner = await findPromotedSiblingOrderOwner(tx, {
        vendorRow: ctx.vendorRow,
        orderId: invoice.orderRef,
        purchaserId: observation.ledgerPartyId,
      });
      if (siblingOwner.kind !== "none") {
        owner = siblingOwner;
        promotedSiblingTarget = siblingOwner.kind === "one";
      }
    }
    const observationDate =
      orderBookingInput(ctx.effectiveObs, {
        purchaseDate: null,
        receivedAt: ctx.linkedEmail?.receivedAt ?? null,
      }).date ?? null;
    const linked = await resolveLinkedPurchaseForObservation(tx, {
      observation,
      priorScopeObservations: ctx.priorScopeObservations,
      aliasPurchaseIdRaw: ctx.aliasPurchaseIdRaw,
      scopeDecisions: ctx.scopeDecisions,
      observationDate,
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
      promotedSiblingTarget,
    );
  }
  return reconcileRegularOrderObservationTarget(
    tx,
    observation,
    ctx,
    actor,
    windowDays,
    bankTrigger,
    options,
  );
}

async function reviewOrderMatch(
  tx: Database,
  observation: typeof sourceOrderObservation.$inferSelect,
  ctx: Extract<
    Awaited<ReturnType<typeof loadObservationReconcileContext>>,
    { kind: "ready" }
  >,
  purchaserId: LedgerPartyId | null,
  match: Extract<OrderMatchDecision, { kind: "ambiguous" }>,
): Promise<ReconcilePurchaseOrderResult> {
  const { linkedEmail, vendorRow, eventKey } = ctx;
  // Observations are immutable internal evidence, without member-facing shortcodes.
  // Anchor the choice to the source Email or Vendor, never an arbitrary candidate.
  const dedupeKey = `order:purchase:${observation.id}`;
  const choices = match.candidates.toSorted((a, b) => a.id.localeCompare(b.id));
  const key = digestValue({
    observation: observation.id,
    checksum: observation.checksum,
    eventKey,
    fingerprint: observation.contentFingerprint,
    reason: match.reason,
    choices: choices.map((c) => [
      c.id,
      c.purchaserId,
      c.vendorId,
      c.vendorAccountId,
      c.date,
      c.orderId,
      c.statedTotal?.toString(),
      c.lumpCostMinor?.toString(),
      c.itemizedTotalMinor?.toString(),
      c.settledMinor.toString(),
      [...c.allocationTransactionIds].sort(),
    ]),
  });
  await upsertNeedsYouQuestion(tx, {
    dedupeKey,
    clusterKey: dedupeKey,
    kind: "duplicate_or_conflict",
    primaryEntity: linkedEmail ? "email" : "vendor",
    primaryEntityId: linkedEmail?.id ?? vendorRow.id,
    primaryShortcode: linkedEmail?.shortcode ?? vendorRow.shortcode,
    memberPartyId: observation.ledgerPartyId ?? purchaserId,
    prompt:
      "Which purchase does this order describe? The others will stay separate.",
    actions: choices.map((row) => ({
      id: `order:${row.shortcode}:${key}`,
      kind: "merge_same" as const,
      label: `Use ${row.shortcode}`,
      payload: {
        observationId: observation.id,
        secondaryEntity: "purchase",
        secondaryId: row.id,
        secondaryShortcode: row.shortcode,
      },
    })),
    metadata: {
      orderChoiceKey: key,
      candidates: choices.map((row) => ({
        entity: "purchase",
        id: row.id,
        shortcode: row.shortcode,
        label: row.date,
      })),
    },
  });
  return {
    kind: "ambiguous",
    orderChoice: { key },
    observationId: observation.id,
    candidatePurchaseIds: choices.map((row) => row.id),
  };
}

async function matchReceiptPayment(
  tx: Database,
  match: OrderMatchDecision,
  input: Omit<Parameters<typeof checkOrderBankProof>[1], "ownPurchaseId">,
): Promise<OrderMatchDecision> {
  const { payments } = input.candidate;
  const payment = payments[0];
  if (
    match.kind !== "ambiguous" ||
    match.reason !== "multiple_bank_purchases" ||
    payments.length !== 1 ||
    !payment?.cardLastFour ||
    !payment.chargedAt ||
    payment.tender === "stored_value"
  )
    return match;
  const proof = await checkOrderBankProof(tx, {
    ...input,
    ownPurchaseId: null,
  });
  return proof?.length === 1
    ? resolveBankLumpTie(match, proof[0]!.tx.id)
    : match;
}

async function resolveOrderMatchTotalMinor(
  tx: Database,
  booking: ReturnType<typeof orderBookingInput>,
  preLinkedPurchase: typeof purchase.$inferSelect | null,
): Promise<bigint | null> {
  if (booking.totalMinor !== null) return booking.totalMinor;
  if (!isForeignCurrency(booking.sourceCurrency)) return null;
  if (preLinkedPurchase?.statedTotal != null) {
    return preLinkedPurchase.statedTotal;
  }
  if (booking.sourceStatedTotalMinor == null) return null;
  const cached = await getCachedExchangeRate(tx, {
    baseCurrency: booking.sourceCurrency!,
    date: booking.date,
  });
  if (!cached) return null;
  const sourceMajor = sourceMinorToMajor(
    booking.sourceStatedTotalMinor,
    booking.sourceCurrency!,
  );
  return BigInt(Math.round(sourceMajor * cached.rate * 100));
}

const BLOCKING_SETTLEMENT_CONFLICTS = new Set([
  "duplicate_provider_identity",
  "ineligible_bank_lump",
  "bank_lump_conflict",
  "ownership_incompatible",
  "overlapping_already_allocated",
  "payment_total_mismatch",
]);

function mapBlockedMultiChargePlanOutcome(input: {
  observationId: string;
  plan: OrderSettlementSetOutcome;
  candidates: readonly SettlementCandidateCharge[];
  existingSurvivor: { row: typeof purchase.$inferSelect } | null;
}): ReconcilePurchaseOrderResult | null {
  const { observationId, plan, candidates, existingSurvivor } = input;
  const hasPlausibleBankLump = candidates.some(
    (c) =>
      c.allocation.kind === "bank_lump" &&
      !c.allocation.lump.isDistinctFromOrder &&
      !c.isDistinctFromOrder &&
      !c.hasRemovedSettlement,
  );
  if (
    plan.kind === "conflict" &&
    (BLOCKING_SETTLEMENT_CONFLICTS.has(plan.reason) ||
      (plan.reason === "capacity_mismatch" &&
        (existingSurvivor === null || hasPlausibleBankLump)))
  ) {
    return {
      kind: "conflict",
      reason: plan.reason,
      observationId,
      purchaseId: existingSurvivor?.row.id,
      purchaseShortcode: existingSurvivor?.row.shortcode,
      gaps: [
        makeGap(
          "decision",
          plan.detail ?? plan.reason,
          "purchaseEvent.payment.settlement-set-conflict",
        ),
      ],
    };
  }
  if (plan.kind === "ambiguous") {
    const ambTxIds = new Set(plan.candidateTransactionIds);
    const related = new Set<string>();
    const remaining = new Set<string>();
    for (const candidate of candidates) {
      if (candidate.allocation.kind !== "bank_lump") continue;
      const id = candidate.allocation.lump.purchaseId;
      (ambTxIds.has(candidate.id) ? related : remaining).add(id);
    }
    if (related.size > 0 || hasPlausibleBankLump || existingSurvivor !== null) {
      const candidatePurchaseIds = [
        ...new Set([
          ...(existingSurvivor ? [existingSurvivor.row.id] : []),
          ...related,
          ...remaining,
        ]),
      ];
      return {
        kind: "ambiguous",
        observationId,
        candidatePurchaseIds,
      };
    }
  }
  // Never fall through to `create_new` when an unresolved plausible bank lump
  // already covers one of the receipt's legs — creating a new Purchase would
  // duplicate live spending until (or forever if) the remaining legs arrive.
  if (
    plan.kind === "incomplete" &&
    existingSurvivor === null &&
    hasPlausibleBankLump
  ) {
    return {
      kind: "conflict",
      reason: plan.reason,
      observationId,
      gaps: [
        makeGap(
          "decision",
          plan.detail ??
            "A statement Purchase already covers part of this multi-charge order. Waiting for complete settlement evidence before booking.",
          "purchaseEvent.payment.settlement-set-hold",
        ),
      ],
    };
  }
  return null;
}

async function tryReconcileMultiChargeOrderSettlementSet(
  tx: Database,
  input: {
    observation: typeof sourceOrderObservation.$inferSelect;
    effectiveVendorId: VendorId;
    vendorRow: typeof vendor.$inferSelect;
    eventKey: string;
    scopeDecisions: OrderScopeDecisions;
    candidate: ExtractedOrderCandidate;
    booking: ReturnType<typeof orderBookingInput>;
    match: OrderMatchDecision;
    canonOrderId: string | null;
    vendorAccountId: EntityId<"vendorAccount"> | null;
    purchaserId: LedgerPartyId | null;
    purchaserOverrideId: LedgerPartyId | null;
    graph: Awaited<ReturnType<typeof loadOrderCandidateGraph>>;
    windowDays: number;
    actor: ActorContext;
    bankTrigger?: { bankTransactionId: string };
    distinctFrom?: readonly PurchaseId[];
  },
): Promise<ReconcilePurchaseOrderResult | null> {
  const {
    observation,
    effectiveVendorId,
    vendorRow,
    eventKey,
    scopeDecisions,
    candidate,
    booking,
    match,
    canonOrderId,
    vendorAccountId,
    purchaserId,
    purchaserOverrideId,
    graph,
    windowDays,
    actor,
    bankTrigger,
  } = input;

  if (
    candidate.payments.length < 2 ||
    booking.cancelled ||
    booking.exchange ||
    isIncompleteOrderBooking(booking) ||
    booking.policy.unpriced ||
    isForeignCurrency(booking.sourceCurrency) ||
    (match.kind !== "existing_order" && match.kind !== "create_new")
  ) {
    return null;
  }

  let existingSurvivor: BankOrderSetFoldInput["existingSurvivor"] = null;
  if (match.kind === "existing_order") {
    const anchoredRow = graph.purchaseRowById.get(match.purchase.id) ?? null;
    if (
      !anchoredRow ||
      !match.purchase.hasItemizedLines ||
      anchoredRow.lifecycleDisposition !== "active"
    ) {
      return null;
    }
    existingSurvivor = {
      row: anchoredRow,
      expenses: graph.expensesByPurchase.get(anchoredRow.id) ?? [],
      allocs: graph.allocsByPurchase.get(anchoredRow.id) ?? [],
    };
  }

  const evaluated = await evaluateOrderSettlementSetForObservation(tx, {
    observation,
    effectiveVendorId,
    vendorRow,
    eventKey,
    booking,
    candidate,
    purchaserId,
    existingSurvivor,
    requiredTransactionId: bankTrigger?.bankTransactionId,
    distinctFrom: input.distinctFrom,
  });

  if (
    evaluated.plan.kind === "proved" &&
    evaluated.orderDate &&
    evaluated.orderTotalMinor !== null
  ) {
    return foldBankOrderSet(tx, {
      windowDays,
      observation,
      effectiveVendorId,
      vendorRow,
      eventKey,
      scopeDecisions,
      vendorAccountId,
      purchaserId,
      purchaserOverrideId,
      canonOrderId,
      booking,
      candidate,
      orderDate: evaluated.orderDate,
      orderTotalMinor: evaluated.orderTotalMinor,
      existingSurvivor,
      plan: evaluated.plan,
      actor,
    });
  }

  return mapBlockedMultiChargePlanOutcome({
    observationId: observation.id,
    plan: evaluated.plan,
    candidates: evaluated.loaded.candidates,
    existingSurvivor,
  });
}

class SiblingRefusalRollback extends Error {
  readonly outcome: ReconcilePurchaseOrderResult;
  constructor(outcome: ReconcilePurchaseOrderResult) {
    super("sibling_refusal_rollback");
    this.outcome = outcome;
  }
}

async function runWithSiblingRollback(
  tx: Database,
  needsRollback: boolean,
  run: (targetTx: Database) => Promise<ReconcilePurchaseOrderResult>,
): Promise<ReconcilePurchaseOrderResult> {
  if (!needsRollback) return run(tx);
  try {
    return await withTransactionDatabase(tx, async (savepoint) => {
      const outcome = await run(savepoint);
      if (
        outcome.kind === "conflict" ||
        outcome.kind === "conservation_mismatch" ||
        outcome.kind === "ambiguous"
      )
        throw new SiblingRefusalRollback(outcome);
      return outcome;
    });
  } catch (error) {
    if (error instanceof SiblingRefusalRollback) return error.outcome;
    throw error;
  }
}

function receiptTargetConflict(
  observationId: string,
  reason: string,
): ReconcilePurchaseOrderResult {
  return {
    kind: "conflict",
    reason,
    observationId,
    gaps: [makeGap("decision", reason, "purchaseEvent.order.receipt-target")],
  };
}

async function loadPreLinkedOrderState(
  tx: Database,
  input: {
    observation: typeof sourceOrderObservation.$inferSelect;
    effectiveObs: typeof sourceOrderObservation.$inferSelect & {
      orderVendorId: VendorId;
    };
    priorScopeObservations: readonly (typeof sourceOrderObservation.$inferSelect)[];
    aliasPurchaseIdRaw: string | null;
    scopeDecisions: OrderScopeDecisions;
    linkedEmail: { receivedAt: Date | null } | null;
  },
) {
  const observationDate =
    orderBookingInput(input.effectiveObs, {
      purchaseDate: null,
      receivedAt: input.linkedEmail?.receivedAt ?? null,
    }).date ?? null;
  const linkedResult = await resolveLinkedPurchaseForObservation(tx, {
    observation: input.observation,
    priorScopeObservations: input.priorScopeObservations,
    aliasPurchaseIdRaw: input.aliasPurchaseIdRaw,
    scopeDecisions: input.scopeDecisions,
    observationDate,
  });
  if (linkedResult.kind === "member_deleted") {
    return { kind: "member_deleted" as const };
  }
  const reimportPriorPurchaseId =
    linkedResult.kind === "reimport" ? linkedResult.priorPurchaseId : null;
  const linkedPurchaseId =
    linkedResult.kind === "resolved" ? linkedResult.linkedPurchaseId : null;
  const linkedPurchaseIsImplicit =
    linkedResult.kind === "resolved" ? linkedResult.isImplicit : false;
  const preLinkedPurchase = linkedPurchaseId
    ? await readPurchases(repositoryQueries(tx), [linkedPurchaseId]).then(
        (rows) => rows[0] ?? null,
      )
    : null;
  return {
    kind: "ready" as const,
    reimportPriorPurchaseId,
    linkedPurchaseId,
    linkedPurchaseIsImplicit,
    preLinkedPurchase,
  };
}

async function replayWaitingOrderCancellations(
  tx: Database,
  input: {
    effectiveVendorId: VendorId;
    siblingVendorIds: readonly VendorId[];
    canonOrderId: string;
    targetPurchaserId: LedgerPartyId | null;
    excludeObservationId: string;
    actor: ActorContext;
    windowDays: number;
  },
): Promise<void> {
  const normKey = normalizeOrderKey(input.canonOrderId);
  if (!normKey) return;
  const vendorIds = [
    ...new Set([input.effectiveVendorId, ...input.siblingVendorIds]),
  ];
  const scopeKeys = vendorIds.flatMap((vendorId) => [
    `order:vendor:${vendorId}:${normKey}`,
    `order-identity:${vendorId}:${normKey}`,
  ]);
  const waiting = await repositoryQueries(tx)
    .select()
    .from(sourceOrderObservation)
    .where(
      and(
        isNull(sourceOrderObservation.purchaseId),
        ne(sourceOrderObservation.id, input.excludeObservationId),
        sql`${sourceOrderObservation.extraction}->'candidate'->>'sourceEvent' IN (${mailEvent.enum.cancelled}, ${mailEvent.enum.refunded})`,
        or(
          arrayOverlaps(sourceOrderObservation.factKeys, scopeKeys),
          and(
            inArray(sourceOrderObservation.vendorId, vendorIds),
            matchingOrderIdSql(
              sql`${sourceOrderObservation.extraction}->'candidate'->>'orderId'`,
              sql`${input.canonOrderId}`,
            ),
          ),
        ),
        sql`NOT ${hasNewerOrderSource(sql`${sourceOrderObservation}`)}`,
        sql`NOT EXISTS (
          SELECT 1 FROM "DecisionCurrentState" d
          WHERE (
            d.channel = ${decisionChannel.enum.assignment}
            AND d.field LIKE 'source-head:%'
            AND d.kind = ${decisionKind.enum.set}
            AND jsonb_exists(d.value->'supersedes', ${sourceOrderObservation.id}::text)
          ) OR (
            d.subject = 'sourceOrderObservation:' || ${sourceOrderObservation.id}::text
            AND d.channel = ${decisionChannel.enum.rejection}
            AND d.kind = ${decisionKind.enum.reject}
          )
        )`,
      ),
    )
    .orderBy(sourceOrderObservation.createdAt, sourceOrderObservation.id);
  for (const cancelObs of waiting) {
    if (isBrowserReviewHeld(cancelObs.extraction)) continue;
    if (
      !arePurchasersCompatible(cancelObs.ledgerPartyId, input.targetPurchaserId)
    )
      continue;
    await reconcileOrderObservationTarget(
      tx,
      cancelObs.id,
      input.actor,
      input.windowDays,
    );
  }
}

async function filterIncompatibleCancellationPreLink(
  tx: Database,
  input: {
    observation: typeof sourceOrderObservation.$inferSelect;
    preLinkedPurchase: typeof purchase.$inferSelect | null;
    incomingPurchaserId: LedgerPartyId | null;
  },
): Promise<typeof purchase.$inferSelect | null> {
  const { observation, preLinkedPurchase, incomingPurchaserId } = input;
  if (
    !preLinkedPurchase ||
    observation.purchaseId === preLinkedPurchase.id ||
    incomingPurchaserId === null
  ) {
    return preLinkedPurchase;
  }
  const q = repositoryQueries(tx);
  const preBoundSql = acceptedOrdersBoundToSql(
    (purchaseId) => sql`${purchaseId} = ${preLinkedPurchase.id}::uuid`,
  );
  const [preVa, preObs] = await Promise.all([
    preLinkedPurchase.vendorAccountId
      ? q
          .select({ ledgerPartyId: vendorAccount.ledgerPartyId })
          .from(vendorAccount)
          .where(eq(vendorAccount.id, preLinkedPurchase.vendorAccountId))
          .limit(1)
          .then((rows) => rows[0] ?? null)
      : Promise.resolve(null),
    q
      .select({
        id: sql<string>`bound_obs.id`,
        ledgerPartyId: sql<LedgerPartyId | null>`bound_obs."ledgerPartyId"`,
      })
      .from(sql`${preBoundSql} bound_obs`),
  ]);
  const prePurchasers = [
    preLinkedPurchase.purchaserOverrideId,
    preVa?.ledgerPartyId ?? null,
    ...preObs
      .filter((o) => o.id !== observation.id)
      .map((o) => o.ledgerPartyId),
  ].filter((id): id is LedgerPartyId => id !== null);
  return prePurchasers.some(
    (party) => !arePurchasersCompatible(party, incomingPurchaserId),
  )
    ? null
    : preLinkedPurchase;
}

async function reconcileCancellationOrderTarget(
  tx: Database,
  input: {
    observation: typeof sourceOrderObservation.$inferSelect;
    effectiveVendorId: VendorId;
    eventKey: string;
    canonOrderId: string | null;
    scopeDecisions: OrderScopeDecisions;
    matchedPurchaseRow: typeof purchase.$inferSelect | null;
    graph: Awaited<ReturnType<typeof loadOrderCandidateGraph>>;
    priorScopeObservations: readonly (typeof sourceOrderObservation.$inferSelect)[];
    incomingPurchaserId: LedgerPartyId | null;
    booking: ReturnType<typeof orderBookingInput>;
    candidate: ExtractedOrderCandidate;
    actor: ActorContext;
  },
): Promise<ReconcilePurchaseOrderResult> {
  const q = repositoryQueries(tx);
  const {
    observation,
    effectiveVendorId,
    eventKey,
    canonOrderId,
    scopeDecisions,
    matchedPurchaseRow,
    graph,
    priorScopeObservations,
    incomingPurchaserId,
    booking,
    candidate,
    actor,
  } = input;
  const [rejectionRow] = await q
    .select({ id: decisionCurrentState.decisionId })
    .from(decisionCurrentState)
    .where(
      and(
        eq(
          decisionCurrentState.subject,
          `sourceOrderObservation:${observation.id}`,
        ),
        eq(decisionCurrentState.channel, "rejection"),
        eq(decisionCurrentState.kind, "reject"),
      ),
    )
    .limit(1);
  if (rejectionRow) {
    return { kind: "noop", reason: "rejected_observation" };
  }
  const newerSameSource = observation.sourceExternalKey
    ? await q
        .select({ id: sourceOrderObservation.id })
        .from(sourceOrderObservation)
        .where(
          and(
            eq(sourceOrderObservation.id, observation.id),
            hasNewerOrderSource(sql`${sourceOrderObservation}`),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null)
    : null;
  if (
    newerSameSource ||
    scopeDecisions.supersededByObservationId.has(observation.id)
  ) {
    return { kind: "noop", reason: "superseded_by_source_head" };
  }
  const [globalSupersedeRow] = await q
    .select({ id: decisionCurrentState.decisionId })
    .from(decisionCurrentState)
    .where(
      and(
        eq(decisionCurrentState.channel, "assignment"),
        sql`${decisionCurrentState.field} LIKE 'source-head:%'`,
        eq(decisionCurrentState.kind, "set"),
        sql`jsonb_exists(${decisionCurrentState.value}->'supersedes', ${observation.id}::text)`,
      ),
    )
    .limit(1);
  if (globalSupersedeRow) {
    return { kind: "noop", reason: "superseded_by_source_head" };
  }

  let cancelTarget = matchedPurchaseRow;
  if (cancelTarget) {
    const targetCandidate = graph.matchCandidates.find(
      (c) => c.id === cancelTarget!.id,
    );
    const targetNormOrderId = normalizeOrderKey(cancelTarget.orderId ?? "");
    const incomingNormOrderId = normalizeOrderKey(canonOrderId ?? "");
    const orderMatches =
      observation.purchaseId === cancelTarget.id ||
      (Boolean(incomingNormOrderId) &&
        targetNormOrderId === incomingNormOrderId);
    const targetBoundSql = acceptedOrdersBoundToSql(
      (purchaseId) => sql`${purchaseId} = ${cancelTarget!.id}::uuid`,
    );
    const targetBoundObs = await q
      .select({
        id: sql<string>`bound_obs.id`,
        ledgerPartyId: sql<LedgerPartyId | null>`bound_obs."ledgerPartyId"`,
      })
      .from(sql`${targetBoundSql} bound_obs`);
    const targetObsParties = [
      ...new Set(
        [
          ...(graph.observationsByPurchase.get(cancelTarget.id) ?? []),
          ...targetBoundObs,
        ]
          .filter((o) => o.id !== observation.id)
          .map((o) => o.ledgerPartyId)
          .filter((id): id is LedgerPartyId => id !== null),
      ),
    ];
    const explicitTargetPurchaser =
      targetCandidate?.purchaserId ?? cancelTarget.purchaserOverrideId;
    const purchaserMatches =
      arePurchasersCompatible(explicitTargetPurchaser, incomingPurchaserId) &&
      targetObsParties.every((party) =>
        arePurchasersCompatible(party, incomingPurchaserId),
      );
    if (!orderMatches || !purchaserMatches) {
      cancelTarget = null;
    }
  }
  return handleOrderCancellation(tx, {
    observation,
    effectiveVendorId,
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

function resolveOrderSourceOwnership(input: {
  isCancellationEvent: boolean;
  observation: typeof sourceOrderObservation.$inferSelect;
  scopeDecisions: OrderScopeDecisions;
  vaRow: typeof vendorAccount.$inferSelect | null;
}) {
  const { isCancellationEvent, observation, scopeDecisions, vaRow } = input;
  return {
    vendorAccountId: isCancellationEvent ? null : (vaRow?.id ?? null),
    purchaserId: isCancellationEvent
      ? (observation.ledgerPartyId ?? null)
      : (scopeDecisions.headerPurchaserId ??
        vaRow?.ledgerPartyId ??
        observation.ledgerPartyId ??
        null),
    purchaserOverrideId: isCancellationEvent
      ? null
      : scopeDecisions.headerPurchaserId,
  };
}

const hasIdentifiedReceiptPayments = (
  payments: readonly { tender?: string | null; cardLastFour?: string | null }[],
) =>
  payments.length > 0 &&
  payments.every(
    (payment) =>
      payment.tender === "stored_value" ||
      (payment.tender === "card" && Boolean(payment.cardLastFour)),
  );

const receiptRepairRunSql = sql<boolean>`coalesce(${runTable.input} ? 'receiptRepair', false)`;
const receiptRepairObservationSql = sql<boolean>`coalesce(${sourceOrderObservation.sourceKind} = ${"mail_message"} AND ${receiptRepairRunSql}, false)`;

function loadBoundOrderObservations(tx: Database, purchaseIds: PurchaseId[]) {
  return repositoryQueries(tx)
    .select({
      observation: sourceOrderObservation,
      repair: receiptRepairObservationSql,
    })
    .from(sourceOrderObservation)
    .leftJoin(runTable, eq(runTable.id, sourceOrderObservation.runId))
    .where(inArray(sourceOrderObservation.purchaseId, purchaseIds));
}

async function isReceiptRepairObservation(
  tx: Database,
  observation: typeof sourceOrderObservation.$inferSelect,
) {
  if (observation.sourceKind !== "mail_message" || !observation.runId)
    return false;
  const [run] = await repositoryQueries(tx)
    .select({ repair: receiptRepairRunSql })
    .from(runTable)
    .where(eq(runTable.id, observation.runId));
  return run?.repair === true;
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
  {
    placeholderId,
    distinctFrom,
    recordLumpReplacement,
  }: ReviewedOrderOptions = {},
): Promise<ReconcilePurchaseOrderResult> {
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
  const isCancellationEvent =
    candidate.sourceEvent === mailEvent.enum.cancelled;
  const sourceOwnership = resolveOrderSourceOwnership({
    isCancellationEvent,
    observation,
    scopeDecisions,
    vaRow,
  });
  const preLinkedState = await loadPreLinkedOrderState(tx, {
    observation,
    effectiveObs,
    priorScopeObservations: isCancellationEvent
      ? priorScopeObservations.filter((prior) =>
          arePurchasersCompatible(
            prior.ledgerPartyId,
            sourceOwnership.purchaserId,
          ),
        )
      : priorScopeObservations,
    aliasPurchaseIdRaw: isCancellationEvent ? null : aliasPurchaseIdRaw,
    scopeDecisions,
    linkedEmail,
  });
  if (preLinkedState.kind === "member_deleted") {
    return { kind: "noop", reason: "member_deleted_purchase" };
  }
  const { reimportPriorPurchaseId } = preLinkedState;
  let { linkedPurchaseId, linkedPurchaseIsImplicit, preLinkedPurchase } =
    preLinkedState;

  if (isCancellationEvent) {
    preLinkedPurchase = await filterIncompatibleCancellationPreLink(tx, {
      observation,
      preLinkedPurchase,
      incomingPurchaserId: sourceOwnership.purchaserId,
    });
    if (!preLinkedPurchase) {
      linkedPurchaseId = null;
      linkedPurchaseIsImplicit = false;
    }
  }

  const initialBooking = orderBookingInput(effectiveObs, {
    purchaseDate: preLinkedPurchase?.date ?? null,
    receivedAt: linkedEmail?.receivedAt ?? null,
  });
  const bookingBlock = validateOrderBooking(observation.id, initialBooking);
  if (bookingBlock) return bookingBlock;

  const canonOrderId = canonicalOrderId(candidate.orderId);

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

  const receiptRepair = await isReceiptRepairObservation(tx, observation);
  const provedChargeAnchors = provedOrderChargeAnchors(candidate);
  const graph = await loadOrderCandidateGraph(tx, {
    observation,
    effectiveVendorId,
    eventKey,
    linkedPurchaseId,
    canonOrderId,
    orderDate: initialBooking.date,
    provedChargeAnchors,
    windowDays,
    siblingVendorIds,
    placeholderId,
    distinctFrom,
  });

  const matchTotalMinor = await resolveOrderMatchTotalMinor(
    tx,
    initialBooking,
    preLinkedPurchase,
  );
  const printedPayments =
    receiptRepair &&
    initialBooking.date &&
    hasIdentifiedReceiptPayments(candidate.payments)
      ? orderPaymentReads(candidate.payments, initialBooking.date, candidate)
      : [];

  // Resolve the authoritative order target ONCE using existing identity,
  // 60-day order-ID reuse, orderless itemized, and explicit-target machinery
  // before evaluating multi-charge settlement sets.
  const matchInput: OrderMatchInput = {
    vendorId: effectiveVendorId,
    siblingVendorIds,
    canonicalOrderId: canonOrderId,
    date: initialBooking.date,
    totalMinor: matchTotalMinor,
    sourceCurrency: initialBooking.sourceCurrency,
    payments: candidate.payments,
    provedChargeAnchors,
    provesBankLump: receiptRepair
      ? (lump) => {
          const [id, ...others] = lump.allocationTransactionIds;
          const charge =
            id &&
            graph.allocAccountByTx.get(
              parseEntityId("financialTransaction", id),
            );
          return Boolean(
            id &&
            charge &&
            !others.length &&
            charge.day &&
            charge.postedAmount !== null &&
            charge.postedAmount === lump.settledMinor &&
            completePaymentMatches(printedPayments, [
              {
                id,
                amountMinor: charge.postedAmount,
                occurredAt: new Date(`${charge.day}T12:00:00.000Z`),
                storedValue: charge.storedValue,
                cardLastFours: charge.cardLastFours,
              },
            ])?.length,
          );
        }
      : undefined,
    purchaserId: sourceOwnership.purchaserId,
    linkedPurchaseId,
    linkedPurchaseIsImplicit,
    distinctPurchaseIds: graph.distinctPurchaseIds,
  };
  const observedTarget = matchOrderObservation(
    matchInput,
    graph.matchCandidates,
    windowDays,
    sourceOwnership,
    scopeDecisions.hasExplicitReceiptTarget,
  );
  if (!observedTarget) {
    return receiptTargetConflict(
      observation.id,
      "The selected receipt Purchase is unavailable or distinct.",
    );
  }
  const { purchaserId, purchaserOverrideId, vendorAccountId } = observedTarget;
  const match = await matchReceiptPayment(tx, observedTarget.match, {
    effectiveVendorId,
    vendorRow,
    candidate,
    booking: initialBooking,
    purchaserId,
  });
  if (match.kind === "ambiguous") {
    if (match.reason === "unowned_sibling_order")
      return receiptTargetConflict(
        observation.id,
        purchaserId
          ? "Another store's Purchase has this order number and no owner. Set who bought it, then settle this order again."
          : "This order has no owner, and another store's Purchase has its number. Set who placed this order, then settle it again.",
      );
    return reviewOrderMatch(tx, observation, ctx, purchaserId, match);
  }

  // Recompute booking once matched Purchase is known so existingPurchase.date
  // takes precedence over email receipt time fallback.
  const matchedPurchaseId = orderMatchPurchaseId(match);
  const matchedPurchaseRow = matchedPurchaseId
    ? (graph.purchaseRowById.get(matchedPurchaseId) ?? null)
    : null;

  let booking = initialBooking;
  if (matchedPurchaseRow && matchedPurchaseRow.id !== preLinkedPurchase?.id) {
    booking = orderBookingInput(effectiveObs, {
      purchaseDate: matchedPurchaseRow.date,
      receivedAt: linkedEmail?.receivedAt ?? null,
    });
    const postBlock = validateOrderBooking(observation.id, booking);
    if (postBlock) return postBlock;
  }

  if (outsideBankTriggerScope(bankTrigger, booking.cancelled, match)) {
    return { kind: "noop", reason: "outside_bank_trigger_scope" };
  }

  // Evaluate authoritative multi-charge settlement set against the resolved target
  // (before the partial-lump booking hold, so a complete proved set folds atomically).
  const multiChargeOutcome =
    receiptRepair && !printedPayments.length
      ? null
      : await tryReconcileMultiChargeOrderSettlementSet(tx, {
          observation,
          effectiveVendorId,
          vendorRow,
          eventKey,
          scopeDecisions,
          candidate,
          booking,
          match,
          canonOrderId,
          vendorAccountId,
          purchaserId,
          purchaserOverrideId,
          graph,
          windowDays,
          actor,
          bankTrigger,
          distinctFrom,
        });
  const promotionInput = {
    vendorRow,
    observation,
    candidate,
    canonOrderId,
    purchaserId,
    eventKey,
    actor,
  };
  if (multiChargeOutcome) {
    // A fold has already promoted its survivor and recorded that exact state.
    if (!(
      "settlementFoldId" in multiChargeOutcome &&
      multiChargeOutcome.settlementFoldId
    )) {
      await promoteSettledOutcomeIfProven(
        tx,
        multiChargeOutcome,
        promotionInput,
      );
    }
    if (canonOrderId && settledPurchaseIdFromOutcome(multiChargeOutcome)) {
      await replayWaitingOrderCancellations(tx, {
        effectiveVendorId,
        siblingVendorIds,
        canonOrderId,
        targetPurchaserId: purchaserId,
        excludeObservationId: observation.id,
        actor,
        windowDays,
      });
    }
    return multiChargeOutcome;
  }

  if (
    hasBookedCardLeg(
      matchInput,
      match,
      graph.matchCandidates,
      candidate.payments,
      windowDays,
    )
  ) {
    return receiptTargetConflict(
      observation.id,
      "A statement Purchase may already cover this payment. Confirm the receipt target before booking.",
    );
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

  if (booking.cancelled) {
    const cancelOutcome = await reconcileCancellationOrderTarget(tx, {
      observation,
      effectiveVendorId,
      eventKey,
      canonOrderId,
      scopeDecisions,
      matchedPurchaseRow,
      graph,
      priorScopeObservations,
      incomingPurchaserId: observation.ledgerPartyId ?? null,
      booking,
      candidate,
      actor,
    });
    return promoteSettledOutcomeIfProven(tx, cancelOutcome, promotionInput);
  }

  const result = await (async (): Promise<ReconcilePurchaseOrderResult> => {
    if (
      booking.exchange &&
      matchedPurchaseRow &&
      match.kind !== "existing_order"
    )
      return linkConflictingOrderSource(tx, {
        observation,
        effectiveVendorId,
        existingRow: matchedPurchaseRow,
      });
    switch (match.kind) {
      case "merge_bank_into_itemized": {
        const survivorRow = graph.purchaseRowById.get(match.survivor.id)!;
        const bankDuplicateRow = graph.purchaseRowById.get(
          match.bankDuplicate.id,
        )!;
        const priorAcceptedObs = collectPriorAcceptedObservations(
          survivorRow.id,
          observation,
          graph.observationsByPurchase.get(survivorRow.id) ?? [],
          priorScopeObservations,
          scopeDecisions.reimportPurchases,
        );
        const folded = await foldBankOrder(tx, {
          windowDays,
          observation,
          effectiveVendorId,
          vendorRow,
          eventKey,
          scopeDecisions,
          survivorRow,
          bankDuplicateRow,
          bankDuplicateExpenses:
            graph.expensesByPurchase.get(bankDuplicateRow.id) ?? [],
          bankDuplicateAllocs:
            graph.allocsByPurchase.get(bankDuplicateRow.id) ?? [],
          survivorExpenses: graph.expensesByPurchase.get(survivorRow.id) ?? [],
          survivorAllocs: graph.allocsByPurchase.get(survivorRow.id),
          priorAcceptedObs,
          memberEditedExpenseIds: graph.memberEditedExpenseIds,
          booking,
          candidate,
          enrichment,
          orderDate,
          orderTotalMinor,
          purchaserId,
          actor,
        });
        return promoteSettledOutcomeIfProven(tx, folded, promotionInput);
      }

      case "enrich_bank_purchase": {
        const bankPurchaseRow = graph.purchaseRowById.get(match.purchase.id)!;
        const applyEnrich = async (db: Database, source = observation) => {
          const enriched = await executeEnrichBankPurchase(db, {
            observation: source,
            effectiveVendorId,
            eventKey,
            scopeDecisions,
            bankPurchaseRow,
            bankExpenses:
              graph.expensesByPurchase.get(bankPurchaseRow.id) ?? [],
            bankAllocs: graph.allocsByPurchase.get(bankPurchaseRow.id) ?? [],
            booking,
            candidate,
            enrichment,
            orderDate,
            actor,
          });
          return promoteSettledOutcomeIfProven(db, enriched, {
            ...promotionInput,
            observation: source,
          });
        };
        const needsUndo =
          !placeholderId &&
          booking.lines.length > 0 &&
          !(
            match.purchase.isRetirableBankLump ??
            match.purchase.isReplaceableLump
          );
        if (needsUndo) {
          const recorded = await recordLumpReplacement?.(
            tx,
            {
              observation,
              purchaseId: bankPurchaseRow.id,
              effectiveVendorId,
              eventKey,
              actor,
            },
            (db) => applyEnrich(db, { ...observation }),
          );
          if (recorded) return recorded;
          const undoConflict =
            "Review the existing items, sharing and source links before itemizing. Cubby could not record an undo for this replacement.";
          await linkObservationToPurchase(
            tx,
            observation,
            bankPurchaseRow.id,
            effectiveVendorId,
          );
          return {
            kind: "conflict",
            reason: undoConflict,
            purchaseId: bankPurchaseRow.id,
            purchaseShortcode: bankPurchaseRow.shortcode,
            observationId: observation.id,
            gaps: [makeGap("decision", undoConflict, AGGREGATE_TRANSFER_CAUSE)],
          };
        }
        return applyEnrich(tx);
      }

      case "existing_order": {
        const matchedRow = graph.purchaseRowById.get(match.purchase.id)!;
        return runWithSiblingRollback(
          tx,
          matchedRow.vendorId !== effectiveVendorId,
          async (targetTx) => {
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
            let recordedReplacement = false;
            const handled = await handleExistingOrderPurchase(targetTx, {
              observation,
              effectiveVendorId,
              vendorRow,
              eventKey,
              scopeDecisions,
              hasExplicitTarget,
              existingRow,
              existingExpenses:
                graph.expensesByPurchase.get(existingRow.id) ?? [],
              existingAllocs: graph.allocsByPurchase.get(existingRow.id) ?? [],
              priorAcceptedObs,
              memberEditedExpenseIds: graph.memberEditedExpenseIds,
              isReplaceableLump: match.purchase.isReplaceableLump,
              isRetirableBankLump:
                match.purchase.isRetirableBankLump ??
                match.purchase.isReplaceableLump,
              placeholderId,
              recordLumpReplacement: recordLumpReplacement
                ? async (...args) => {
                    const result = await recordLumpReplacement(...args);
                    recordedReplacement = result !== null;
                    return result;
                  }
                : undefined,
              booking,
              candidate,
              enrichment: existingEnrichment,
              orderDate,
              orderTotalMinor,
              purchaserId,
              actor,
            });
            // The itemization receipt seals this Purchase header. Sibling
            // targeting above handles a vendor move before the receipt.
            return recordedReplacement
              ? handled
              : promoteSettledOutcomeIfProven(
                  targetTx,
                  handled,
                  promotionInput,
                );
          },
        );
      }

      case "create_new": {
        const created = await createNewPurchaseFromOrder(tx, {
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
        return promoteSettledOutcomeIfProven(tx, created, promotionInput);
      }
    }
  })();

  if (
    canonOrderId &&
    (result.kind === "created_from_order" ||
      result.kind === "enriched_bank_purchase" ||
      result.kind === "merged_duplicate" ||
      (result.kind === "noop" && result.purchaseId))
  ) {
    await replayWaitingOrderCancellations(tx, {
      effectiveVendorId,
      siblingVendorIds,
      canonOrderId,
      targetPurchaserId: purchaserId,
      excludeObservationId: observation.id,
      actor,
      windowDays,
    });
  }
  return result;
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
  const windowDays = options?.windowDays ?? ORDER_BANK_MATCH_WINDOW_DAYS;
  return withMoneyLock(db, async (tx) => {
    if (target.kind === "transaction") {
      const result = await reconcileBankTransactionTarget(
        tx,
        target.transactionId,
        actor,
        windowDays,
        options?.settlementReview,
      );
      if (
        !options?.settlementReview &&
        result.kind === "created_from_transaction"
      ) {
        await materializeGroupedDuplicateReviewsForLump(tx, result.purchaseId);
      } else if (
        result.kind === "allocated_existing" &&
        !options?.settlementReview?.probe
      ) {
        await refreshAllocatedOrderReview(
          tx,
          result.purchaseId,
          isDelegatedSettlement(actor),
        );
      }
      return result;
    }
    const result = await reconcileOrderObservationTarget(
      tx,
      target.observationId,
      actor,
      windowDays,
      undefined,
      options,
    );
    if (
      "purchaseId" in result &&
      result.purchaseId &&
      (result.kind === "created_from_order" ||
        result.kind === "enriched_bank_purchase" ||
        result.kind === "noop")
    ) {
      await openGroupedDuplicateSettlementReview(tx, result.purchaseId);
    } else if (result.kind === "allocated_existing") {
      await refreshAllocatedOrderReview(tx, result.purchaseId);
    }
    return result;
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

/** Whether an order could have made this charge: all of it, its tip, the rest
 * or a printed payment. A tip without a price, no date or no card may fit. */
function couldCharge(order: ExtractedOrderCandidate, charge: ChargeMatchRead) {
  const { amountMinor } = charge;
  const cents = (amount?: number | null) => moneyToMinor(amount ?? 0);
  const tips = order.lines.flatMap(({ lineKind, amount }) =>
    lineKind !== "tip" ? [] : [amount === null ? amountMinor : cents(amount)],
  );
  const amounts = [
    cents(order.printedGrandTotal),
    sumMinor(order.lines.map(({ amount }) => cents(amount))),
  ];
  return (order.payments.length ? order.payments : [null]).some((paid) =>
    [order.orderedAt, paid?.chargedAt ?? order.orderedAt].some(
      (day) =>
        [...amounts, cents(paid?.amount)]
          .flatMap((all) => [all, ...tips, ...tips.map((tip) => all - tip)])
          .includes(amountMinor) &&
        matchesPaymentCharge(
          {
            amountMinor,
            chargedAt: day ? new Date(`${day.slice(0, 10)}T12:00:00Z`) : null,
            cardLastFour: paid?.cardLastFour ?? null,
            tender: "unknown",
          },
          charge,
        ),
    ),
  );
}

/**
 * The other Purchases that are charges of this printed order, once each of its
 * `amounts` is exactly one settled charge on the printed card and one of them
 * paid `target`. Two amounts that only add up to the total prove nothing.
 */
export async function planOrderParts(
  tx: Database,
  observation: typeof sourceOrderObservation.$inferSelect,
  input: {
    target: typeof purchase.$inferSelect;
    amounts: readonly bigint[];
    cardLastFour: string;
  },
) {
  const { target, amounts, cardLastFour } = input;
  const unproved = (
    refused: "unclear_evidence" | "needs_member",
    detail: string,
  ) => ({ refused, detail });
  const other = unproved(
    "needs_member",
    "The page prints a tip, but these bank charges and purchases are not provably this order and its tip.",
  );
  const ctx = await loadObservationReconcileContext(tx, observation);
  if (ctx.kind !== "ready") return other;
  if (target.orderId !== null) {
    const scopeVendorIds = [
      ...new Set([
        target.vendorId,
        ctx.effectiveVendorId,
        ...ctx.siblingVendorIds,
      ]),
    ];
    const twins = await repositoryQueries(tx).$count(
      purchase,
      and(
        ne(purchase.id, target.id),
        notDeleted(purchase),
        sql`${purchase.vendorId} IN (
          SELECT ${entityIdentity.id} FROM ${entityIdentity}
          WHERE ${inArray(entityIdentity.id, scopeVendorIds)}
             OR ${inArray(entityIdentity.mergedIntoId, scopeVendorIds)}
        )`,
        matchingOrderIdSql(purchase.orderId, sql`${target.orderId}::text`),
      ),
    );
    if (twins)
      return unproved(
        "needs_member",
        "Another purchase has this order number too, so a member must say which one is the order.",
      );
  }
  const { plan, loaded, orderDate } =
    await evaluateOrderSettlementSetForObservation(tx, {
      ...ctx,
      observation,
      booking: orderBookingInput(ctx.effectiveObs, {
        purchaseDate: null,
        receivedAt: null,
      }),
      candidate: {
        ...ctx.candidate,
        payments: amounts.map((amount) => ({
          amount: minorToMoney(amount),
          tender: "card" as const,
          cardLastFour,
        })),
      },
      purchaserId: resolveOrderSourceOwnership({
        ...ctx,
        observation,
        isCancellationEvent: false,
      }).purchaserId,
      existingSurvivor: null,
      joinInto: target,
    });
  const several = (codes: (string | undefined)[]) =>
    unproved(
      "unclear_evidence",
      `More than one set of bank charges could have paid this order: ${codes.join(", ")}.`,
    );
  if (plan.kind === "ambiguous")
    return several(
      plan.candidateTransactionIds.map(
        (id) => loaded.txById.get(id)?.shortcode,
      ),
    );
  if (plan.kind !== "proved")
    return plan.reason === "missing_matching_charges" ||
      plan.reason === "unposted_or_non_purchase_charge"
      ? unproved(
          "unclear_evidence",
          "The page prints a tip. Its charge or the one for the rest has not settled at the bank, or belongs to another purchase.",
        )
      : other;
  const [accountId, ...accounts] = new Set(
    plan.legs.map((leg) => loaded.txById.get(leg.transactionId)!.accountId),
  );
  if (!accountId || accounts.length) return other;
  // One charge of the whole total says the order was not billed in parts.
  const total = sumMinor([...amounts]);
  const whole = await chargesNear(tx, accountId, total, orderDate!);
  if (whole.length) return several(whole.map(({ shortcode }) => shortcode));
  const purchaseIds = plan.bankLumpsToFold.map((lump) =>
    parseEntityId("purchase", lump.purchaseId),
  );
  if (
    plan.legs.length !== purchaseIds.length ||
    !purchaseIds.includes(target.id)
  )
    return other;
  const orderVendorId = ctx.effectiveVendorId;
  const legIds = plan.legs.map((leg) => leg.transactionId);
  // Every stored copy of another order counts, whatever became of it, but for
  // what is private to another member.
  const copies = await repositoryQueries(tx)
    .select()
    .from(sourceOrderObservation)
    .where(
      and(
        sql`${sourceOrderObservation.vendorId} IN (SELECT id FROM ${entityIdentity} WHERE id = ${orderVendorId} OR "mergedIntoId" = ${orderVendorId})`,
        notPrivateToOthersSql([observation.ledgerPartyId]),
      ),
    );
  if (
    copies.some(
      ({ extraction, extraction: { candidate: rival }, ...copy }) =>
        rival &&
        orderEventKey({ ...copy, extraction, orderVendorId }) !==
          ctx.eventKey &&
        loaded.candidates.some(
          (leg) => legIds.includes(leg.id) && couldCharge(rival, leg),
        ),
    )
  )
    return unproved(
      "unclear_evidence",
      "Another order Cubby knows at this store could have made one of these charges, so a member must say which order it paid.",
    );
  const parts = purchaseIds.filter((id) => id !== target.id);
  // Two of these, or what was merged into them, were said not to be the same, a
  // charge was taken off the other Purchase, or one has another order's page.
  const apart = await repositoryQueries(tx).$count(sql`(
    WITH known AS (SELECT id, COALESCE("mergedIntoId", id) AS "keptId" FROM ${entityIdentity}
      WHERE id = ANY(${uuidArrayParam([...purchaseIds, ...legIds])}) OR "mergedIntoId" = ANY(${uuidArrayParam([...purchaseIds, ...legIds])}))
    SELECT 1 FROM ${decisionCurrentState} WHERE ${eq(decisionCurrentState.kind, "distinct")}
      AND "subjectKey" IN (SELECT id::text FROM known) AND split_part(other, ':', 2) IN (SELECT id::text FROM known)
    UNION ALL SELECT 1 FROM ${financialTransactionAllocation} gone
      JOIN known charge ON charge.id = gone."transactionId" JOIN known was ON was.id = gone."purchaseId"
      JOIN ${financialTransactionAllocation} kept ON kept."transactionId" = charge."keptId" AND kept."purchaseId" <> was."keptId"
      WHERE gone."deletedAt" IS NOT NULL AND ${notDeleted("kept")}
    UNION ALL SELECT 1 FROM ${browserOrderLocator} WHERE "purchaseId" IN (SELECT id FROM known)
      AND "orderKey" LIKE 'order:%' AND "orderKey" <> ${`order:${normalizeOrderKey(ctx.candidate.orderId ?? "")}`}
    UNION ALL SELECT 1 FROM ${entityIdentity} WHERE "mergedIntoId" = ANY(${uuidArrayParam(parts)})) apart`);
  // Undo could not put back what else hangs on a part, or was merged into it.
  if (
    apart ||
    (await hasUnsupportedDonorDependencies(
      tx,
      parts,
      plan.bankLumpsToFold
        .filter((lump) => lump.purchaseId !== target.id)
        .map((lump) => parseEntityId("expense", lump.lumpExpenseId)),
    ))
  )
    return unproved(
      "needs_member",
      "These charges were kept apart before, one of their purchases has another order's page, or the other one has links, stock or merged purchases of its own, so a member must combine them.",
    );
  return { purchaseIds: parts };
}

/**
 * Fold an order's other parts into `target`: their placeholders retire, its own
 * carries the whole total until the caller replaces it with the order's items,
 * and their bank links move over unchanged.
 */
export async function joinOrderParts(
  tx: Database,
  target: { purchaseId: PurchaseId; expenseId: ExpenseId; totalMinor: bigint },
  parts: { purchaseIds: PurchaseId[]; expenseIds: ExpenseId[] },
  actor: ActorContext,
): Promise<void> {
  const q = repositoryQueries(tx);
  const now = new Date();
  await q
    .update(expense)
    .set({ deletedAt: now, updatedAt: now })
    .where(inArray(expense.id, parts.expenseIds));
  await softDeleteEntityRows(tx, "expense", parts.expenseIds, now);
  await q
    .update(expense)
    .set({ cost: target.totalMinor, updatedAt: now })
    .where(eq(expense.id, target.expenseId));
  await withTransaction(tx, async (inner) => {
    for (const id of parts.purchaseIds)
      await foldChargeInto(inner, id, target.purchaseId, actor);
    await refreshPurchaseReadSnapshots(inner, parts.purchaseIds);
  });
  for (const entityId of parts.expenseIds)
    await logAuditEntry(tx, internalStep(actor), {
      entityKind: "expense",
      entityId,
      action: "update",
      changes: {
        deletedAt: { from: null, to: now.toISOString() },
        replacedByItemization: { from: false, to: true },
      },
    });
}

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
  const liveExpenses = await readExpensesOf(q, [keeperId, loserId]);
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
): Promise<boolean> {
  const keeperIsItemized = keeperExpenses.some(
    (e) => e.lineBasis === "item_line",
  );
  if (
    (!keeperIsItemized && !options.allowUnitemizedSurvivor) ||
    loserExpenses.length === 0
  )
    return false;

  const memberEditedIds = await loadProtectedExpenseIds(
    tx,
    loserExpenses.map((e) => e.id),
  );
  if (!isReplaceableBankLumpPurchase(loserExpenses, memberEditedIds))
    return false;
  const [loser] = loserExpenses;
  const loserRole = loser!.economicRole;
  const keeperTotal = sumMinor(
    keeperExpenses
      .filter(
        (e) => !e.future && e.economicRole === loserRole && e.cost !== null,
      )
      .map((e) => e.cost!),
  );
  const loserTotal = loser!.cost ?? 0n;
  if (keeperTotal !== loserTotal && loserTotal !== options.matchTotalMinor)
    return false;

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
  return true;
}

/**
 * Selects the surviving keeper for a member-confirmed Purchase pair merge
 * (preferring itemized `item_line` Purchases, then `orderId`, then non-bank-only
 * records over verified bank-only placeholders, then `primary`).
 *
 * Duplicate bank-lump retirement and any signed settlement adjustment happen
 * atomically inside `mergePurchases`'s whole-set booking plan after
 * `checkPurchaseMergeSet` succeeds, so a refused merge never retires a line.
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
  const inspection = await inspectPurchasesForMerge(tx, [
    input.primary.id,
    input.secondary.id,
  ]);
  const primaryInspected = inspection.byId.get(input.primary.id);
  const secondaryInspected = inspection.byId.get(input.secondary.id);
  const primaryExpenses = primaryInspected?.expenses ?? [];
  const secondaryExpenses = secondaryInspected?.expenses ?? [];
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
  } else if (
    primaryItemLines === secondaryItemLines &&
    Boolean(input.primary.orderId) === Boolean(input.secondary.orderId) &&
    primaryInspected?.verifiedBankOnly === true &&
    secondaryInspected?.verifiedBankOnly === false
  ) {
    keeper = input.secondary;
    loser = input.primary;
  }

  return { keeper, loser };
}

/**
 * Stable Decision slot owning the single signed settlement-adjustment Expense
 * created when merging bank charge(s) whose settled total differs slightly from
 * the order's retained spending. Storing the line id under `purchase:<id>`
 * avoids marking the Expense itself as member-edited while letting re-runs
 * update or retire that exact line without ever adding a second one.
 */
export const SETTLEMENT_ADJUSTMENT_FIELD = "settlement-adjustment";

/**
 * Maximum unexplained USD settlement adjustment allowed during a Purchase merge:
 * reuses `RECONCILIATION_TOLERANCE` ($0.01) so both settlement reconciliation
 * and paperwork reconciliation stay matched without masking real gaps.
 */
export const PURCHASE_MERGE_ADJUSTMENT_TOLERANCE_MINOR = BigInt(
  cents(RECONCILIATION_TOLERANCE),
);

const absMinorBigInt = (value: bigint) => (value < 0n ? -value : value);

async function readSettlementAdjustmentExpenseId(
  tx: Database,
  purchaseId: PurchaseId,
): Promise<ExpenseId | null> {
  const [row] = await repositoryQueries(tx)
    .select({ value: decisionCurrentState.value })
    .from(decisionCurrentState)
    .where(
      and(
        eq(decisionCurrentState.channel, "assignment"),
        eq(decisionCurrentState.subject, `purchase:${purchaseId}`),
        eq(decisionCurrentState.slot, SETTLEMENT_ADJUSTMENT_FIELD),
        eq(decisionCurrentState.kind, "set"),
      ),
    )
    .limit(1);
  const parsed = z.uuid().safeParse(row?.value);
  return parsed.success ? parseEntityId("expense", parsed.data) : null;
}

type MergeAllocationRead = {
  allocation: typeof financialTransactionAllocation.$inferSelect;
  transaction: {
    id: FinancialTransactionId;
    shortcode: string;
    kind: string;
    status: string;
    amount: bigint;
    merchant: string | null;
    rawDescription: string | null;
    postedDate: string | null;
    transactionDate: string | null;
    ledgerTransferId: string | null;
    deletedAt: Date | null;
  };
  account: {
    id: string;
    kind: string;
    deletedAt: Date | null;
  };
};

type MergeStoredValueEvidence = {
  recordedMinor: bigint;
  conflicting: boolean;
  observationsToPublish: (typeof sourceOrderObservation.$inferSelect)[];
};

export type InspectedMergePurchase = {
  purchase: {
    id: PurchaseId;
    shortcode: string;
    vendorId: VendorId;
    orderId: string | null;
    lifecycleDisposition: string;
    date: string | null;
    statedTotal: bigint | null;
    sourceCurrency: string | null;
    sourceStatedTotalMinor: number | null;
    fxStatus: "estimated" | "settled" | "manual" | null;
    vendorAccountId: EntityId<"vendorAccount"> | null;
    purchaserOverrideId: LedgerPartyId | null;
    defaultTrade: (typeof purchase.$inferSelect)["defaultTrade"];
  };
  expenses: (typeof expense.$inferSelect)[];
  allocations: MergeAllocationRead[];
  acceptedObservations: (typeof sourceOrderObservation.$inferSelect)[];
  hasAcceptedOrderSource: boolean;
  existingAdjustmentExpenseId: ExpenseId | null;
  storedValueEvidence: MergeStoredValueEvidence;
  verifiedBankOnly: boolean;
  bankOnlyRefusalReason?: string;
};

export type PurchaseMergeInspection = {
  byId: Map<PurchaseId, InspectedMergePurchase>;
  protectedExpenseIds: Set<string>;
  expenseIdsWithAttachment: Set<string>;
  expenseIdsWithAttribution: Set<string>;
  expenseIdsWithIdentityDecision: Set<string>;
};

const SETTLEMENT_KIND_SET = new Set<string>(purchaseSettlementKinds);

function computeStoredValueEvidenceForPurchase(
  purchaseId: PurchaseId,
  acceptedObservations: readonly (typeof sourceOrderObservation.$inferSelect)[],
  paymentEvidenceRows: readonly (typeof purchasePaymentEvidence.$inferSelect)[],
): MergeStoredValueEvidence {
  const obsIds = new Set(acceptedObservations.map((row) => row.id));
  const ownEvidence = paymentEvidenceRows.filter(
    (row) =>
      row.purchaseId === purchaseId ||
      (row.orderObservationId !== null && obsIds.has(row.orderObservationId)),
  );
  const evidenceByObs = new Map<
    string,
    (typeof purchasePaymentEvidence.$inferSelect)[]
  >();
  const directGroups = new Map<
    string,
    (typeof purchasePaymentEvidence.$inferSelect)[]
  >();
  for (const row of ownEvidence) {
    if (row.orderObservationId !== null) {
      const list = evidenceByObs.get(row.orderObservationId) ?? [];
      list.push(row);
      evidenceByObs.set(row.orderObservationId, list);
    } else {
      const key = row.sourceClaimId ?? "direct";
      const list = directGroups.get(key) ?? [];
      list.push(row);
      directGroups.set(key, list);
    }
  }

  const storedTotals: bigint[] = [];
  const observationsToPublish: (typeof sourceOrderObservation.$inferSelect)[] =
    [];

  for (const rows of directGroups.values()) {
    const stored = sumMinor(
      rows
        .filter((row) => row.tender === "stored_value" && row.amountMinor > 0n)
        .map((row) => row.amountMinor),
    );
    if (stored > 0n) storedTotals.push(stored);
  }

  for (const obs of acceptedObservations) {
    const persisted = evidenceByObs.get(obs.id);
    if (persisted && persisted.length > 0) {
      const stored = sumMinor(
        persisted
          .filter(
            (row) => row.tender === "stored_value" && row.amountMinor > 0n,
          )
          .map((row) => row.amountMinor),
      );
      if (stored > 0n) storedTotals.push(stored);
      continue;
    }
    const candidate = obs.extraction.candidate;
    if (candidate?.currency === "USD" && candidate.payments.length > 0) {
      const stored = sumMinor(
        candidate.payments
          .filter((p) => p.tender === "stored_value" && p.amount > 0)
          .map((p) => moneyToMinor(p.amount)),
      );
      if (stored > 0n) {
        storedTotals.push(stored);
        observationsToPublish.push(obs);
      }
    }
  }

  if (storedTotals.length === 0) {
    return { recordedMinor: 0n, conflicting: false, observationsToPublish: [] };
  }
  const uniqueTotals = new Set(storedTotals.map((v) => v.toString()));
  if (uniqueTotals.size > 1) {
    return {
      recordedMinor: 0n,
      conflicting: true,
      observationsToPublish: [],
    };
  }
  return {
    recordedMinor: storedTotals[0]!,
    conflicting: false,
    observationsToPublish,
  };
}

/**
 * Inspects a set of live Purchases under the money lock to classify verified
 * bank-only records, load protected/member-edited expenses, existing settlement
 * adjustment provenance, and recorded stored-value payment evidence.
 */
export async function inspectPurchasesForMerge(
  tx: Database,
  purchaseIds: readonly PurchaseId[],
): Promise<PurchaseMergeInspection> {
  const uniqueIds = [...new Set(purchaseIds)];
  const empty: PurchaseMergeInspection = {
    byId: new Map(),
    protectedExpenseIds: new Set(),
    expenseIdsWithAttachment: new Set(),
    expenseIdsWithAttribution: new Set(),
    expenseIdsWithIdentityDecision: new Set(),
  };
  if (uniqueIds.length === 0) return empty;

  const q = repositoryQueries(tx);
  const purchaseSubjects = uniqueIds.map((id) => `purchase:${id}`);
  const [
    purchaseRows,
    allExpenses,
    rawAllocations,
    acceptedObsRows,
    legacyOrders,
    adjustmentDecisions,
  ] = await Promise.all([
    q
      .select({
        id: purchase.id,
        shortcode: purchase.shortcode,
        vendorId: purchase.vendorId,
        orderId: purchase.orderId,
        lifecycleDisposition: purchase.lifecycleDisposition,
        date: purchase.date,
        statedTotal: purchase.statedTotal,
        sourceCurrency: purchase.sourceCurrency,
        sourceStatedTotalMinor: purchase.sourceStatedTotalMinor,
        fxStatus: purchase.fxStatus,
        vendorAccountId: purchase.vendorAccountId,
        purchaserOverrideId: purchase.purchaserOverrideId,
        defaultTrade: purchase.defaultTrade,
      })
      .from(purchase)
      .where(and(inArray(purchase.id, uniqueIds), notDeleted(purchase))),
    readExpensesOf(q, uniqueIds),
    q
      .select({
        allocation: financialTransactionAllocation,
        txId: financialTransaction.id,
        txShortcode: financialTransaction.shortcode,
        txKind: financialTransaction.kind,
        txStatus: financialTransaction.status,
        txAmount: financialTransaction.amount,
        txMerchant: financialTransaction.merchant,
        txRawDescription: financialTransaction.rawDescription,
        txPostedDate: financialTransaction.postedDate,
        txTransactionDate: financialTransaction.transactionDate,
        txLedgerTransferId: financialTransaction.ledgerTransferId,
        txDeletedAt: financialTransaction.deletedAt,
        accountId: financialAccount.id,
        accountKind: sql<string>`${financialAccount.identity}->>'kind'`,
        accountDeletedAt: financialAccount.deletedAt,
      })
      .from(financialTransactionAllocation)
      .innerJoin(
        financialTransaction,
        eq(
          financialTransaction.id,
          financialTransactionAllocation.transactionId,
        ),
      )
      .innerJoin(
        financialAccount,
        eq(financialAccount.id, financialTransaction.accountId),
      )
      .where(
        and(
          inArray(financialTransactionAllocation.purchaseId, uniqueIds),
          notDeleted(financialTransactionAllocation),
          notDeleted(financialTransaction),
          ne(financialTransaction.status, "void"),
        ),
      ),
    q.select().from(acceptedOrdersBoundTo((id) => inArray(id, uniqueIds))),
    q
      .select({ purchaseId: importSourceOrder.purchaseId })
      .from(importSourceOrder)
      .where(inArray(importSourceOrder.purchaseId, uniqueIds)),
    q
      .select({
        subject: decisionCurrentState.subject,
        value: decisionCurrentState.value,
      })
      .from(decisionCurrentState)
      .where(
        and(
          eq(decisionCurrentState.channel, "assignment"),
          inArray(decisionCurrentState.subject, purchaseSubjects),
          eq(decisionCurrentState.slot, SETTLEMENT_ADJUSTMENT_FIELD),
          eq(decisionCurrentState.kind, "set"),
        ),
      ),
  ]);

  const allExpenseIds = allExpenses.map((e) => e.id);
  const obsIds = acceptedObsRows.map((row) => row.id);
  const expenseSubjects = allExpenseIds.map((id) => `expense:${id}`);
  const [
    protectedExpenseIds,
    expenseAttachments,
    expenseAttributions,
    expenseIdentityDecisions,
    paymentEvidenceRows,
  ] = await Promise.all([
    loadProtectedExpenseIds(tx, allExpenseIds),
    allExpenseIds.length > 0
      ? q
          .select({ entityId: entityAttachment.entityId })
          .from(entityAttachment)
          .where(
            and(
              eq(entityAttachment.entityKind, "expense"),
              inArray(entityAttachment.entityId, allExpenseIds),
              notDeleted(entityAttachment),
            ),
          )
      : Promise.resolve([]),
    allExpenseIds.length > 0
      ? q
          .select({ expenseId: expenseAttribution.expenseId })
          .from(expenseAttribution)
          .where(
            and(
              inArray(expenseAttribution.expenseId, allExpenseIds),
              notDeleted(expenseAttribution),
            ),
          )
      : Promise.resolve([]),
    expenseSubjects.length > 0
      ? q
          .select({
            subject: decisionCurrentState.subject,
            other: decisionCurrentState.other,
          })
          .from(decisionCurrentState)
          .where(
            and(
              eq(decisionCurrentState.channel, "identity"),
              ne(decisionCurrentState.kind, "release"),
              or(
                inArray(decisionCurrentState.subject, expenseSubjects),
                inArray(decisionCurrentState.other, expenseSubjects),
              ),
            ),
          )
      : Promise.resolve([]),
    q
      .select()
      .from(purchasePaymentEvidence)
      .where(
        and(
          notDeleted(purchasePaymentEvidence),
          obsIds.length > 0
            ? or(
                inArray(purchasePaymentEvidence.purchaseId, uniqueIds),
                inArray(purchasePaymentEvidence.orderObservationId, obsIds),
              )
            : inArray(purchasePaymentEvidence.purchaseId, uniqueIds),
        ),
      ),
  ]);

  const expenseIdsWithAttachment = new Set(
    expenseAttachments.map((row) => row.entityId),
  );
  const expenseIdsWithAttribution = new Set(
    expenseAttributions.map((row) => row.expenseId),
  );
  const expenseIdBySubject = new Map(
    allExpenseIds.map((id) => [`expense:${id}`, id]),
  );
  const expenseIdsWithIdentityDecision = new Set<string>();
  for (const row of expenseIdentityDecisions) {
    const s = expenseIdBySubject.get(row.subject);
    if (s) expenseIdsWithIdentityDecision.add(s);
    const o = row.other ? expenseIdBySubject.get(row.other) : undefined;
    if (o) expenseIdsWithIdentityDecision.add(o);
  }

  const legacyOrderPurchaseIds = new Set(
    legacyOrders.flatMap((row) => (row.purchaseId ? [row.purchaseId] : [])),
  );
  const adjustmentIdByPurchase = new Map<PurchaseId, ExpenseId>();
  for (const row of adjustmentDecisions) {
    const pId = row.subject.slice("purchase:".length);
    const parsedPurchase = z.uuid().safeParse(pId);
    const parsedExpense = z.uuid().safeParse(row.value);
    if (parsedPurchase.success && parsedExpense.success) {
      adjustmentIdByPurchase.set(
        parseEntityId("purchase", parsedPurchase.data),
        parseEntityId("expense", parsedExpense.data),
      );
    }
  }

  const byId = new Map<PurchaseId, InspectedMergePurchase>();
  for (const row of purchaseRows) {
    const ownExpenses = allExpenses.filter((e) => e.purchaseId === row.id);
    const ownAllocs: MergeAllocationRead[] = rawAllocations
      .filter(
        (a) =>
          a.allocation.purchaseId === row.id &&
          SETTLEMENT_KIND_SET.has(a.txKind),
      )
      .map((a) => ({
        allocation: a.allocation,
        transaction: {
          id: a.txId,
          shortcode: a.txShortcode,
          kind: a.txKind,
          status: a.txStatus,
          amount: a.txAmount,
          merchant: a.txMerchant,
          rawDescription: a.txRawDescription,
          postedDate: a.txPostedDate,
          transactionDate: a.txTransactionDate,
          ledgerTransferId: a.txLedgerTransferId,
          deletedAt: a.txDeletedAt,
        },
        account: {
          id: a.accountId,
          kind: a.accountKind,
          deletedAt: a.accountDeletedAt,
        },
      }));
    const ownAcceptedObs = acceptedObsRows.filter(
      (obs) => obs.purchaseId === row.id,
    );
    const hasAcceptedOrderSource =
      ownAcceptedObs.length > 0 || legacyOrderPurchaseIds.has(row.id);

    let bankOnlyRefusalReason: string | undefined;
    if (row.lifecycleDisposition !== "active") {
      bankOnlyRefusalReason = `${row.shortcode} is cancelled and is not a bank-only charge.`;
    } else if (row.orderId !== null) {
      bankOnlyRefusalReason = `${row.shortcode} has an order number (${row.orderId}) and is not a bank-only charge.`;
    } else if (hasAcceptedOrderSource) {
      bankOnlyRefusalReason = `${row.shortcode} has an accepted order source and is not a bank-only charge.`;
    } else if (ownAllocs.length === 0) {
      bankOnlyRefusalReason = `${row.shortcode} has no live bank charge.`;
    } else if (
      ownAllocs.some(
        (a) =>
          a.allocation.amountMinor <= 0n ||
          a.transaction.kind !== "purchase" ||
          a.transaction.ledgerTransferId !== null ||
          a.account.deletedAt !== null,
      )
    ) {
      bankOnlyRefusalReason = `${row.shortcode} is not backed solely by a live bank purchase charge.`;
    } else if (ownExpenses.length === 0) {
      bankOnlyRefusalReason = `${row.shortcode} has no placeholder bank spending.`;
    } else if (ownExpenses.length > 1) {
      bankOnlyRefusalReason = `${row.shortcode} has multiple expense lines instead of a single bank placeholder.`;
    } else {
      const [sole] = ownExpenses;
      const allocSum = sumMinor(ownAllocs.map((a) => a.allocation.amountMinor));
      if (
        !sole ||
        !isReplaceableBankLumpPurchase(ownExpenses, protectedExpenseIds) ||
        sole.economicRole !== "vendor" ||
        sole.future ||
        sole.offsetsExpenseId !== null ||
        sole.cost === null ||
        sole.cost <= 0n ||
        expenseIdsWithAttachment.has(sole.id) ||
        expenseIdsWithAttribution.has(sole.id) ||
        expenseIdsWithIdentityDecision.has(sole.id)
      ) {
        bankOnlyRefusalReason = `${row.shortcode} has edited or non-placeholder spending and cannot be retired automatically.`;
      } else if (sole.cost !== allocSum) {
        bankOnlyRefusalReason = `${row.shortcode}'s placeholder spending does not match its bank charge.`;
      }
    }

    const storedValueEvidence = computeStoredValueEvidenceForPurchase(
      row.id,
      ownAcceptedObs,
      paymentEvidenceRows,
    );

    byId.set(row.id, {
      purchase: row,
      expenses: ownExpenses,
      allocations: ownAllocs,
      acceptedObservations: ownAcceptedObs,
      hasAcceptedOrderSource,
      existingAdjustmentExpenseId: adjustmentIdByPurchase.get(row.id) ?? null,
      storedValueEvidence,
      verifiedBankOnly: bankOnlyRefusalReason === undefined,
      ...(bankOnlyRefusalReason ? { bankOnlyRefusalReason } : {}),
    });
  }

  return {
    byId,
    protectedExpenseIds,
    expenseIdsWithAttachment,
    expenseIdsWithAttribution,
    expenseIdsWithIdentityDecision,
  };
}

export type PurchaseMergeBookingPlan = {
  /** Donors whose duplicate bank-lump Expenses are retired by this plan. */
  bankLumpDonorIds: Set<PurchaseId>;
  /** All duplicate bank-lump Expense IDs to retire together before folding. */
  retireExpenseIds: ExpenseId[];
  /** Allocation `confirmsMerchant` updates recomputed via `resolveAllocationConfirmsMerchant`. */
  confirmsMerchantUpdates: {
    allocationId: string;
    confirmsMerchant: boolean;
  }[];
  /** Signed adjustment Expense action (at most one line, owned by stable provenance). */
  adjustment: {
    action: "none" | "create" | "update" | "retire";
    existingExpenseId?: ExpenseId;
    deltaMinor: bigint;
    date: string | null;
  };
  /** Stored-value payment evidence to persist and back via `ensureStoredValueMovement`. */
  storedValue: {
    unbackedMinor: bigint;
    observationsToPublish: (typeof sourceOrderObservation.$inferSelect)[];
    date: string | null;
  };
};

function decideSettlementAdjustment(input: {
  keeper: InspectedMergePurchase["purchase"];
  retainedSpendMinor: bigint;
  grossAllocReads: readonly MergeAllocationRead[];
  storedValueEvidence: MergeStoredValueEvidence;
  existingAdjustmentExpense: typeof expense.$inferSelect | null;
  protectedExpenseIds: ReadonlySet<string>;
  errorPrefix: string;
}): {
  adjustment: PurchaseMergeBookingPlan["adjustment"];
  unbackedStoredValueMinor: bigint;
  effectiveDate: string | null;
} {
  if (input.storedValueEvidence.conflicting) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Accepted order sources disagree on the gift card or store credit amount; review the order before merging.",
    );
  }
  const totalBankAllocatedMinor = sumMinor(
    input.grossAllocReads.map((a) => a.allocation.amountMinor),
  );
  const alreadyAllocatedStoredValueMinor = sumMinor(
    input.grossAllocReads
      .filter(
        (a) =>
          a.account.kind === financialAccountIdentityKind.enum.stored_value &&
          a.allocation.amountMinor > 0n,
      )
      .map((a) => a.allocation.amountMinor),
  );
  const unbackedStoredValueMinor =
    input.storedValueEvidence.recordedMinor > alreadyAllocatedStoredValueMinor
      ? input.storedValueEvidence.recordedMinor -
        alreadyAllocatedStoredValueMinor
      : 0n;
  const effectivePaidMinor = totalBankAllocatedMinor + unbackedStoredValueMinor;

  const chargeDates = input.grossAllocReads
    .map((a) => a.transaction.transactionDate ?? a.transaction.postedDate)
    .filter((d): d is string => d !== null)
    .sort();
  const effectiveDate = input.keeper.date ?? chargeDates.at(-1) ?? null;

  // Reuse existing foreign-currency owner for non-manual FX orders.
  if (
    isForeignCurrency(input.keeper.sourceCurrency) &&
    input.keeper.fxStatus !== "manual"
  ) {
    if (
      effectivePaidMinor <= 0n ||
      input.retainedSpendMinor <= 0n ||
      !isWithinForeignFxTolerance(effectivePaidMinor, input.retainedSpendMinor)
    ) {
      const limit = foreignFxToleranceMinor(
        input.retainedSpendMinor > 0n
          ? input.retainedSpendMinor
          : effectivePaidMinor,
      );
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `${input.errorPrefix}: paid total (${formatCurrency(minorToMoney(effectivePaidMinor))}) differs from estimated foreign-currency expenses (${formatCurrency(minorToMoney(input.retainedSpendMinor))}) by more than the ${formatCurrency(minorToMoney(limit))} FX tolerance.`,
      );
    }
    const existing = input.existingAdjustmentExpense;
    if (existing && input.protectedExpenseIds.has(existing.id)) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Cannot retire settlement adjustment ${existing.shortcode} because it was edited by a member.`,
      );
    }
    return {
      adjustment: {
        action: existing ? "retire" : "none",
        ...(existing ? { existingExpenseId: existing.id } : {}),
        deltaMinor: 0n,
        date: effectiveDate,
      },
      unbackedStoredValueMinor,
      effectiveDate,
    };
  }

  const adjustmentDeltaMinor = effectivePaidMinor - input.retainedSpendMinor;
  if (
    absMinorBigInt(adjustmentDeltaMinor) >
    PURCHASE_MERGE_ADJUSTMENT_TOLERANCE_MINOR
  ) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `${input.errorPrefix}: paid total (${formatCurrency(minorToMoney(effectivePaidMinor))}) differs from the order's expenses (${formatCurrency(minorToMoney(input.retainedSpendMinor))}) by ${formatCurrency(minorToMoney(absMinorBigInt(adjustmentDeltaMinor)))}, which exceeds the ${formatCurrency(RECONCILIATION_TOLERANCE)} settlement tolerance.`,
    );
  }
  if (
    adjustmentDeltaMinor !== 0n &&
    input.grossAllocReads.some((a) => !countsAsPosted(a.transaction))
  ) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Cannot book a settlement adjustment while a linked bank charge is still pending. Wait for the charge to post and try again.",
    );
  }

  let action: PurchaseMergeBookingPlan["adjustment"]["action"] = "none";
  const existing = input.existingAdjustmentExpense;
  if (existing) {
    if (existing.cost === adjustmentDeltaMinor) {
      action = "none";
    } else if (input.protectedExpenseIds.has(existing.id)) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Cannot update settlement adjustment ${existing.shortcode} because it was edited by a member.`,
      );
    } else if (adjustmentDeltaMinor === 0n) {
      action = "retire";
    } else {
      action = "update";
    }
  } else if (adjustmentDeltaMinor !== 0n) {
    action = "create";
  }

  return {
    adjustment: {
      action,
      ...(existing ? { existingExpenseId: existing.id } : {}),
      deltaMinor: adjustmentDeltaMinor,
      date: effectiveDate,
    },
    unbackedStoredValueMinor,
    effectiveDate,
  };
}

/**
 * Computes ONE atomic money plan across the keeper and all donors before any
 * mutation runs:
 * - Every duplicate bank placeholder line must have a valid retirement plan or
 *   the whole merge refuses (protected/member-edited lines are never dropped).
 * - Recomputes `confirmsMerchant` through `resolveAllocationConfirmsMerchant`
 *   so cross-store merges never teach `merchantVendorInferenceFor` the order's
 *   store.
 * - Explains gaps with recorded stored-value (gift card / store credit) before
 *   any adjustment Expense is considered.
 * - Delegates foreign-currency spreads to the existing FX owner within
 *   `foreignFxToleranceMinor`.
 * - Books at most one signed `other_adjustment` Expense within
 *   `RECONCILIATION_TOLERANCE` ($0.01) and refuses larger unexplained gaps.
 */
export async function planPurchaseMergeBooking(
  tx: Database,
  input: {
    keeperId: PurchaseId;
    loserIds: readonly PurchaseId[];
    inspection: PurchaseMergeInspection;
  },
): Promise<PurchaseMergeBookingPlan> {
  const keeperInfo = input.inspection.byId.get(input.keeperId);
  if (!keeperInfo) {
    throw new Error("The locked keeper Purchase is missing from inspection.");
  }
  const loserInfos = input.loserIds.map((id) => {
    const info = input.inspection.byId.get(id);
    if (!info) {
      throw new Error("A locked donor Purchase is missing from inspection.");
    }
    return info;
  });

  const keeper = keeperInfo.purchase;
  const keeperIsItemized = keeperInfo.expenses.some(
    (e) => e.lineBasis === "item_line",
  );
  const keeperHasLiveSpending = keeperInfo.expenses.some(
    (e) => !e.future && e.economicRole === "vendor" && e.cost !== null,
  );

  // Identify every donor that carries duplicate bank placeholder spending:
  // - across stores, every donor is a verified bank-only charge (if keeper has
  //   live spending, its placeholder line duplicates that spend);
  // - within one store, any donor holding an `allocation` placeholder line
  //   merging into an itemized keeper duplicates that spend.
  const bankLumpDonors = keeperHasLiveSpending
    ? loserInfos.filter((donor) => {
        if (donor.expenses.length === 0) return false;
        if (donor.purchase.vendorId !== keeper.vendorId) return true;
        return (
          keeperIsItemized &&
          donor.expenses.some((e) => e.lineBasis === "allocation")
        );
      })
    : [];

  // Always recompute confirmsMerchant for cross-store donors (even onto an
  // empty order) and for any bank-lump donors so merchant inference never
  // learns the wrong store.
  const merchantCtx =
    loserInfos.some((d) => d.purchase.vendorId !== keeper.vendorId) ||
    bankLumpDonors.length > 0
      ? await loadMerchantConfirmationContext(tx)
      : undefined;

  const confirmsMerchantUpdates: {
    allocationId: string;
    confirmsMerchant: boolean;
  }[] = [];
  const bankLumpDonorIdSet = new Set(bankLumpDonors.map((d) => d.purchase.id));

  if (merchantCtx) {
    for (const donor of loserInfos) {
      const isCrossStoreDonor = donor.purchase.vendorId !== keeper.vendorId;
      if (!isCrossStoreDonor && !bankLumpDonorIdSet.has(donor.purchase.id)) {
        continue;
      }
      for (const allocRead of donor.allocations) {
        const nextConfirms = await resolveAllocationConfirmsMerchant(tx, {
          merchant: allocRead.transaction.merchant,
          rawDescription: allocRead.transaction.rawDescription,
          targetVendorId: keeper.vendorId,
          requested: isCrossStoreDonor
            ? false
            : allocRead.allocation.confirmsMerchant,
          context: merchantCtx,
        });
        if (nextConfirms !== allocRead.allocation.confirmsMerchant) {
          confirmsMerchantUpdates.push({
            allocationId: allocRead.allocation.id,
            confirmsMerchant: nextConfirms,
          });
        }
      }
    }
  }

  if (bankLumpDonors.length === 0) {
    return {
      bankLumpDonorIds: new Set(),
      retireExpenseIds: [],
      confirmsMerchantUpdates,
      adjustment: { action: "none", deltaMinor: 0n, date: null },
      storedValue: {
        unbackedMinor: 0n,
        observationsToPublish: [],
        date: null,
      },
    };
  }

  // 1. Validate EVERY duplicate bank line BEFORE retiring any of them.
  const retireExpenseIds: ExpenseId[] = [];
  for (const donor of bankLumpDonors) {
    if (!donor.verifiedBankOnly) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        donor.bankOnlyRefusalReason ??
          `Cannot retire duplicate bank line on ${donor.purchase.shortcode}: it has edited or non-placeholder spending.`,
      );
    }
    const [sole] = donor.expenses;
    if (!sole) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Cannot retire duplicate bank line on ${donor.purchase.shortcode}: no placeholder expense found.`,
      );
    }
    retireExpenseIds.push(sole.id);
  }

  // 2. Compute complete retained spending & payment evidence across the whole set.
  const existingAdjustmentExpense = keeperInfo.existingAdjustmentExpenseId
    ? (keeperInfo.expenses.find(
        (e) => e.id === keeperInfo.existingAdjustmentExpenseId,
      ) ?? null)
    : null;

  const {
    expenseIds: keeperRefundExpIds,
    allocationIds: keeperRefundAllocIds,
  } = await refundPairedGraphIds(
    tx,
    keeperInfo.expenses,
    keeperInfo.allocations.map((a) => a.allocation),
  );

  const retainedKeeperExpenses = keeperInfo.expenses.filter(
    (e) =>
      !e.future &&
      e.economicRole === "vendor" &&
      !keeperRefundExpIds.has(e.id) &&
      e.id !== existingAdjustmentExpense?.id,
  );
  const movingNonLumpExpenses = loserInfos
    .filter((d) => !bankLumpDonorIdSet.has(d.purchase.id))
    .flatMap((d) =>
      d.expenses.filter((e) => !e.future && e.economicRole === "vendor"),
    );

  const allRetainedExpenses = [
    ...retainedKeeperExpenses,
    ...movingNonLumpExpenses,
  ];
  if (allRetainedExpenses.some((e) => e.cost === null)) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Cannot reconcile bank charges against an order that still has an unpriced expense line.",
    );
  }
  const retainedSpendMinor = sumMinor(allRetainedExpenses.map((e) => e.cost!));

  const grossAllocReads = [
    ...keeperInfo.allocations.filter(
      (a) => !keeperRefundAllocIds.has(a.allocation.id),
    ),
    ...loserInfos.flatMap((d) => d.allocations),
  ];

  const { adjustment, unbackedStoredValueMinor, effectiveDate } =
    decideSettlementAdjustment({
      keeper,
      retainedSpendMinor,
      grossAllocReads,
      storedValueEvidence: keeperInfo.storedValueEvidence,
      existingAdjustmentExpense,
      protectedExpenseIds: input.inspection.protectedExpenseIds,
      errorPrefix: "Cannot merge",
    });

  return {
    bankLumpDonorIds: bankLumpDonorIdSet,
    retireExpenseIds,
    confirmsMerchantUpdates,
    adjustment,
    storedValue: {
      unbackedMinor: unbackedStoredValueMinor,
      observationsToPublish:
        keeperInfo.storedValueEvidence.observationsToPublish,
      date: effectiveDate,
    },
  };
}

/**
 * Executes the pre-fold half of `PurchaseMergeBookingPlan`: retires every
 * validated duplicate bank-lump Expense in one batch and applies recomputed
 * `confirmsMerchant` updates before `foldChargeInto` moves allocations.
 */
export async function applyPurchaseMergePreFold(
  tx: Database,
  plan: PurchaseMergeBookingPlan,
  actor: ActorContext,
): Promise<void> {
  if (plan.retireExpenseIds.length > 0) {
    const q = repositoryQueries(tx);
    const now = new Date();
    await q
      .update(expense)
      .set({ deletedAt: now, updatedAt: now })
      .where(inArray(expense.id, plan.retireExpenseIds));
    await softDeleteEntityRows(tx, "expense", plan.retireExpenseIds, now);
    await Promise.all(
      plan.retireExpenseIds.map((lumpId) =>
        logAuditEntry(tx, internalStep(actor), {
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
  if (plan.confirmsMerchantUpdates.length > 0) {
    await restoreSettlementAllocations(
      tx,
      { updates: plan.confirmsMerchantUpdates },
      actor,
    );
  }
}

async function applySettlementAdjustmentAction(
  tx: Database,
  input: {
    keeperId: PurchaseId;
    defaultTrade: (typeof purchase.$inferSelect)["defaultTrade"];
    adjustment: PurchaseMergeBookingPlan["adjustment"];
    actor: ActorContext;
  },
): Promise<{
  status: "unchanged" | "created" | "updated" | "retired";
  expenseId: ExpenseId | null;
}> {
  const { keeperId, defaultTrade, adjustment, actor } = input;
  const q = repositoryQueries(tx);
  const now = new Date();

  if (adjustment.action === "none") {
    return {
      status: "unchanged",
      expenseId: adjustment.existingExpenseId ?? null,
    };
  }

  if (adjustment.action === "create") {
    const created = await repositoryTransaction(tx, (innerTx) =>
      insertPayloadWithIdentity(innerTx, expense, "expense", {
        purchaseId: keeperId,
        name: "Settlement adjustment",
        date: adjustment.date,
        cost: adjustment.deltaMinor,
        lineKind: "other_adjustment",
        lineBasis: "item_line",
        economicRole: "vendor",
        costType: "services",
        trade: defaultTrade ?? "other",
        productId: null,
        productQuantity: null,
        productQuantityUnit: null,
        projectId: null,
        spendingCategoryId: null,
        bookingTransactionCode: null,
        future: false,
      }),
    );
    await q.insert(decision).values({
      channel: "assignment",
      subject: `purchase:${keeperId}`,
      slot: SETTLEMENT_ADJUSTMENT_FIELD,
      field: SETTLEMENT_ADJUSTMENT_FIELD,
      kind: "set",
      value: created.id,
      ...decisionActor(actor),
    });
    await logAuditEntry(tx, internalStep(actor), {
      entityKind: "expense",
      entityId: created.id,
      action: "create",
      changes: {
        purchaseId: { from: null, to: keeperId },
        cost: { from: null, to: adjustment.deltaMinor.toString() },
        lineKind: { from: null, to: "other_adjustment" },
      },
    });
    return { status: "created", expenseId: created.id };
  }

  if (adjustment.action === "update" && adjustment.existingExpenseId) {
    const [prior] = await q
      .select({ cost: expense.cost })
      .from(expense)
      .where(eq(expense.id, adjustment.existingExpenseId));
    await q
      .update(expense)
      .set({ cost: adjustment.deltaMinor, updatedAt: now })
      .where(eq(expense.id, adjustment.existingExpenseId));
    await logAuditEntry(tx, internalStep(actor), {
      entityKind: "expense",
      entityId: adjustment.existingExpenseId,
      action: "update",
      changes: {
        cost: {
          from: prior?.cost?.toString() ?? null,
          to: adjustment.deltaMinor.toString(),
        },
      },
    });
    return { status: "updated", expenseId: adjustment.existingExpenseId };
  }

  if (adjustment.action === "retire" && adjustment.existingExpenseId) {
    await q
      .update(expense)
      .set({ deletedAt: now, updatedAt: now })
      .where(eq(expense.id, adjustment.existingExpenseId));
    await softDeleteEntityRows(
      tx,
      "expense",
      [adjustment.existingExpenseId],
      now,
    );
    await q.insert(decision).values({
      channel: "assignment",
      subject: `purchase:${keeperId}`,
      slot: SETTLEMENT_ADJUSTMENT_FIELD,
      field: SETTLEMENT_ADJUSTMENT_FIELD,
      kind: "release",
      value: null,
      ...decisionActor(actor),
    });
    await logAuditEntry(tx, internalStep(actor), {
      entityKind: "expense",
      entityId: adjustment.existingExpenseId,
      action: "update",
      changes: {
        deletedAt: { from: null, to: now.toISOString() },
      },
    });
    return { status: "retired", expenseId: adjustment.existingExpenseId };
  }

  return { status: "unchanged", expenseId: null };
}

/**
 * Executes the post-fold half of `PurchaseMergeBookingPlan`: applies the single
 * provenance-owned settlement adjustment Expense and ensures any recorded
 * stored-value (gift card / store credit) payment is persisted and backed on
 * the vendor's sole stored-value account when one exists.
 */
export async function applyPurchaseMergePostFold(
  tx: Database,
  input: {
    keeperId: PurchaseId;
    plan: PurchaseMergeBookingPlan;
    inspection: PurchaseMergeInspection;
    actor: ActorContext;
  },
): Promise<void> {
  const keeperInfo = input.inspection.byId.get(input.keeperId);
  if (!keeperInfo) return;
  const keeper = keeperInfo.purchase;

  await applySettlementAdjustmentAction(tx, {
    keeperId: keeper.id,
    defaultTrade: keeper.defaultTrade,
    adjustment: input.plan.adjustment,
    actor: input.actor,
  });

  if (input.plan.storedValue.observationsToPublish.length > 0) {
    await appendOrderPayments(tx, input.plan.storedValue.observationsToPublish);
  }

  if (input.plan.storedValue.unbackedMinor > 0n) {
    const q = repositoryQueries(tx);
    let ledgerPartyId: LedgerPartyId | null = keeper.purchaserOverrideId;
    if (!ledgerPartyId && keeper.vendorAccountId) {
      const [va] = await q
        .select({ ledgerPartyId: vendorAccount.ledgerPartyId })
        .from(vendorAccount)
        .where(
          and(
            eq(vendorAccount.id, keeper.vendorAccountId),
            notDeleted(vendorAccount),
          ),
        )
        .limit(1);
      ledgerPartyId = va?.ledgerPartyId ?? null;
    }
    if (!ledgerPartyId) {
      const obsParties = [
        ...new Set(
          keeperInfo.acceptedObservations.map((obs) => obs.ledgerPartyId),
        ),
      ];
      if (obsParties.length === 1) ledgerPartyId = obsParties[0]!;
    }
    if (ledgerPartyId && input.plan.storedValue.date) {
      const storedValueAccounts = await q
        .select({
          id: financialAccount.id,
          shortcode: financialAccount.shortcode,
          name: financialAccount.name,
        })
        .from(financialAccount)
        .where(
          and(
            notDeleted(financialAccount),
            sql`${financialAccount.identity}->>'kind' = ${financialAccountIdentityKind.enum.stored_value}`,
            eq(financialAccount.providerVendorId, keeper.vendorId),
            eq(financialAccount.ledgerPartyId, ledgerPartyId),
          ),
        )
        .limit(2);
      if (storedValueAccounts.length === 1) {
        const account = storedValueAccounts[0]!;
        const [vendorRow] = await q
          .select({ name: vendor.name })
          .from(vendor)
          .where(eq(vendor.id, keeper.vendorId))
          .limit(1);
        const primaryObs = keeperInfo.acceptedObservations[0];
        const orderKey = primaryObs
          ? primaryObs.orderKey
          : keeper.orderId
            ? sourceOrderKey({
                vendorId: keeper.vendorId,
                orderId: keeper.orderId,
              })
            : `purchase:${keeper.id}`;
        const debitKey = `gift-card-debit:${ledgerPartyId}:${orderKey}`;
        const amountMinor = input.plan.storedValue.unbackedMinor;
        const debitDate = input.plan.storedValue.date;
        const existingKeyed = await q
          .select({ movement: financialTransaction })
          .from(financialEvidenceAlias)
          .innerJoin(
            financialTransaction,
            eq(
              financialTransaction.id,
              financialEvidenceAlias.historicalTransactionId,
            ),
          )
          .where(
            and(
              eq(financialEvidenceAlias.source, "retailer-capture"),
              eq(financialEvidenceAlias.kind, "transaction_ref"),
              isNull(financialEvidenceAlias.deletedAt),
              notDeleted(financialTransaction),
              eq(financialEvidenceAlias.value, debitKey),
            ),
          );
        const existing = existingKeyed[0]?.movement;
        if (existing) {
          if (
            existing.status !== "posted" ||
            existing.ledgerTransferId !== null ||
            existing.accountId !== account.id ||
            existing.amount !== amountMinor ||
            existing.kind !== "purchase"
          ) {
            throw createAppError(
              "CONSTRAINT_VIOLATION",
              "The order reports a different stored-value movement than the one already recorded for it; review before changing recorded money.",
            );
          }
          const existingAllocs = await q
            .select({
              purchaseId: financialTransactionAllocation.purchaseId,
              amountMinor: financialTransactionAllocation.amountMinor,
            })
            .from(financialTransactionAllocation)
            .where(
              and(
                eq(financialTransactionAllocation.transactionId, existing.id),
                notDeleted(financialTransactionAllocation),
              ),
            );
          if (
            existingAllocs.length !== 1 ||
            existingAllocs[0]!.purchaseId !== keeper.id ||
            existingAllocs[0]!.amountMinor !== amountMinor
          ) {
            throw createAppError(
              "CONSTRAINT_VIOLATION",
              "The recorded stored-value movement is allocated elsewhere or was modified.",
            );
          }
        } else {
          const ref = { source: "retailer-capture", externalId: debitKey };
          const createdTx = await repositoryTransaction(tx, async (innerTx) => {
            const locked = await lockFreshFinancialSources(innerTx, [
              {
                accountId: account.id,
                amount: minorToMoney(amountMinor),
                refs: [ref],
              },
            ]);
            const inserted = await insertPayloadWithIdentity(
              innerTx,
              financialTransaction,
              "financialTransaction",
              {
                accountId: account.id,
                kind: "purchase",
                status: "posted",
                amount: amountMinor,
                transactionDate: debitDate,
                postedDate: debitDate,
                merchant: vendorRow?.name ?? "Gift card",
                rawDescription: `Gift card or store credit applied to ${keeper.orderId ?? keeper.shortcode}`,
                proofTier: "proven",
              },
            );
            await acceptFreshFinancialSources(
              innerTx,
              [{ transactionId: inserted.id, refs: [ref] }],
              locked.owners,
            );
            return inserted;
          });
          await logAuditEntry(tx, input.actor, {
            entityKind: "financialTransaction",
            entityId: createdTx.id,
            action: "create",
            changes: {
              accountId: { from: null, to: account.id },
              amount: { from: null, to: amountMinor.toString() },
              kind: { from: null, to: "purchase" },
              status: { from: null, to: "posted" },
            },
          });
          await commitSettlementAllocations(
            tx,
            [
              {
                transactionId: createdTx.id,
                next: [
                  {
                    purchaseId: keeper.id,
                    amountMinor,
                    confirmsMerchant: false,
                  },
                ],
              },
            ],
            input.actor,
            { merchantConfirmation: "explicit" },
          );
        }
      }
    }
  }
}

/**
 * Idempotently recomputes the single provenance-owned settlement adjustment
 * Expense for an already-merged Purchase from its current complete payment
 * evidence and retained spending. A re-run updates the existing line in place
 * (or retires it if the gap closed) and never creates a second line.
 */
export async function reconcilePurchaseSettlementAdjustment(
  db: Database,
  purchaseId: PurchaseId,
  actor: ActorContext,
): Promise<{
  status: "unchanged" | "created" | "updated" | "retired";
  expenseId: ExpenseId | null;
}> {
  return withMoneyLock(db, async (tx) => {
    const inspection = await inspectPurchasesForMerge(tx, [purchaseId]);
    const info = inspection.byId.get(purchaseId);
    if (!info) {
      throw createAppError(
        "PURCHASE_NOT_FOUND",
        `Purchase ${purchaseId} not found.`,
      );
    }
    const keeper = info.purchase;
    const existingAdjustmentExpense = info.existingAdjustmentExpenseId
      ? (info.expenses.find((e) => e.id === info.existingAdjustmentExpenseId) ??
        null)
      : null;
    const { expenseIds: refundExpIds, allocationIds: refundAllocIds } =
      await refundPairedGraphIds(
        tx,
        info.expenses,
        info.allocations.map((a) => a.allocation),
      );
    const retained = info.expenses.filter(
      (e) =>
        !e.future &&
        e.economicRole === "vendor" &&
        !refundExpIds.has(e.id) &&
        e.id !== existingAdjustmentExpense?.id,
    );
    if (retained.length === 0 || retained.some((e) => e.cost === null)) {
      return {
        status: "unchanged",
        expenseId: existingAdjustmentExpense?.id ?? null,
      };
    }
    const grossAllocs = info.allocations.filter(
      (a) => !refundAllocIds.has(a.allocation.id),
    );
    if (grossAllocs.length === 0) {
      return {
        status: "unchanged",
        expenseId: existingAdjustmentExpense?.id ?? null,
      };
    }
    const { adjustment } = decideSettlementAdjustment({
      keeper,
      retainedSpendMinor: sumMinor(retained.map((e) => e.cost!)),
      grossAllocReads: grossAllocs,
      storedValueEvidence: info.storedValueEvidence,
      existingAdjustmentExpense,
      protectedExpenseIds: inspection.protectedExpenseIds,
      errorPrefix: "Cannot reconcile adjustment",
    });
    return applySettlementAdjustmentAction(tx, {
      keeperId: keeper.id,
      defaultTrade: keeper.defaultTrade,
      adjustment,
      actor,
    });
  });
}
