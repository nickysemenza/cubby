import type { EntityRelationPageInput } from "@cubby/schemas/common";
import type { ActorContext } from "@cubby/schemas/context";
import type { DataCheckOf } from "@cubby/schemas/data-quality";
import { entitySchema } from "@cubby/schemas/entity";
import {
  resolveExpenseLineKind,
  type ExpenseLineKind,
} from "@cubby/schemas/expense-line-kind";
import {
  financialTransactionStatus,
  purchaseSettlementKinds,
} from "@cubby/schemas/financial-transaction";
import type { FinancialTransactionId } from "@cubby/schemas/identifiers";
import {
  type ExpenseId,
  type LedgerPartyId,
  type LedgerPartyShortcode,
  type FinancialAccountId,
  type OutingId,
  type ProductId,
  type ProjectId,
  type PurchaseId,
  type PurchaseShortcode,
  parseEntityId,
  parseShortcodeFor,
  type SpendingCategoryId,
  type VendorAccountId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { mailEvent } from "@cubby/schemas/mailbox-research";
import type {
  LinkExpensesToPurchaseInput,
  MergePurchasesInput,
  MergePurchasesOut,
  PurchaseCreateInput,
  PurchaseUpdateData,
  ReclassifyPurchaseDocumentInput,
  SplitExpenseInput,
} from "@cubby/schemas/purchase";
import {
  primaryPurchaseDocumentKinds,
  purchaseExpenseStatus,
  purchaseFinancialReconciliation,
  purchaseReconciliation,
  RECONCILIATION_TOLERANCE,
  purchasePaperwork,
  type PurchasePaperworkInput,
  reconcilePurchase,
  sourceReconciliationToleranceMinor,
  splitExpenseDelta,
} from "@cubby/schemas/purchase";
import {
  type RawPurchaseOut,
  rawPurchaseOut,
} from "@cubby/schemas/purchase-raw-read";
import {
  shipmentEventKind,
  shipmentTimeBasis,
} from "@cubby/schemas/shipment-evidence";
import { shipmentPurpose } from "@cubby/schemas/shipment-fields";
import {
  spendingCategorySummarySchema,
  type SpendingCategorySummary,
} from "@cubby/schemas/spending-classification";
import { HOUSEHOLD_TIMEZONE } from "@cubby/schemas/values/client-constants";
import {
  cents,
  CURRENCY_MINOR_DIGITS,
  dollars,
  moneyToMinor,
  minorToMoney,
  nullableWholeCentToMinor,
  sourceMinorToMajor,
} from "@cubby/schemas/values/money";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { purchaseOrderUrl } from "@cubby/schemas/vendor";
import {
  type RawExpenseOut,
  rawExpenseOut,
} from "@cubby/schemas/work-raw-read";
import {
  and,
  asc,
  eq,
  inArray,
  isNull,
  type SQL,
  sql,
  type SQLWrapper,
} from "drizzle-orm";
import { uniq } from "es-toolkit";
import { z } from "zod";

import { reconcileEmailOrderInputs } from "~/domains/email/server/repo/email-purchase-decision";
import { boundEmailLinkSql } from "~/domains/email/server/repo/email-sql";
import { assertExpensePurchaseMoves } from "~/domains/expense/server/repo/crud";
import {
  emptySpendingCategorySummary,
  loadPurchaseSpendingCategorySummaries,
} from "~/domains/expense/server/repo/expense-category-summary";
import {
  validateExpenseInheritance,
  validateExpenseInheritances,
} from "~/domains/expense/server/repo/expense-inheritance";
import { expenseSpendingAllocationSql } from "~/domains/expense/server/repo/expense-spending-allocation";
import { assertQuantitySignMatchesCost } from "~/domains/expense/server/repo/helpers";
import {
  validateProductPolicy,
  validateLiveInheritedPolicies,
} from "~/domains/expense/server/repo/inheritance-validation";
import {
  requireLineRoleClassifier,
  type ExpenseLineRoleClassifier,
} from "~/domains/expense/server/repo/line-role-classifier";
import { expenseScaffold } from "~/domains/expense/server/repo/lookup";
import { removeExpenseChildren } from "~/domains/expense/server/repo/remove-children";
import { allocationIntegrityDefectSql } from "~/domains/financial-transaction/server/repo/financial-allocation-integrity";
import {
  calculateFinancialReconciliation,
  hasPostedSettlementCharge,
  incurredExpenseCount,
  outstandingSettlementSql,
  partialSettlementProofTotalSql,
  postedRefundPredicate,
  postedRefundTotal,
  purchaseFinancialMismatch,
  settleableExpenseTotal,
  settleableUnpricedExpenseCount,
  unpricedIncurredExpenseCount,
  vendorExpenseAggregate,
  vendorExpenseTotal,
} from "~/domains/financial-transaction/server/repo/financial-reconciliation";
import {
  clearTransactionSettlementAllocations,
  foldPurchaseSettlementAllocations,
  transactionIdsAllocatedTo,
} from "~/domains/financial-transaction/server/repo/financial-transaction-allocations";
import {
  distinctRuns,
  rethrowMoneyRefusal,
} from "~/domains/financial-transaction/server/repo/money-patches";
import { insertPurchaseEventRows } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import {
  createPurchaseEventRecord,
  createPurchaseEventRecords,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import {
  rejectPurchaseEventWhere,
  updatePurchaseEventRecords,
  updatePurchaseEventRecordsReturning,
  updatePurchaseEventWhere,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { purchaseRowSql } from "~/domains/financial-transaction/server/repo/settlement-conflicts";
import { snapForeignPurchasesFxAfterCommit } from "~/domains/fx/server/repo/fx-snap";
import { syncEntityImages } from "~/domains/image/server/repo/entity-image-sync";
import {
  resolveMemberAssignee,
  resolveMemberAssignees,
} from "~/domains/ledger-party/server/repo/ledger-party-reference";
import { recordPartyField } from "~/domains/ledger-party/server/repo/record-party";
import { dismissNeedsYouForRecord } from "~/domains/needs-you/server/repo/needs-you";
import { syncChangedEffectivePrices } from "~/domains/product/server/repo/price-sync";
import { loadEffectiveProductPricesById } from "~/domains/product/server/repo/pricing";
import { hasCompleteCancellationOffsets } from "~/domains/purchase-money/server/policy/cancellation-offsets";
import { checkPurchaseMergeSet } from "~/domains/purchase-money/server/policy/order-identity";
import { purchaseOwnerMatchesPartySql } from "~/domains/purchase-money/server/repo/fulfillment-owner-sql";
import { awaitingOrderDetailsSql } from "~/domains/purchase-money/server/repo/notice-purchase";
import {
  canonicalOrderId,
  findVendorOrderOwner,
  purchaseOwnerFor,
  normalizeOrderKey,
  vendorOrderOwners,
} from "~/domains/purchase-money/server/repo/order-identity";
import {
  preparePurchasePairMerge,
  retireMatchingBankLumpBeforeFold,
} from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import {
  assertBookingFolds,
  planBookingFolds,
  readPurchaseBookings,
} from "~/domains/purchase/server/repo/booking-fold";
import {
  purchaseCoverageSql,
  purchaseEvidenceFieldResolutionsSql,
} from "~/domains/purchase/server/repo/purchase-evidence-policy";
import {
  emptyPurchaseFinancialAggregate,
  type PurchaseFinancialAggregate,
} from "~/domains/purchase/server/repo/purchase-financial-aggregates";
import { foldChargeInto } from "~/domains/purchase/server/repo/purchase-fold";
import { readFoldSources } from "~/domains/purchase/server/repo/purchase-fold-evidence";
import {
  loadShipmentsByPurchaseIds,
  type ProductPill,
  type ShipmentPill,
} from "~/domains/purchase/server/repo/purchase-product-pills";
import { purchasePurchasersSql } from "~/domains/purchase/server/repo/purchase-purchaser";
import {
  purchaseSnapshotOrLiveSql,
  refreshPurchaseReadSnapshots,
  WAIVED_RECONCILIATION_SENTINEL,
} from "~/domains/purchase/server/repo/purchase-read-snapshot";
import { resolveSplitPartClassification } from "~/domains/purchase/server/repo/purchase-split-draft";
import { purchaseSearch } from "~/domains/purchase/server/repo/search-read-purchase";
import { liveSettlementAllocationWhere } from "~/domains/purchase/server/repo/settlement-predicates";
import {
  mergeDuplicateOrderSources,
  settleFoldSources,
} from "~/domains/purchase/server/repo/source-order-fold";
import {
  deriveEffectiveDeliveryStatus,
  deriveShipmentDeliveryState,
  etaCandidateSchema,
  shipmentEventKindPrecedenceSql,
  shipmentObservationDaySql,
  shipmentObservationEtaCandidatesSql,
  shipmentObservationEtaDaySql,
  type EffectiveDeliveryStatus,
} from "~/domains/shipment/server/repo/delivery-state";
import {
  loadEmailsByPurchaseIds,
  type EmailPill,
} from "~/domains/shop/server/repo/shop-order-emails";
import {
  assertAssignableSpendingCategories,
  assertAssignableSpendingCategory,
} from "~/domains/spending-category/server/repo/assignable";
import { assertClassificationPolicies } from "~/domains/spending-category/server/repo/classification-field-policy";
import { restoresLegacyPurchase } from "~/domains/spending-category/server/repo/spending-classification-review-authorization";
import {
  vendorLogoKeySql,
  vendorLogoSummary,
} from "~/domains/vendor/server/repo/vendor-logo";
import { purchaseRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.purchase.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { householdLocalDate } from "~/lib/household-date";
import { getR2PublicUrl } from "~/server/clients/r2-public-url";
import type { Database, DrizzleTransaction } from "~/server/db";
import { calendarDaySql } from "~/server/db/computed/calendar-day";
import { minorToDollarsSql } from "~/server/db/computed/money";
import { trimTextSql } from "~/server/db/computed/text-whitespace";
import {
  boundTransaction,
  databaseForTransaction,
  getDb,
  unwrapDb,
  withTransaction,
  withTransactionOn,
} from "~/server/db/helpers/core";
import { galleryBinding, touchUpdatedAt } from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  lockAndValidateForDelete,
  uuidArrayParam,
} from "~/server/db/helpers/query";
import { outer, related } from "~/server/db/helpers/related";
import { buildPartialUpdateValues } from "~/server/db/helpers/transform";
import {
  acquireMoneyLock,
  hasActiveMoneyLockBoundary,
  withMoneyLock,
  withMoneyScope,
} from "~/server/db/money-lock";
import {
  entityAttachment,
  dataExceptionRecord,
  expense,
  expenseAttribution,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  importSourceOrder,
  importSourceProduct,
  ledgerSourceClaim,
  outing,
  product,
  project,
  purchase,
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import {
  readMutationById,
  savedAuthoredColumns,
  type MutationReceipt,
  createEntityReader,
  defineMutationWriter,
} from "~/server/entity-kernel/repo/repository";
import {
  appErrorFromUnknown,
  createAppError,
  isExpectedAppError,
} from "~/server/errors/app-error";
import { translateDatabaseError } from "~/server/errors/db-errors";
import { DECLARED_EDGE_DELETE_HOOKS } from "~/server/generated/declared-edges.gen";
import {
  type AuditEntryInput,
  logAuditEntries,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";
import {
  loadPurchaseDocumentEvidence,
  loadPurchaseExpenseEvidence,
} from "~/server/generic/field-explanation/repo/field-explanation-evidence";
import { declaredRollup } from "~/server/generic/list/repo/field-compiler";
import { listScaffold } from "~/server/generic/list/repo/list";
import {
  expenseCountLabel,
  reconciliationLabel,
  settlementLabel,
} from "~/server/generic/list/repo/list-display-labels";
import {
  mergeNotes,
  repointEdge,
  resolveMergeTargets,
} from "~/server/generic/merge/repo/core";
import { cascadeRemoval } from "~/server/generic/removal/repo/core";
/** Purchase repository: one vendor event per row; Expense is the authoritative spend ledger. */
import { deleteByPolicy } from "~/server/generic/removal/repo/dispositions";
import {
  resolveAllOrThrow,
  resolveRowsOrThrow,
  resolveOrThrow,
  resolveShortcodes,
} from "~/server/generic/shortcode/repo/shortcode-resolver";

import { correctLineCosts } from "./line-cost-correction";
import { correctLineReferences } from "./line-reference-correction";
import { prepareReceiptNumber } from "./order-number-correction";
import { pendingShipmentEvidence } from "./pending-shipment";
import {
  manualCancellationReceipt,
  undoManualCancellation,
} from "./purchase-cancellation-undo";
import { recordSplitReceipt } from "./purchase-split-receipt";

/** Actual spend is always `SUM(Expense.cost)` over incurred lines, never `statedTotal`. */
const purchaseExpenses = () =>
  related(expense, (e) => eq(e.purchaseId, outer(purchase.id)));
const purchaseId = outer(purchase.id);

// Declared rollups (`purchase.model.derived`); the manifest owns their SQL.
const purchaseExpenseCount = declaredRollup(
  "purchase",
  "expenseCount",
  purchase,
);

const purchaseUnpricedExpenseCount = purchaseExpenses()
  .where((e) => isNull(e.cost))
  .count();

// Incurred spend only, for the total shown and for settlement: a planned
// (`future`) line has not been spent and cannot have settled.
const purchaseSettleableExpenseTotal = settleableExpenseTotal(purchaseId);

const purchaseSettleableUnpricedExpenseCount =
  settleableUnpricedExpenseCount(purchaseId);

const purchaseVendorExpenseTotal = vendorExpenseTotal(purchaseId);
const purchasePostedRefundTotal = postedRefundTotal(purchaseId);

const purchasePostedSettlementTotal = related(
  financialTransactionAllocation,
  (allocation) => eq(allocation.purchaseId, purchaseId),
)
  .where((allocation) =>
    related(financialTransaction, (transaction) =>
      eq(transaction.id, allocation.transactionId),
    )
      .where((transaction) =>
        and(
          inArray(transaction.kind, [...purchaseSettlementKinds]),
          eq(transaction.status, financialTransactionStatus.enum.posted),
        ),
      )
      .exists(),
  )
  .sum((allocation) => sql`${allocation.amountMinor}`);

const purchaseDocumentCount = declaredRollup(
  "purchase",
  "documentCount",
  purchase,
);

const purchaseVendor = (options?: { includeDeleted: true }) =>
  related(vendor, (v) => eq(v.id, outer(purchase.vendorId)), options);

const purchaseVendorName = purchaseVendor().value<string>((v) => v.name);

// Public shortcodes remain resolvable tombstones after a vendor soft-delete.
// Every Purchase names a Vendor row, live or tombstoned, so this is never null.
const purchaseVendorShortcode = sql<string>`${purchaseVendor({
  includeDeleted: true,
}).value((v) => v.shortcode)}`;

const purchaseOrderIdText = sql`NULLIF(${trimTextSql(outer(purchase.orderId))}, '')`;
const purchaseDisplayLabelText = sql`NULLIF(${trimTextSql(outer(purchase.displayLabel))}, '')`;

/** `purchaseLabel` for labels composed in the database. */
const purchaseTitleSql = sql<string>`(SELECT CASE
  WHEN t."label" IS NOT NULL THEN
    CASE WHEN t."vendor" IS NOT NULL AND NOT starts_with(lower(t."label"), lower(t."vendor"))
      THEN t."vendor" || ' · ' || t."label" ELSE t."label" END
  WHEN t."vendor" IS NOT NULL THEN
    t."vendor" || COALESCE(' · ' || COALESCE(${calendarDaySql(sql`t."date"`)}, t."orderId"), '')
  ELSE COALESCE(t."orderId", 'Purchase')
END FROM (SELECT
  NULLIF(${trimTextSql(sql`(${purchaseVendorName})`)}, '') AS "vendor",
  ${purchaseDisplayLabelText} AS "label",
  ${purchaseOrderIdText} AS "orderId",
  ${outer(purchase.date)}::date AS "date"
) t)`;

const purchaseDefaultProjectShortcode = related(project, (p) =>
  eq(p.id, outer(purchase.defaultProjectId)),
).value<string>((p) => p.shortcode);

const purchaseDefaultOutingShortcode = related(outing, (o) =>
  eq(o.id, outer(purchase.defaultOutingId)),
).value<string>((o) => o.shortcode);

const purchasePointsAccountShortcode = related(financialAccount, (a) =>
  eq(a.id, outer(purchase.pointsAccountId)),
).value<string>((a) => a.shortcode);

const purchaseVendorAccountShortcode = related(vendorAccount, (va) =>
  eq(va.id, outer(purchase.vendorAccountId)),
).value<string>((va) => va.shortcode);

const purchaseVendorOrderUrlTemplate = purchaseVendor().value<string>(
  (v) => v.orderUrlTemplate,
);

const purchaseVendorLogoKey = vendorLogoKeySql(outer(purchase.vendorId));

const purchasePostedTransaction = sqlEnumConstant(
  financialTransactionStatus,
  financialTransactionStatus.enum.posted,
);

const purchaseVerifiedPosting = sql`${financialTransaction.status} = ${purchasePostedTransaction}
  AND NOT ${allocationIntegrityDefectSql('"FinancialTransaction"')}`;

const purchaseImageRowSchema = z.object({
  shortcode: z.string(),
  filename: z.string(),
  contentType: z.string(),
  key: z.string(),
  documentKind: z.string().nullable(),
});

const purchasePillRowSchema = z.object({
  shortcode: z.string(),
  name: z.string(),
});

const purchaseEmailRowSchema = z.object({
  shortcode: z.string(),
  subject: z.string().nullable(),
});

const purchaseCategoryRowSchema = z.object({
  expenseId: z.string(),
  hasAllocation: z.boolean(),
  spendingCategoryShortcode: z.string().nullable(),
  spendingCategoryName: z.string().nullable(),
  amount: z.number().nullable(),
  incomplete: z.boolean().nullable(),
  suggested: z.boolean().nullable(),
});

const decodePurchaseImages = (raw: unknown): RawPurchaseOut["images"] => {
  const rows = z.array(purchaseImageRowSchema).parse(raw ?? []);
  return rows.map(({ shortcode, key, documentKind, ...rest }) => ({
    ...rest,
    // Every Purchase attachment is classified; `other` is the insert default.
    documentKind: rawPurchaseOut.shape.images.element.shape.documentKind.parse(
      documentKind ?? "other",
    ),
    id: parseShortcodeFor("image", shortcode),
    key,
    url: getR2PublicUrl(key),
  }));
};

const decodeProductPills = (raw: unknown): ProductPill[] => {
  const rows = z.array(purchasePillRowSchema).parse(raw ?? []);
  const seen = new Set<string>();
  const out: ProductPill[] = [];
  for (const row of rows) {
    if (seen.has(row.shortcode)) continue;
    seen.add(row.shortcode);
    out.push({
      id: parseShortcodeFor("product", row.shortcode),
      name: row.name,
    });
  }
  return out;
};

const decodeShipmentPills = (raw: unknown): ShipmentPill[] =>
  z
    .array(purchasePillRowSchema)
    .parse(raw ?? [])
    .map((row) => ({
      id: parseShortcodeFor("shipment", row.shortcode),
      name: row.name,
    }));

const decodeEmailPills = (raw: unknown): EmailPill[] =>
  z
    .array(purchaseEmailRowSchema)
    .parse(raw ?? [])
    .map((row) => {
      const trimmed = row.subject?.trim();
      return {
        id: parseShortcodeFor("email", row.shortcode),
        name: trimmed ? trimmed : row.shortcode,
      };
    });

const summarizePurchaseCategoryRows = (
  raw: unknown,
): SpendingCategorySummary => {
  const rows = z.array(purchaseCategoryRowSchema).parse(raw ?? []);
  if (rows.length === 0) return emptySpendingCategorySummary();

  const lineIds: string[] = [];
  const allocations = new Map<
    string,
    Array<z.output<typeof purchaseCategoryRowSchema>>
  >();
  for (const row of rows) {
    let list = allocations.get(row.expenseId);
    if (!list) {
      list = [];
      allocations.set(row.expenseId, list);
      lineIds.push(row.expenseId);
    }
    if (row.hasAllocation) list.push(row);
  }

  const categories = new Map<
    string,
    SpendingCategorySummary["categories"][number]
  >();
  let categorizedLineCount = 0;
  let amountsKnown = lineIds.length > 0;
  for (const id of lineIds) {
    const lineRows = allocations.get(id) ?? [];
    if (
      lineRows.length &&
      lineRows.every(
        (row) =>
          row.spendingCategoryShortcode &&
          row.spendingCategoryName &&
          !row.incomplete,
      )
    )
      categorizedLineCount++;
    if (!lineRows.length || lineRows.some((row) => row.amount === null))
      amountsKnown = false;
    for (const row of lineRows) {
      if (!row.spendingCategoryShortcode || !row.spendingCategoryName) continue;
      const categoryId = parseShortcodeFor(
        "spendingCategory",
        row.spendingCategoryShortcode,
      );
      const existing = categories.get(categoryId);
      const amount =
        row.amount === null || existing?.amount === null
          ? null
          : dollars(cents(existing?.amount ?? 0) + cents(row.amount));
      categories.set(categoryId, {
        id: categoryId,
        name: row.spendingCategoryName,
        amount,
        ...(row.suggested || existing?.suggested ? { suggested: true } : {}),
      });
    }
  }
  const uncategorizedLineCount = lineIds.length - categorizedLineCount;
  const state: SpendingCategorySummary["state"] = !categories.size
    ? "unclassified"
    : uncategorizedLineCount > 0
      ? "partial"
      : categories.size > 1
        ? "mixed"
        : "single";
  return spendingCategorySummarySchema.parse({
    state,
    categories: [...categories.values()].sort(
      (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
    ),
    lineCount: lineIds.length,
    categorizedLineCount,
    uncategorizedLineCount,
    complete: lineIds.length > 0 && uncategorizedLineCount === 0,
    amountsKnown,
  });
};

const AGGREGATE_HYDRATION_KEYS = [
  "coverage",
  "bookingCoverage",
  "documentCoverage",
  "itemizationCoverage",
  "productsCoverage",
  "expenseCountLabel",
] as const;

const FINANCIAL_HYDRATION_KEYS = [
  "reconciliation",
  "financialReconciliation",
  "reconciliationLabel",
  "financialReconciliationLabel",
] as const;

type PurchaseAggregateRow = {
  coverage: RawPurchaseOut["coverage"];
  expenseCount: number;
  unpricedExpenseCount: number;
  expenseTotal: number;
  vendorExpenseTotal: number;
  vendorGrossExpenseTotal: number;
  vendorRefundExpenseCount: number;
  vendorChargeUsdNativeFeeTotal: number;
  vendorExpenseCount: number;
  vendorUnpricedExpenseCount: number;
  vendorSourceExpenseTotalMinor: number;
  vendorSourceGrossExpenseTotalMinor: number;
  vendorSourceExpenseCount: number;
  vendorSourceUnpricedExpenseCount: number;
  settleableExpenseTotal: number;
  settleableUnpricedExpenseCount: number;
  awaitingOrderDetails: boolean;
};

type HydratedPurchaseBatch = {
  aggregates: Map<PurchaseId, PurchaseAggregateRow>;
  financial: Map<PurchaseId, PurchaseFinancialAggregate>;
  pending: Map<PurchaseId, number>;
  categories: Map<PurchaseId, SpendingCategorySummary>;
  products: Map<PurchaseId, ProductPill[]>;
  shipments: Map<PurchaseId, ShipmentPill[]>;
  emails: Map<PurchaseId, EmailPill[]>;
  delivery: Map<PurchaseId, EffectiveDeliveryStatus | null>;
  purchasers: Map<PurchaseId, LedgerPartyShortcode | null>;
  images: Map<PurchaseId, RawPurchaseOut["images"]>;
};

const emptyHydratedPurchaseBatch = (): HydratedPurchaseBatch => ({
  aggregates: new Map(),
  financial: new Map(),
  pending: new Map(),
  categories: new Map(),
  products: new Map(),
  shipments: new Map(),
  emails: new Map(),
  delivery: new Map(),
  purchasers: new Map(),
  images: new Map(),
});

const decodeHydratedAggregate = (row: {
  id: PurchaseId;
  coverage?: RawPurchaseOut["coverage"];
  expenseCount?: number;
  unpricedExpenseCount?: number;
  expenseTotal?: number;
  vendorExpenseTotal?: number;
  vendorGrossExpenseTotal?: number;
  vendorRefundExpenseCount?: number;
  vendorChargeUsdNativeFeeTotal?: number;
  vendorExpenseCount?: number;
  vendorUnpricedExpenseCount?: number;
  vendorSourceExpenseTotalMinor?: number;
  vendorSourceGrossExpenseTotalMinor?: number;
  vendorSourceExpenseCount?: number;
  vendorSourceUnpricedExpenseCount?: number;
  settleableExpenseTotal?: number;
  settleableUnpricedExpenseCount?: number;
  awaitingOrderDetails?: boolean;
}): PurchaseAggregateRow => {
  if (!row.coverage)
    throw new Error(`Purchase coverage was not loaded: ${row.id}`);
  return {
    coverage: row.coverage,
    expenseCount: Number(row.expenseCount ?? 0),
    unpricedExpenseCount: Number(row.unpricedExpenseCount ?? 0),
    expenseTotal: Number(row.expenseTotal ?? 0),
    vendorExpenseTotal: Number(row.vendorExpenseTotal ?? 0),
    vendorGrossExpenseTotal: Number(row.vendorGrossExpenseTotal ?? 0),
    vendorRefundExpenseCount: Number(row.vendorRefundExpenseCount ?? 0),
    vendorChargeUsdNativeFeeTotal: Number(
      row.vendorChargeUsdNativeFeeTotal ?? 0,
    ),
    vendorExpenseCount: Number(row.vendorExpenseCount ?? 0),
    vendorUnpricedExpenseCount: Number(row.vendorUnpricedExpenseCount ?? 0),
    vendorSourceExpenseTotalMinor: Number(
      row.vendorSourceExpenseTotalMinor ?? 0,
    ),
    vendorSourceGrossExpenseTotalMinor: Number(
      row.vendorSourceGrossExpenseTotalMinor ?? 0,
    ),
    vendorSourceExpenseCount: Number(row.vendorSourceExpenseCount ?? 0),
    vendorSourceUnpricedExpenseCount: Number(
      row.vendorSourceUnpricedExpenseCount ?? 0,
    ),
    settleableExpenseTotal: Number(row.settleableExpenseTotal ?? 0),
    settleableUnpricedExpenseCount: Number(
      row.settleableUnpricedExpenseCount ?? 0,
    ),
    awaitingOrderDetails: Boolean(row.awaitingOrderDetails),
  };
};

const decodeHydratedFinancial = (row: {
  finTxCount?: number | null;
  finPostedTxCount?: number | null;
  finOutstandingTxCount?: number | null;
  finPostedTotal?: number | null;
  finBroken?: boolean | null;
  finVerifiedPostedTotal?: number | null;
  finPartialProofTotal?: number | null;
  finProjectedTotal?: number | null;
  finPostedRefundTotal?: number | null;
}): PurchaseFinancialAggregate =>
  row.finTxCount == null
    ? emptyPurchaseFinancialAggregate()
    : {
        transactionCount: Number(row.finTxCount),
        postedTransactionCount: Number(row.finPostedTxCount ?? 0),
        outstandingTransactionCount: Number(row.finOutstandingTxCount ?? 0),
        postedTotal: Number(row.finPostedTotal ?? 0),
        brokenAllocation: Boolean(row.finBroken),
        verifiedPostedTotal: Number(row.finVerifiedPostedTotal ?? 0),
        partialProofTotal: row.finPartialProofTotal ?? null,
        projectedTotal: Number(row.finProjectedTotal ?? 0),
        postedRefundTotal: Number(row.finPostedRefundTotal ?? 0),
      };

const isPendingShipmentEligible = (
  agg: PurchaseAggregateRow,
  fin: PurchaseFinancialAggregate,
): boolean => {
  const preliminary = calculateFinancialReconciliation({
    settleableExpenseTotal: agg.settleableExpenseTotal,
    settleableUnpricedExpenseCount: agg.settleableUnpricedExpenseCount,
    ...fin,
  });
  // Pending shipment charges are strictly positive (`amountMinor > 0`),
  // so settled, overpaid, mismatched, or outstanding orders can never use them.
  return (
    preliminary.expectedRemainder != null &&
    preliminary.expectedRemainder > 0 &&
    !fin.outstandingTransactionCount &&
    preliminary.status !== "mismatch"
  );
};

type PurchaseHydrationDemand = {
  wantFinancials: boolean;
  wantAggregates: boolean;
  wantCategories: boolean;
  wantProducts: boolean;
  wantShipments: boolean;
  wantEmails: boolean;
  wantDelivery: boolean;
  wantPurchaser: boolean;
  wantImages: boolean;
  demandedGroups: number;
};

const purchaseHydrationDemand = (
  projection: readonly string[],
): PurchaseHydrationDemand => {
  const wanted = new Set(projection);
  const wantFinancials = FINANCIAL_HYDRATION_KEYS.some((key) =>
    wanted.has(key),
  );
  const wantAggregates =
    wantFinancials || AGGREGATE_HYDRATION_KEYS.some((key) => wanted.has(key));
  const wantCategories = wanted.has("spendingCategorySummary");
  const wantProducts = wanted.has("products");
  const wantShipments = wanted.has("shipments");
  const wantEmails = wanted.has("emails");
  const wantDelivery = wanted.has("effectiveDeliveryStatus");
  const wantPurchaser = wanted.has("purchaserId");
  const wantImages = wanted.has("images");
  return {
    wantFinancials,
    wantAggregates,
    wantCategories,
    wantProducts,
    wantShipments,
    wantEmails,
    wantDelivery,
    wantPurchaser,
    wantImages,
    demandedGroups:
      Number(wantAggregates) +
      Number(wantCategories) +
      Number(wantProducts) +
      Number(wantShipments) +
      Number(wantEmails) +
      Number(wantDelivery) +
      Number(wantPurchaser) +
      Number(wantImages),
  };
};

const purchaseProductsJsonSql = () => sql<unknown>`COALESCE((
  SELECT json_agg(
    json_build_object('shortcode', t.shortcode, 'name', t.name)
    ORDER BY t.src ASC, t."createdAt" ASC, t.id ASC
  )
  FROM (
    SELECT 0 AS src, e."createdAt", e.id, p.shortcode, p.name
    FROM "Expense" e
    INNER JOIN "Product" p ON p.id = e."productId" AND ${notDeleted("p")}
    WHERE e."purchaseId" = ${outer(purchase.id)} AND ${notDeleted("e")}
    UNION ALL
    SELECT 1 AS src, el."createdAt", el.id, p.shortcode, p.name
    FROM "EntityLink" el
    INNER JOIN "Product" p ON p.id = el."toEntityId" AND ${notDeleted("p")}
    WHERE el.kind = 'purchaseProduct'
      AND ${notDeleted("el")}
      AND el."fromEntityId" = ${outer(purchase.id)}
  ) t
), '[]'::json)`;

const purchaseShipmentsJsonSql = () => sql<unknown>`COALESCE((
  SELECT json_agg(
    json_build_object('shortcode', s.shortcode, 'name', s.name)
    ORDER BY s."createdAt" ASC, s.id ASC
  )
  FROM "Shipment" s
  WHERE s."purchaseId" = ${outer(purchase.id)} AND ${notDeleted("s")}
), '[]'::json)`;

const purchaseEmailsJsonSql = () => sql<unknown>`COALESCE((
  SELECT json_agg(
    json_build_object('shortcode', sub.shortcode, 'subject', sub.subject)
  )
  FROM (
    SELECT DISTINCT ON (e.id) e.shortcode, e.subject
    FROM "EmailPurchaseLink" epl
    INNER JOIN "Email" e ON e.id = epl."emailId" AND ${notDeleted("e")}
    LEFT JOIN "VendorAccount" account
      ON account.id = ${outer(purchase.vendorAccountId)} AND ${notDeleted("account")}
    WHERE epl."purchaseId" = ${outer(purchase.id)}
      AND ${outer(purchase.deletedAt)} IS NULL
      AND ${boundEmailLinkSql()}
      AND ${purchaseOwnerMatchesPartySql({
        purchaserOverrideId: outer(purchase.purchaserOverrideId),
        accountPartyId: sql`account."ledgerPartyId"`,
        partyId: sql`e."ledgerPartyId"`,
      })}
    ORDER BY e.id, e."receivedAt" DESC
  ) sub
), '[]'::json)`;

const purchaseImagesJsonSql = () => sql<unknown>`COALESCE((
  SELECT json_agg(
    json_build_object(
      'shortcode', img.shortcode,
      'filename', img.filename,
      'contentType', img."contentType",
      'key', img.key,
      'documentKind', ea."documentKind"
    )
    ORDER BY ea."sortOrder" ASC, ea."createdAt" ASC
  )
  FROM "EntityAttachment" ea
  INNER JOIN "Image" img ON ea."imageId" = img.id
  WHERE ea."entityId" = ${outer(purchase.id)}
    AND ${notDeleted("ea")}
    AND ${notDeleted("img")}
), '[]'::json)`;

const purchaseDeliveryStateRowSchema = z.object({
  id: z.string(),
  shortcode: z.string(),
  purchaseId: z.string().nullable(),
  trackingNumber: z.string().nullable(),
  createdDay: z.string(),
  latestKind: z.string().nullable(),
  lastEventDay: z.string().nullable(),
  etaDay: z.string().nullable(),
  etaCandidates: z.array(etaCandidateSchema).nullable().optional(),
  delivered: z.boolean().nullable(),
  closed: z.boolean().nullable(),
});

const purchaseDeliveryStatesJsonSql = () => sql<unknown>`COALESCE((
  SELECT json_agg(
    json_build_object(
      'id', s.id::text,
      'shortcode', s.shortcode,
      'purchaseId', s."purchaseId"::text,
      'trackingNumber', s."trackingNumber",
      'createdDay', ((s."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE ${HOUSEHOLD_TIMEZONE})::date::text,
      'latestKind', t."latestKind",
      'lastEventDay', t."lastEventDay"::text,
      'etaDay', t."etaDay"::text,
      'etaCandidates', t."etaCandidates",
      'delivered', t.delivered,
      'closed', t.closed
    )
  )
  FROM (
    SELECT s.id
    FROM "Shipment" s
    WHERE s."purchaseId" = ${outer(purchase.id)}
      AND ${notDeleted("s")}
      AND s.purpose <> ${shipmentPurpose.enum.return}
    UNION
    SELECT o."shipmentId" AS id
    FROM "ShopOrder" so
    INNER JOIN "ShipmentSourceCapture" c ON c."shopOrderId" = so.id
    INNER JOIN "ShipmentObservation" o
      ON o."sourceCaptureId" = c.id AND o."supersededById" IS NULL
    INNER JOIN "Shipment" s
      ON s.id = o."shipmentId"
      AND ${notDeleted("s")}
      AND s.purpose <> ${shipmentPurpose.enum.return}
    WHERE so."linkedPurchaseId" = ${outer(purchase.id)}
      AND ${notDeleted("so")}
  ) d
  INNER JOIN "Shipment" s ON s.id = d.id AND ${notDeleted("s")}
  CROSS JOIN LATERAL (
    SELECT (array_agg(e.kind ORDER BY e.day DESC NULLS LAST,
      ${shipmentEventKindPrecedenceSql(sql`e.kind`)} DESC,
      e."lastSeenAt" DESC, e.id) FILTER (WHERE NOT e.forecast))[1] AS "latestKind",
      max(e.day) FILTER (WHERE NOT e.forecast) AS "lastEventDay",
      ${shipmentObservationEtaDaySql} AS "etaDay",
      ${shipmentObservationEtaCandidatesSql} AS "etaCandidates",
      bool_or(NOT e.forecast AND e.kind = ${shipmentEventKind.enum.delivered}) AS delivered,
      bool_or(NOT e.forecast AND e.kind IN (${shipmentEventKind.enum.cancelled}, ${shipmentEventKind.enum.returned})) AS closed
    FROM (
      SELECT o.id, o."firstSeenAt", o."lastSeenAt", o.event->>'kind' AS kind,
        c.source->>'kind' = ${"carrier_api"} AS carrier,
        o.event->'estimateBounds' AS bounds,
        o.event->>'rawStatus' AS "rawStatus",
        o.event->'time'->>'kind' AS "timeKind",
        o.event->'time'->>'value' AS "timeValue",
        coalesce(o.event->>'timeBasis', '') = ${shipmentTimeBasis.enum.estimate} AS forecast,
        ${shipmentObservationDaySql} AS day
      FROM "ShipmentObservation" o
      JOIN "ShipmentSourceCapture" c ON c.id = o."sourceCaptureId"
      WHERE o."shipmentId" = s.id AND o."supersededById" IS NULL
    ) e
  ) t
), '[]'::json)`;

const loadPurchaseHydrationRows = async (
  db: Database | DrizzleTransaction,
  pageIds: readonly PurchaseId[],
  demand: PurchaseHydrationDemand,
) => {
  const client = unwrapDb(db);
  const paperwork = demand.wantAggregates
    ? vendorExpenseAggregate((id) => inArray(id, pageIds), true)
    : null;
  const financialSubquery = demand.wantFinancials
    ? client
        .select({
          purchaseId: financialTransactionAllocation.purchaseId,
          transactionCount:
            sql<number>`count(DISTINCT ${financialTransactionAllocation.transactionId})::int`.as(
              "fin_tx_count",
            ),
          postedTransactionCount:
            sql<number>`count(DISTINCT ${financialTransactionAllocation.transactionId}) FILTER (WHERE ${financialTransaction.status} = ${purchasePostedTransaction})::int`.as(
              "fin_posted_tx_count",
            ),
          outstandingTransactionCount:
            sql<number>`count(DISTINCT ${financialTransactionAllocation.transactionId}) FILTER (WHERE ${outstandingSettlementSql(financialTransaction.status)})::int`.as(
              "fin_outstanding_tx_count",
            ),
          postedTotal:
            sql<number>`COALESCE(sum(${minorToDollarsSql(financialTransactionAllocation.amountMinor, "numeric")}) FILTER (WHERE ${financialTransaction.status} = ${purchasePostedTransaction}), 0)::double precision`.as(
              "fin_posted_total",
            ),
          brokenAllocation:
            sql<boolean>`bool_or(${allocationIntegrityDefectSql('"FinancialTransaction"')})`.as(
              "fin_broken",
            ),
          verifiedPostedTotal:
            sql<number>`coalesce(sum(${financialTransactionAllocation.amountMinor}) FILTER (WHERE ${purchaseVerifiedPosting}), 0)::double precision / 100`.as(
              "fin_verified_posted_total",
            ),
          partialProofTotal: sql<
            number | null
          >`max(${partialSettlementProofTotalSql(financialTransactionAllocation.id, financialTransactionAllocation.purchaseId, financialTransactionAllocation.amountMinor, financialTransactionAllocation.updatedAt)}) FILTER (WHERE ${purchaseVerifiedPosting})::double precision`.as(
            "fin_partial_proof_total",
          ),
          projectedTotal:
            sql<number>`COALESCE(sum(${minorToDollarsSql(financialTransactionAllocation.amountMinor, "numeric")}), 0)::double precision`.as(
              "fin_projected_total",
            ),
          postedRefundTotal:
            sql<number>`COALESCE(sum(${minorToDollarsSql(financialTransactionAllocation.amountMinor, "numeric")}) FILTER (WHERE ${sql.raw(postedRefundPredicate('"FinancialTransaction"'))}), 0)::double precision`.as(
              "fin_posted_refund_total",
            ),
        })
        .from(financialTransactionAllocation)
        .innerJoin(
          financialTransaction,
          eq(
            financialTransaction.id,
            financialTransactionAllocation.transactionId,
          ),
        )
        .where(
          and(
            inArray(financialTransactionAllocation.purchaseId, pageIds),
            liveSettlementAllocationWhere,
          ),
        )
        .groupBy(financialTransactionAllocation.purchaseId)
        .as("fin")
    : null;
  const purchaserSql = demand.wantPurchaser
    ? purchasePurchasersSql(sql`
        ${purchaseRowSql(sql`p`)}
        FROM "Purchase" p
        WHERE p.id = ANY(${uuidArrayParam(pageIds)})
      `)
    : null;
  const categoryAllocationsSql = demand.wantCategories
    ? expenseSpendingAllocationSql({
        select: sql`SELECT e_sel.id
          FROM "Expense" e_sel
          INNER JOIN "Purchase" p_sel ON p_sel.id = e_sel."purchaseId"
          WHERE p_sel.id = ANY(${uuidArrayParam(pageIds)})
            AND ${notDeleted("p_sel")}
            AND ${notDeleted("e_sel")}`,
      })
    : null;

  let query = client
    .select({
      id: purchase.id,
      ...(demand.wantAggregates
        ? {
            coverage: purchaseCoverageSql("Purchase"),
            expenseCount: purchaseExpenseCount,
            unpricedExpenseCount: purchaseUnpricedExpenseCount,
            expenseTotal: purchaseSettleableExpenseTotal,
            vendorExpenseTotal: sql<number>`coalesce(paperwork."vendorTotal", 0)`,
            vendorGrossExpenseTotal: sql<number>`coalesce(paperwork."vendorGrossTotal", 0)`,
            vendorRefundExpenseCount: sql<number>`coalesce(paperwork."vendorRefundCount", 0)`,
            vendorChargeUsdNativeFeeTotal: sql<number>`coalesce(paperwork."vendorChargeUsdNativeFeeTotal", 0)`,
            vendorExpenseCount: sql<number>`coalesce(paperwork."vendorCount", 0)`,
            vendorUnpricedExpenseCount: sql<number>`coalesce(paperwork."vendorUnpricedCount", 0)`,
            vendorSourceExpenseTotalMinor: sql<number>`coalesce(paperwork."vendorSourceTotalMinor", 0)`,
            vendorSourceGrossExpenseTotalMinor: sql<number>`coalesce(paperwork."vendorSourceGrossTotalMinor", 0)`,
            vendorSourceExpenseCount: sql<number>`coalesce(paperwork."vendorSourceCount", 0)`,
            vendorSourceUnpricedExpenseCount: sql<number>`coalesce(paperwork."vendorSourceUnpricedCount", 0)`,
            settleableExpenseTotal: purchaseSettleableExpenseTotal,
            settleableUnpricedExpenseCount:
              purchaseSettleableUnpricedExpenseCount,
            awaitingOrderDetails: awaitingOrderDetailsSql(outer(purchase.id)),
          }
        : {}),
      ...(financialSubquery
        ? {
            finTxCount: financialSubquery.transactionCount,
            finPostedTxCount: financialSubquery.postedTransactionCount,
            finOutstandingTxCount:
              financialSubquery.outstandingTransactionCount,
            finPostedTotal: financialSubquery.postedTotal,
            finBroken: financialSubquery.brokenAllocation,
            finVerifiedPostedTotal: financialSubquery.verifiedPostedTotal,
            finPartialProofTotal: financialSubquery.partialProofTotal,
            finProjectedTotal: financialSubquery.projectedTotal,
            finPostedRefundTotal: financialSubquery.postedRefundTotal,
            hasShippedObservation: sql<boolean>`EXISTS (
              SELECT 1 FROM "SourceOrderObservation" obs
              WHERE obs."purchaseId" = ${outer(purchase.id)}
                AND obs."vendorId" = ${outer(purchase.vendorId)}
                AND obs.extraction->'candidate'->>'sourceEvent' = ${mailEvent.enum.shipped}
            )`,
          }
        : {}),
      ...(demand.wantPurchaser
        ? {
            purchaserId: sql<LedgerPartyShortcode | null>`purchaser_row.value`,
          }
        : {}),
      ...(demand.wantCategories
        ? { categoriesJson: sql<unknown>`cat_rows.rows` }
        : {}),
      ...(demand.wantProducts
        ? { productsJson: purchaseProductsJsonSql() }
        : {}),
      ...(demand.wantShipments
        ? { shipmentsJson: purchaseShipmentsJsonSql() }
        : {}),
      ...(demand.wantEmails ? { emailsJson: purchaseEmailsJsonSql() } : {}),
      ...(demand.wantImages ? { imagesJson: purchaseImagesJsonSql() } : {}),
      ...(demand.wantDelivery
        ? { deliveryStatesJson: purchaseDeliveryStatesJsonSql() }
        : {}),
    })
    .from(purchase)
    .$dynamic();

  if (paperwork) {
    query = query.leftJoin(
      sql`(${paperwork}) paperwork`,
      sql`paperwork."purchaseId" = ${purchase.id}`,
    );
  }
  if (financialSubquery) {
    query = query.leftJoin(
      financialSubquery,
      eq(financialSubquery.purchaseId, purchase.id),
    );
  }
  if (purchaserSql) {
    query = query.leftJoin(
      sql`(${purchaserSql}) purchaser_row`,
      sql`purchaser_row.id = ${purchase.id}`,
    );
  }
  if (categoryAllocationsSql) {
    query = query.leftJoin(
      sql`(
        SELECT e."purchaseId" AS "purchaseId",
          json_agg(
            json_build_object(
              'expenseId', e.id::text,
              'hasAllocation', (a."expenseId" IS NOT NULL),
              'spendingCategoryShortcode', a."spendingCategoryShortcode",
              'spendingCategoryName', a."spendingCategoryName",
              'amount', a.amount,
              'incomplete', a.incomplete,
              'suggested', a.suggested
            )
            ORDER BY e.id
          ) AS rows
        FROM "Expense" e
        INNER JOIN "Purchase" p_cat
          ON p_cat.id = e."purchaseId" AND ${notDeleted("p_cat")}
        LEFT JOIN (${categoryAllocationsSql}) a
          ON a."expenseId" = e.id
        WHERE e."purchaseId" = ANY(${uuidArrayParam(pageIds)})
          AND ${notDeleted("e")}
        GROUP BY e."purchaseId"
      ) cat_rows`,
      sql`cat_rows."purchaseId" = ${purchase.id}`,
    );
  }

  return query.where(inArray(purchase.id, pageIds));
};

const hydratePurchaseBatch = async (
  db: Database | DrizzleTransaction,
  pageIds: readonly PurchaseId[],
  projection: readonly string[],
): Promise<HydratedPurchaseBatch> => {
  const result = emptyHydratedPurchaseBatch();
  if (pageIds.length === 0) return result;

  const demand = purchaseHydrationDemand(projection);
  // Single-group list projections skip scanning `"Purchase"` when their
  // dedicated table loader already answers in one statement.
  if (demand.demandedGroups === 1) {
    if (demand.wantCategories) {
      result.categories = await loadPurchaseSpendingCategorySummaries(
        db,
        pageIds,
      );
      return result;
    }
    if (demand.wantShipments) {
      result.shipments = await loadShipmentsByPurchaseIds(db, pageIds);
      return result;
    }
    if (demand.wantEmails) {
      result.emails = await loadEmailsByPurchaseIds(db, pageIds);
      return result;
    }
  }

  const rows = await loadPurchaseHydrationRows(db, pageIds, demand);
  const pendingEligibleIds: PurchaseId[] = [];
  const today = demand.wantDelivery ? householdLocalDate() : "";

  for (const row of rows) {
    const agg = demand.wantAggregates ? decodeHydratedAggregate(row) : null;
    if (agg) result.aggregates.set(row.id, agg);
    if (demand.wantFinancials && agg) {
      const fin = decodeHydratedFinancial(row);
      result.financial.set(row.id, fin);
      if (row.hasShippedObservation && isPendingShipmentEligible(agg, fin))
        pendingEligibleIds.push(row.id);
    }
    if (demand.wantPurchaser)
      result.purchasers.set(row.id, row.purchaserId ?? null);
    if (demand.wantCategories)
      result.categories.set(
        row.id,
        summarizePurchaseCategoryRows(row.categoriesJson),
      );
    if (demand.wantProducts)
      result.products.set(row.id, decodeProductPills(row.productsJson));
    if (demand.wantShipments)
      result.shipments.set(row.id, decodeShipmentPills(row.shipmentsJson));
    if (demand.wantEmails)
      result.emails.set(row.id, decodeEmailPills(row.emailsJson));
    if (demand.wantImages)
      result.images.set(row.id, decodePurchaseImages(row.imagesJson));
    if (demand.wantDelivery) {
      const deliveryRows = z
        .array(purchaseDeliveryStateRowSchema)
        .parse(row.deliveryStatesJson ?? []);
      result.delivery.set(
        row.id,
        deliveryRows.length > 0
          ? deriveEffectiveDeliveryStatus(
              deliveryRows.map((state) =>
                deriveShipmentDeliveryState(state, today),
              ),
            )
          : null,
      );
    }
  }

  if (pendingEligibleIds.length > 0) {
    result.pending = await pendingShipmentEvidence(db, pendingEligibleIds);
  }
  return result;
};

/** Sync purchase documents transactionally with explicit ordering; defer R2 deletion until commit. */
const syncPurchaseImages = async (
  tx: DrizzleTransaction,
  id: PurchaseId,
  pendingImageIds: string[] | undefined,
  removeImageIds: string[] | undefined,
  imageOrder: string[] | undefined,
): Promise<string[]> => {
  const { detachedImageKeys } = await syncEntityImages(
    tx,
    "purchase",
    galleryBinding("purchase"),
    id,
    { pendingImageIds, removeImageIds, imageOrder },
  );
  return detachedImageKeys;
};

/** `sourceReconciliationToleranceMinor` in SQL: 0 for a zero-decimal code, else 1. */
const ZERO_DECIMAL_CURRENCIES = Object.entries(CURRENCY_MINOR_DIGITS)
  .filter(([, digits]) => digits === 0)
  .map(([code]) => code);
const sourceToleranceMinorSql = (currency: SQLWrapper): SQL =>
  sql`(CASE WHEN ${currency} IN (${sql.join(
    ZERO_DECIMAL_CURRENCIES.map((code) => sql`${code}`),
    sql`, `,
  )}) THEN 0 ELSE ${sourceReconciliationToleranceMinor("EUR")} END)`;

const PAPERWORK_MISMATCH_CHECK: DataCheckOf<"purchase"> = "paperwork_mismatch";

const reconciliationSql = (): SQL => {
  const tolerance = cents(RECONCILIATION_TOLERANCE);
  const aggregate = vendorExpenseAggregate((id) => sql`${id} = ${purchaseId}`);
  const isForeign = sql`${purchase.sourceCurrency} IS NOT NULL AND ${purchase.sourceStatedTotalMinor} IS NOT NULL`;
  const paperworkWaived = sql`EXISTS (
    SELECT 1 FROM "DataException" exception
    WHERE exception."entityId" = ${purchaseId}
      AND exception."entityKind" = ${entitySchema.enum.purchase}
      AND exception."check" = ${sql.raw(`'${PAPERWORK_MISMATCH_CHECK}'`)}
  )`;
  const asCents = (value: SQL) => sql`floor((${value} * 100)::numeric + 0.5)`;
  const usdNet = asCents(sql`agg."vendorTotal"`);
  const refundDelta = sql`${usdNet} - ${purchase.statedTotal}
    - CASE WHEN ${isForeign} THEN ${asCents(sql`agg."vendorChargeUsdNativeFeeTotal"`)} ELSE 0 END`;

  // Mirrors reconcilePurchase, with a live exception for the mismatch filter.
  return sql`(SELECT CASE
    WHEN verdict.stated IS NULL THEN ${purchaseReconciliation.enum.unknown}::text
    WHEN abs(verdict.net - verdict.stated) <= verdict.tolerance THEN ${purchaseReconciliation.enum.match}::text
    WHEN verdict."expenseCount" = 0 THEN ${purchaseReconciliation.enum.unknown}::text
    WHEN verdict."unpricedCount" = 0 AND (
      (verdict."refundDelta" < ${-tolerance} AND verdict.refund = verdict."refundDelta")
      OR (verdict."refundCount" > 0 AND abs(verdict.net) <= verdict.tolerance
        AND abs(verdict.gross - verdict.stated) <= verdict.tolerance
        AND ${purchasePostedSettlementTotal} = 0)
    ) THEN ${purchaseReconciliation.enum.refund_adjusted}::text
    WHEN NOT ${paperworkWaived} THEN ${purchaseReconciliation.enum.mismatch}::text
  END FROM (
    SELECT CASE WHEN ${isForeign} THEN ${purchase.sourceStatedTotalMinor} ELSE ${purchase.statedTotal} END AS stated,
      CASE WHEN ${isForeign} THEN agg."vendorSourceTotalMinor" ELSE ${usdNet} END AS net,
      CASE WHEN ${isForeign} THEN agg."vendorSourceGrossTotalMinor" ELSE ${asCents(sql`agg."vendorGrossTotal"`)} END AS gross,
      CASE WHEN ${isForeign} THEN ${sourceToleranceMinorSql(purchase.sourceCurrency)} ELSE ${tolerance} END AS tolerance,
      CASE WHEN ${isForeign} THEN agg."vendorSourceCount" ELSE agg."vendorCount" END AS "expenseCount",
      agg."vendorUnpricedCount" + CASE WHEN ${isForeign} THEN agg."vendorSourceUnpricedCount" ELSE 0 END AS "unpricedCount",
      agg."vendorRefundCount" AS "refundCount",
      ${refundDelta} AS "refundDelta",
      ${asCents(purchasePostedRefundTotal)} AS refund
    FROM (${aggregate}) agg
  ) verdict)`;
};

// Helper columns typed from `related(...).value` read back as unknown.
const helperText = z.string().nullable();

export const purchaseScaffold = listScaffold("purchase", purchase, {
  readSchema: purchaseRepositoryReadSchema,
  derived: {
    expenseTotal: purchaseSettleableExpenseTotal,
    reconciliationGap: purchaseSnapshotOrLiveSql(
      purchaseId,
      sql`(prs."reconciliationGapCents"::numeric / 100)`,
      sql`abs(${purchaseVendorExpenseTotal} - (${minorToDollarsSql(purchase.statedTotal, "numeric")}))`,
    ),
    // A purchase with no live vendor leads a descending list.
    vendorId: { sql: purchaseVendorName, nulls: "high" },
    pricedExpenseTotal: purchaseSnapshotOrLiveSql(
      purchaseId,
      sql`CASE WHEN prs."expenseCount" > prs."unpricedExpenseCount" THEN (prs."pricedExpenseTotalCents"::numeric / 100) END`,
      sql`CASE WHEN ${purchaseExpenseCount} > ${purchaseUnpricedExpenseCount} THEN ${purchaseSettleableExpenseTotal} END`,
    ),
    expenseStatus: purchaseSnapshotOrLiveSql(
      purchaseId,
      sql`CASE
        WHEN prs."expenseCount" = 0 THEN ${purchaseExpenseStatus.enum.empty}::text
        WHEN prs."unpricedExpenseCount" > 0 THEN ${purchaseExpenseStatus.enum.unpriced}::text
        ELSE ${purchaseExpenseStatus.enum.priced}::text END`,
      sql`CASE
        WHEN ${purchaseExpenseCount} = 0 THEN ${purchaseExpenseStatus.enum.empty}::text
        WHEN ${purchaseUnpricedExpenseCount} > 0 THEN ${purchaseExpenseStatus.enum.unpriced}::text
        ELSE ${purchaseExpenseStatus.enum.priced}::text END`,
    ),
    hasDocuments: sql`${purchaseDocumentCount} > 0`,
    financialReconciliation: {
      sql: sql`CASE WHEN ${purchaseFinancialMismatch(purchaseId)} THEN ${purchaseFinancialReconciliation.enum.mismatch}::text END`,
      projection: "binding",
    },
    reconciliation: {
      sql: purchaseSnapshotOrLiveSql(
        purchaseId,
        sql`NULLIF(prs."reconciliationStatus", ${WAIVED_RECONCILIATION_SENTINEL})`,
        reconciliationSql(),
      ),
      projection: "binding",
    },
    effectivePurchaser: recordPartyField("purchase", purchaseId),
  },
  read: {
    search: purchaseSearch,
    graphMetadata: (column) => ({
      date: sql`${column(purchase.date.name)}::text`,
    }),
    // Picker identity is computed from receipt facts, rather than the title.
    optionSearch: sql`concat_ws(' ', ${purchase.displayLabel}, ${purchase.orderId}, ${purchaseVendorName}, ${purchase.date})`,
    optionDetail: {
      entity: [
        { value: purchaseVendorName },
        {
          value: purchase.date,
          format: (date) => formatCalendarDay(date, "dateShort"),
        },
      ],
    },
    evidence: {
      expenseCount: loadPurchaseExpenseEvidence,
      documentCount: loadPurchaseDocumentEvidence,
    },
    // Keys outside the read schema are helper columns the bindings read.
    columns: {
      displayName: purchaseTitleSql,
      // Keep the physical vendorId column so assignment-fact reads skip a
      // redundant re-query of "Purchase"; `derived.vendorId` still owns sort.
      vendorId: purchase.vendorId,
      purchaserOverrideId: sql<
        string | null
      >`(SELECT shortcode FROM "LedgerParty" WHERE id = "Purchase"."purchaserOverrideId")`,
      fieldResolutions: purchaseEvidenceFieldResolutionsSql("Purchase"),
      spendingCategoryName: sql<
        string | null
      >`(SELECT name FROM "SpendingCategory" WHERE id = "Purchase"."spendingCategoryId" AND ${notDeleted("SpendingCategory")})`,
      unpricedExpenseCount: purchaseUnpricedExpenseCount,
      incurredExpenseCount: incurredExpenseCount(purchaseId),
      unpricedIncurredExpenseCount: unpricedIncurredExpenseCount(purchaseId),
      liveVendorName: purchaseVendorName,
      spendingCategoryShortcode: sql<
        string | null
      >`(SELECT shortcode FROM "SpendingCategory" WHERE id = "Purchase"."spendingCategoryId" AND ${notDeleted("SpendingCategory")})`,
      defaultProjectShortcode: purchaseDefaultProjectShortcode,
      defaultOutingShortcode: purchaseDefaultOutingShortcode,
      pointsAccountShortcode: purchasePointsAccountShortcode,
      vendorShortcode: purchaseVendorShortcode,
      vendorAccountShortcode: purchaseVendorAccountShortcode,
      vendorOrderUrlTemplate: purchaseVendorOrderUrlTemplate,
      vendorLogoKey: purchaseVendorLogoKey,
    },
    media: true,
    references: { purchaserOverrideId: { kind: "public" } },
    bindings: (bind) => {
      const purchaseIds = (ids: readonly string[]) =>
        ids.map((id) => parseEntityId("purchase", id));

      // Coalesce all demanded id-scoped Purchase sub-reads into one SQL query
      // per page, running only the joins/subqueries requested by `projection`
      // and deferring secondary reads (`loadShipmentDeliveryStates`,
      // `pendingShipmentEvidence`) until a row actually needs them.
      // Only one binding registers `prefetch` (`hydration`) so the page's
      // two-slot limiter runs `hydration` alongside display-media and quality
      // reads instead of filling both slots with duplicate waiters.
      const hydration = bind.ids(({ db, ids, projection }) =>
        hydratePurchaseBatch(db, purchaseIds(ids), projection),
      );
      const hydrationDeferred = bind.batch((page) =>
        hydration.load(page.idPage),
      );

      const aggregateOf = (
        loaded: HydratedPurchaseBatch,
        id: PurchaseId,
      ): PurchaseAggregateRow => {
        const row = loaded.aggregates.get(id);
        if (!row) throw new Error(`Purchase aggregates were not loaded: ${id}`);
        return row;
      };
      return [
        bind(rawPurchaseOut.pick({ vendorName: true }), (row) => ({
          vendorName: helperText.parse(row.liveVendorName ?? null),
        })),
        bind(rawPurchaseOut.pick({ spendingCategoryId: true }), (row) => ({
          spendingCategoryId: row.spendingCategoryShortcode
            ? parseShortcodeFor(
                "spendingCategory",
                row.spendingCategoryShortcode,
              )
            : null,
        })),
        bind(
          rawPurchaseOut.pick({
            vendorId: true,
            vendorAccountId: true,
            defaultProjectId: true,
            defaultOutingId: true,
            pointsAccountId: true,
            orderUrl: true,
          }),
          (row) => {
            if (!row.vendorShortcode)
              throw new Error("Purchase vendor was not loaded");
            return {
              vendorId: parseShortcodeFor("vendor", row.vendorShortcode),
              vendorAccountId: row.vendorAccountShortcode
                ? parseShortcodeFor("vendorAccount", row.vendorAccountShortcode)
                : null,
              defaultProjectId: row.defaultProjectShortcode
                ? parseShortcodeFor("project", row.defaultProjectShortcode)
                : null,
              defaultOutingId: row.defaultOutingShortcode
                ? parseShortcodeFor("outing", row.defaultOutingShortcode)
                : null,
              pointsAccountId: row.pointsAccountShortcode
                ? parseShortcodeFor(
                    "financialAccount",
                    row.pointsAccountShortcode,
                  )
                : null,
              orderUrl: purchaseOrderUrl({
                orderUrlTemplate: helperText.parse(
                  row.vendorOrderUrlTemplate ?? null,
                ),
                orderId: row.orderId,
              }),
            };
          },
        ),
        bind(rawPurchaseOut.pick({ vendorLogo: true }), (row) => ({
          vendorLogo: vendorLogoSummary(row),
        })),
        // A page shows the display image; only the record read lists files.
        bind(rawPurchaseOut.pick({ images: true }), () => ({ images: [] })),
        hydrationDeferred.fields(
          rawPurchaseOut.pick({ images: true }),
          (row, loaded) => ({ images: loaded.images.get(row.id) ?? [] }),
          { scope: "detail" },
        ),
        hydration.fields(
          rawPurchaseOut.pick({
            coverage: true,
            bookingCoverage: true,
            documentCoverage: true,
            itemizationCoverage: true,
            productsCoverage: true,
            expenseCountLabel: true,
          }),
          (row, loaded) => {
            const value = aggregateOf(loaded, row.id);
            return {
              coverage: value.coverage,
              bookingCoverage: value.coverage.booking,
              documentCoverage: value.coverage.document,
              itemizationCoverage: value.coverage.itemization,
              productsCoverage: value.coverage.products,
              // A notice-created Purchase holds no lines until its order details arrive.
              expenseCountLabel: value.awaitingOrderDetails
                ? "Waiting for order details"
                : expenseCountLabel(
                    Number(value.expenseCount),
                    Number(value.unpricedExpenseCount),
                  ),
            };
          },
        ),
        hydrationDeferred.fields(
          rawPurchaseOut.pick({ spendingCategorySummary: true }),
          (row, loaded) => ({
            spendingCategorySummary:
              loaded.categories.get(row.id) ?? emptySpendingCategorySummary(),
          }),
        ),
        hydrationDeferred.fields(
          rawPurchaseOut.pick({ products: true }),
          (row, loaded) => ({
            products: loaded.products.get(row.id) ?? [],
          }),
        ),
        hydrationDeferred.fields(
          rawPurchaseOut.pick({ shipments: true }),
          (row, loaded) => ({
            shipments: loaded.shipments.get(row.id) ?? [],
          }),
        ),
        hydrationDeferred.fields(
          rawPurchaseOut.pick({ emails: true }),
          (row, loaded) => ({
            emails: loaded.emails.get(row.id) ?? [],
          }),
        ),
        hydrationDeferred.fields(
          rawPurchaseOut.pick({ effectiveDeliveryStatus: true }),
          (row, loaded) => ({
            effectiveDeliveryStatus: loaded.delivery.get(row.id) ?? null,
          }),
        ),
        hydrationDeferred.fields(
          rawPurchaseOut.pick({ purchaserId: true }),
          (row, loaded) => ({
            purchaserId: loaded.purchasers.get(row.id) ?? null,
          }),
        ),
        hydrationDeferred.fields(
          rawPurchaseOut.pick({
            reconciliation: true,
            financialReconciliation: true,
            reconciliationLabel: true,
            financialReconciliationLabel: true,
          }),
          (row, loaded) => {
            const value = aggregateOf(loaded, row.id);
            const financial =
              loaded.financial.get(row.id) ?? emptyPurchaseFinancialAggregate();
            const paperwork: PurchasePaperworkInput = {
              // List storage projection has already decoded minor units to the dollar wire.
              statedTotal: rawPurchaseOut.shape.statedTotal.parse(
                row.statedTotal,
              ),
              expenseTotal: Number(value.vendorExpenseTotal),
              expenseCount: Number(value.vendorExpenseCount),
              unpricedExpenseCount: Number(value.vendorUnpricedExpenseCount),
              grossExpenseTotal: value.vendorGrossExpenseTotal,
              refundExpenseCount: value.vendorRefundExpenseCount,
              chargeUsdNativeFeeTotal: value.vendorChargeUsdNativeFeeTotal,
              postedRefundTotal: financial.postedRefundTotal,
              postedSettlementTotal: financial.postedTotal,
              sourceCurrency: row.sourceCurrency,
              sourceStatedTotalMinor:
                row.sourceStatedTotalMinor == null
                  ? null
                  : Number(row.sourceStatedTotalMinor),
              sourceExpenseTotalMinor: Number(
                value.vendorSourceExpenseTotalMinor,
              ),
              sourceGrossExpenseTotalMinor:
                value.vendorSourceGrossExpenseTotalMinor,
              sourceExpenseCount: Number(value.vendorSourceExpenseCount),
              sourceUnpricedExpenseCount: Number(
                value.vendorSourceUnpricedExpenseCount,
              ),
            };
            const reconciliation = reconcilePurchase(paperwork);
            const financialReconciliation = calculateFinancialReconciliation({
              settleableExpenseTotal: Number(value.settleableExpenseTotal),
              settleableUnpricedExpenseCount: Number(
                value.settleableUnpricedExpenseCount,
              ),
              ...financial,
            });
            const pending = loaded.pending.get(row.id);
            if (
              pending &&
              financialReconciliation.expectedRemainder != null &&
              pending <= financialReconciliation.expectedRemainder &&
              !financial.outstandingTransactionCount &&
              financialReconciliation.status !== "mismatch"
            )
              financialReconciliation.pendingShipmentAmount = pending;
            return {
              reconciliation,
              financialReconciliation,
              reconciliationLabel: reconciliationLabel(
                reconciliation,
                purchasePaperwork(paperwork),
              ),
              financialReconciliationLabel: settlementLabel(
                financialReconciliation,
              ),
            };
          },
        ),
      ];
    },
  },
});

const purchaseReader = createEntityReader({
  entity: "purchase",
  scaffold: purchaseScaffold,
  output: rawPurchaseOut,
});
/** One live Purchase by internal id; throws `PURCHASE_NOT_FOUND` when absent. */
export const readPurchaseById = purchaseReader.getByID;
/** One live Purchase by public code, or null. */
export const readPurchase = purchaseReader.getByShortcode;

/** Narrow root-table projection for relation paging; the scaffold owns the count. */
export function pagePurchaseRelationTargets(
  db: Database,
  where: SQL | undefined,
  orderBy: SQL[],
  input: Pick<EntityRelationPageInput, "offset" | "limit">,
) {
  return purchaseScaffold.raw(
    db,
    {
      filters: {},
      sorts: [],
      pagination: { pageIndex: 0, pageSize: input.limit },
      projection: [],
    },
    {
      where,
      orderBy,
      select: (page) =>
        getDb(db)
          .select({ id: purchase.id, code: purchase.shortcode })
          .from(purchase)
          .where(page.where)
          .orderBy(...page.orderBy)
          .limit(page.limit)
          .offset(input.offset),
    },
  );
}

export const reclassifyPurchaseDocument = async (
  db: Database,
  input: ReclassifyPurchaseDocumentInput,
  actor: ActorContext,
): Promise<RawPurchaseOut> => {
  const id = await resolveOrThrow(db, "purchase", input.purchaseId);
  const imageId = await resolveOrThrow(db, "image", input.imageId);
  await withTransaction(db, async (tx) => {
    await acquireMoneyLock(tx);
    const [before] = await tx
      .select()
      .from(entityAttachment)
      .where(
        and(
          eq(entityAttachment.entityId, id),
          eq(entityAttachment.imageId, imageId),
          notDeleted(entityAttachment),
        ),
      )
      .limit(1);
    if (!before) {
      throw createAppError(
        "IMAGE_NOT_FOUND",
        `Attachment ${input.imageId} is not filed against ${input.purchaseId}.`,
      );
    }
    if (before.documentKind === input.documentKind) return;
    await tx
      .update(entityAttachment)
      .set({ documentKind: input.documentKind, updatedAt: new Date() })
      .where(eq(entityAttachment.id, before.id));
    await touchUpdatedAt(tx, purchase, [id]);
    await logAuditEntry(tx, actor, {
      entityKind: "purchase",
      entityId: id,
      action: "update",
      changes: {
        documentKind: {
          from: before.documentKind,
          to: input.documentKind,
        },
      },
    });
  });
  return readPurchaseById(db, id);
};

/** Order IDs are vendor-scoped; never group same-number orders across vendors. */
export const getPurchaseExpenses = async (
  db: Database,
  id: PurchaseId,
): Promise<RawExpenseOut[]> => {
  const rows = await getDb(db)
    .select({ id: expense.id })
    .from(expense)
    .where(and(eq(expense.purchaseId, id), notDeleted(expense)))
    .orderBy(asc(expense.date), asc(expense.name));
  const read = await expenseScaffold.getByIds(
    db,
    rows.map((row) => row.id),
  );
  return read.data.map((row) => rawExpenseOut.parse(row));
};

export const createPurchase = defineMutationWriter({
  entity: "purchase",
  read: async (
    receipt: MutationReceipt<"purchase">,
    db: Database,
    _data: PurchaseCreateInput,
    _actor: ActorContext,
  ) => readMutationById(readPurchaseById, db, receipt.entityId),
  write: async (
    readOutput,
    db: Database,
    data: PurchaseCreateInput,
    actor: ActorContext,
  ) => {
    const [created] = await withTransaction(db, (tx) =>
      createPurchases(tx, [data], actor),
    );
    return readOutput({ entityId: created!.id, shortcode: created!.shortcode });
  },
});

/** Optional shortcodes resolved in one statement, in input order. */
const resolveOptional = async <
  E extends
    | "project"
    | "outing"
    | "spendingCategory"
    | "vendorAccount"
    | "financialAccount",
>(
  tx: DrizzleTransaction,
  entity: E,
  codes: readonly (string | null | undefined)[],
) => {
  const present = codes.filter((code): code is string => Boolean(code));
  const ids = await resolveAllOrThrow(tx, entity, present);
  let index = 0;
  return codes.map((code) => (code ? ids[index++]! : null));
};

/**
 * The create path for one or many Purchases: each reference kind resolves in
 * one statement, then one identity insert and one audit insert. Rows are
 * created and returned in input order.
 */
type PurchaseReferences = {
  vendorId: VendorId;
  vendorAccountId: VendorAccountId | null;
  defaultProjectId: ProjectId | null;
  defaultOutingId: OutingId | null;
  pointsAccountId: FinancialAccountId | null;
  spendingCategoryId: SpendingCategoryId | null;
  purchaserOverrideId: LedgerPartyId | null | undefined;
};

/** A new Purchase's stored values on resolved references. */
const purchaseInsertValues = (
  data: PurchaseCreateInput,
  references: PurchaseReferences,
) => ({
  defaultProjectId: references.defaultProjectId,
  defaultOutingId: references.defaultOutingId,
  pointsAccountId: references.pointsAccountId,
  pointsUsed: data.pointsUsed,
  spendingCategoryId: references.spendingCategoryId,
  spendingCategoryOrigin: data.spendingCategoryId
    ? ("manual" as const)
    : ("legacy" as const),
  itemizationExpectation: data.itemizationExpectation,
  defaultTrade: data.defaultTrade,
  vendorId: references.vendorId,
  vendorAccountId: references.vendorAccountId,
  purchaserOverrideId: references.purchaserOverrideId,
  orderId: canonicalOrderId(data.orderId ?? null),
  displayLabel: data.displayLabel?.trim() || null,
  date: data.date,
  statedTotal:
    data.statedTotal == null
      ? data.statedTotal
      : moneyToMinor(data.statedTotal),
  sourceCurrency: data.sourceCurrency,
  sourceStatedTotalMinor: data.sourceStatedTotalMinor,
  fxStatus: data.fxStatus,
  fxRate: data.fxRate,
  fxRateDate: data.fxRateDate,
  notes: data.notes,
});

/** A foreign Purchase whose USD figures still follow its money. */
const followsFx = (row: {
  sourceCurrency: string | null;
  fxStatus: string | null;
  lifecycleDisposition: string;
}) =>
  row.lifecycleDisposition !== "cancelled" &&
  row.sourceCurrency !== null &&
  row.fxStatus !== "manual";

/**
 * Ensures every non-null `vendorAccountId` belongs to the effective `vendorId`
 * on the Purchase so changing Vendor or assigning an account can never leave a
 * cross-vendor `VendorAccount` attached (which breaks `PurchaseReadSnapshot`
 * joins and account-owner attribution).
 */
async function assertVendorAccountsMatchVendors(
  tx: DrizzleTransaction,
  pairs: readonly {
    vendorId: VendorId;
    vendorAccountId: VendorAccountId | null | undefined;
  }[],
): Promise<void> {
  const accountIds = [
    ...new Set(
      pairs
        .map((pair) => pair.vendorAccountId)
        .filter((id): id is VendorAccountId => id != null),
    ),
  ];
  if (accountIds.length === 0) return;
  const rows = await tx
    .select({ id: vendorAccount.id, vendorId: vendorAccount.vendorId })
    .from(vendorAccount)
    .where(
      and(inArray(vendorAccount.id, accountIds), notDeleted(vendorAccount)),
    )
    .orderBy(vendorAccount.id)
    .for("share");
  const ownerByAccountId = new Map(rows.map((row) => [row.id, row.vendorId]));
  for (const { vendorId, vendorAccountId } of pairs) {
    if (vendorAccountId == null) continue;
    if (ownerByAccountId.get(vendorAccountId) !== vendorId) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "The selected VendorAccount belongs to a different Vendor than this Purchase. Clear or update vendorAccountId to match vendorId.",
      );
    }
  }
}

async function createPurchases(
  tx: DrizzleTransaction,
  inputs: readonly PurchaseCreateInput[],
  actor: ActorContext,
) {
  if (!inputs.length) return [];
  await acquireMoneyLock(tx);
  const vendorIds = await resolveAllOrThrow(
    tx,
    "vendor",
    inputs.map((data) => data.vendorId),
  );
  const vendorAccountIds = await resolveOptional(
    tx,
    "vendorAccount",
    inputs.map((data) => data.vendorAccountId),
  );
  await assertVendorAccountsMatchVendors(
    tx,
    inputs.map((_, index) => ({
      vendorId: vendorIds[index]!,
      vendorAccountId: vendorAccountIds[index] ?? null,
    })),
  );
  const projectIds = await resolveOptional(
    tx,
    "project",
    inputs.map((data) => data.defaultProjectId),
  );
  const outingIds = await resolveOptional(
    tx,
    "outing",
    inputs.map((data) => data.defaultOutingId),
  );
  const pointsAccountIds = await resolveOptional(
    tx,
    "financialAccount",
    inputs.map((data) => data.pointsAccountId),
  );
  await assertPoints(
    tx,
    inputs.map((data, index) => ({
      pointsAccountId: pointsAccountIds[index] ?? null,
      pointsUsed: data.pointsUsed ?? null,
    })),
  );
  const categoryIds = await resolveOptional(
    tx,
    "spendingCategory",
    inputs.map((data) => data.spendingCategoryId),
  );
  await assertAssignableSpendingCategories(tx, categoryIds);
  const purchaserIds = await resolveMemberAssignees(
    tx,
    inputs.map((data) => data.purchaserOverrideId),
  );
  const batchOrderKeys = new Set<string>();
  for (const [index, data] of inputs.entries()) {
    const vendorId = vendorIds[index]!;
    const orderId = canonicalOrderId(data.orderId ?? null);
    if (!orderId) continue;
    const key = JSON.stringify([vendorId, normalizeOrderKey(orderId)]);
    if (
      batchOrderKeys.has(key) ||
      (
        await purchaseOwnerFor(tx, {
          vendorId,
          orderId,
          date: data.date ?? null,
        })
      ).kind !== "new"
    )
      throw createAppError(
        "PURCHASE_MERGE_ORDER_COLLISION",
        "This Vendor already has a Purchase with the printed order ID. Review that Purchase before adding another.",
      );
    batchOrderKeys.add(key);
  }
  const created = await createPurchaseEventRecords(
    tx,
    "purchase",
    inputs.map((data, index) =>
      purchaseInsertValues(data, {
        vendorId: vendorIds[index]!,
        vendorAccountId: vendorAccountIds[index]!,
        defaultProjectId: projectIds[index]!,
        defaultOutingId: outingIds[index]!,
        pointsAccountId: pointsAccountIds[index]!,
        spendingCategoryId: categoryIds[index]!,
        purchaserOverrideId: purchaserIds[index],
      }),
    ),
    actor,
  );
  // Claim uploaded documents in the insert transaction so failure leaves no pending files.
  for (const [index, row] of created.entries())
    if (inputs[index]!.pendingImageIds !== undefined)
      await syncPurchaseImages(
        tx,
        row.id,
        inputs[index]!.pendingImageIds,
        undefined,
        undefined,
      );
  await snapForeignPurchasesFxAfterCommit(
    tx,
    created.filter(followsFx).map((row) => row.id),
  );
  // An order Email can arrive before its Purchase exists.
  const ordered = created.filter((row) => row.orderId);
  if (ordered.length)
    await reconcileEmailOrderInputs(databaseForTransaction(tx), {
      purchaseIds: ordered.map((row) => row.id),
    });
  if (created.length <= 20) {
    await refreshPurchaseReadSnapshots(
      tx,
      created.map((row) => row.id),
    );
  }
  return created;
}

const resolvePurchaseDefaultProjectUpdate = async (
  tx: DrizzleTransaction,
  shortcode: string | null | undefined,
) => (shortcode == null ? shortcode : resolveOrThrow(tx, "project", shortcode));

const resolvePurchaseDefaultOutingUpdate = async (
  tx: DrizzleTransaction,
  shortcode: string | null | undefined,
) => (shortcode == null ? shortcode : resolveOrThrow(tx, "outing", shortcode));

const POINTS_ACCOUNT_KINDS = new Set(["stored_value", "other"]);

/** Points name a program and a number together, and the program is no card or bank account. */
const assertPoints = async (
  tx: DrizzleTransaction,
  rows: readonly Pick<PurchaseRow, "pointsAccountId" | "pointsUsed">[],
) => {
  if (
    rows.some(
      ({ pointsAccountId, pointsUsed }) =>
        (pointsAccountId === null) !== (pointsUsed === null),
    )
  )
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Points used need both a program and a number. Set both, or clear both.",
    );
  const ids = uniq(
    rows.flatMap(({ pointsAccountId }) => pointsAccountId ?? []),
  );
  if (!ids.length) return;
  const accounts = await tx
    .select({ identity: financialAccount.identity })
    .from(financialAccount)
    .where(inArray(financialAccount.id, ids));
  if (accounts.some(({ identity }) => !POINTS_ACCOUNT_KINDS.has(identity.kind)))
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Points come from a points or miles account, not a card, bank account, cash or loan.",
    );
};

const touchesPoints = (data: PurchaseUpdateData): boolean =>
  data.pointsAccountId !== undefined || data.pointsUsed !== undefined;

/** The program an update names, once it and the number make a valid pair with what is stored. */
const resolvePurchasePointsUpdate = async (
  tx: DrizzleTransaction,
  before: Pick<PurchaseRow, "pointsAccountId" | "pointsUsed">,
  data: PurchaseUpdateData,
) => {
  if (!touchesPoints(data)) return undefined;
  const { pointsAccountId: code, pointsUsed } = data;
  const pointsAccountId =
    code == null ? code : await resolveOrThrow(tx, "financialAccount", code);
  await assertPoints(tx, [
    {
      pointsAccountId:
        pointsAccountId === undefined
          ? before.pointsAccountId
          : pointsAccountId,
      pointsUsed: pointsUsed === undefined ? before.pointsUsed : pointsUsed,
    },
  ]);
  return pointsAccountId;
};

const resolvePurchaseCategoryUpdate = async (
  tx: DrizzleTransaction,
  shortcode: string | null | undefined,
) => {
  if (shortcode == null) return shortcode;
  const id = await resolveOrThrow(tx, "spendingCategory", shortcode);
  await assertAssignableSpendingCategory(tx, id);
  return id;
};

const reviewedPurchaseCategoryOrigin = (
  value: PurchaseUpdateData["spendingCategoryId"],
  sourceOrigin?: "source" | "legacy",
): "manual" | "source" | "legacy" | undefined =>
  value === undefined ? undefined : (sourceOrigin ?? "manual");

/**
 * Single-record fields safe under shared `cubby:money` + exclusive
 * `purchase:<id>`. Every downstream read/write for these fields stays strictly
 * local to this Purchase and never acquires exclusive `cubby:money`. Identity,
 * financial, FX, account, purchaser, lifecycle, document, and inherited-policy
 * edits (`spendingCategoryId`, `defaultProjectId`, `defaultTrade`, which
 * validate cross-record Expense invariants alongside concurrent Product
 * category updates) retain exclusive `cubby:money`.
 */
const SCOPED_PURCHASE_UPDATE_FIELDS = new Set<string>([
  "notes",
  "displayLabel",
  "defaultOutingId",
  "itemizationExpectation",
]);

/**
 * The money scopes a single-record Purchase update holds, or `undefined` when
 * it requires exclusive `cubby:money`.
 */
export const purchaseUpdateMoneyScopes = (
  id: PurchaseId,
  data: PurchaseUpdateData,
): readonly string[] | undefined => {
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;
    if (!SCOPED_PURCHASE_UPDATE_FIELDS.has(key)) return undefined;
  }
  return [`purchase:${id}`];
};

/**
 * Purchase fields whose change can alter any column of `PurchaseReadSnapshot`
 * (or its joined attachments/expenses/email links). Pure annotation/routing
 * edits (`notes`, `displayLabel`, `defaultProjectId`, `defaultOutingId`,
 * `defaultTrade`) leave `PurchaseReadSnapshot` invariant.
 */
const SNAPSHOT_AFFECTING_PURCHASE_FIELDS = new Set<string>([
  "vendorId",
  "vendorAccountId",
  "purchaserOverrideId",
  "statedTotal",
  "sourceCurrency",
  "sourceStatedTotalMinor",
  "itemizationExpectation",
  "spendingCategoryId",
  "date",
  "orderId",
  "lifecycleDisposition",
  "cancellationOffsets",
  "undoCancellation",
  "receiptNumber",
  "lineReferenceCorrection",
  "lineCostCorrection",
  "pendingImageIds",
  "removeImageIds",
  "imageOrder",
]);

const needsPurchaseReadSnapshotRefresh = (data: PurchaseUpdateData): boolean =>
  Object.entries(data).some(
    ([key, value]) =>
      value !== undefined && SNAPSHOT_AFFECTING_PURCHASE_FIELDS.has(key),
  );

const FX_AFFECTING_PURCHASE_FIELDS = new Set<string>([
  "sourceCurrency",
  "sourceStatedTotalMinor",
  "statedTotal",
  "fxStatus",
  "fxRate",
  "fxRateDate",
  "date",
  "vendorId",
]);

const touchesPurchaseFx = (data: PurchaseUpdateData): boolean =>
  Object.entries(data).some(
    ([key, value]) =>
      value !== undefined && FX_AFFECTING_PURCHASE_FIELDS.has(key),
  );

async function applyPurchaseCancellation(
  tx: DrizzleTransaction,
  before: typeof purchase.$inferSelect,
  data: PurchaseUpdateData,
  nextStatedTotal: bigint | null,
  actor: ActorContext,
) {
  const { id } = before;
  if (
    data.cancellationOffsets &&
    (data.lifecycleDisposition !== "cancelled" ||
      before.lifecycleDisposition !== "active")
  )
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Pair reversals only when cancelling an active purchase.",
    );
  // A member may finish a documented cancellation after entering offsets.
  // Neither an unrelated credit nor a zero total proves the order was reversed.
  if (
    data.lifecycleDisposition !== undefined &&
    data.lifecycleDisposition !== before.lifecycleDisposition
  ) {
    if (
      data.lifecycleDisposition !== "cancelled" ||
      before.lifecycleDisposition !== "active" ||
      (data.statedTotal === undefined
        ? before.statedTotal
        : nextStatedTotal) !== 0n
    )
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Only an active order with a zero stated total can be marked cancelled here.",
      );
    const lines = await tx
      .select()
      .from(expense)
      .where(and(eq(expense.purchaseId, id), notDeleted(expense)));
    const [allocation] = await tx
      .select({ id: financialTransactionAllocation.id })
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, id),
          notDeleted(financialTransactionAllocation),
        ),
      )
      .limit(1);
    const byCode = new Map(lines.map((line) => [line.shortcode, line]));
    const changes = (data.cancellationOffsets ?? []).map(
      ({ originalId, reversalId }) => {
        const line = byCode.get(originalId);
        const reversal = byCode.get(reversalId);
        if (
          !line ||
          !reversal ||
          line === reversal ||
          line.offsetsExpenseId ||
          reversal.offsetsExpenseId
        )
          throw createAppError(
            "CONSTRAINT_VIOLATION",
            "Each cancellation pair needs distinct unpaired lines from this purchase.",
          );
        reversal.offsetsExpenseId = line.id;
        return { id: reversal.id, values: { offsetsExpenseId: line.id } };
      },
    );
    if (allocation || !hasCompleteCancellationOffsets(lines))
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Cancellation requires matching signed offsets and no settlement allocations.",
      );
    if (changes.length)
      await updatePurchaseEventRecords(
        databaseForTransaction(tx),
        "expense",
        changes,
        actor,
      );
  }
}

type PurchaseRow = typeof purchase.$inferSelect;

function purchaseUpdateValues(
  before: PurchaseRow,
  data: PurchaseUpdateData,
  references: Partial<PurchaseReferences>,
  statedTotal: bigint | null | undefined,
  sourceOrigin?: "source" | "legacy",
) {
  const cancelled =
    (data.lifecycleDisposition ?? before.lifecycleDisposition) === "cancelled";
  const sourceCurrency =
    data.sourceCurrency === undefined
      ? before.sourceCurrency
      : data.sourceCurrency;
  const cancelling = cancelled && before.lifecycleDisposition !== "cancelled";
  const fxEdits = [
    "sourceCurrency",
    "sourceStatedTotalMinor",
    "fxStatus",
    "fxRate",
    "fxRateDate",
  ] as const;

  if (cancelled && statedTotal !== undefined && statedTotal !== 0n)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "A cancelled purchase must keep a zero stated total. Undo the cancellation to restore its prior total.",
    );
  if (
    cancelling &&
    fxEdits.some(
      (field) => data[field] !== undefined && data[field] !== before[field],
    )
  )
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Record currency and exchange rate changes separately from cancellation.",
    );
  if (
    cancelled &&
    !cancelling &&
    sourceCurrency !== null &&
    (data.fxStatus !== undefined || data.sourceCurrency !== undefined) &&
    (data.fxStatus === undefined ? before.fxStatus : data.fxStatus) !== "manual"
  )
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "A cancelled purchase cannot follow exchange rate changes.",
    );

  // Freeze foreign totals on cancellation, including when the USD total was already zero.
  const fxOverridden =
    sourceCurrency !== null &&
    (cancelling
      ? before.fxStatus !== "manual"
      : data.fxStatus === undefined &&
        ((statedTotal != null && statedTotal !== before.statedTotal) ||
          (data.fxRate != null && data.fxRate !== before.fxRate)));

  return {
    fxOverridden,
    values: buildPartialUpdateValues({
      ...references,
      spendingCategoryOrigin: reviewedPurchaseCategoryOrigin(
        data.spendingCategoryId,
        sourceOrigin,
      ),
      itemizationExpectation: data.itemizationExpectation,
      lifecycleDisposition: data.lifecycleDisposition,
      defaultTrade: data.defaultTrade,
      orderId:
        data.orderId === undefined ? undefined : data.orderId?.trim() || null,
      displayLabel:
        data.displayLabel === undefined
          ? undefined
          : data.displayLabel?.trim() || null,
      date: data.date,
      statedTotal,
      sourceCurrency: data.sourceCurrency,
      sourceStatedTotalMinor: data.sourceStatedTotalMinor,
      fxStatus: fxOverridden ? ("manual" as const) : data.fxStatus,
      fxRate: data.fxRate,
      fxRateDate: data.fxRateDate,
      pointsUsed: data.pointsUsed,
      notes: data.notes,
    }),
  };
}

const validatesPurchaseInheritance = (data: PurchaseUpdateData) =>
  ["vendorId", "defaultProjectId", "spendingCategoryId", "defaultTrade"].some(
    (key) => key in data,
  );

async function assertPurchaseOrderUpdate(
  tx: DrizzleTransaction,
  before: PurchaseRow,
  data: PurchaseUpdateData,
  resolvedVendorId: VendorId | undefined,
  resolvedVendorAccountId: VendorAccountId | null | undefined,
) {
  // A Vendor or printed ID edit can move the Purchase to an occupied order key.
  const nextVendorId = resolvedVendorId ?? before.vendorId;
  const nextVendorAccountId =
    resolvedVendorAccountId === undefined
      ? before.vendorAccountId
      : resolvedVendorAccountId;
  if (
    nextVendorAccountId !== null &&
    (nextVendorId !== before.vendorId ||
      nextVendorAccountId !== before.vendorAccountId)
  ) {
    await assertVendorAccountsMatchVendors(tx, [
      { vendorId: nextVendorId, vendorAccountId: nextVendorAccountId },
    ]);
  }
  const nextOrderId =
    data.orderId === undefined ? before.orderId : data.orderId?.trim() || null;
  if (
    nextOrderId !== null &&
    (nextVendorId !== before.vendorId || nextOrderId !== before.orderId)
  ) {
    const clash = vendorOrderOwners(
      await findVendorOrderOwner(tx, {
        vendorId: nextVendorId,
        orderId: nextOrderId,
      }),
    ).some((row) => row.id !== before.id);
    if (clash) {
      throw createAppError(
        "PURCHASE_MERGE_ORDER_COLLISION",
        `Another purchase for this vendor already carries order id ${nextOrderId}. Merge the two purchases instead of moving this one onto it.`,
      );
    }
  }
}

export const updatePurchase = defineMutationWriter({
  entity: "purchase",
  read: async (
    receipt: MutationReceipt<"purchase">,
    db: Database,
    _shortcode: PurchaseShortcode,
    _data: PurchaseUpdateData,
    _actor: ActorContext,
    _options: { spendingCategoryOrigin?: "source" } = {},
  ) => ({
    output: await readPurchaseById(db, receipt.entityId),
    entityId: receipt.entityId,
    detachedImageKeys: receipt.detachedImageKeys ?? [],
  }),
  write: async (
    readOutput,
    db: Database,
    shortcode: PurchaseShortcode,
    request: PurchaseUpdateData,
    actor: ActorContext,
    options: { spendingCategoryOrigin?: "source" } = {},
  ) => {
    let id: PurchaseId;
    let preloadedBefore: PurchaseRow | undefined;
    if (hasActiveMoneyLockBoundary(db)) {
      const parsed = parseShortcode(shortcode);
      if (parsed?.type === "purchase") {
        const [found] = await getDb(db)
          .select()
          .from(purchase)
          .where(
            and(eq(purchase.shortcode, parsed.shortcode), notDeleted(purchase)),
          )
          .limit(1);
        if (found) {
          id = found.id;
          preloadedBefore = found;
        } else {
          id = await resolveOrThrow(db, "purchase", shortcode);
        }
      } else {
        id = await resolveOrThrow(db, "purchase", shortcode);
      }
    } else {
      id = await resolveOrThrow(db, "purchase", shortcode);
    }

    let detachedImageKeys: string[] = [];
    let resolvedShortcode: string | undefined;
    let beforeColumns: Readonly<Record<string, unknown>> | undefined;
    let savedColumns: Readonly<Record<string, unknown>> | undefined;
    const scopes = purchaseUpdateMoneyScopes(id, request);
    const withLock = <T>(fn: (txDb: Database) => Promise<T>) =>
      scopes ? withMoneyScope(db, scopes, fn) : withMoneyLock(db, fn);

    await withLock(async (txDb) => {
      const tx = boundTransaction(txDb);
      if (!tx) throw new Error("Expected active transaction in updatePurchase");
      const before =
        preloadedBefore ??
        (
          await tx
            .select()
            .from(purchase)
            .where(and(eq(purchase.id, id), notDeleted(purchase)))
            .limit(1)
        )[0];
      if (!before) {
        throw createAppError("PURCHASE_NOT_FOUND", `Purchase not found: ${id}`);
      }
      resolvedShortcode = before.shortcode;
      if (request.lineReferenceCorrection) {
        await correctLineReferences(tx, before, request, actor);
        await refreshPurchaseReadSnapshots(tx, [id]);
        return;
      }
      if (request.lineCostCorrection) {
        await correctLineCosts(tx, before, request, actor);
        await refreshPurchaseReadSnapshots(tx, [id]);
        return;
      }
      const correction = request.receiptNumber
        ? await prepareReceiptNumber(tx, before, request, actor)
        : null;
      const data: PurchaseUpdateData = correction
        ? { orderId: correction.orderId }
        : request;
      if (data.undoCancellation !== undefined) {
        if (
          Object.entries(data).some(
            ([key, value]) => key !== "undoCancellation" && value !== undefined,
          )
        )
          throw createAppError(
            "CONSTRAINT_VIOLATION",
            "Undo a cancellation separately from other purchase edits.",
          );
        await undoManualCancellation(tx, before, data.undoCancellation, actor);
        await refreshPurchaseReadSnapshots(tx, [id]);
        return;
      }

      let resolvedVendorId: VendorId | undefined;
      if (data.vendorId !== undefined) {
        resolvedVendorId = await resolveOrThrow(tx, "vendor", data.vendorId);
      }
      const resolvedVendorAccountId =
        data.vendorAccountId === undefined
          ? undefined
          : data.vendorAccountId === null
            ? null
            : await resolveOrThrow(tx, "vendorAccount", data.vendorAccountId);

      await assertPurchaseOrderUpdate(
        tx,
        before,
        data,
        resolvedVendorId,
        resolvedVendorAccountId,
      );

      if (
        data.pendingImageIds !== undefined ||
        data.removeImageIds !== undefined ||
        data.imageOrder !== undefined
      ) {
        detachedImageKeys = await syncPurchaseImages(
          tx,
          id,
          data.pendingImageIds,
          data.removeImageIds,
          data.imageOrder,
        );
      }

      const statedTotal =
        data.statedTotal == null
          ? data.statedTotal
          : moneyToMinor(data.statedTotal);
      if (
        data.cancellationOffsets !== undefined ||
        data.lifecycleDisposition !== undefined
      ) {
        await applyPurchaseCancellation(
          tx,
          before,
          data,
          statedTotal ?? null,
          actor,
        );
      }
      const { fxOverridden, values } = purchaseUpdateValues(
        before,
        data,
        {
          vendorId: resolvedVendorId,
          vendorAccountId: resolvedVendorAccountId,
          purchaserOverrideId:
            data.purchaserOverrideId === undefined
              ? undefined
              : await resolveMemberAssignee(tx, data.purchaserOverrideId),
          defaultProjectId:
            data.defaultProjectId === undefined
              ? undefined
              : await resolvePurchaseDefaultProjectUpdate(
                  tx,
                  data.defaultProjectId,
                ),
          defaultOutingId:
            data.defaultOutingId === undefined
              ? undefined
              : await resolvePurchaseDefaultOutingUpdate(
                  tx,
                  data.defaultOutingId,
                ),
          pointsAccountId: await resolvePurchasePointsUpdate(tx, before, data),
          spendingCategoryId:
            data.spendingCategoryId === undefined
              ? undefined
              : await resolvePurchaseCategoryUpdate(
                  tx,
                  data.spendingCategoryId,
                ),
        },
        statedTotal,
        options.spendingCategoryOrigin ??
          (restoresLegacyPurchase(db, shortcode) ? "legacy" : undefined),
      );
      const [after] = await updatePurchaseEventRecordsReturning(
        txDb,
        "purchase",
        [{ id, values }],
        actor,
        {
          scopes,
          releaseOrderId: correction?.orderId === null,
          beforeRows: [before],
        },
      );
      if (!after)
        throw createAppError(
          "PURCHASE_NOT_FOUND",
          "The Purchase no longer exists.",
        );
      resolvedShortcode = after.shortcode;
      beforeColumns = before;
      savedColumns = savedAuthoredColumns(after, values);
      if (touchesPurchaseFx(data) && followsFx(after))
        await snapForeignPurchasesFxAfterCommit(tx, [id]);

      if (validatesPurchaseInheritance(data)) {
        await validatePurchaseItemInheritance(tx, [id]);
        await validateLiveInheritedPolicies(tx, {
          kind: "purchase",
          ids: [id],
        });
      }

      const manualCancellation =
        before.lifecycleDisposition === "active" &&
        after.lifecycleDisposition === "cancelled"
          ? await manualCancellationReceipt(
              tx,
              before,
              after,
              data.cancellationOffsets ?? [],
              fxOverridden,
            )
          : undefined;
      // The money writer already recorded the field diff. Only this path
      // owns the offset pairs and evidence needed to undo a cancellation.
      if (manualCancellation) {
        await logAuditEntry(tx, actor, {
          entityKind: "purchase",
          entityId: id,
          action: "update",
          changes: {
            manualCancellation: { from: null, to: manualCancellation },
          },
        });
      }
      if (
        after.orderId &&
        (after.orderId !== before.orderId || after.vendorId !== before.vendorId)
      )
        await reconcileEmailOrderInputs(txDb, {
          purchaseIds: [id],
        });
      if (correction) await correction.record(after);
      if (needsPurchaseReadSnapshotRefresh(request))
        await refreshPurchaseReadSnapshots(tx, [id]);
    });

    return readOutput({
      entityId: id,
      shortcode: resolvedShortcode,
      beforeColumns,
      savedColumns,
      detachedImageKeys,
    });
  },
});

type PurchaseEdit = { id: PurchaseShortcode; data: PurchaseUpdateData };
type PurchaseUpdateReceipt = MutationReceipt<"purchase"> & {
  shortcode: PurchaseShortcode;
};

const requiresOrderedPurchaseUpdate = (data: PurchaseUpdateData) =>
  [
    data.vendorId,
    data.orderId,
    data.pendingImageIds,
    data.removeImageIds,
    data.imageOrder,
    data.lifecycleDisposition,
    data.cancellationOffsets,
    data.undoCancellation,
    data.receiptNumber,
    data.lineReferenceCorrection,
    data.lineCostCorrection,
  ].some((value) => value !== undefined);

async function writeIndependentPurchaseUpdates(
  tx: DrizzleTransaction,
  edits: readonly PurchaseEdit[],
  actor: ActorContext,
): Promise<PurchaseUpdateReceipt[]> {
  const beforeByCode = await resolveRowsOrThrow(
    tx,
    "purchase",
    edits.map(({ id }) => id),
  );
  const resolveReferences = async <
    E extends
      | "vendorAccount"
      | "project"
      | "outing"
      | "spendingCategory"
      | "financialAccount",
  >(
    entity: E,
    codes: readonly (string | null | undefined)[],
  ) => {
    const ids = await resolveAllOrThrow(
      tx,
      entity,
      codes.filter((code) => code != null),
    );
    let index = 0;
    return codes.map((code) => (code == null ? code : ids[index++]!));
  };

  const accounts = await resolveReferences(
    "vendorAccount",
    edits.map(({ data }) => data.vendorAccountId),
  );
  await assertVendorAccountsMatchVendors(
    tx,
    edits.flatMap(({ id }, index) => {
      const nextVendorAccountId = accounts[index];
      if (nextVendorAccountId == null) return [];
      const before = beforeByCode.get(id)!;
      return [
        { vendorId: before.vendorId, vendorAccountId: nextVendorAccountId },
      ];
    }),
  );
  const purchasers = await resolveMemberAssignees(
    tx,
    edits.map(({ data }) => data.purchaserOverrideId),
  );
  const projects = await resolveReferences(
    "project",
    edits.map(({ data }) => data.defaultProjectId),
  );
  const outings = await resolveReferences(
    "outing",
    edits.map(({ data }) => data.defaultOutingId),
  );
  const pointsAccounts = await resolveReferences(
    "financialAccount",
    edits.map(({ data }) => data.pointsAccountId),
  );
  const categories = await resolveReferences(
    "spendingCategory",
    edits.map(({ data }) => data.spendingCategoryId),
  );
  await assertAssignableSpendingCategories(tx, categories);

  const writes = edits.map(({ id, data }, index) => {
    const before = beforeByCode.get(id)!;
    const { values } = purchaseUpdateValues(
      before,
      data,
      {
        vendorAccountId: accounts[index],
        purchaserOverrideId: purchasers[index],
        defaultProjectId: projects[index],
        defaultOutingId: outings[index],
        pointsAccountId: pointsAccounts[index],
        spendingCategoryId: categories[index],
      },
      data.statedTotal == null
        ? data.statedTotal
        : moneyToMinor(data.statedTotal),
    );
    return { id: before.id, values };
  });
  await assertPoints(
    tx,
    edits.flatMap(({ id, data }, index) =>
      touchesPoints(data)
        ? [{ ...beforeByCode.get(id)!, ...writes[index]!.values }]
        : [],
    ),
  );
  const afterRows = await updatePurchaseEventRecordsReturning(
    databaseForTransaction(tx),
    "purchase",
    writes,
    actor,
    { beforeRows: [...beforeByCode.values()] },
  );
  const afterById = new Map(afterRows.map((row) => [row.id, row]));
  const inheritanceIds = edits.flatMap(({ id, data }) =>
    validatesPurchaseInheritance(data) ? [beforeByCode.get(id)!.id] : [],
  );
  if (inheritanceIds.length) {
    await validatePurchaseItemInheritance(tx, inheritanceIds);
    await validateLiveInheritedPolicies(tx, {
      kind: "purchase",
      ids: inheritanceIds,
    });
  }

  const fxIds: PurchaseId[] = [];
  const snapshotIds: PurchaseId[] = [];
  for (const [index, { id }] of writes.entries()) {
    const edit = edits[index]!;
    const after = afterById.get(id);
    if (!after)
      throw createAppError(
        "PURCHASE_NOT_FOUND",
        "The Purchase no longer exists.",
      );
    if (touchesPurchaseFx(edit.data) && followsFx(after)) fxIds.push(id);
    if (needsPurchaseReadSnapshotRefresh(edit.data)) snapshotIds.push(id);
  }
  await snapForeignPurchasesFxAfterCommit(tx, fxIds);
  if (snapshotIds.length) await refreshPurchaseReadSnapshots(tx, snapshotIds);
  return edits.map(({ id }) => ({
    entityId: beforeByCode.get(id)!.id,
    shortcode: id,
  }));
}

function purchaseUpdateRefusal(error: unknown) {
  const refusal = appErrorFromUnknown(error) ?? translateDatabaseError(error);
  return refusal && isExpectedAppError(refusal) ? refusal : null;
}

export async function updatePurchases(
  db: Database,
  edits: readonly PurchaseEdit[],
  actor: ActorContext,
): Promise<PurchaseUpdateReceipt[]> {
  if (!edits.length) return [];
  return withTransaction(db, async (tx) => {
    await acquireMoneyLock(tx);
    const locked = databaseForTransaction(tx);
    const receipts: PurchaseUpdateReceipt[] = [];
    let pending: PurchaseEdit[] = [];

    const writeInOrder = async (ordered: readonly PurchaseEdit[]) => {
      for (const { id, data } of ordered) {
        try {
          receipts.push(
            await updatePurchase.withOutput(
              async (receipt) => ({
                ...receipt,
                shortcode: parseShortcodeFor("purchase", id),
              }),
              locked,
              id,
              data,
              actor,
            ),
          );
        } catch (error) {
          const refusal = purchaseUpdateRefusal(error);
          if (!refusal) throw error;
          rethrowMoneyRefusal(id, refusal, error);
        }
      }
    };
    const flushIndependent = async () => {
      for (const run of distinctRuns(
        pending.map((edit) => ({
          ...edit,
          id: parseShortcodeFor("purchase", edit.id),
        })),
      )) {
        try {
          receipts.push(
            ...(await withTransaction(locked, (savepoint) =>
              writeIndependentPurchaseUpdates(savepoint, run, actor),
            )),
          );
        } catch (error) {
          if (!purchaseUpdateRefusal(error)) throw error;
          // The savepoint discards the set. Replay under the same money lock
          // to identify the first refusal with the original reason and blockers.
          await writeInOrder(run);
        }
      }
      pending = [];
    };

    for (const edit of edits) {
      if (requiresOrderedPurchaseUpdate(edit.data)) {
        await flushIndependent();
        await writeInOrder([edit]);
      } else {
        pending.push(edit);
      }
    }
    await flushIndependent();
    return receipts;
  });
}

export const linkExpensesToPurchase = async (
  db: Database,
  input: LinkExpensesToPurchaseInput,
  actor: ActorContext,
): Promise<RawPurchaseOut> => {
  const purchaseId = await resolveOrThrow(db, "purchase", input.purchaseId);

  // Resolve INCLUDING soft-deleted rows. A live-only lookup here would throw
  // EXPENSE_NOT_FOUND for a tombstoned line, but this function's contract is to
  // skip a selection with no live lines silently (see `before.length === 0`
  // below) — only a code that names nothing at all is an error.
  const resolvedExpenses = await resolveShortcodes(db, input.expenseIds);
  const resolvedExpense = (code: string) => {
    const parsed = parseShortcode(code);
    return parsed?.type === "expense"
      ? resolvedExpenses.get(parsed.shortcode)
      : undefined;
  };
  const missingExpenses = input.expenseIds.filter(
    (code) => resolvedExpense(code)?.entity !== "expense",
  );
  if (missingExpenses.length > 0) {
    throw createAppError(
      "EXPENSE_NOT_FOUND",
      `Expense(s) not found: ${missingExpenses.join(", ")}`,
    );
  }
  const expenseIds = input.expenseIds.map((code) => {
    const ref = resolvedExpense(code);
    if (ref?.entity !== "expense") {
      throw createAppError("EXPENSE_NOT_FOUND", `Expense not found: ${code}`);
    }
    return ref.id;
  });

  await withTransaction(db, async (tx) => {
    await acquireMoneyLock(tx);
    const [target] = await tx
      .select({ id: purchase.id })
      .from(purchase)
      .where(and(eq(purchase.id, purchaseId), notDeleted(purchase)))
      .limit(1);
    if (!target) {
      throw createAppError(
        "PURCHASE_NOT_FOUND",
        `Purchase not found: ${purchaseId}`,
      );
    }

    const before = await tx
      .select({
        id: expense.id,
        productId: expense.productId,
        purchaseId: expense.purchaseId,
        sourceCostMinor: expense.sourceCostMinor,
      })
      .from(expense)
      .where(and(inArray(expense.id, expenseIds), notDeleted(expense)));
    const moving = before.filter((row) => row.purchaseId !== purchaseId);
    if (moving.length === 0) return;
    const movingIds = moving.map((row) => row.id);
    await assertExpensePurchaseMoves(
      tx,
      moving.map((row) => ({
        id: row.id,
        purchaseId: row.purchaseId,
        nextPurchaseId: purchaseId,
      })),
    );

    await updatePurchaseEventWhere(
      tx,
      "expense",
      { purchaseId },
      and(inArray(expense.id, movingIds), notDeleted(expense)),
      actor,
    );
    const foreign = moving.filter((row) => row.sourceCostMinor !== null);
    if (foreign.length)
      await snapForeignPurchasesFxAfterCommit(tx, [
        purchaseId,
        ...foreign.flatMap((row) => (row.purchaseId ? [row.purchaseId] : [])),
      ]);

    await validatePurchaseItemInheritance(tx, [purchaseId]);
    await validateProductPolicy(tx, {
      expenseIds: before.map((row) => row.id),
    });

    await touchUpdatedAt(
      tx,
      product,
      before.flatMap((row) => (row.productId ? [row.productId] : [])),
    );
    await touchUpdatedAt(tx, purchase, [
      purchaseId,
      ...before.flatMap((row) => (row.purchaseId ? [row.purchaseId] : [])),
    ]);
  });

  return readPurchaseById(db, purchaseId);
};

/** A split replaces one ledger amount with parts that conserve its exact cents. */
/**
 * The source-currency half of a split, checked where it is written: every
 * part carries a source amount in one currency, a foreign original's own
 * source cost is conserved exactly (as its USD cost is), and a Purchase
 * already stated in another currency refuses it. Null for a USD split.
 */
function assertSplitSourceAmounts(
  input: SplitExpenseInput,
  original: { sourceCurrency: string | null; sourceCostMinor: number | null },
  purchaseSourceCurrency: string | null,
): { currency: string; totalMinor: number } | null {
  const currency = input.sourceCurrency ?? null;
  const refuse = (message: string): never => {
    throw createAppError("CONSTRAINT_VIOLATION", message);
  };
  if (currency === null) {
    if (
      input.parts.some(
        (part) => part.sourceCostMinor != null || part.sourceCurrency != null,
      )
    )
      refuse(
        "Split parts carry source amounts but the split names no currency.",
      );
    if (original.sourceCurrency !== null && original.sourceCostMinor !== null)
      refuse(
        `This expense was stated in ${original.sourceCurrency}; split it in that currency so each part keeps its ${original.sourceCurrency} amount.`,
      );
    return null;
  }
  const conflict =
    (original.sourceCurrency !== null && original.sourceCurrency !== currency
      ? original.sourceCurrency
      : null) ??
    (purchaseSourceCurrency !== null && purchaseSourceCurrency !== currency
      ? purchaseSourceCurrency
      : null);
  if (conflict !== null)
    refuse(
      `This expense was stated in ${conflict}; split it in that currency.`,
    );
  let totalMinor = 0;
  for (const [index, part] of input.parts.entries()) {
    if (part.sourceCurrency != null && part.sourceCurrency !== currency)
      refuse(`Part ${index + 1} names a different currency than the split.`);
    if (part.sourceCostMinor == null || part.sourceCostMinor === 0)
      refuse(`Part ${index + 1} needs its ${currency} amount.`);
    totalMinor += part.sourceCostMinor ?? 0;
  }
  if (
    original.sourceCurrency === currency &&
    original.sourceCostMinor !== null &&
    totalMinor !== original.sourceCostMinor
  )
    refuse(
      `Split parts must conserve the original ${currency} amount exactly.`,
    );
  return { currency, totalMinor };
}

export const splitExpense = async (
  db: Database,
  input: SplitExpenseInput,
  actor: ActorContext,
  classifyLineRole?: ExpenseLineRoleClassifier,
): Promise<{
  items: RawExpenseOut[];
  conservation: ReturnType<typeof splitExpenseDelta>;
  priceAffectedProductIds: ProductId[];
  /** Names the split for `undoExpenseSplit`; null when it cannot be undone. */
  splitId: string | null;
}> => {
  const { attributionPolicy, parts: requestedParts } = input;
  const expenseId = await resolveOrThrow(db, "expense", input.expenseId);
  // Role classification can yield to other writers. Compare the exact PostgreSQL
  // row version even if a replacement has the same price or timestamp.
  const version = sql<string>`${expense}.xmin::text || '/' || ${expense}.ctid::text`;
  const [originalPreflight] = await getDb(db)
    .select({ purchaseId: expense.purchaseId, version })
    .from(expense)
    .where(and(eq(expense.id, expenseId), notDeleted(expense)))
    .limit(1);
  if (!originalPreflight)
    throw createAppError(
      "EXPENSE_NOT_FOUND",
      `Expense not found: ${expenseId}`,
    );
  if (!originalPreflight.purchaseId)
    throw createAppError(
      "PURCHASE_NOT_FOUND",
      `Cannot split an expense with no purchase attached (${expenseId}) — record its vendor first.`,
    );
  const preflightProductIds = await Promise.all(
    requestedParts.map(async (part) =>
      part.productId ? resolveOrThrow(db, "product", part.productId) : null,
    ),
  );
  const parts: Array<
    Omit<(typeof requestedParts)[number], "lineKind"> & {
      lineKind: ExpenseLineKind;
    }
  > = [];
  for (const [index, part] of requestedParts.entries()) {
    const productId = preflightProductIds[index] ?? null;
    const lineKind =
      part.lineKind !== undefined || productId !== null
        ? resolveExpenseLineKind({ lineKind: part.lineKind, productId })
        : await requireLineRoleClassifier(classifyLineRole)(db, actor, {
            name: part.name,
            cost: part.cost,
            notes: part.notes ?? null,
          });
    parts.push({ ...part, lineKind });
  }

  const chargeId = originalPreflight.purchaseId;
  const { createdIds, priceAffectedProductIds, conservation, splitId } =
    await withTransaction(db, async (tx) => {
      await acquireMoneyLock(tx);
      // Use the same parent-before-line lock order as receipt replacement.
      const [charge] = await tx
        .select({
          sourceCurrency: purchase.sourceCurrency,
          hasPostedCharge: sql<boolean>`${hasPostedSettlementCharge(outer(purchase.id))}`,
        })
        .from(purchase)
        .where(and(eq(purchase.id, chargeId), notDeleted(purchase)))
        .limit(1)
        .for("no key update");
      if (!charge)
        throw createAppError("PURCHASE_NOT_FOUND", "Purchase not found");
      const [locked] = await tx
        .select({ original: expense, version })
        .from(expense)
        .where(and(eq(expense.id, expenseId), notDeleted(expense)))
        .limit(1)
        .for("no key update");
      if (!locked) {
        throw createAppError(
          "EXPENSE_NOT_FOUND",
          `Expense not found: ${expenseId}`,
        );
      }

      if (locked.version !== originalPreflight.version) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "This expense changed while preparing the split. Review it again.",
        );
      }
      const { original } = locked;
      const targetLineBasis = input.lineBasis ?? original.lineBasis;
      if (
        original.lineBasis === "item_line" &&
        targetLineBasis === "allocation"
      ) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "Itemized receipt lines cannot be downgraded to unitemized allocations when splitting.",
        );
      }
      const conservation = splitExpenseDelta(
        original.cost === null ? null : minorToMoney(original.cost),
        parts.map((part) => part.cost),
      );
      if (conservation.delta !== null && conservation.delta !== 0) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "Split parts must conserve the original expense amount exactly.",
        );
      }
      const splitSource = assertSplitSourceAmounts(
        input,
        original,
        charge.sourceCurrency,
      );

      const [originalAttributions, sourceRefs] = await Promise.all([
        tx
          .select({
            id: expenseAttribution.id,
            role: expenseAttribution.role,
            ledgerPartyId: expenseAttribution.ledgerPartyId,
            weight: expenseAttribution.weight,
          })
          .from(expenseAttribution)
          .where(
            and(
              eq(expenseAttribution.expenseId, expenseId),
              notDeleted(expenseAttribution),
            ),
          ),
        tx
          .select({ id: ledgerSourceClaim.id })
          .from(ledgerSourceClaim)
          .where(
            and(
              eq(ledgerSourceClaim.expenseId, expenseId),
              notDeleted(ledgerSourceClaim),
            ),
          )
          .limit(1),
      ]);

      if (sourceRefs.length > 0) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "Imported Expenses cannot be split because one external source row cannot identify multiple replacement Expenses.",
        );
      }
      const [offset] = await tx
        .select({ id: expense.id })
        .from(expense)
        .where(
          and(eq(expense.offsetsExpenseId, expenseId), notDeleted(expense)),
        )
        .limit(1);
      if (offset || original.offsetsExpenseId !== null) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "This expense is one side of a cancellation. Undo the cancellation before splitting it.",
        );
      }
      if (originalAttributions.length > 0 && attributionPolicy === undefined) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "Choose whether the replacement Expenses inherit or clear the original household attribution.",
        );
      }

      const productShortcodes = uniq(
        parts
          .map((part) => part.productId)
          .filter((code): code is NonNullable<typeof code> => code !== null),
      );
      const resolvedProductIds = await resolveAllOrThrow(
        tx,
        "product",
        productShortcodes,
      );
      if (resolvedProductIds.length !== productShortcodes.length) {
        throw new Error("Product shortcode resolution lost its correlation");
      }
      const productIds = new Map<
        (typeof productShortcodes)[number],
        ProductId
      >();
      productShortcodes.forEach((code, index) => {
        const resolvedId = resolvedProductIds[index];
        if (!resolvedId) {
          throw new Error(`Product shortcode resolution lost ${code}`);
        }
        productIds.set(code, resolvedId);
      });

      const projectShortcodes = uniq(
        parts
          .map((part) => part.projectId)
          .filter((code): code is NonNullable<typeof code> => code !== null),
      );
      const resolvedProjectIds = await resolveAllOrThrow(
        tx,
        "project",
        projectShortcodes,
      );
      if (resolvedProjectIds.length !== projectShortcodes.length) {
        throw new Error("Project shortcode resolution lost its correlation");
      }
      const explicitProjectIds = new Map<
        (typeof projectShortcodes)[number],
        (typeof resolvedProjectIds)[number]
      >();
      projectShortcodes.forEach((code, index) => {
        const resolvedId = resolvedProjectIds[index];
        if (!resolvedId) {
          throw new Error(`Project shortcode resolution lost ${code}`);
        }
        explicitProjectIds.set(code, resolvedId);
      });
      const partProductIds = parts.map((part) => {
        if (!part.productId) return null;
        const productId = productIds.get(part.productId);
        if (!productId) {
          throw new Error(
            `Product shortcode resolution lost ${part.productId}`,
          );
        }
        return productId;
      });
      if (
        partProductIds.some(
          (productId, index) =>
            productId !== (preflightProductIds[index] ?? null),
        )
      ) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "A split Product changed while receipt roles were being resolved.",
        );
      }
      const projectIds = parts.map((part) => {
        const projectId = part.projectId
          ? explicitProjectIds.get(part.projectId)
          : null;
        if (projectId === undefined) {
          throw new Error(
            `Project shortcode resolution lost ${String(part.projectId)}`,
          );
        }
        return projectId;
      });
      if (projectIds.length !== parts.length) {
        throw new Error("Default project resolution lost its correlation");
      }
      const classifications = parts.map((part) => {
        return resolveSplitPartClassification({
          originalSpendingCategoryId: original.spendingCategoryId,
          lineKind: part.lineKind,
          partSpendingCategoryId: part.spendingCategoryId,
        });
      });
      const spendingCategoryIds = await Promise.all(
        classifications.map(async (classification, index) => {
          const partCategoryId = parts[index]?.spendingCategoryId;
          if (partCategoryId === undefined)
            return classification.inheritsOriginal
              ? original.spendingCategoryId
              : null;
          return classification.spendingCategoryId === null
            ? null
            : resolveOrThrow(
                tx,
                "spendingCategory",
                classification.spendingCategoryId,
              );
        }),
      );
      await assertAssignableSpendingCategories(tx, spendingCategoryIds);
      const outingShortcodes = uniq(
        parts
          .map((part) => part.outingId)
          .filter(
            (code): code is NonNullable<typeof code> =>
              code !== null && code !== undefined,
          ),
      );
      const resolvedOutingIds = await resolveAllOrThrow(
        tx,
        "outing",
        outingShortcodes,
      );
      if (resolvedOutingIds.length !== outingShortcodes.length) {
        throw new Error("Outing shortcode resolution lost its correlation");
      }
      const explicitOutingIds = new Map<
        (typeof outingShortcodes)[number],
        OutingId
      >();
      outingShortcodes.forEach((code, index) => {
        const resolvedId = resolvedOutingIds[index];
        if (!resolvedId) {
          throw new Error(`Outing shortcode resolution lost ${code}`);
        }
        explicitOutingIds.set(code, resolvedId);
      });
      const partOutingIds = parts.map((part) => {
        // Deliberately never blind-copy original.outingId onto split parts;
        // an aggregated purchase may span multiple shows or merch lines.
        if (!part.outingId) return null;
        const outingId = explicitOutingIds.get(part.outingId);
        if (!outingId) {
          throw new Error(`Outing shortcode resolution lost ${part.outingId}`);
        }
        return outingId;
      });
      const preparedParts = parts.map((part, index) => {
        const productId = partProductIds[index] ?? null;
        const projectId = projectIds[index];
        const outingId = partOutingIds[index] ?? null;
        if (projectId === undefined) {
          throw new Error(
            `Default project resolution lost part ${String(index + 1)}`,
          );
        }
        const classification = classifications[index];
        if (!classification)
          throw new Error("Missing classification for split part");
        const lineKind = classification.lineKind;
        assertClassificationPolicies("expense", {
          lineKind,
          lineBasis: targetLineBasis,
          productId,
          spendingCategoryId: spendingCategoryIds[index] ?? null,
          projectId,
        });
        if (part.productQuantity !== null && productId === null) {
          throw createAppError(
            "CONSTRAINT_VIOLATION",
            "Product quantity requires a linked product.",
          );
        }
        assertQuantitySignMatchesCost(part.cost, part.productQuantity);
        return {
          part,
          productId,
          projectId,
          outingId,
          lineKind,
          spendingCategoryId: spendingCategoryIds[index] ?? null,
        };
      });

      const pricingCandidates = uniq(
        [
          original.productId,
          ...preparedParts.map((part) => part.productId),
        ].filter((value): value is ProductId => value !== null),
      );
      const pricesBefore = await loadEffectiveProductPricesById(
        tx,
        pricingCandidates,
      );

      const inserted: ExpenseId[] = [];
      const unitPart =
        original.productQuantityUnit !== null
          ? preparedParts.filter(
              ({ productId }) => productId === original.productId,
            )
          : [];
      for (const {
        part,
        productId,
        projectId,
        outingId,
        lineKind,
        spendingCategoryId,
      } of preparedParts) {
        await validateExpenseInheritance(tx, {
          lineKind,
          cost: part.cost,
          future: original.future,
          projectId,
          productId,
          productQuantity: part.productQuantity,
          purchaseId: chargeId,
          trade: part.trade,
        });
        const row = await createPurchaseEventRecord(
          tx,
          "expense",
          {
            name: part.name,
            cost: nullableWholeCentToMinor(part.cost),
            date: original.date,
            economicRole: original.economicRole,
            spendingCategoryId,
            bookingTransactionCode: original.bookingTransactionCode,
            lineBasis: targetLineBasis,
            lineKind,
            costType: part.costType,
            trade: part.trade,
            url: original.url,
            notes: part.notes === undefined ? original.notes : part.notes,
            future: original.future,
            projectId,
            productId,
            outingId,
            productQuantity: part.productQuantity,
            productQuantityUnit:
              unitPart.length === 1 &&
              unitPart[0]?.part === part &&
              part.productQuantity === original.productQuantity
                ? original.productQuantityUnit
                : null,
            purchaseId: chargeId,
            sourceCurrency: splitSource ? splitSource.currency : null,
            sourceCostMinor: splitSource
              ? (part.sourceCostMinor ?? null)
              : null,
          },
          actor,
          { basis: "decision", supersedesExpense: expenseId },
        );
        inserted.push(row.id);
      }
      // Itemizing a USD aggregate from a foreign invoice makes the Purchase
      // foreign: its source total is what the parts were stated in, and the
      // rate is the one the USD cost implies.
      if (splitSource && charge.sourceCurrency === null) {
        const sourceMajor = sourceMinorToMajor(
          splitSource.totalMinor,
          splitSource.currency,
        );
        const fxRate =
          original.cost === null || sourceMajor === 0
            ? null
            : minorToMoney(original.cost) / sourceMajor;
        await updatePurchaseEventWhere(
          tx,
          "purchase",
          {
            sourceCurrency: splitSource.currency,
            sourceStatedTotalMinor: splitSource.totalMinor,
            fxStatus: charge.hasPostedCharge ? "settled" : "estimated",
            fxRate:
              fxRate !== null &&
              Number.isFinite(fxRate) &&
              fxRate > 0 &&
              fxRate < 1_000_000
                ? fxRate
                : null,
          },
          eq(purchase.id, chargeId),
          actor,
        );
      }
      await validateProductPolicy(tx, { expenseIds: inserted });

      if (attributionPolicy === "inherit" && originalAttributions.length > 0) {
        await insertPurchaseEventRows(
          tx,
          "ExpenseAttribution",
          inserted.flatMap((createdExpenseId) =>
            originalAttributions.map((attribution) => ({
              expenseId: createdExpenseId,
              role: attribution.role,
              ledgerPartyId: attribution.ledgerPartyId,
              weight: attribution.weight,
            })),
          ),
        );
      }

      const removed = await tx
        .update(expense)
        .set({ deletedAt: new Date() })
        .where(and(eq(expense.id, expenseId), notDeleted(expense)))
        .returning();
      if (!removed.length)
        throw createAppError("EXPENSE_NOT_FOUND", "Expense not found");
      // The parts carry copies of the original's party shares; the original's
      // own shares and source references go with it.
      await removeExpenseChildren(tx, [expenseId]);

      // Removal deletes these for good, so such a split has no undo.
      const [exception] = await tx
        .select({ entityId: dataExceptionRecord.entityId })
        .from(dataExceptionRecord)
        .where(eq(dataExceptionRecord.entityId, expenseId))
        .limit(1);
      const auditEntries: AuditEntryInput[] = [];
      await cascadeRemoval(tx, {
        entity: "expense",
        ids: [expenseId],
        audit: { into: auditEntries },
        removed: removed.map((row) => ({ ...row, deletedAt: null })),
      });

      await touchUpdatedAt(
        tx,
        product,
        [
          original.productId,
          ...preparedParts.map((part) => part.productId),
        ].filter((value) => value !== null),
      );
      await touchUpdatedAt(tx, purchase, [chargeId]);
      await touchUpdatedAt(
        tx,
        outing,
        [
          original.outingId,
          ...preparedParts.map((part) => part.outingId),
        ].filter((value) => value !== null),
      );

      await logAuditEntries(tx, actor, auditEntries);
      // A foreign split may also have rewritten the Purchase's currency facts,
      // and undoing an unpriced one would take its parts' cost off the books.
      const splitId =
        splitSource || exception || original.cost === null
          ? null
          : await recordSplitReceipt(tx, actor, {
              purchaseId: chargeId,
              originalId: expenseId,
              partIds: inserted,
              attributionIds: originalAttributions.map(({ id }) => id),
            });

      const priceAffectedProductIds = await syncChangedEffectivePrices(
        tx,
        pricesBefore,
      );

      return {
        createdIds: inserted,
        priceAffectedProductIds,
        conservation,
        splitId,
      };
    });

  const created = await expenseScaffold.getByIds(db, createdIds);
  return {
    items: created.data.map((row) => rawExpenseOut.parse(row)),
    priceAffectedProductIds,
    conservation,
    splitId,
  };
};

/** Validate source changes within the transaction that changes their defaults. */
const validatePurchaseItemInheritance = async (
  tx: DrizzleTransaction,
  purchaseIds: PurchaseId[],
) => {
  const rows = await tx
    .select()
    .from(expense)
    .where(and(inArray(expense.purchaseId, purchaseIds), notDeleted(expense)));
  await validateExpenseInheritances(tx, rows);
};

const moveChargeAllocations = async (
  tx: DrizzleTransaction,
  deadId: PurchaseId,
  survivorId: PurchaseId,
  actor: ActorContext,
) => {
  await foldPurchaseSettlementAllocations(
    tx,
    { fromPurchaseId: deadId, toPurchaseId: survivorId },
    actor,
  );
};

const moveChargeImages = async (
  tx: DrizzleTransaction,
  deadId: PurchaseId,
  survivorId: PurchaseId,
) => {
  const rows = await tx
    .select({
      imageId: entityAttachment.imageId,
      sortOrder: entityAttachment.sortOrder,
      documentKind: entityAttachment.documentKind,
    })
    .from(entityAttachment)
    .where(
      and(eq(entityAttachment.entityId, deadId), notDeleted(entityAttachment)),
    );
  if (rows.length === 0) return;
  const primaryKinds = new Set<string>(primaryPurchaseDocumentKinds);
  const primaryRows = rows.filter(
    (row) => row.documentKind && primaryKinds.has(row.documentKind),
  );
  if (primaryRows.length) {
    const current = await tx
      .select({
        imageId: entityAttachment.imageId,
        documentKind: entityAttachment.documentKind,
      })
      .from(entityAttachment)
      .where(
        and(
          eq(entityAttachment.entityId, survivorId),
          inArray(
            entityAttachment.imageId,
            primaryRows.map((row) => row.imageId),
          ),
          notDeleted(entityAttachment),
        ),
      );
    const donorKind = new Map(
      primaryRows.map((row) => [row.imageId, row.documentKind]),
    );
    if (
      current.some(
        (row) =>
          row.documentKind &&
          primaryKinds.has(row.documentKind) &&
          donorKind.get(row.imageId) !== row.documentKind,
      )
    )
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Resolve conflicting primary document classifications on the shared image before merging.",
      );
  }
  const primaryKindsSql = sql.join(
    primaryPurchaseDocumentKinds.map((kind) => sql`${kind}`),
    sql`, `,
  );
  await tx
    .insert(entityAttachment)
    .values(
      rows.map((row) => ({
        entityId: survivorId,
        entityKind: "purchase" as const,
        role: "attachment" as const,
        imageId: row.imageId,
        sortOrder: row.sortOrder,
        documentKind: row.documentKind ?? "other",
      })),
    )
    .onConflictDoUpdate({
      target: [entityAttachment.entityId, entityAttachment.imageId],
      targetWhere: sql`${entityAttachment.deletedAt} IS NULL`,
      set: { documentKind: sql`EXCLUDED."documentKind"` },
      setWhere: sql`EXCLUDED."documentKind" IN (${primaryKindsSql})
        AND (${entityAttachment.documentKind} IS NULL OR
          ${entityAttachment.documentKind} NOT IN (${primaryKindsSql}))`,
    });
  await tx
    .update(entityAttachment)
    .set({ deletedAt: new Date() })
    .where(
      and(eq(entityAttachment.entityId, deadId), notDeleted(entityAttachment)),
    );
};

/** Both member-confirmed and automatic duplicates enter under the money lock. */
export async function foldPurchasePair(
  tx: Database,
  input: Parameters<typeof preparePurchasePairMerge>[1],
  observationId?: string,
) {
  const pair = await preparePurchasePairMerge(tx, input);
  await mergePurchases(
    tx,
    {
      keepId: parseShortcodeFor("purchase", pair.keeper.shortcode),
      mergeIds: [parseShortcodeFor("purchase", pair.loser.shortcode)],
      sameOrder: true,
    },
    input.actor,
    observationId,
  );
  return pair;
}

/**
 * Refuses cross-vendor merges and sets carrying more than one order identity.
 * Order ids compare normalized, so `Trip ID: X` and `x` are one identity.
 */
export const mergePurchases = async (
  db: Database,
  input: MergePurchasesInput,
  actor: ActorContext,
  observationId?: string,
): Promise<
  Omit<MergePurchasesOut, "purchase"> & { purchase: RawPurchaseOut }
> => {
  if (input.sourceOrder || input.reviewedDocuments) {
    const [duplicate] = input.mergeIds;
    if (!duplicate || input.mergeIds.length !== 1 || duplicate === input.keepId)
      throw createAppError(
        "PURCHASE_SOURCE_CONVERGENCE_REFUSED",
        "Review one duplicate Purchase and a different Purchase to keep.",
      );
    const sourceOrder = await mergeDuplicateOrderSources(
      db,
      input.keepId,
      duplicate,
      actor,
      foldChargeInto,
      input.reviewedDocuments,
    );
    const applied = sourceOrder.status === "applied";
    return {
      purchase: await readPurchaseById(
        db,
        await resolveOrThrow(db, "purchase", sourceOrder.survivorPurchaseId),
      ),
      mergeSummary: {
        keepId: sourceOrder.survivorPurchaseId,
        deletedIds: applied ? [duplicate] : [],
        merged: Number(applied),
        sourceOrder,
      },
    };
  }
  const { keepId, loserIds: losers } = await resolveMergeTargets(db, {
    entity: "purchase",
    keepId: input.keepId,
    mergeIds: input.mergeIds,
  });
  const deletedIds = await withTransaction(db, async (tx) => {
    await acquireMoneyLock(tx);
    // Lock every row first so a concurrent merge can't interleave and leave the
    // unique index deciding the outcome.
    await lockAndValidateForDelete(
      tx,
      purchase,
      [keepId, ...losers],
      "Purchase",
    );

    const rows = await tx
      .select({
        id: purchase.id,
        shortcode: purchase.shortcode,
        vendorId: purchase.vendorId,
        orderId: purchase.orderId,
        notes: purchase.notes,
      })
      .from(purchase)
      .where(
        and(inArray(purchase.id, [keepId, ...losers]), notDeleted(purchase)),
      );

    const keeper = rows.find((r) => r.id === keepId);
    if (!keeper) {
      throw createAppError(
        "PURCHASE_NOT_FOUND",
        `Purchase not found: ${keepId}`,
      );
    }

    const violations = checkPurchaseMergeSet(rows, keeper);
    for (const violation of violations) {
      if (violation.kind === "cross-vendor") {
        throw createAppError(
          "PURCHASE_MERGE_VENDOR_MISMATCH",
          `Cannot merge purchases across vendors: ${violation.offendingIds.join(", ")} belong to a different vendor than ${keepId}.`,
        );
      }
      throw createAppError(
        "PURCHASE_MERGE_ORDER_COLLISION",
        `Cannot merge purchases that each carry an order id (${violation.orderIds.join(", ")}) — those are separate transactions.`,
      );
    }

    const database = databaseForTransaction(tx);
    const sources = await readFoldSources(
      database,
      [keepId, ...losers],
      observationId,
    );
    const orderedTargets = [
      keeper,
      ...losers.flatMap((id) => rows.filter((row) => row.id === id)),
    ];
    const orderIdBearers = orderedTargets.filter((row) => row.orderId !== null);
    const foldTargets = input.sameOrder ? orderedTargets : orderIdBearers;
    const [foldKeeper, ...foldDonors] = foldTargets;
    // Consolidate proven duplicates before combining id-less bookings. When
    // `sameOrder` is asserted (duplicate convergence), fold every loser through
    // booking-fold conservation even if one side carries no order id.
    const folds =
      foldKeeper && foldDonors.length
        ? planBookingFolds(
            await readPurchaseBookings(
              tx,
              foldTargets.map(({ id }) => id),
            ),
            foldDonors.map(({ id }) => ({
              deadId: id,
              survivorId: foldKeeper.id,
            })),
          )
        : [];
    assertBookingFolds(folds);
    const survivingOrderId = canonicalOrderId(
      keeper.orderId ?? orderIdBearers[0]?.orderId ?? null,
    );
    // Plan from original rows so repeated donor notes cannot be appended twice by sequential folds.
    const notes = mergeNotes(
      keeper.notes,
      ...losers.map((id) => rows.find((row) => row.id === id)?.notes),
    );

    // Fold while each source Purchase is still live so inherited Expense
    // attribution can be resolved and preserved. Each fold soft-deletes its
    // source, which also vacates the partial unique-index slot before the
    // keeper adopts an order id below.
    for (const fold of folds) {
      if (fold.rule === "c") continue;
      await foldChargeInto(tx, fold.absorbed.id, fold.survivor.id, actor, {
        notes,
        lineCarries: fold.carries,
        carriedDefaults: fold.carriedDefaults,
      });
    }
    const folded = new Set(folds.map((fold) => fold.absorbed.id));
    for (const loser of losers) {
      if (!folded.has(loser)) {
        await retireMatchingBankLumpBeforeFold(
          databaseForTransaction(tx),
          keepId,
          loser,
          actor,
        );
        await foldChargeInto(tx, loser, keepId, actor, { notes });
      }
    }
    await Promise.all(
      losers.map((loser) =>
        dismissNeedsYouForRecord(
          databaseForTransaction(tx),
          "purchase",
          loser,
          { includeAlerts: true, includeMissingFacts: true },
        ),
      ),
    );
    // Carried metadata (a category) can reclassify the keeper's own lines.
    await validateProductPolicy(tx, { purchaseId: keepId });

    if (survivingOrderId !== keeper.orderId) {
      await updatePurchaseEventWhere(
        tx,
        "purchase",
        { orderId: survivingOrderId },
        eq(purchase.id, keepId),
        actor,
      );
    }
    await logAuditEntries(tx, actor, [
      {
        entityKind: "purchase" as const,
        entityId: keepId,
        action: "update" as const,
        changes: { mergedFrom: { from: null, to: losers } },
      },
    ]);
    // Folded lines and carried currency can move the survivor's FX figures.
    const [survivor] = await tx
      .select({
        sourceCurrency: purchase.sourceCurrency,
        fxStatus: purchase.fxStatus,
        lifecycleDisposition: purchase.lifecycleDisposition,
      })
      .from(purchase)
      .where(eq(purchase.id, keepId));
    if (survivor && followsFx(survivor))
      await snapForeignPurchasesFxAfterCommit(tx, [keepId]);
    await settleFoldSources(database, sources, actor, keepId);
    await refreshPurchaseReadSnapshots(tx, [keepId, ...losers]);
    const codesById = new Map(rows.map((row) => [row.id, row.shortcode]));
    return losers.map((id) =>
      parseShortcodeFor("purchase", codesById.get(id)!),
    );
  });

  return {
    purchase: await readPurchaseById(db, keepId),
    mergeSummary: {
      keepId: input.keepId,
      deletedIds,
      merged: deletedIds.length,
    },
  };
};

/**
 * Soft-delete Purchases through the declared policy.
 *
 * Deleting a Purchase with live Expenses is blocked by policy so spend is
 * never orphaned or silently deleted. One transaction removes attachments and
 * settlement allocations.
 *
 * Returns every transaction that held a slice, for the caller to refresh
 * after the commit.
 */
export const deletePurchases = (
  db: Database,
  shortcodes: PurchaseShortcode[],
  actor: ActorContext,
) =>
  withTransaction(db, async (tx) => {
    await acquireMoneyLock(tx);
    const ids = await resolveAllOrThrow(tx, "purchase", shortcodes);
    const result = await removePurchases(tx, ids, actor);
    await rejectPurchaseEventWhere(
      tx,
      "purchase",
      inArray(purchase.id, ids),
      actor,
    );
    return result;
  });

/** The Purchase delete policy by id; the kernel's removal of a Purchase runs it too. */
export const removePurchases = (
  db: Database | DrizzleTransaction,
  ids: PurchaseId[],
  actor: ActorContext,
) =>
  withTransactionOn(db, async (tx) => {
    // Every transaction holding a slice of any purchase being deleted — the
    // mirror alone would miss a split one, whose mirror is NULL.
    const affectedTransactionIds = await transactionIdsAllocatedTo(tx, ids);
    const removed = await deleteByPolicy(tx, {
      entity: "purchase",
      ids,
      actor,
      factoryHooks: await DECLARED_EDGE_DELETE_HOOKS.purchase({
        ids,
        affectedTransactionIds,
        actor,
      }),
    });
    return {
      financialTransactionIds: affectedTransactionIds,
      detachedImageKeys: removed.detachedImageKeys,
      deletedImageShortcodes: removed.deletedImageShortcodes,
      deleted: removed.deleted,
    };
  });

interface PurchaseMergeEdgeContext {
  tx: DrizzleTransaction;
  deadId: PurchaseId;
  survivorId: PurchaseId;
  actor: ActorContext;
  onMoved: (ids: string[]) => void;
}
export const purchaseMergeEdgeHandlers = (
  context: PurchaseMergeEdgeContext,
) => {
  const { tx, deadId, survivorId, actor, onMoved } = context;
  return {
    moveExpenses: async () => {
      const moved = await repointEdge(tx, "purchase", "Expense.purchaseId", {
        from: [deadId],
        to: survivorId,
        liveOnly: true,
      });
      onMoved(moved);
      await logAuditEntries(
        tx,
        actor,
        moved.map((id) => ({
          entityKind: "expense" as const,
          entityId: id,
          action: "update" as const,
          changes: { purchaseId: { from: deadId, to: survivorId } },
        })),
      );
    },
    foldAllocations: () => moveChargeAllocations(tx, deadId, survivorId, actor),
    foldImages: () => moveChargeImages(tx, deadId, survivorId),
  };
};
interface PurchaseDeleteEdgeContext {
  ids: PurchaseId[];
  affectedTransactionIds: FinancialTransactionId[];
  actor: ActorContext;
}
export const purchaseDeleteEdgeHandlers = (
  context: PurchaseDeleteEdgeContext,
) => {
  const { ids, affectedTransactionIds, actor } = context;
  return {
    detachSourceOrders: async (inner: DrizzleTransaction) => {
      const orders = inner
        .select({ id: importSourceOrder.id })
        .from(importSourceOrder)
        .where(inArray(importSourceOrder.purchaseId, ids));
      // Bindings name the deleted Purchase's lines and would otherwise
      // keep their Products from being deleted.
      await inner
        .delete(importSourceProduct)
        .where(inArray(importSourceProduct.sourceOrderId, orders));
      await inner
        .update(importSourceOrder)
        .set({ purchaseId: null, updatedAt: new Date() })
        .where(inArray(importSourceOrder.purchaseId, ids));
    },
    removeWholeAllocationSets: async (inner: DrizzleTransaction) => {
      await clearTransactionSettlementAllocations(
        inner,
        affectedTransactionIds,
        actor,
      );
    },
  };
};
