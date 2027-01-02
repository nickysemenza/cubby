import type { ActorContext } from "@cubby/schemas/context";
import type { FinancialTransactionKind } from "@cubby/schemas/financial-transaction";
import type {
  ExpenseId,
  FinancialTransactionId,
  LedgerPartyId,
  PurchaseId,
  VendorId,
} from "@cubby/schemas/identifiers";
import { importExtractionReviewReason } from "@cubby/schemas/purchase-import";
import { and, asc, inArray, type SQL } from "drizzle-orm";

import {
  financialAccountPurchaser,
  soleCardAccess,
} from "~/domains/financial-account/server/policy/purchaser";
import { softDeleteEntityRows } from "~/domains/purchase-money/server/repo/purchase-event-helpers";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  expenseAttribution,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  ledgerParty,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";

export { softDeleteEntityRows };

export type Queries = ReturnType<typeof repositoryQueries>;

export const readPurchases = (q: Queries, ids: readonly PurchaseId[]) =>
  q
    .select()
    .from(purchase)
    .where(and(inArray(purchase.id, [...ids]), notDeleted(purchase)));

export const readExpensesOf = (
  q: Queries,
  purchaseIds: readonly PurchaseId[],
) =>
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

export const readAllocationsOf = (
  q: Queries,
  purchaseIds: readonly PurchaseId[],
) =>
  readAllocations(
    q,
    inArray(financialTransactionAllocation.purchaseId, [...purchaseIds]),
  );

export const readAllocationsFrom = (
  q: Queries,
  transactionIds: readonly FinancialTransactionId[],
) =>
  readAllocations(
    q,
    inArray(financialTransactionAllocation.transactionId, [...transactionIds]),
  );

export function readLiveExpenseAttributionIds(q: Queries, ids: ExpenseId[]) {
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

export function groupRows<K extends string, T extends Record<K, string | null>>(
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

export const RECEIPT_DATE_NOTE =
  "Order date uses email receipt time because the confirmation supplies no order date.";

export const NON_FINANCIAL_REVISION_FIELDS = new Set([
  "productId",
  "spendingCategoryId",
  "projectId",
  "trade",
  "notes",
  "importReview",
  "acceptedSourceProduct",
]);

export const BANK_SPENDING_KINDS = new Set<FinancialTransactionKind>([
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
export const AGGREGATE_TRANSFER =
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

export function txEffectiveDate(
  row: Pick<
    typeof financialTransaction.$inferSelect,
    "transactionDate" | "postedDate"
  >,
): string | null {
  return row.transactionDate ?? row.postedDate ?? null;
}

export function isIssuerCardFee(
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
