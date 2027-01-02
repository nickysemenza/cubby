import type { EntityRelationPageInput } from "@cubby/schemas/common";
import type { ActorContext } from "@cubby/schemas/context";
import type { PurchaseCreateInput } from "@cubby/schemas/entity-contracts/purchase";
import {
  resolveExpenseLineKind,
  type ExpenseLineKind,
} from "@cubby/schemas/expense-line-kind";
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
  PurchaseUpdateData,
  ReclassifyPurchaseDocumentInput,
  SplitExpenseInput,
} from "@cubby/schemas/purchase";
import {
  primaryPurchaseDocumentKinds,
  purchaseExpenseStatus,
  purchaseFinancialReconciliation,
  purchasePaperwork,
  type PurchasePaperworkInput,
  reconcilePurchase,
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
import { type SpendingCategorySummary } from "@cubby/schemas/spending-classification";
import { HOUSEHOLD_TIMEZONE } from "@cubby/schemas/values/client-constants";
import {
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
import { and, asc, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import { uniq } from "es-toolkit";
import { z } from "zod";

import { reconcileEmailOrderInputs } from "~/domains/email/server/repo/email-purchase-decision";
import { boundEmailLinkSql } from "~/domains/email/server/repo/email-sql";
import { assertExpensePurchaseMoves } from "~/domains/expense/server/repo/crud";
import {
  emptySpendingCategorySummary,
  loadPurchaseSpendingCategorySummaries,
  summarizeCategoryAllocations,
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
import {
  calculateFinancialReconciliation,
  hasPostedSettlementCharge,
  incurredExpenseCount,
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
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import {
  rejectPurchaseEventWhere,
  updatePurchaseEventRecords,
  updatePurchaseEventRecordsReturning,
  updatePurchaseEventWhere,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { purchaseRowSql } from "~/domains/financial-transaction/server/repo/settlement-conflicts";
import {
  collectForeignPurchaseFxSnaps,
  snapForeignPurchasesFxAfterCommit,
  snapForeignPurchasesFxInTransaction,
  withInTransactionForeignPurchaseFx,
} from "~/domains/fx/server/repo/fx-snap";
import { syncEntityImages } from "~/domains/image/server/repo/entity-image-sync";
import {
  resolveMemberAssignee,
  resolveMemberAssignees,
} from "~/domains/ledger-party/server/repo/ledger-party-reference";
import { recordPartyField } from "~/domains/ledger-party/server/repo/record-party";
import { dismissNeedsYouForRecord } from "~/domains/needs-you/server/repo/needs-you";
import {
  snapshotEffectivePrices,
  syncChangedEffectivePrices,
} from "~/domains/product/server/repo/price-sync";
import { hasCompleteCancellationOffsets } from "~/domains/purchase-money/server/policy/cancellation-offsets";
import { checkPurchaseMergeSet } from "~/domains/purchase-money/server/policy/order-identity";
import {
  inspectCrossStoreMerge,
  prepareCrossStoreMergePreFold,
  settleMergedPurchase,
} from "~/domains/purchase-money/server/repo/cross-store-merge";
import { purchaseOwnerMatchesPartySql } from "~/domains/purchase-money/server/repo/fulfillment-owner-sql";
import { awaitingOrderDetailsSql } from "~/domains/purchase-money/server/repo/notice-purchase";
import {
  canonicalOrderId,
  findVendorOrderOwner,
  purchaseOwnerFor,
  vendorOrderOwners,
} from "~/domains/purchase-money/server/repo/order-identity";
import {
  planPurchasePairMerge,
  type preparePurchasePairMerge,
  retireMatchingBankLumpBeforeFold,
  retireMatchingBankLumpFromLoaded,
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
  purchaseFinancialAggregateQuery,
  type PurchaseFinancialAggregate,
} from "~/domains/purchase/server/repo/purchase-financial-aggregates";
import { foldChargeInto } from "~/domains/purchase/server/repo/purchase-fold";
import { readFoldSources } from "~/domains/purchase/server/repo/purchase-fold-evidence";
import {
  firstProductPills,
  loadShipmentsByPurchaseIds,
  purchaseProductPillRows,
  type ProductPill,
  type ShipmentPill,
} from "~/domains/purchase/server/repo/purchase-product-pills";
import { purchasePurchasersSql } from "~/domains/purchase/server/repo/purchase-purchaser";
import {
  purchaseReconciliationVerdictSql,
  purchaseSnapshotOrLiveSql,
  refreshPurchaseReadSnapshots,
  WAIVED_RECONCILIATION_SENTINEL,
} from "~/domains/purchase/server/repo/purchase-read-snapshot";
import { resolveSplitPartClassification } from "~/domains/purchase/server/repo/purchase-split-draft";
import { purchaseSearch } from "~/domains/purchase/server/repo/search-read-purchase";
import {
  mergeDuplicateOrderSources,
  settleFoldSources,
} from "~/domains/purchase/server/repo/source-order-fold";
import {
  deriveEffectiveDeliveryStatus,
  deriveShipmentDeliveryState,
  shipmentEventKindPrecedenceSql,
  shipmentObservationDaySql,
  shipmentObservationEtaCandidatesSql,
  shipmentObservationEtaDaySql,
  stateRow as purchaseDeliveryStateRowSchema,
  type EffectiveDeliveryStatus,
} from "~/domains/shipment/server/repo/delivery-state";
import {
  emailPillLabel,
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
import {
  currentWriteReceiptId,
  withWriteReceipt,
} from "~/server/db/write-recorder";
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
import { LIKELY_DUPLICATES_CLUSTER_KEY } from "~/server/generic/duplicates/storage";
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
import { deleteByPolicy } from "~/server/generic/removal/repo/dispositions";
import {
  resolveAllOrThrow,
  resolveRowOrThrow,
  resolveRowsOrThrow,
  resolveOrThrow,
  resolveShortcodes,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import { recordTargetedRepairHints } from "~/server/workflows/targeted-repair";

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
const purchaseId = outer(purchase.id);

// Declared rollups (`purchase.model.derived`); the manifest owns their SQL.
const purchaseExpenseCount = declaredRollup(
  "purchase",
  "expenseCount",
  purchase,
);

const purchaseUnpricedExpenseCount = related(expense, (line) =>
  eq(line.purchaseId, purchaseId),
)
  .where((e) => isNull(e.cost))
  .count();

// Incurred spend only, for the total shown and for settlement: a planned
// (`future`) line has not been spent and cannot have settled.
const purchaseSettleableExpenseTotal = settleableExpenseTotal(purchaseId);

const purchaseSettleableUnpricedExpenseCount =
  settleableUnpricedExpenseCount(purchaseId);

const purchaseVendorExpenseTotal = vendorExpenseTotal(purchaseId);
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

const decodeProductPills = (raw: unknown): ProductPill[] =>
  firstProductPills(z.array(purchasePillRowSchema).parse(raw ?? []));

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
    .map((row) => ({
      id: parseShortcodeFor("email", row.shortcode),
      name: emailPillLabel(row.subject, row.shortcode),
    }));

const summarizePurchaseCategoryRows = (
  raw: unknown,
): SpendingCategorySummary => {
  const rows = z.array(purchaseCategoryRowSchema).parse(raw ?? []);
  const byExpense = new Map<string, (typeof rows)[number][]>();
  for (const row of rows) {
    let allocations = byExpense.get(row.expenseId);
    if (!allocations) {
      allocations = [];
      byExpense.set(row.expenseId, allocations);
    }
    if (row.hasAllocation) allocations.push(row);
  }
  return summarizeCategoryAllocations(byExpense.values(), true);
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
  shippedReconciliation: Map<
    PurchaseId,
    ReturnType<typeof calculateFinancialReconciliation>
  >;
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
  shippedReconciliation: new Map(),
  categories: new Map(),
  products: new Map(),
  shipments: new Map(),
  emails: new Map(),
  delivery: new Map(),
  purchasers: new Map(),
  images: new Map(),
});

const decodeHydratedAggregate = (
  row: Partial<PurchaseAggregateRow> & { id: PurchaseId },
): PurchaseAggregateRow => {
  if (!row.coverage)
    throw new Error(`Purchase coverage was not loaded: ${row.id}`);
  return {
    coverage: row.coverage,
    expenseCount: Number(row.expenseCount ?? 0),
    unpricedExpenseCount: Number(row.unpricedExpenseCount ?? 0),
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
  finBankTxCount?: number | null;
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
        bankTransactionCount: Number(row.finBankTxCount ?? 0),
        postedTransactionCount: Number(row.finPostedTxCount ?? 0),
        outstandingTransactionCount: Number(row.finOutstandingTxCount ?? 0),
        postedTotal: Number(row.finPostedTotal ?? 0),
        brokenAllocation: Boolean(row.finBroken),
        verifiedPostedTotal: Number(row.finVerifiedPostedTotal ?? 0),
        partialProofTotal: row.finPartialProofTotal ?? null,
        projectedTotal: Number(row.finProjectedTotal ?? 0),
        postedRefundTotal: Number(row.finPostedRefundTotal ?? 0),
      };

const calculatePurchaseSettlement = (
  agg: PurchaseAggregateRow,
  fin: PurchaseFinancialAggregate,
) =>
  calculateFinancialReconciliation({
    settleableExpenseTotal: agg.settleableExpenseTotal,
    settleableUnpricedExpenseCount: agg.settleableUnpricedExpenseCount,
    ...fin,
  });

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
  FROM (${purchaseProductPillRows((id) => sql`${id} = ${outer(purchase.id)}`)}) t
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
    ? purchaseFinancialAggregateQuery(db, pageIds).as("fin")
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
            finBankTxCount: financialSubquery.bankTransactionCount,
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
  // Single-group list projections use their dedicated batch loaders.
  // Category summaries read Expense lines, then allocate the matching Purchases.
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
      if (row.hasShippedObservation) {
        const reconciliation = calculatePurchaseSettlement(agg, fin);
        result.shippedReconciliation.set(row.id, reconciliation);
        // A pending shipment charge is positive, so settled or overpaid
        // orders cannot use one, even with matching evidence.
        if (
          reconciliation.expectedRemainder != null &&
          reconciliation.expectedRemainder > 0 &&
          !fin.outstandingTransactionCount &&
          reconciliation.status !== "mismatch"
        ) {
          pendingEligibleIds.push(row.id);
        }
      }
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
        deriveEffectiveDeliveryStatus(
          deliveryRows.map((state) =>
            deriveShipmentDeliveryState(state, today),
          ),
        ),
      );
    }
  }

  if (pendingEligibleIds.length > 0) {
    result.pending = await pendingShipmentEvidence(db, pendingEligibleIds);
  }
  return result;
};

function aggregateOf(
  loaded: HydratedPurchaseBatch,
  id: PurchaseId,
): PurchaseAggregateRow {
  const row = loaded.aggregates.get(id);
  if (!row) throw new Error(`Purchase aggregates were not loaded: ${id}`);
  return row;
}

function hydratedPurchaseSettlement(
  id: PurchaseId,
  loaded: HydratedPurchaseBatch,
) {
  const preliminary =
    loaded.shippedReconciliation.get(id) ??
    calculatePurchaseSettlement(
      aggregateOf(loaded, id),
      loaded.financial.get(id) ?? emptyPurchaseFinancialAggregate(),
    );
  const pending = loaded.pending.get(id);
  return pending &&
    preliminary.expectedRemainder != null &&
    pending <= preliminary.expectedRemainder
    ? { ...preliminary, pendingShipmentAmount: pending }
    : preliminary;
}

export async function loadPurchaseSettlements(
  db: Database,
  ids: readonly PurchaseId[],
) {
  const batch = await hydratePurchaseBatch(db, ids, [
    "financialReconciliation",
  ]);
  return new Map(
    [...batch.aggregates.keys()].map((id) => [
      id,
      hydratedPurchaseSettlement(id, batch),
    ]),
  );
}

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

const reconciliationSql = (): SQL =>
  purchaseReconciliationVerdictSql({
    purchaseId,
    stated: sql`${purchase.statedTotal}`,
    sourceCurrency: sql`${purchase.sourceCurrency}`,
    sourceStated: sql`${purchase.sourceStatedTotalMinor}`,
  });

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
      sql`CASE WHEN prs."expenseCount" > prs."unpricedExpenseCount" AND (
        prs."pricedExpenseTotalCents" <> 0
        OR ${incurredExpenseCount(purchaseId)} > ${unpricedIncurredExpenseCount(purchaseId)}
      ) THEN (prs."pricedExpenseTotalCents"::numeric / 100) END`,
      sql`CASE WHEN ${incurredExpenseCount(purchaseId)} > ${unpricedIncurredExpenseCount(purchaseId)} THEN ${purchaseSettleableExpenseTotal} END`,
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

      // Coalesce the requested id-scoped projections into one query per page.
      // Read pending shipment evidence only for rows that need it.
      // Only one binding registers `prefetch` (`hydration`) so the page's
      // two-slot limiter runs `hydration` alongside display-media and quality
      // reads instead of filling both slots with duplicate waiters.
      const hydration = bind.ids(({ db, ids, projection }) =>
        hydratePurchaseBatch(db, purchaseIds(ids), projection),
      );
      const hydrationDeferred = bind.batch((page) =>
        hydration.load(page.idPage),
      );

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
                    value.expenseCount,
                    value.unpricedExpenseCount,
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
              expenseTotal: value.vendorExpenseTotal,
              expenseCount: value.vendorExpenseCount,
              unpricedExpenseCount: value.vendorUnpricedExpenseCount,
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
              sourceExpenseTotalMinor: value.vendorSourceExpenseTotalMinor,
              sourceGrossExpenseTotalMinor:
                value.vendorSourceGrossExpenseTotalMinor,
              sourceExpenseCount: value.vendorSourceExpenseCount,
              sourceUnpricedExpenseCount:
                value.vendorSourceUnpricedExpenseCount,
            };
            const reconciliation = reconcilePurchase(paperwork);
            const financialReconciliation = hydratedPurchaseSettlement(
              row.id,
              loaded,
            );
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
    const created = await withTransaction(db, (tx) =>
      createPurchaseRow(tx, data, actor),
    );
    return readOutput({ entityId: created.id, shortcode: created.shortcode });
  },
});

type OptionalShortcodeEntity =
  | "product"
  | "project"
  | "outing"
  | "spendingCategory"
  | "vendorAccount"
  | "financialAccount";

/** Optional shortcodes resolved in one statement, in input order. */
async function resolveOptional<E extends OptionalShortcodeEntity>(
  db: Database | DrizzleTransaction,
  entity: E,
  codes: readonly (string | null | undefined)[],
  mode: "preserveUndefined",
): Promise<
  Array<
    Awaited<ReturnType<typeof resolveAllOrThrow<E>>>[number] | null | undefined
  >
>;
async function resolveOptional<E extends OptionalShortcodeEntity>(
  db: Database | DrizzleTransaction,
  entity: E,
  codes: readonly (string | null | undefined)[],
  mode?: "nullOnMissing",
): Promise<
  Array<Awaited<ReturnType<typeof resolveAllOrThrow<E>>>[number] | null>
>;
async function resolveOptional<E extends OptionalShortcodeEntity>(
  db: Database | DrizzleTransaction,
  entity: E,
  codes: readonly (string | null | undefined)[],
  mode: "nullOnMissing" | "preserveUndefined" = "nullOnMissing",
) {
  const present =
    mode === "preserveUndefined"
      ? codes.filter((code): code is string => code != null)
      : codes.filter((code): code is string => Boolean(code));
  const ids = await resolveAllOrThrow(db, entity, present);
  let index = 0;
  return mode === "preserveUndefined"
    ? codes.map((code) => (code == null ? code : ids[index++]!))
    : codes.map((code) => (code ? ids[index++]! : null));
}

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
  orderId: string | null,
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
  orderId,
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

async function createPurchaseRow(
  tx: DrizzleTransaction,
  data: PurchaseCreateInput,
  actor: ActorContext,
) {
  await acquireMoneyLock(tx);
  const resolveReference = <
    Entity extends
      | "vendorAccount"
      | "project"
      | "outing"
      | "financialAccount"
      | "spendingCategory",
  >(
    entity: Entity,
    code: string | null | undefined,
  ) => (code ? resolveOrThrow(tx, entity, code) : Promise.resolve(null));

  const vendorId = await resolveOrThrow(tx, "vendor", data.vendorId);
  const vendorAccountId = await resolveReference(
    "vendorAccount",
    data.vendorAccountId,
  );
  await assertVendorAccountsMatchVendors(tx, [{ vendorId, vendorAccountId }]);
  const defaultProjectId = await resolveReference(
    "project",
    data.defaultProjectId,
  );
  const defaultOutingId = await resolveReference(
    "outing",
    data.defaultOutingId,
  );
  const pointsAccountId = await resolveReference(
    "financialAccount",
    data.pointsAccountId,
  );
  await assertPoints(tx, [
    { pointsAccountId, pointsUsed: data.pointsUsed ?? null },
  ]);
  const spendingCategoryId = await resolveReference(
    "spendingCategory",
    data.spendingCategoryId,
  );
  await assertAssignableSpendingCategories(tx, [spendingCategoryId]);
  const purchaserOverrideId = await resolveMemberAssignee(
    tx,
    data.purchaserOverrideId,
  );
  const orderId = canonicalOrderId(data.orderId ?? null);
  if (
    orderId &&
    (await purchaseOwnerFor(tx, { vendorId, orderId, date: data.date ?? null }))
      .kind !== "new"
  ) {
    throw createAppError(
      "PURCHASE_MERGE_ORDER_COLLISION",
      "This Vendor already has a Purchase with the printed order ID. Review that Purchase before adding another.",
    );
  }
  const row = await createPurchaseEventRecord(
    tx,
    "purchase",
    purchaseInsertValues(
      data,
      {
        vendorId,
        vendorAccountId,
        defaultProjectId,
        defaultOutingId,
        pointsAccountId,
        spendingCategoryId,
        purchaserOverrideId,
      },
      orderId,
    ),
    actor,
  );
  // Claim the uploaded documents in the insert transaction.
  if (data.pendingImageIds !== undefined)
    await syncPurchaseImages(
      tx,
      row.id,
      data.pendingImageIds,
      undefined,
      undefined,
    );
  if (followsFx(row)) await snapForeignPurchasesFxAfterCommit(tx, [row.id]);
  // An order Email can arrive before its Purchase exists.
  if (row.orderId)
    await reconcileEmailOrderInputs(databaseForTransaction(tx), {
      purchaseIds: [row.id],
    });
  await refreshPurchaseReadSnapshots(tx, [row.id]);
  return row;
}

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
  "receiptNumber",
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
      orderId: data.orderId,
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
  data.vendorId !== undefined ||
  data.defaultProjectId !== undefined ||
  data.spendingCategoryId !== undefined ||
  data.defaultTrade !== undefined;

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
    data.orderId === undefined ? before.orderId : data.orderId;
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
  // The reader participates in inferring the public mutation argument tuple.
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
    const preloadedBefore = hasActiveMoneyLockBoundary(db)
      ? await resolveRowOrThrow(db, "purchase", shortcode)
      : undefined;
    const id =
      preloadedBefore?.id ?? (await resolveOrThrow(db, "purchase", shortcode));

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
      const authoredOrderId = correction ? correction.orderId : request.orderId;
      const orderId =
        authoredOrderId === undefined
          ? undefined
          : authoredOrderId?.trim() || null;
      const data: PurchaseUpdateData = correction
        ? { orderId }
        : { ...request, orderId };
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
            data.defaultProjectId == null
              ? data.defaultProjectId
              : await resolveOrThrow(tx, "project", data.defaultProjectId),
          defaultOutingId:
            data.defaultOutingId == null
              ? data.defaultOutingId
              : await resolveOrThrow(tx, "outing", data.defaultOutingId),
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
      const rows = await updatePurchaseEventRecordsReturning(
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
      const after = rows[0]!;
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
      if (
        after.orderId !== before.orderId ||
        after.vendorId !== before.vendorId ||
        after.lifecycleDisposition !== before.lifecycleDisposition
      ) {
        await recordTargetedRepairHints(txDb, {
          purchaseIds: [id],
          vendorIds: [before.vendorId, after.vendorId].filter(
            (value): value is VendorId => Boolean(value),
          ),
          orderKeys: [before.orderId, after.orderId].filter(
            (value): value is string => Boolean(value?.trim()),
          ),
        });
      }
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
  const accounts = await resolveOptional(
    tx,
    "vendorAccount",
    edits.map(({ data }) => data.vendorAccountId),
    "preserveUndefined",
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
  const projects = await resolveOptional(
    tx,
    "project",
    edits.map(({ data }) => data.defaultProjectId),
    "preserveUndefined",
  );
  const outings = await resolveOptional(
    tx,
    "outing",
    edits.map(({ data }) => data.defaultOutingId),
    "preserveUndefined",
  );
  const pointsAccounts = await resolveOptional(
    tx,
    "financialAccount",
    edits.map(({ data }) => data.pointsAccountId),
    "preserveUndefined",
  );
  const categories = await resolveOptional(
    tx,
    "spendingCategory",
    edits.map(({ data }) => data.spendingCategoryId),
    "preserveUndefined",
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
    const after = afterRows[index]!;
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
  const missingExpenses: string[] = [];
  const expenseIds: ExpenseId[] = [];
  for (const code of input.expenseIds) {
    const ref = resolvedExpense(code);
    if (ref?.entity === "expense") expenseIds.push(ref.id);
    else missingExpenses.push(code);
  }
  if (missingExpenses.length > 0) {
    throw createAppError(
      "EXPENSE_NOT_FOUND",
      `Expense(s) not found: ${missingExpenses.join(", ")}`,
    );
  }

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
  const preflightProductIds = await resolveOptional(
    db,
    "product",
    requestedParts.map((part) => part.productId),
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

      const partProductIds = await resolveOptional(
        tx,
        "product",
        parts.map(({ productId }) => productId),
      );
      if (
        partProductIds.some((id, index) => id !== preflightProductIds[index])
      ) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "A split Product changed while receipt roles were being resolved.",
        );
      }
      const projectIds = await resolveOptional(
        tx,
        "project",
        parts.map(({ projectId }) => projectId),
      );
      const explicitCategoryIds = await resolveOptional(
        tx,
        "spendingCategory",
        parts.map(({ spendingCategoryId }) => spendingCategoryId),
      );
      // Never copy the original outing. An aggregate may span multiple outings.
      const partOutingIds = await resolveOptional(
        tx,
        "outing",
        parts.map(({ outingId }) => outingId),
      );

      const preparedParts = parts.map((part, index) => {
        const productId = partProductIds[index] ?? null;
        const projectId = projectIds[index] ?? null;
        const outingId = partOutingIds[index] ?? null;
        const { lineKind, spendingCategoryId } = resolveSplitPartClassification(
          {
            originalSpendingCategoryId: original.spendingCategoryId,
            lineKind: part.lineKind,
            partSpendingCategoryId:
              part.spendingCategoryId === undefined
                ? undefined
                : (explicitCategoryIds[index] ?? null),
          },
        );
        return {
          part,
          productId,
          projectId,
          outingId,
          lineKind,
          spendingCategoryId,
        };
      });

      await assertAssignableSpendingCategories(
        tx,
        preparedParts.map(({ spendingCategoryId }) => spendingCategoryId),
      );

      for (const {
        part,
        lineKind,
        productId,
        spendingCategoryId,
        projectId,
      } of preparedParts) {
        assertClassificationPolicies("expense", {
          lineKind,
          lineBasis: targetLineBasis,
          productId,
          spendingCategoryId,
          projectId,
        });
        if (part.productQuantity !== null && productId === null) {
          throw createAppError(
            "CONSTRAINT_VIOLATION",
            "Product quantity requires a linked product.",
          );
        }
        assertQuantitySignMatchesCost(part.cost, part.productQuantity);
      }

      const pricingCandidates = uniq(
        [
          original.productId,
          ...preparedParts.map((part) => part.productId),
        ].filter((value): value is ProductId => value !== null),
      );
      const pricesBefore = await snapshotEffectivePrices(tx, pricingCandidates);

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
          { supersedesExpense: expenseId },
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
        .returning({ id: expense.id });
      if (!removed.length)
        throw createAppError("EXPENSE_NOT_FOUND", "Expense not found");
      // The parts carry copies of the original's party shares; the original's
      // own shares go with it.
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
  return withTransaction(tx, async (innerTx) => {
    await acquireMoneyLock(innerTx);
    const database = databaseForTransaction(innerTx);
    const plan = await planPurchasePairMerge(database, input);
    await withWriteReceipt(
      innerTx,
      {
        section: "fold-purchase-pair",
        entityKind: "purchase",
        survivorId: plan.keeper.id,
        donorIds: [plan.loser.id],
        actor: input.actor,
      },
      async () => {
        if (plan.sameVendor) {
          await retireMatchingBankLumpFromLoaded(
            database,
            plan.keeperExpenses,
            plan.loserExpenses,
            input.actor,
          );
        }
        await mergePurchases(
          database,
          {
            keepId: parseShortcodeFor("purchase", plan.keeper.shortcode),
            mergeIds: [parseShortcodeFor("purchase", plan.loser.shortcode)],
            sameOrder: true,
          },
          input.actor,
          observationId,
        );
      },
    );
    return { keeper: plan.keeper, loser: plan.loser };
  });
}

async function applyPurchaseMergeFolds(
  tx: DrizzleTransaction,
  database: Database,
  input: {
    keepId: PurchaseId;
    keeper: {
      id: PurchaseId;
      vendorId: VendorId;
      orderId: string | null;
    };
    losers: PurchaseId[];
    rows: readonly { id: PurchaseId; vendorId: VendorId }[];
    folds: Exclude<
      ReturnType<typeof planBookingFolds>[number],
      { rule: "c" }
    >[];
    notes: string | null;
    survivingOrderId: string | null;
    actor: ActorContext;
    preserveLikelyDuplicates?: boolean;
  },
): Promise<void> {
  const {
    keepId,
    keeper,
    losers,
    rows,
    folds,
    notes,
    survivingOrderId,
    actor,
    preserveLikelyDuplicates,
  } = input;
  // Fold while each source Purchase is still live so inherited Expense
  // attribution can be resolved and preserved. Each fold soft-deletes its
  // source, which also vacates the partial unique-index slot before the
  // keeper adopts an order id below.
  for (const fold of folds) {
    await foldChargeInto(tx, fold.absorbed.id, fold.survivor.id, actor, {
      notes,
      lineCarries: fold.carries,
      carriedDefaults: fold.carriedDefaults,
    });
  }
  const folded = new Set(folds.map((fold) => fold.absorbed.id));
  for (const loser of losers) {
    if (!folded.has(loser)) {
      const loserRow = rows.find((row) => row.id === loser);
      if (loserRow?.vendorId === keeper.vendorId) {
        await retireMatchingBankLumpBeforeFold(database, keepId, loser, actor);
      }
      await foldChargeInto(tx, loser, keepId, actor, { notes });
    }
  }
  await Promise.all(
    losers.map((loser) =>
      dismissNeedsYouForRecord(database, "purchase", loser, {
        includeAlerts: true,
        includeMissingFacts: true,
        ...(preserveLikelyDuplicates
          ? { excludeClusterKeys: [LIKELY_DUPLICATES_CLUSTER_KEY] }
          : {}),
      }),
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
  const receiptId = currentWriteReceiptId(tx);
  await logAuditEntry(tx, actor, {
    entityKind: "purchase",
    entityId: keepId,
    action: "update",
    changes: {
      mergedFrom: { from: null, to: losers },
      ...(receiptId ? { mergeReceiptId: { from: null, to: receiptId } } : {}),
    },
  });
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
}

/**
 * Refuses cross-vendor merges (except verified bank-only donors into a proven
 * order) and sets carrying more than one order identity. Order ids compare
 * normalized, so `Trip ID: X` and `x` are one identity.
 */
export const mergePurchases = async (
  db: Database,
  input: MergePurchasesInput,
  actor: ActorContext,
  observationId?: string,
  options?: { duplicateListMerge?: boolean },
): Promise<
  Omit<MergePurchasesOut, "purchase"> & {
    purchase: RawPurchaseOut;
    receiptId?: string;
  }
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
  const { deletedIds, receiptId } = await withTransaction(db, async (tx) => {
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
      throw new Error(
        "The locked Purchase disappeared during merge preparation.",
      );
    }

    const database = databaseForTransaction(tx);
    const duplicateListMerge = options?.duplicateListMerge === true;
    const crossStoreDonorIds = losers.filter(
      (id) => rows.find((r) => r.id === id)?.vendorId !== keeper.vendorId,
    );
    const inspectDonorIds = duplicateListMerge ? losers : crossStoreDonorIds;
    const verifiedCrossStore = inspectDonorIds.length
      ? await inspectCrossStoreMerge(database, keeper, losers, inspectDonorIds)
      : null;

    if (duplicateListMerge && verifiedCrossStore?.keeperIsBankOnly) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Keep the order, not the bank charge. Its items and store stay on the merged purchase.",
      );
    }

    const violations = checkPurchaseMergeSet(
      verifiedCrossStore
        ? rows.map((row) => {
            const status = verifiedCrossStore.donorStatus.get(row.id);
            return {
              ...row,
              verifiedBankOnly: status?.verifiedBankOnly ?? false,
              ...(status?.refusalReason
                ? { bankOnlyRefusalReason: status.refusalReason }
                : {}),
              ...(row.id === keeper.id &&
              verifiedCrossStore.keeperOrderRefusalReason
                ? {
                    keeperOrderRefusalReason:
                      verifiedCrossStore.keeperOrderRefusalReason,
                  }
                : {}),
            };
          })
        : rows,
      keeper,
    );
    const orderCollision = violations.find((v) => v.kind === "order-collision");
    if (orderCollision) {
      throw createAppError(
        "PURCHASE_MERGE_ORDER_COLLISION",
        `Cannot merge purchases that each carry an order id (${orderCollision.orderIds.join(", ")}) — those are separate transactions.`,
      );
    }
    const crossVendor = violations.find((v) => v.kind === "cross-vendor");
    if (crossVendor) {
      const detail = crossVendor.reasons?.length
        ? ` ${crossVendor.reasons.join(" ")}`
        : "";
      throw createAppError(
        "PURCHASE_MERGE_VENDOR_MISMATCH",
        `Cannot merge purchases across stores:${detail || ` ${crossVendor.offendingIds.join(", ")} belong to a different store than ${keeper.shortcode}.`}`,
      );
    }

    if (duplicateListMerge) {
      // A charge that failed verification must not fall through to the
      // ordinary booking fold, which does not check its settlement.
      const unverified = losers
        .map((id) => verifiedCrossStore?.donorStatus.get(id))
        .find((status) => status?.holdsOnlyCharges && !status.verifiedBankOnly);
      if (unverified)
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          unverified.refusalReason ?? "This bank charge cannot be merged.",
        );
    }

    const verifiedBankOnlyIds = new Set(
      losers.filter(
        (id) =>
          verifiedCrossStore?.donorStatus.get(id)?.verifiedBankOnly === true,
      ),
    );
    const useBankOnlySettlement =
      verifiedCrossStore !== null &&
      (crossStoreDonorIds.length > 0 || verifiedBankOnlyIds.size > 0);
    if (
      duplicateListMerge &&
      verifiedBankOnlyIds.size > 0 &&
      verifiedCrossStore?.keeperOrderRefusalReason
    ) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        verifiedCrossStore.keeperOrderRefusalReason,
      );
    }

    const sources = await readFoldSources(
      database,
      [keepId, ...losers],
      observationId,
    );
    const orderedTargets = [
      keeper,
      ...losers.flatMap((id) => rows.filter((row) => row.id === id)),
    ];
    const sameStoreTargets = useBankOnlySettlement
      ? orderedTargets.filter(
          (row) =>
            row.id === keeper.id ||
            (row.vendorId === keeper.vendorId &&
              !verifiedBankOnlyIds.has(row.id)),
        )
      : orderedTargets;
    const orderIdBearers = sameStoreTargets.filter(
      (row) => row.orderId !== null,
    );
    const foldTargets =
      input.sameOrder || duplicateListMerge ? sameStoreTargets : orderIdBearers;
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

    const foldInput = {
      keepId,
      keeper,
      losers,
      rows,
      folds,
      notes,
      survivingOrderId,
      actor,
      preserveLikelyDuplicates: duplicateListMerge,
    };
    const { receiptId: mergeReceiptId } = await withWriteReceipt(
      tx,
      {
        entityKind: "purchase",
        survivorId: keepId,
        donorIds: losers,
        actor,
      },
      async () => {
        if (useBankOnlySettlement && verifiedCrossStore) {
          await prepareCrossStoreMergePreFold(
            database,
            verifiedCrossStore,
            actor,
          );
          const { purchaseIds: fxPurchaseIds } =
            await collectForeignPurchaseFxSnaps(
              () => applyPurchaseMergeFolds(tx, database, foldInput),
              currentWriteReceiptId(tx),
            );
          if (fxPurchaseIds.length > 0) {
            await snapForeignPurchasesFxInTransaction(
              database,
              fxPurchaseIds,
              actor,
            );
          }
          await settleMergedPurchase(tx, database, keepId, actor);
          await withInTransactionForeignPurchaseFx(database, actor, () =>
            settleFoldSources(database, sources, actor, keepId),
          );
        } else {
          await withInTransactionForeignPurchaseFx(
            database,
            actor,
            async () => {
              await applyPurchaseMergeFolds(tx, database, foldInput);
              await settleFoldSources(database, sources, actor, keepId);
            },
          );
        }
      },
    );
    await refreshPurchaseReadSnapshots(tx, [keepId, ...losers]);
    const codesById = new Map(rows.map((row) => [row.id, row.shortcode]));
    return {
      deletedIds: losers.map((id) =>
        parseShortcodeFor("purchase", codesById.get(id)!),
      ),
      receiptId: mergeReceiptId,
    };
  });

  return {
    purchase: await readPurchaseById(db, keepId),
    mergeSummary: {
      keepId: input.keepId,
      deletedIds,
      merged: deletedIds.length,
    },
    receiptId,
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
    const beforeRows = ids.length
      ? await tx
          .select({
            id: purchase.id,
            vendorId: purchase.vendorId,
            orderId: purchase.orderId,
          })
          .from(purchase)
          .where(inArray(purchase.id, ids))
      : [];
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
    if (beforeRows.length) {
      await recordTargetedRepairHints(databaseForTransaction(tx), {
        purchaseIds: beforeRows.map((row) => row.id),
        vendorIds: beforeRows.flatMap((row) =>
          row.vendorId ? [row.vendorId] : [],
        ),
        orderKeys: beforeRows.flatMap((row) =>
          row.orderId?.trim() ? [row.orderId] : [],
        ),
        transactionIds: affectedTransactionIds,
      });
    }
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
    foldAllocations: async () => {
      await foldPurchaseSettlementAllocations(
        tx,
        { fromPurchaseId: deadId, toPurchaseId: survivorId },
        actor,
      );
    },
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
