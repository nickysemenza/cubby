import type { EntityRelationPageInput } from "@cubby/schemas/common";
import type { ActorContext } from "@cubby/schemas/context";
import type { DataCheckOf } from "@cubby/schemas/data-quality";
import { entitySchema } from "@cubby/schemas/entity";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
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
  purchaseExpenseStatus,
  purchaseFinancialReconciliation,
  purchaseReconciliation,
  RECONCILIATION_TOLERANCE,
  reconcilePurchase,
  sourceReconciliationToleranceMinor,
  splitExpenseDelta,
} from "@cubby/schemas/purchase";
import {
  type RawPurchaseOut,
  rawPurchaseOut,
} from "@cubby/schemas/purchase-raw-read";
import {
  cents,
  CURRENCY_MINOR_DIGITS,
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
import {
  emptySpendingCategorySummary,
  loadPurchaseSpendingCategorySummaries,
} from "~/domains/expense/server/repo/expense-category-summary";
import {
  effectiveExpenseProjectSql,
  effectiveExpenseTradeSql,
  validateExpenseInheritance,
} from "~/domains/expense/server/repo/expense-inheritance";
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
  postedRefundTotal,
  purchaseFinancialMismatch,
  settleableExpenseTotal,
  settleableUnpricedExpenseCount,
  vendorExpenseAggregate,
  vendorExpenseTotal,
} from "~/domains/financial-transaction/server/repo/financial-reconciliation";
import {
  applyAllocationChanges,
  readAllocations,
  transactionIdsAllocatedTo,
} from "~/domains/financial-transaction/server/repo/financial-transaction-allocations";
import { insertPurchaseEventRows } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import {
  createPurchaseEventRecord,
  createPurchaseEventRecords,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import {
  rejectPurchaseEventWhere,
  updatePurchaseEventRecords,
  updatePurchaseEventWhere,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { snapForeignPurchasesFxAfterCommit } from "~/domains/fx/server/repo/fx-snap";
import { syncEntityImages } from "~/domains/image/server/repo/entity-image-sync";
import {
  resolveMemberAssignee,
  resolveMemberAssignees,
} from "~/domains/ledger-party/server/repo/ledger-party-reference";
import { dismissNeedsYouForRecord } from "~/domains/needs-you/server/repo/needs-you";
import { syncChangedEffectivePrices } from "~/domains/product/server/repo/price-sync";
import { loadEffectiveProductPricesById } from "~/domains/product/server/repo/pricing";
import { checkPurchaseMergeSet } from "~/domains/purchase-money/server/policy/order-identity";
import { awaitingOrderDetailsSql } from "~/domains/purchase-money/server/repo/notice-purchase";
import {
  canonicalOrderId,
  findVendorOrderOwner,
  purchaseOwnerFor,
  normalizeOrderKey,
  vendorOrderOwners,
} from "~/domains/purchase-money/server/repo/order-identity";
import {
  hasCompleteCancellationOffsets,
  retireMatchingBankLumpBeforeFold,
} from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import {
  assertBookingFolds,
  fxFoldSettledSide,
  planBookingFolds,
  readPurchaseBookings,
  type BookingFoldCarriedDefaults,
} from "~/domains/purchase/server/repo/booking-fold";
import type { BookingLineCarry } from "~/domains/purchase/server/repo/booking-fold-lines";
import {
  purchaseCoverageSql,
  purchaseEvidenceFieldResolutionsSql,
} from "~/domains/purchase/server/repo/purchase-evidence-policy";
import {
  emptyPurchaseFinancialAggregate,
  loadPurchaseFinancialAggregates,
} from "~/domains/purchase/server/repo/purchase-financial-aggregates";
import {
  loadProductsByPurchaseIds,
  loadShipmentsByPurchaseIds,
} from "~/domains/purchase/server/repo/purchase-product-pills";
import {
  loadPurchasePurchasers,
  purchasePurchaserSql,
} from "~/domains/purchase/server/repo/purchase-purchaser";
import {
  purchasePurchaserStoredOrLiveSetSql,
  purchaseSnapshotOrLiveSql,
  refreshPurchaseReadSnapshots,
  WAIVED_RECONCILIATION_SENTINEL,
} from "~/domains/purchase/server/repo/purchase-read-snapshot";
import { resolveSplitPartClassification } from "~/domains/purchase/server/repo/purchase-split-draft";
import { purchaseSearch } from "~/domains/purchase/server/repo/search-read-purchase";
import { mergeDuplicateOrderSources } from "~/domains/purchase/server/repo/source-order-fold";
import { loadPurchaseEffectiveDeliveryStatuses } from "~/domains/shipment/server/repo/delivery-state";
import { loadEmailsByPurchaseIds } from "~/domains/shop/server/repo/shop-order-emails";
import { assertClassificationPolicies } from "~/domains/spending-category/server/repo/classification-field-policy";
import {
  vendorLogoKeySql,
  vendorLogoSummary,
} from "~/domains/vendor/server/repo/vendor-logo";
import { purchaseRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.purchase.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { purchaseLabel } from "~/lib/purchase-label";
import { getR2PublicUrl } from "~/server/clients/r2-public-url";
import type { Database, DrizzleTransaction } from "~/server/db";
import { minorToDollarsSql } from "~/server/db/computed/money";
import { trimTextSql } from "~/server/db/computed/text-whitespace";
import {
  databaseForTransaction,
  getDb,
  unwrapDb,
  withTransaction,
  withTransactionOn,
} from "~/server/db/helpers/core";
import { galleryBinding, touchUpdatedAt } from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import { lockAndValidateForDelete } from "~/server/db/helpers/query";
import { outer, related } from "~/server/db/helpers/related";
import { buildPartialUpdateValues } from "~/server/db/helpers/transform";
import { acquireMoneyLock, acquireMoneyScope } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  emailPurchaseLink,
  entityAttachment,
  expense,
  expenseAttribution,
  financialTransaction,
  financialTransactionAllocation,
  image,
  importSourceOrder,
  importSourceProduct,
  ledgerSourceClaim,
  product,
  project,
  purchase,
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import {
  readMutationById,
  type MutationReceipt,
  createEntityReader,
  defineMutationWriter,
} from "~/server/entity-kernel/repo/repository";
import { createAppError } from "~/server/errors/app-error";
import {
  DECLARED_EDGE_MERGE_HOOKS,
  DECLARED_EDGE_DELETE_HOOKS,
} from "~/server/generated/declared-edges.gen";
import {
  type AuditEntryInput,
  computeChanges,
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
  finalizeMerge,
  mergeNotes,
  repointEdge,
  resolveMergeTargets,
} from "~/server/generic/merge/repo/core";
import { cascadeRemoval } from "~/server/generic/removal/repo/core";
/** Purchase repository: one vendor event per row; Expense is the authoritative spend ledger. */
import {
  applyMergePolicy,
  deleteByPolicy,
} from "~/server/generic/removal/repo/dispositions";
import {
  resolveAllOrThrow,
  resolveOrThrow,
  resolveShortcodes,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import { sha256CanonicalJson } from "~/server/lib/canonical-json";

import { pendingShipmentEvidence } from "./pending-shipment";

/** Actual spend is always `SUM(Expense.cost)`, never `statedTotal`. */
const purchaseExpenses = () =>
  related(expense, (e) => eq(e.purchaseId, outer(purchase.id)));
const purchaseId = outer(purchase.id);

// Declared rollups (`purchase.model.derived`); the manifest owns their SQL.
const purchaseExpenseCount = declaredRollup(
  "purchase",
  "expenseCount",
  purchase,
);

const purchaseExpenseTotal = declaredRollup(
  "purchase",
  "expenseTotal",
  purchase,
);

const purchaseUnpricedExpenseCount = purchaseExpenses()
  .where((e) => isNull(e.cost))
  .count();

// Settlement compares only incurred spend; future rows cannot have settled.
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

const purchaseDefaultProjectShortcode = related(project, (p) =>
  eq(p.id, outer(purchase.defaultProjectId)),
).value<string>((p) => p.shortcode);

const purchaseVendorAccountShortcode = related(vendorAccount, (va) =>
  eq(va.id, outer(purchase.vendorAccountId)),
).value<string>((va) => va.shortcode);

const purchaseVendorOrderUrlTemplate = purchaseVendor().value<string>(
  (v) => v.orderUrlTemplate,
);

const purchaseVendorLogoKey = vendorLogoKeySql(outer(purchase.vendorId));

const loadPurchaseImages = async (
  db: Database | DrizzleTransaction,
  id: PurchaseId,
): Promise<RawPurchaseOut["images"]> => {
  const rows = await unwrapDb(db)
    .select({
      shortcode: image.shortcode,
      filename: image.filename,
      contentType: image.contentType,
      key: image.key,
      documentKind: entityAttachment.documentKind,
    })
    .from(entityAttachment)
    .innerJoin(image, eq(entityAttachment.imageId, image.id))
    .where(
      and(
        eq(entityAttachment.entityId, id),
        notDeleted(entityAttachment),
        notDeleted(image),
      ),
    )
    .orderBy(asc(entityAttachment.sortOrder), asc(entityAttachment.createdAt));
  return rows.map(({ shortcode, key, documentKind, ...rest }) => ({
    ...rest,
    // Every Purchase attachment is classified; `other` is the insert default.
    documentKind: documentKind ?? "other",
    id: parseShortcodeFor("image", shortcode),
    key,
    url: getR2PublicUrl(key),
  }));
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
      sql`CASE WHEN ${purchaseExpenseCount} > ${purchaseUnpricedExpenseCount} THEN ${purchaseExpenseTotal} END`,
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
    financialReconciliation: sql`CASE WHEN ${purchaseFinancialMismatch(purchaseId)} THEN ${purchaseFinancialReconciliation.enum.mismatch}::text END`,
    reconciliation: purchaseSnapshotOrLiveSql(
      purchaseId,
      sql`NULLIF(prs."reconciliationStatus", ${WAIVED_RECONCILIATION_SENTINEL})`,
      reconciliationSql(),
    ),
    effectivePurchaser: {
      value: purchaseSnapshotOrLiveSql(
        purchaseId,
        sql`(SELECT lp.shortcode FROM "LedgerParty" lp WHERE lp.id = prs."effectivePurchaserId" AND ${notDeleted("lp")})`,
        purchasePurchaserSql,
      ),
      set: purchasePurchaserStoredOrLiveSetSql,
    },
  },
  read: {
    title: sql`(CASE
      WHEN NULLIF(${trimTextSql(purchase.orderId)}, '') IS NOT NULL THEN ${purchase.orderId}
      WHEN ${purchase.date} IS NOT NULL THEN COALESCE((SELECT v."name" FROM "Vendor" v WHERE v."id" = "Purchase"."vendorId"), 'Unknown vendor') || ' · ' || to_char(${purchase.date}::date, 'FMMon FMDD, YYYY')
      ELSE COALESCE((SELECT v."name" FROM "Vendor" v WHERE v."id" = "Purchase"."vendorId"), 'Unknown vendor')
    END) || COALESCE(' (' || NULLIF(${trimTextSql(purchase.displayLabel)}, '') || ')', '')`,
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
      purchaserOverrideId: sql<
        string | null
      >`(SELECT shortcode FROM "LedgerParty" WHERE id = "Purchase"."purchaserOverrideId")`,
      fieldResolutions: purchaseEvidenceFieldResolutionsSql("Purchase"),
      spendingCategoryName: sql<
        string | null
      >`(SELECT name FROM "SpendingCategory" WHERE id = "Purchase"."spendingCategoryId" AND ${notDeleted("SpendingCategory")})`,
      unpricedExpenseCount: purchaseUnpricedExpenseCount,
      liveVendorName: purchaseVendorName,
      spendingCategoryShortcode: sql<
        string | null
      >`(SELECT shortcode FROM "SpendingCategory" WHERE id = "Purchase"."spendingCategoryId" AND ${notDeleted("SpendingCategory")})`,
      defaultProjectShortcode: purchaseDefaultProjectShortcode,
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
      // Expense rollups the coverage and reconciliation verdicts read; loaded
      // only when a projection names one of those keys.
      const aggregates = bind.ids(async ({ db, ids }) => {
        const pageIds = purchaseIds(ids);
        const paperwork = vendorExpenseAggregate(
          (id) => inArray(id, pageIds),
          true,
        );
        const rows = await unwrapDb(db)
          .select({
            id: purchase.id,
            coverage: purchaseCoverageSql("Purchase"),
            expenseCount: purchaseExpenseCount,
            unpricedExpenseCount: purchaseUnpricedExpenseCount,
            expenseTotal: purchaseExpenseTotal,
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
            awaitingOrderDetails: awaitingOrderDetailsSql(sql`${purchase.id}`),
          })
          .from(purchase)
          .leftJoin(
            sql`(${paperwork}) paperwork`,
            sql`paperwork."purchaseId" = ${purchase.id}`,
          )
          .where(inArray(purchase.id, pageIds));
        return new Map(rows.map((row) => [row.id, row]));
      });
      const aggregateOf = (
        loaded: Awaited<ReturnType<typeof aggregates.load>>,
        id: PurchaseId,
      ) => {
        const row = loaded.get(id);
        if (!row) throw new Error(`Purchase aggregates were not loaded: ${id}`);
        return row;
      };
      const financials = bind.ids(async (page) => ({
        aggregates: await aggregates.load(page),
        pending: await pendingShipmentEvidence(page.db, purchaseIds(page.ids)),
        financial: await loadPurchaseFinancialAggregates(
          page.db,
          purchaseIds(page.ids),
        ),
      }));
      const categories = bind.ids(({ db, ids }) =>
        loadPurchaseSpendingCategorySummaries(db, purchaseIds(ids)),
      );
      const products = bind.ids(({ db, ids }) =>
        loadProductsByPurchaseIds(db, purchaseIds(ids)),
      );
      const shipments = bind.ids(({ db, ids }) =>
        loadShipmentsByPurchaseIds(db, purchaseIds(ids)),
      );
      const emails = bind.ids(({ db, ids }) =>
        loadEmailsByPurchaseIds(db, purchaseIds(ids)),
      );
      const delivery = bind.ids(({ db, ids }) =>
        loadPurchaseEffectiveDeliveryStatuses(db, purchaseIds(ids)),
      );
      const purchasers = bind.ids(({ db, ids }) =>
        loadPurchasePurchasers(db, purchaseIds(ids)),
      );
      const images = bind.ids(async ({ db, ids }) => {
        const byId = await Promise.all(
          purchaseIds(ids).map(
            async (id) => [id, await loadPurchaseImages(db, id)] as const,
          ),
        );
        return new Map(byId);
      });
      return [
        bind(
          rawPurchaseOut.pick({ vendorName: true, displayName: true }),
          (row) => {
            const vendorName = helperText.parse(row.liveVendorName ?? null);
            return {
              vendorName,
              displayName: purchaseLabel({
                orderId: row.orderId,
                displayLabel: row.displayLabel,
                vendorName,
                date: row.date,
              }),
            };
          },
        ),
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
        images.fields(
          rawPurchaseOut.pick({ images: true }),
          (row, loaded) => ({ images: loaded.get(row.id) ?? [] }),
          { scope: "detail" },
        ),
        aggregates.fields(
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
        categories.fields(
          rawPurchaseOut.pick({ spendingCategorySummary: true }),
          (row, loaded) => ({
            spendingCategorySummary:
              loaded.get(row.id) ?? emptySpendingCategorySummary(),
          }),
        ),
        products.fields(
          rawPurchaseOut.pick({ products: true }),
          (row, loaded) => ({
            products: loaded.get(row.id) ?? [],
          }),
        ),
        shipments.fields(
          rawPurchaseOut.pick({ shipments: true }),
          (row, loaded) => ({
            shipments: loaded.get(row.id) ?? [],
          }),
        ),
        emails.fields(rawPurchaseOut.pick({ emails: true }), (row, loaded) => ({
          emails: loaded.get(row.id) ?? [],
        })),
        delivery.fields(
          rawPurchaseOut.pick({ effectiveDeliveryStatus: true }),
          (row, loaded) => ({
            effectiveDeliveryStatus: loaded.get(row.id) ?? null,
          }),
        ),
        purchasers.fields(
          rawPurchaseOut.pick({ purchaserId: true }),
          (row, loaded) => ({
            purchaserId: loaded.get(row.id) ?? null,
          }),
        ),
        financials.fields(
          rawPurchaseOut.pick({
            reconciliation: true,
            financialReconciliation: true,
            reconciliationLabel: true,
            financialReconciliationLabel: true,
          }),
          (row, loaded) => {
            const value = aggregateOf(loaded.aggregates, row.id);
            const financial =
              loaded.financial.get(row.id) ?? emptyPurchaseFinancialAggregate();
            const reconciliation = reconcilePurchase({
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
            });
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
              reconciliationLabel: reconciliationLabel({
                // List storage projection has already decoded minor units to the dollar wire.
                statedTotal: rawPurchaseOut.shape.statedTotal.parse(
                  row.statedTotal,
                ),
                expenseTotal: Number(value.expenseTotal),
                reconciliation,
              }),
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
  E extends "project" | "spendingCategory" | "vendorAccount",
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
  spendingCategoryId: SpendingCategoryId | null;
  purchaserOverrideId: LedgerPartyId | null | undefined;
};

/** A new Purchase's stored values on resolved references. */
const purchaseInsertValues = (
  data: PurchaseCreateInput,
  references: PurchaseReferences,
) => ({
  defaultProjectId: references.defaultProjectId,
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
}) => row.sourceCurrency !== null && row.fxStatus !== "manual";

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
  const projectIds = await resolveOptional(
    tx,
    "project",
    inputs.map((data) => data.defaultProjectId),
  );
  const categoryIds = await resolveOptional(
    tx,
    "spendingCategory",
    inputs.map((data) => data.spendingCategoryId),
  );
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
  await logAuditEntries(
    tx,
    actor,
    created.map((row) => ({
      entityKind: "purchase" as const,
      entityId: row.id,
      action: "create" as const,
    })),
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

const resolvePurchaseCategoryUpdate = async (
  tx: DrizzleTransaction,
  shortcode: string | null | undefined,
) =>
  shortcode == null
    ? shortcode
    : resolveOrThrow(tx, "spendingCategory", shortcode);

const reviewedPurchaseCategoryOrigin = (
  value: PurchaseUpdateData["spendingCategoryId"],
  sourceOrigin?: "source",
): "manual" | "source" | undefined =>
  value === undefined ? undefined : (sourceOrigin ?? "manual");

/**
 * The money scopes a Purchase update holds, or `undefined` when it needs
 * exclusive `cubby:money`. A Vendor or printed order ID edit re-links order
 * Emails across Purchases, so it restructures the graph; every other edit
 * touches only this Purchase.
 */
const purchaseUpdateMoneyScopes = (
  id: PurchaseId,
  data: Pick<PurchaseUpdateData, "vendorId" | "orderId">,
): string[] | undefined =>
  data.vendorId === undefined && data.orderId === undefined
    ? [`purchase:${id}`]
    : undefined;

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
    data: PurchaseUpdateData,
    actor: ActorContext,
    options: { spendingCategoryOrigin?: "source" } = {},
  ) => {
    const id = await resolveOrThrow(db, "purchase", shortcode);
    let detachedImageKeys: string[] = [];
    const scopes =
      data.lifecycleDisposition === undefined
        ? purchaseUpdateMoneyScopes(id, data)
        : undefined;

    await withTransaction(db, async (tx) => {
      if (scopes) await acquireMoneyScope(tx, scopes);
      else await acquireMoneyLock(tx);
      const [before] = await tx
        .select()
        .from(purchase)
        .where(and(eq(purchase.id, id), notDeleted(purchase)))
        .limit(1);
      if (!before) {
        throw createAppError("PURCHASE_NOT_FOUND", `Purchase not found: ${id}`);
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

      // A Vendor or printed ID edit can move the Purchase to an occupied order key.
      const nextVendorId = resolvedVendorId ?? before.vendorId;
      const nextOrderId =
        data.orderId === undefined
          ? before.orderId
          : data.orderId?.trim() || null;
      if (
        nextOrderId !== null &&
        (nextVendorId !== before.vendorId || nextOrderId !== before.orderId)
      ) {
        const clash = vendorOrderOwners(
          await findVendorOrderOwner(tx, {
            vendorId: nextVendorId,
            orderId: nextOrderId,
          }),
        ).some((row) => row.id !== id);
        if (clash) {
          throw createAppError(
            "PURCHASE_MERGE_ORDER_COLLISION",
            `Another purchase for this vendor already carries order id ${nextOrderId}. Merge the two purchases instead of moving this one onto it.`,
          );
        }
      }

      detachedImageKeys = await syncPurchaseImages(
        tx,
        id,
        data.pendingImageIds,
        data.removeImageIds,
        data.imageOrder,
      );

      // An explicit USD total or rate on a foreign Purchase is the member's
      // figure; marking it manual keeps the FX snap from overwriting it.
      const nextStatedTotal =
        data.statedTotal == null ? null : moneyToMinor(data.statedTotal);
      const fxOverridden =
        data.fxStatus === undefined &&
        (data.sourceCurrency === undefined
          ? before.sourceCurrency
          : data.sourceCurrency) !== null &&
        ((nextStatedTotal !== null && nextStatedTotal !== before.statedTotal) ||
          (data.fxRate != null && data.fxRate !== before.fxRate));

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
        if (allocation || !hasCompleteCancellationOffsets(lines))
          throw createAppError(
            "CONSTRAINT_VIOLATION",
            "Cancellation requires matching signed offsets and no settlement allocations.",
          );
      }
      const [after] = await updatePurchaseEventWhere(
        tx,
        "purchase",
        buildPartialUpdateValues({
          vendorId: resolvedVendorId,
          vendorAccountId: resolvedVendorAccountId,
          purchaserOverrideId: await resolveMemberAssignee(
            tx,
            data.purchaserOverrideId,
          ),
          defaultProjectId: await resolvePurchaseDefaultProjectUpdate(
            tx,
            data.defaultProjectId,
          ),
          spendingCategoryId: await resolvePurchaseCategoryUpdate(
            tx,
            data.spendingCategoryId,
          ),
          spendingCategoryOrigin: reviewedPurchaseCategoryOrigin(
            data.spendingCategoryId,
            options.spendingCategoryOrigin,
          ),
          itemizationExpectation: data.itemizationExpectation,
          lifecycleDisposition: data.lifecycleDisposition,
          defaultTrade: data.defaultTrade,
          orderId:
            data.orderId === undefined
              ? undefined
              : data.orderId?.trim() || null,
          displayLabel:
            data.displayLabel === undefined
              ? undefined
              : data.displayLabel?.trim() || null,
          date: data.date,
          statedTotal:
            data.statedTotal == null
              ? data.statedTotal
              : moneyToMinor(data.statedTotal),
          sourceCurrency: data.sourceCurrency,
          sourceStatedTotalMinor: data.sourceStatedTotalMinor,
          fxStatus: fxOverridden ? "manual" : data.fxStatus,
          fxRate: data.fxRate,
          fxRateDate: data.fxRateDate,
          notes: data.notes,
        }),
        eq(purchase.id, id),
        actor,
        { scopes },
      );
      if (!after)
        throw createAppError(
          "PURCHASE_NOT_FOUND",
          "The Purchase no longer exists.",
        );
      if (followsFx(after)) await snapForeignPurchasesFxAfterCommit(tx, [id]);

      if (
        [
          "vendorId",
          "defaultProjectId",
          "spendingCategoryId",
          "defaultTrade",
        ].some((key) => key in data)
      ) {
        await validatePurchaseItemInheritance(tx, [id]);
        await validateLiveInheritedPolicies(tx, {
          kind: "purchase",
          ids: [id],
        });
      }

      const dollarSnapshot = (row: typeof before) => ({
        ...row,
        statedTotal:
          row.statedTotal === null ? null : minorToMoney(row.statedTotal),
      });
      const changes = computeChanges(
        dollarSnapshot(before),
        dollarSnapshot(after),
        [...entityFieldModels.purchase.audit],
      );
      if (changes) {
        await logAuditEntry(tx, actor, {
          entityKind: "purchase",
          entityId: id,
          action: "update",
          changes,
        });
      }
      if (
        after.orderId &&
        (after.orderId !== before.orderId || after.vendorId !== before.vendorId)
      )
        await reconcileEmailOrderInputs(databaseForTransaction(tx), {
          purchaseIds: [id],
        });
      await refreshPurchaseReadSnapshots(tx, [id]);
    });

    return readOutput({ entityId: id, detachedImageKeys });
  },
});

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
      })
      .from(expense)
      .where(and(inArray(expense.id, expenseIds), notDeleted(expense)));
    if (before.length === 0) return;

    await updatePurchaseEventWhere(
      tx,
      "expense",
      { purchaseId },
      and(inArray(expense.id, expenseIds), notDeleted(expense)),
      actor,
    );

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

    await logAuditEntries(
      tx,
      actor,
      before.flatMap((row) => {
        const changes = computeChanges(row, { ...row, purchaseId }, [
          "purchaseId",
        ]);
        return changes
          ? [
              {
                entityKind: "expense" as const,
                entityId: row.id,
                action: "update" as const,
                changes,
              },
            ]
          : [];
      }),
    );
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
  priceAffectedProductIds: ProductId[];
}> => {
  const { attributionPolicy, parts: requestedParts } = input;
  const expenseId = await resolveOrThrow(db, "expense", input.expenseId);
  const [originalPreflight] = await getDb(db)
    .select({ purchaseId: expense.purchaseId })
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

  const { createdIds, priceAffectedProductIds } = await withTransaction(
    db,
    async (tx) => {
      await acquireMoneyLock(tx);
      const [original] = await tx
        .select()
        .from(expense)
        .where(and(eq(expense.id, expenseId), notDeleted(expense)))
        .limit(1);
      if (!original) {
        throw createAppError(
          "EXPENSE_NOT_FOUND",
          `Expense not found: ${expenseId}`,
        );
      }

      // The cents comparison the split form's check (`checkSplitDraft`) makes, from the one
      // shared computation, so a split the form accepts is never refused here.
      if (
        original.cost !== null &&
        splitExpenseDelta(
          minorToMoney(original.cost),
          parts.map((part) => part.cost),
        ).delta !== 0
      ) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "Split parts must conserve the original expense amount exactly.",
        );
      }
      const chargeId = original.purchaseId;
      if (!chargeId) {
        throw createAppError(
          "PURCHASE_NOT_FOUND",
          `Cannot split an expense with no purchase attached (${expenseId}) — record its vendor first.`,
        );
      }
      const [charge] = await tx
        .select({
          sourceCurrency: purchase.sourceCurrency,
          hasPostedCharge: sql<boolean>`${hasPostedSettlementCharge(sql`${purchase.id}`)}`,
        })
        .from(purchase)
        .where(eq(purchase.id, chargeId))
        .limit(1);
      const splitSource = assertSplitSourceAmounts(
        input,
        original,
        charge?.sourceCurrency ?? null,
      );

      const [originalAttributions, sourceRefs] = await Promise.all([
        tx
          .select({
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
      const preparedParts = parts.map((part, index) => {
        const productId = partProductIds[index] ?? null;
        const projectId = projectIds[index];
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
          lineBasis: original.lineBasis,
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
      for (const {
        part,
        productId,
        projectId,
        lineKind,
        spendingCategoryId,
      } of preparedParts) {
        await validateExpenseInheritance(tx, {
          lineKind,
          projectId,
          productId,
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
            lineBasis: original.lineBasis,
            lineKind,
            costType: part.costType,
            trade: part.trade,
            url: original.url,
            notes: part.notes === undefined ? original.notes : part.notes,
            future: original.future,
            projectId,
            productId,
            productQuantity: part.productQuantity,
            purchaseId: chargeId,
            sourceCurrency: splitSource ? splitSource.currency : null,
            sourceCostMinor: splitSource
              ? (part.sourceCostMinor ?? null)
              : null,
          },
          actor,
          { basis: "decision" },
        );
        inserted.push(row.id);
      }
      // Itemizing a USD aggregate from a foreign invoice makes the Purchase
      // foreign: its source total is what the parts were stated in, and the
      // rate is the one the USD cost implies.
      if (splitSource && charge && charge.sourceCurrency === null) {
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

      // NO `notDeleted` guard here, deliberately. The `original` read above uses
      // one but takes no `FOR UPDATE`, so adding the predicate would turn a
      // stomping update into a silent 0-row no-op while the N part rows are
      // still inserted and a delete entry is still logged for a row this
      // transaction didn't delete. Leave it stomping.
      const removed = await tx
        .update(expense)
        .set({ deletedAt: new Date() })
        .where(eq(expense.id, expenseId))
        .returning();
      // The parts carry copies of the original's party shares; the original's
      // own shares and source references go with it.
      await removeExpenseChildren(tx, [expenseId]);

      const auditEntries: AuditEntryInput[] = inserted.map((id) => ({
        entityKind: "expense" as const,
        entityId: id,
        action: "create" as const,
      }));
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

      await logAuditEntries(tx, actor, auditEntries);

      const priceAffectedProductIds = await syncChangedEffectivePrices(
        tx,
        pricesBefore,
      );

      return { createdIds: inserted, priceAffectedProductIds };
    },
  );

  const created = await expenseScaffold.getByIds(db, createdIds);
  return {
    items: created.data.map((row) => rawExpenseOut.parse(row)),
    priceAffectedProductIds,
  };
};

/** Pre-check collisions because a failed unique statement poisons the transaction. */
export const renameChargeOrderId = async (
  tx: DrizzleTransaction,
  id: PurchaseId,
  orderId: string | null,
  actor: ActorContext,
): Promise<boolean> => {
  const [self] = await tx
    .select({ vendorId: purchase.vendorId, orderId: purchase.orderId })
    .from(purchase)
    .where(and(eq(purchase.id, id), notDeleted(purchase)))
    .limit(1);
  if (!self) return false;

  if (orderId !== null) {
    const clash = vendorOrderOwners(
      await findVendorOrderOwner(tx, { vendorId: self.vendorId, orderId }),
    ).some((row) => row.id !== id);
    if (clash) return false;
  }

  await updatePurchaseEventWhere(
    tx,
    "purchase",
    { orderId },
    eq(purchase.id, id),
    actor,
  );

  // Audited, because this is the COMMON path: the only shape both Order # inline
  // editors send is `{ orderId }`, which lands here and returns `undefined` to
  // `resolveCharge` — so `expenseCrud.update` sees no column change either and
  // emits nothing. Without this row, correcting an order id (the central
  // purchase-import reconciliation action) left no trace anywhere.
  if (self.orderId !== orderId) {
    await logAuditEntry(tx, actor, {
      entityKind: "purchase",
      entityId: id,
      action: "update",
      changes: { orderId: { from: self.orderId, to: orderId } },
    });
  }
  return true;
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
  for (const row of rows) await validateExpenseInheritance(tx, row);
};

/** Moving a purchase source must not silently reattribute principal items. */
const preservePurchaseItemAttribution = async (
  tx: DrizzleTransaction,
  from: PurchaseId[],
  to: PurchaseId,
) => {
  const rows = await tx
    .select({
      id: expense.id,
      shortcode: expense.shortcode,
      lineKind: expense.lineKind,
      productId: expense.productId,
      projectId: expense.projectId,
      trade: expense.trade,
      effectiveProjectId: effectiveExpenseProjectSql(),
      effectiveTrade: effectiveExpenseTradeSql(),
    })
    .from(expense)
    .where(and(inArray(expense.purchaseId, from), notDeleted(expense)));
  for (const row of rows) {
    if (row.lineKind === "unclassified") {
      await validateExpenseInheritance(tx, { ...row, purchaseId: to });
      continue;
    }
    if (row.lineKind !== "principal") {
      await validateExpenseInheritance(tx, { ...row, purchaseId: to });
      continue;
    }

    // A legacy principal recorded before trades were required has no trade
    // to preserve: it takes the destination's, and validation still refuses
    // a destination that supplies none. Its project is preserved as usual.
    const untraded = row.effectiveTrade === null;
    const projectProbe = await validateExpenseInheritance(tx, {
      ...row,
      purchaseId: to,
      trade: row.effectiveTrade ?? row.trade,
    });
    let projectId = row.projectId;
    if (projectProbe.effectiveProjectId !== row.effectiveProjectId) {
      if (row.effectiveProjectId === null) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `Cannot preserve the unassigned project of ${row.shortcode} under the destination purchase default.`,
        );
      }
      projectId = row.effectiveProjectId;
    }

    let trade = row.trade;
    if (!untraded)
      try {
        const tradeProbe = await validateExpenseInheritance(tx, {
          ...row,
          projectId,
          purchaseId: to,
        });
        if (tradeProbe.effectiveTrade !== row.effectiveTrade) {
          trade = row.effectiveTrade;
        }
      } catch {
        // SILENT: this probe is exploratory — it only decides whether to pin
        // `trade` explicit. The authoritative check runs right below on
        // whatever `trade` ends up being and throws CONSTRAINT_VIOLATION if
        // the final effective values still don't match the original, so a
        // probe failure can't let a real mismatch through silently.
        trade = row.effectiveTrade;
      }

    const next = await validateExpenseInheritance(tx, {
      ...row,
      projectId,
      purchaseId: to,
      trade,
    });
    if (next.effectiveProjectId !== row.effectiveProjectId) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Cannot preserve the unassigned project of ${row.shortcode} under the destination purchase default.`,
      );
    }
    if (!untraded && next.effectiveTrade !== row.effectiveTrade) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Cannot preserve the effective trade of ${row.shortcode} under the destination purchase defaults.`,
      );
    }
    if (projectId !== row.projectId || trade !== row.trade) {
      await updatePurchaseEventWhere(
        tx,
        "expense",
        { projectId, trade },
        eq(expense.id, row.id),
      );
    }
  }
};

const carryMissing = <T>(
  current: T | null | undefined,
  incoming: T | null | undefined,
) => (current == null && incoming != null ? incoming : undefined);

const discardedStatedTotalOf = (
  survivor: number | null | undefined,
  dead: number | null | undefined,
) => (survivor != null && dead != null && survivor !== dead ? dead : undefined);

type SourceCurrencyGroup = {
  sourceCurrency: string | null;
  sourceStatedTotalMinor: number | null;
  fxStatus: "estimated" | "settled" | "manual" | null;
  fxRate: number | null;
  fxRateDate: string | null;
};

/**
 * The foreign-currency fields move as one group so every Purchase CHECK that
 * ties them to `sourceCurrency` holds: a USD survivor takes the whole group
 * from a foreign loser; a survivor in the same currency fills only its gaps.
 */
const carrySourceCurrency = (
  survivor: SourceCurrencyGroup,
  dead: SourceCurrencyGroup,
): Partial<SourceCurrencyGroup> => {
  if (dead.sourceCurrency == null) return {};
  if (survivor.sourceCurrency == null)
    return {
      sourceCurrency: dead.sourceCurrency,
      sourceStatedTotalMinor: dead.sourceStatedTotalMinor ?? undefined,
      fxStatus: dead.fxStatus ?? undefined,
      fxRate: dead.fxRate ?? undefined,
      fxRateDate: dead.fxRateDate ?? undefined,
    };
  return {
    sourceStatedTotalMinor: carryMissing(
      survivor.sourceStatedTotalMinor,
      dead.sourceStatedTotalMinor,
    ),
    fxStatus: carryMissing(survivor.fxStatus, dead.fxStatus),
    fxRate: carryMissing(survivor.fxRate, dead.fxRate),
    fxRateDate: carryMissing(survivor.fxRateDate, dead.fxRateDate),
  };
};

const carryChargeMetadata = async (
  tx: DrizzleTransaction,
  deadId: PurchaseId,
  survivorId: PurchaseId,
  options: {
    notes?: string | null;
    carriedDefaults?: BookingFoldCarriedDefaults;
  },
) => {
  const selection = {
    purchaserOverrideId: purchase.purchaserOverrideId,
    defaultProjectId: purchase.defaultProjectId,
    defaultTrade: purchase.defaultTrade,
    spendingCategoryId: purchase.spendingCategoryId,
    spendingCategoryOrigin: purchase.spendingCategoryOrigin,
    itemizationExpectation: purchase.itemizationExpectation,
    shortcode: purchase.shortcode,
    statedTotal: sql<
      number | null
    >`${minorToDollarsSql(purchase.statedTotal, "numeric")}`.mapWith(Number),
    displayLabel: purchase.displayLabel,
    notes: purchase.notes,
    date: purchase.date,
    sourceCurrency: purchase.sourceCurrency,
    sourceStatedTotalMinor: purchase.sourceStatedTotalMinor,
    fxStatus: purchase.fxStatus,
    fxRate: purchase.fxRate,
    fxRateDate: purchase.fxRateDate,
  };
  const [dead] = await tx
    .select(selection)
    .from(purchase)
    .where(eq(purchase.id, deadId))
    .limit(1);
  const [survivor] = await tx
    .select(selection)
    .from(purchase)
    .where(eq(purchase.id, survivorId))
    .limit(1);
  if (!dead || !survivor)
    throw new Error("Both Purchases must exist before merging their metadata.");
  if (
    survivor.itemizationExpectation != null &&
    dead.itemizationExpectation != null &&
    survivor.itemizationExpectation !== dead.itemizationExpectation
  )
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "These Purchases have conflicting itemization expectations. Review their expectations before merging.",
    );
  if (
    survivor.spendingCategoryId != null &&
    dead.spendingCategoryId != null &&
    survivor.spendingCategoryId !== dead.spendingCategoryId
  )
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "These Purchases have conflicting spending categories. Preserve item overrides and review their defaults before merging.",
    );
  if (
    survivor.purchaserOverrideId !== null &&
    dead.purchaserOverrideId !== null &&
    survivor.purchaserOverrideId !== dead.purchaserOverrideId
  )
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "These Purchases have conflicting purchaser overrides. Reconcile them before merging.",
    );
  if (
    survivor.sourceCurrency != null &&
    dead.sourceCurrency != null &&
    survivor.sourceCurrency !== dead.sourceCurrency
  )
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `These Purchases were stated in different currencies (${survivor.sourceCurrency} and ${dead.sourceCurrency}). Reconcile them before merging.`,
    );
  const notes =
    options.notes === undefined
      ? mergeNotes(survivor.notes, dead.notes)
      : options.notes;
  // An FX fold keeps the settled charge's USD total over a foreign estimate.
  const fxHeader = (row: typeof survivor) => ({
    ...row,
    statedTotal: row.statedTotal == null ? null : moneyToMinor(row.statedTotal),
  });
  const settledFromDead =
    fxFoldSettledSide(fxHeader(survivor), fxHeader(dead))?.shortcode ===
      dead.shortcode &&
    dead.statedTotal != null &&
    dead.statedTotal !== survivor.statedTotal;
  const carried = buildPartialUpdateValues({
    ...carrySourceCurrency(survivor, dead),
    purchaserOverrideId: carryMissing(
      survivor.purchaserOverrideId,
      dead.purchaserOverrideId,
    ),
    defaultProjectId: carryMissing(
      survivor.defaultProjectId,
      options.carriedDefaults?.defaultProjectId ?? null,
    ),
    defaultTrade: carryMissing(
      survivor.defaultTrade,
      options.carriedDefaults?.defaultTrade ?? null,
    ),
    spendingCategoryId: carryMissing(
      survivor.spendingCategoryId,
      dead.spendingCategoryId,
    ),
    spendingCategoryOrigin:
      survivor.spendingCategoryId == null && dead.spendingCategoryId != null
        ? dead.spendingCategoryOrigin
        : undefined,
    itemizationExpectation: carryMissing(
      survivor.itemizationExpectation,
      dead.itemizationExpectation,
    ),

    statedTotal: settledFromDead
      ? dead.statedTotal
      : carryMissing(survivor.statedTotal, dead.statedTotal),
    displayLabel: carryMissing(survivor.displayLabel, dead.displayLabel),
    notes: notes !== survivor.notes ? notes : undefined,
    date: carryMissing(survivor.date, dead.date),
  });
  if (Object.keys(carried).length > 0) {
    await updatePurchaseEventWhere(
      tx,
      "purchase",
      {
        ...carried,
        statedTotal:
          carried.statedTotal == null
            ? carried.statedTotal
            : moneyToMinor(carried.statedTotal),
      },
      eq(purchase.id, survivorId),
    );
  }
  return {
    carried,
    discardedStatedTotal: settledFromDead
      ? discardedStatedTotalOf(dead.statedTotal, survivor.statedTotal)
      : discardedStatedTotalOf(survivor.statedTotal, dead.statedTotal),
    survivorStatedTotal: settledFromDead
      ? dead.statedTotal
      : survivor.statedTotal,
  };
};

const moveChargeAllocations = async (
  tx: DrizzleTransaction,
  deadId: PurchaseId,
  survivorId: PurchaseId,
  actor: ActorContext,
) => {
  const movingAllocations = await tx
    .select({
      id: financialTransactionAllocation.id,
      transactionId: financialTransactionAllocation.transactionId,
      amountMinor: financialTransactionAllocation.amountMinor,
      confirmsMerchant: financialTransactionAllocation.confirmsMerchant,
    })
    .from(financialTransactionAllocation)
    .where(
      and(
        eq(financialTransactionAllocation.purchaseId, deadId),
        notDeleted(financialTransactionAllocation),
      ),
    );
  const survivorAllocations = await tx
    .select({
      id: financialTransactionAllocation.id,
      transactionId: financialTransactionAllocation.transactionId,
      amountMinor: financialTransactionAllocation.amountMinor,
      confirmsMerchant: financialTransactionAllocation.confirmsMerchant,
    })
    .from(financialTransactionAllocation)
    .where(
      and(
        eq(financialTransactionAllocation.purchaseId, survivorId),
        notDeleted(financialTransactionAllocation),
      ),
    );
  const survivorByTransaction = new Map(
    survivorAllocations.map((row) => [row.transactionId, row]),
  );
  const transactionIds = uniq(
    movingAllocations.map((row) => row.transactionId),
  );
  const before = await readAllocations(tx, transactionIds);
  for (const moving of movingAllocations) {
    const collision = survivorByTransaction.get(moving.transactionId);
    if (collision) {
      const amountMinor = collision.amountMinor + moving.amountMinor;
      // A net income payout can have two slices that cancel when folded.
      await rejectPurchaseEventWhere(
        tx,
        "FinancialTransactionAllocation",
        inArray(
          financialTransactionAllocation.id,
          amountMinor === 0n ? [moving.id, collision.id] : [moving.id],
        ),
        actor,
      );
      if (amountMinor !== 0n)
        await updatePurchaseEventWhere(
          tx,
          "FinancialTransactionAllocation",
          {
            amountMinor,
            confirmsMerchant:
              collision.confirmsMerchant || moving.confirmsMerchant,
            updatedAt: new Date(),
          },
          eq(financialTransactionAllocation.id, collision.id),
          actor,
        );
    } else {
      await updatePurchaseEventWhere(
        tx,
        "FinancialTransactionAllocation",
        { purchaseId: survivorId, updatedAt: new Date() },
        eq(financialTransactionAllocation.id, moving.id),
        actor,
      );
    }
  }
  await applyAllocationChanges(tx, { transactionIds, before, actor });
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
    .onConflictDoNothing();
  await tx
    .update(entityAttachment)
    .set({ deletedAt: new Date() })
    .where(
      and(eq(entityAttachment.entityId, deadId), notDeleted(entityAttachment)),
    );
};

type PurchaseFoldOptions = {
  notes?: string | null;
  lineCarries?: BookingLineCarry[];
  carriedDefaults?: BookingFoldCarriedDefaults;
};

/**
 * Fold charge contents with audited expense re-pointing; callers own index
 * ordering and validate the Product policy once the whole write lands (a
 * Vendor merge folds before repointing to the keeper, whose context decides).
 */
export const foldChargeInto = async (
  tx: DrizzleTransaction,
  deadId: PurchaseId,
  survivorId: PurchaseId,
  actor: ActorContext,
  options: PurchaseFoldOptions = {},
): Promise<void> => {
  const live = await tx
    .select({ id: purchase.id })
    .from(purchase)
    .where(
      and(inArray(purchase.id, [deadId, survivorId]), notDeleted(purchase)),
    );
  if (live.length !== 2)
    throw new Error("Purchase fold requires two live records");
  await foldChargeContents(tx, deadId, survivorId, actor, options);
};

const foldChargeContents = async (
  tx: DrizzleTransaction,
  deadId: PurchaseId,
  survivorId: PurchaseId,
  actor: ActorContext,
  options: PurchaseFoldOptions = {},
): Promise<void> => {
  await acquireMoneyLock(tx);
  // Implicit folds from Expense corrections must read notes after concurrent edits commit.
  await lockAndValidateForDelete(
    tx,
    purchase,
    [deadId, survivorId],
    "Purchase",
  );
  // Purchase-level vendor truth has to come along, not just the lines and documents.
  // `statedTotal` especially: it is the reconciliation cue the whole `Purchase`
  // table exists to hold, and dropping it here meant a vendor typo-fix on a
  // single-line charge silently destroyed it (the fold is reached from
  // `resolveCharge`, not only from an explicit merge).
  //
  // Notes preserve both original texts; other metadata fills gaps. When both
  // carry a `statedTotal` and they disagree, the survivor's stands and the
  // discarded one is named in the audit row rather than vanishing: two different
  // stated totals is a real conflict and picking silently would be the worse
  // failure.
  if (options.lineCarries?.length) {
    const database = databaseForTransaction(tx);
    await updatePurchaseEventRecords(
      database,
      "expense",
      options.lineCarries
        .filter(({ values }) => Object.keys(values).length > 0)
        .map(({ to, values }) => ({ id: to.id, values })),
      actor,
    );
    const vetoRows = await Promise.all(
      options.lineCarries.flatMap(({ to, vetoes }) =>
        vetoes.map(async ({ field, value }) => ({
          channel: "veto" as const,
          kind: "veto" as const,
          subject: `expense:${to.id}`,
          slot: `${field}\u001f${await sha256CanonicalJson(value ?? null)}`,
          field,
          value: value ?? null,
          other: null,
          actorKind:
            actor.channel === "system"
              ? ("system" as const)
              : actor.agentId
                ? ("agent" as const)
                : ("member" as const),
          actorId: actor.agentId ?? actor.userId,
        })),
      ),
    );
    if (vetoRows.length) {
      await repositoryQueries(database).insert(decision).values(vetoRows);
    }
    await createPurchaseEventRecords(
      tx,
      "ExpenseAttribution",
      options.lineCarries.flatMap(({ to, shares }) =>
        shares.map((share) => ({ ...share, expenseId: to.id })),
      ),
      actor,
    );
    await rejectPurchaseEventWhere(
      tx,
      "expense",
      inArray(expense.id, uniq(options.lineCarries.map(({ from }) => from.id))),
      actor,
    );
  }
  const { carried, discardedStatedTotal, survivorStatedTotal } =
    await carryChargeMetadata(tx, deadId, survivorId, options);

  await preservePurchaseItemAttribution(tx, [deadId], survivorId);

  // Settlement allocations move onto the survivor, and where BOTH purchases held
  // a slice of the SAME transaction the two slices are SUMMED into one row.
  //
  // ⚠️ `onConflictDoNothing` — what the images below correctly use — is exactly
  // wrong for allocations and must never be copied onto that edge. An
  // allocation carries an amount, so skipping the duplicate would destroy that
  // money-shaped evidence and leave the transaction's allocations no longer
  // summing to its amount. The mirror column is re-derived from the surviving
  // allocations rather than repointed: a transaction holding a slice of both
  // purchases collapses to a single slice and becomes singly linked again.
  //
  // Everything else follows the declared `DECLARED_EDGE_MERGE_POLICIES.purchase`; these
  // overrides are the edges whose move is not a plain column write.
  let moved: string[] = [];
  await applyMergePolicy(tx, {
    entity: "purchase",
    keepId: survivorId,
    loserIds: [deadId],
    liveOnly: true,
    overrides: (
      await DECLARED_EDGE_MERGE_HOOKS.purchase({
        tx,
        deadId,
        survivorId,
        actor,
        onMoved: (values) => {
          moved = values;
        },
      })
    ).overrides,
  });

  // Moved Expenses and documents change current quality inputs. The source
  // registration below enrolls the broad family; retained waivers stay durable.
  // Touch affected records for cache freshness, not quality invalidation.
  const movedExpenseProducts =
    moved.length > 0
      ? await tx
          .select({ productId: expense.productId })
          .from(expense)
          .where(
            inArray(
              expense.id,
              moved.map((id) => parseEntityId("expense", id)),
            ),
          )
      : [];
  await touchUpdatedAt(tx, purchase, [survivorId]);
  await touchUpdatedAt(
    tx,
    product,
    movedExpenseProducts.flatMap((row) =>
      row.productId ? [row.productId] : [],
    ),
  );

  type PurchaseMergeSurvivorChanges = {
    foldedIn: { from: null; to: PurchaseId };
    carriedOver?: { from: null; to: typeof carried };
    discardedStatedTotal?: {
      from: number;
      to: number | null;
    };
  };
  const survivorChanges: PurchaseMergeSurvivorChanges = {
    foldedIn: { from: null, to: deadId },
  };
  if (Object.keys(carried).length > 0) {
    survivorChanges.carriedOver = { from: null, to: carried };
  }
  if (discardedStatedTotal !== undefined) {
    survivorChanges.discardedStatedTotal = {
      from: discardedStatedTotal,
      to: survivorStatedTotal ?? null,
    };
  }

  await tx
    .update(emailPurchaseLink)
    .set({ purchaseId: survivorId, updatedAt: new Date() })
    .where(eq(emailPurchaseLink.purchaseId, deadId));

  await finalizeMerge(tx, {
    entity: "purchase",
    table: purchase,
    keepId: survivorId,
    loserIds: [deadId],
    removal: "soft",
    actor,
    survivorChanges,
  });
};

/**
 * Refuses cross-vendor merges and sets carrying more than one order identity.
 * Order ids compare normalized, so `Trip ID: X` and `x` are one identity.
 */
export const mergePurchases = async (
  db: Database,
  input: MergePurchasesInput,
  actor: ActorContext,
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
  let mergedCount = 0;
  await withTransaction(db, async (tx) => {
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
    mergedCount = losers.length;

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
      })
      .from(purchase)
      .where(eq(purchase.id, keepId));
    if (survivor && followsFx(survivor))
      await snapForeignPurchasesFxAfterCommit(tx, [keepId]);
    await refreshPurchaseReadSnapshots(tx, [keepId, ...losers]);
  });

  return {
    purchase: await readPurchaseById(db, keepId),
    mergeSummary: {
      keepId: input.keepId,
      deletedIds: input.mergeIds.filter((code) => code !== input.keepId),
      merged: mergedCount,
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
      if (affectedTransactionIds.length === 0) return;
      const allocationsBefore = await readAllocations(
        inner,
        affectedTransactionIds,
      );
      await inner
        .update(financialTransactionAllocation)
        .set({ deletedAt: new Date() })
        .where(
          and(
            inArray(
              financialTransactionAllocation.transactionId,
              affectedTransactionIds,
            ),
            notDeleted(financialTransactionAllocation),
          ),
        );
      await applyAllocationChanges(inner, {
        transactionIds: affectedTransactionIds,
        before: allocationsBefore,
        actor,
      });
    },
  };
};
