import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import {
  expenseLineBasisSchema,
  expenseLineKindSchema,
} from "@cubby/schemas/expense-line-kind";
import {
  financialTransactionKind,
  financialTransactionStatus,
} from "@cubby/schemas/financial-transaction";
import {
  parseShortcodeFor,
  type LedgerPartyId,
  type PurchaseId,
  type RunId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { purchaseLifecycleDisposition } from "@cubby/schemas/purchase-fields";
import type {
  CaptureConvergenceInput,
  CaptureConvergenceItemOut,
  CaptureConvergenceOut,
} from "@cubby/schemas/retailer-capture";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { uniq } from "es-toolkit";

import {
  bookedLinesByObservation,
  hasRequiredItemBindings,
} from "~/domains/purchase-money/server/repo/booked-lines";
import type { Database } from "~/server/db";
import { actualExpenseSql, notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
  product,
  qualitySnapshot,
  sourceOrderObservation,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

const minorToDollars = (minor: bigint | number): number =>
  Math.round(Number(minor)) / 100;

type ObservationSummaryRow = {
  id: string;
  orderKey: string;
  orderScopeKey: string | null;
  vendorId: VendorId;
  ledgerPartyId: LedgerPartyId | null;
  sourceKind: typeof sourceOrderObservation.$inferSelect.sourceKind;
  sourceClaimId: string | null;
  sourceExternalKey: string;
  checksum: string;
  purchaseId: PurchaseId | null;
  extraction: {
    status: string;
    reason?: string;
    candidate?: {
      orderId?: string | null;
      sourceEvent?: string | null | undefined;
      lines?: readonly { lineKind: string }[];
    };
  };
  createdAt: Date;
};

function classifyConvergenceRow(
  row: ObservationSummaryRow,
  lookup: {
    bookings: Awaited<ReturnType<typeof bookedLinesByObservation>>;
    purchaseById: ReadonlyMap<
      string,
      { id: PurchaseId; shortcode: string; lifecycleDisposition: string | null }
    >;
    expensesByPurchase: ReadonlyMap<
      PurchaseId,
      {
        expenseCount: number;
        itemized: boolean;
        itemLines: number;
        linkedProductLines: number;
        identifiedLines: number;
        netSpendMinor: string;
      }
    >;
    settledByPurchase: ReadonlyMap<PurchaseId, bigint>;
    fullyRefunded: ReadonlySet<PurchaseId>;
  },
) {
  const key = row.sourceExternalKey || row.orderKey;
  const resolvedPurchaseId = row.purchaseId;
  const purchaseRow = resolvedPurchaseId
    ? lookup.purchaseById.get(resolvedPurchaseId)
    : undefined;
  const exp = resolvedPurchaseId
    ? lookup.expensesByPurchase.get(resolvedPurchaseId)
    : undefined;
  const settledMinor = resolvedPurchaseId
    ? (lookup.settledByPurchase.get(resolvedPurchaseId) ?? 0n)
    : 0n;
  const netSpendMinor = exp ? BigInt(exp.netSpendMinor) : 0n;
  const itemized = Boolean(
    exp?.itemized &&
    hasRequiredItemBindings(
      row.extraction.candidate,
      lookup.bookings.get(row.id),
    ),
  );
  const expenseCount = exp?.expenseCount ?? 0;
  const lifecycleDisposition = purchaseRow?.lifecycleDisposition ?? null;

  const reasons = uniq([
    ...(row.extraction.status === "needs_review" && row.extraction.reason
      ? [`extraction:${row.extraction.reason}`]
      : []),
    ...(!purchaseRow ? ["reconciliation_pending"] : []),
    ...(purchaseRow && !itemized && lifecycleDisposition !== "cancelled"
      ? ["itemization_missing"]
      : []),
    ...(exp && exp.itemLines > exp.linkedProductLines
      ? ["product_link_missing"]
      : []),
    ...(exp && exp.linkedProductLines > exp.identifiedLines
      ? ["product_identity_unverified"]
      : []),
  ]);

  const isCancelledZeroNet =
    purchaseRow !== undefined &&
    lifecycleDisposition === purchaseLifecycleDisposition.enum.cancelled &&
    netSpendMinor === 0n;
  const isSettled =
    purchaseRow !== undefined &&
    (netSpendMinor !== 0n ||
      (!!resolvedPurchaseId &&
        !isCancelledZeroNet &&
        itemized &&
        lookup.fullyRefunded.has(resolvedPurchaseId))) &&
    settledMinor === netSpendMinor;

  let status: CaptureConvergenceItemOut["status"];
  if (
    row.extraction.status === "needs_review" ||
    row.extraction.status === "unreadable"
  ) {
    status = "needs_review";
  } else if (!purchaseRow) {
    status = "pending_reconcile";
  } else if (isCancelledZeroNet) {
    status = "cancelled_zero_net";
  } else if (itemized && isSettled) {
    status = "converged_settled";
  } else {
    status = "materialized_unsettled";
  }

  const item: CaptureConvergenceItemOut = {
    externalKey: key,
    orderId: row.extraction.candidate?.orderId ?? null,
    checksum: row.checksum,
    status,
    purchaseId: purchaseRow
      ? parseShortcodeFor("purchase", purchaseRow.shortcode)
      : null,
    lifecycleDisposition,
    itemized,
    paymentSettled: isSettled,
    itemLines: exp?.itemLines ?? 0,
    linkedProductLines: exp?.linkedProductLines ?? 0,
    identifiedLines: exp?.identifiedLines ?? 0,
    expenseCount,
    netSpend: minorToDollars(netSpendMinor),
    settledAmount: minorToDollars(settledMinor),
    openGapCount: reasons.filter(
      (reason) => reason !== "reconciliation_pending",
    ).length,
    reasons,
  };

  return {
    key,
    status,
    materialized: purchaseRow !== undefined,
    itemized,
    item,
  };
}

/**
 * Compact capture-to-settlement convergence receipt keyed by Run or capture
 * `externalKeys`. Answers captured, materialized, itemized, settled,
 * cancelled-zero-net, and unresolved totals in O(1) SQL queries so an agent
 * can verify a 50-order batch in one readback.
 */
export async function readCaptureConvergenceReceipt(
  db: Database,
  input: CaptureConvergenceInput,
  partyId?: LedgerPartyId,
): Promise<CaptureConvergenceOut> {
  const [runId, vendorId] = await Promise.all([
    input.runId
      ? resolveOrThrow(db, "run", input.runId)
      : Promise.resolve<RunId | null>(null),
    input.vendorId
      ? resolveOrThrow(db, "vendor", input.vendorId)
      : Promise.resolve<VendorId | null>(null),
  ]);

  const q = repositoryQueries(db);
  const filters = [
    ...(partyId ? [eq(sourceOrderObservation.ledgerPartyId, partyId)] : []),
    ...(runId ? [eq(sourceOrderObservation.runId, runId)] : []),
    ...(input.externalKeys?.length
      ? [inArray(sourceOrderObservation.sourceExternalKey, input.externalKeys)]
      : []),
    ...(vendorId ? [eq(sourceOrderObservation.vendorId, vendorId)] : []),
  ];

  const observations = await q
    .select({
      id: sourceOrderObservation.id,
      orderKey: sourceOrderObservation.orderKey,
      orderScopeKey: sourceOrderObservation.orderScopeKey,
      vendorId: sourceOrderObservation.vendorId,
      ledgerPartyId: sourceOrderObservation.ledgerPartyId,
      sourceKind: sourceOrderObservation.sourceKind,
      sourceClaimId: sourceOrderObservation.sourceClaimId,
      sourceExternalKey: sourceOrderObservation.sourceExternalKey,
      checksum: sourceOrderObservation.checksum,
      purchaseId: sourceOrderObservation.purchaseId,
      extraction: sourceOrderObservation.extraction,
      createdAt: sourceOrderObservation.createdAt,
    })
    .from(sourceOrderObservation)
    .where(and(...filters))
    .orderBy(
      desc(sourceOrderObservation.createdAt),
      desc(sourceOrderObservation.id),
    );

  // A repeated external key in another account must never hide its order.
  const observedKeys = new Set<string>();
  const latestByKey = new Map<string, (typeof observations)[number]>();
  for (const row of observations) {
    const key = row.sourceExternalKey || row.orderKey;
    observedKeys.add(key);
    const scope = JSON.stringify([
      row.vendorId,
      row.ledgerPartyId,
      row.orderScopeKey ?? row.orderKey,
      key,
    ]);
    if (!latestByKey.has(scope)) latestByKey.set(scope, row);
  }
  const latest = [...latestByKey.values()];

  const requested = uniq(input.externalKeys ?? []);
  const missing = requested.filter((key) => !observedKeys.has(key));
  if (latest.length === 0) {
    return {
      runId: input.runId ?? null,
      totals: {
        captured: 0,
        pendingReconcile: 0,
        materialized: 0,
        itemized: 0,
        settled: 0,
        cancelledZeroNet: 0,
        unresolved: missing.length,
      },
      converged: false,
      unresolvedExternalKeys: missing,
      ...(input.includeItems ? { items: [] } : {}),
    };
  }

  const vendorRole = sqlEnumConstant(
    expenseEconomicRoleSchema,
    expenseEconomicRoleSchema.enum.vendor,
  );
  const itemLineBasis = sqlEnumConstant(
    expenseLineBasisSchema,
    expenseLineBasisSchema.enum.item_line,
  );

  // A refund adjustment changes net spend without adding another product.
  const productLine = sql`${expense.lineBasis} = ${itemLineBasis} AND ${expense.lineKind} IN (${sqlEnumConstant(expenseLineKindSchema, expenseLineKindSchema.enum.principal)},${sqlEnumConstant(expenseLineKindSchema, expenseLineKindSchema.enum.unclassified)})`;

  const materializedPurchaseIds = uniq(
    latest.flatMap((row) => (row.purchaseId ? [row.purchaseId] : [])),
  );

  const [purchaseRows, expenseRows, allocationRows] =
    materializedPurchaseIds.length > 0
      ? await Promise.all([
          q
            .select({
              id: purchase.id,
              shortcode: purchase.shortcode,
              lifecycleDisposition: purchase.lifecycleDisposition,
            })
            .from(purchase)
            .where(
              and(
                inArray(purchase.id, materializedPurchaseIds),
                notDeleted(purchase),
              ),
            ),
          q
            .select({
              purchaseId: expense.purchaseId,
              itemLines: sql<number>`count(*) filter (where ${productLine})::int`,
              linkedProductLines: sql<number>`count(${product.id}) filter (where ${productLine})::int`,
              identifiedLines: sql<number>`count(*) filter (where ${productLine} and ${qualitySnapshot.checks}->>'product_external_id' = ${sqlEnumConstant(entityQualityCheckState, entityQualityCheckState.enum.pass)})::int`,
              expenseCount: sql<number>`count(*)::int`,
              itemized: sql<boolean>`bool_or(${expense.lineBasis} = ${itemLineBasis}) AND NOT bool_or(${expense.lineBasis} = ${sqlEnumConstant(expenseLineBasisSchema, expenseLineBasisSchema.enum.allocation)})`,
              netSpendMinor: sql<string>`coalesce(sum(${expense.cost}), 0)::text`,
            })
            .from(expense)
            .leftJoin(
              product,
              and(eq(product.id, expense.productId), notDeleted(product)),
            )
            .leftJoin(
              qualitySnapshot,
              and(
                eq(qualitySnapshot.entityId, product.id),
                eq(qualitySnapshot.kind, "product"),
                eq(
                  qualitySnapshot.rulesVersion,
                  storedEntryFor("product").rulesVersion,
                ),
              ),
            )
            .where(
              and(
                inArray(expense.purchaseId, materializedPurchaseIds),
                notDeleted(expense),
                sql.raw(actualExpenseSql('"Expense"')),
                sql`${expense.economicRole} = ${vendorRole}`,
              ),
            )
            .groupBy(expense.purchaseId),
          q
            .select({
              purchaseId: financialTransactionAllocation.purchaseId,
              refunded: sql<boolean>`bool_or(${financialTransactionAllocation.amountMinor} > 0) AND bool_or(${financialTransactionAllocation.amountMinor} < 0 AND ${financialTransaction.kind} = ${financialTransactionKind.enum.refund})`,
              settledMinor: sql<string>`coalesce(sum(${financialTransactionAllocation.amountMinor}), 0)::text`,
            })
            .from(financialTransactionAllocation)
            .innerJoin(
              financialTransaction,
              and(
                eq(
                  financialTransaction.id,
                  financialTransactionAllocation.transactionId,
                ),
                eq(
                  financialTransaction.status,
                  financialTransactionStatus.enum.posted,
                ),
                notDeleted(financialTransaction),
              ),
            )
            .where(
              and(
                inArray(
                  financialTransactionAllocation.purchaseId,
                  materializedPurchaseIds,
                ),
                notDeleted(financialTransactionAllocation),
              ),
            )
            .groupBy(financialTransactionAllocation.purchaseId),
        ])
      : [[], [], []];

  const purchaseById = new Map(purchaseRows.map((row) => [row.id, row]));
  const expensesByPurchase = new Map(
    expenseRows
      .filter((row): row is typeof row & { purchaseId: PurchaseId } =>
        Boolean(row.purchaseId),
      )
      .map((row) => [row.purchaseId, row]),
  );
  const settledByPurchase = new Map(
    allocationRows.map((row) => [row.purchaseId, BigInt(row.settledMinor)]),
  );

  let pendingReconcile = 0;
  let materialized = 0;
  let itemizedCount = 0;
  let settledCount = 0;
  let cancelledZeroNetCount = 0;
  const unresolvedExternalKeySet = new Set(missing);
  const items: CaptureConvergenceItemOut[] = [];
  const lookup = {
    bookings: await bookedLinesByObservation(
      db,
      latest.filter((row) => row.purchaseId).map((row) => row.id),
    ),
    purchaseById,
    expensesByPurchase,
    settledByPurchase,
    fullyRefunded: new Set(
      allocationRows
        .filter((r) => r.refunded && BigInt(r.settledMinor) === 0n)
        .map((r) => r.purchaseId),
    ),
  };

  for (const row of latest) {
    const classified = classifyConvergenceRow(row, lookup);
    if (classified.materialized) materialized++;
    if (classified.itemized) itemizedCount++;
    if (classified.status === "pending_reconcile") {
      pendingReconcile++;
      unresolvedExternalKeySet.add(classified.key);
    } else if (
      classified.status === "needs_review" ||
      classified.status === "materialized_unsettled"
    ) {
      unresolvedExternalKeySet.add(classified.key);
    } else if (classified.status === "cancelled_zero_net") {
      cancelledZeroNetCount++;
    } else {
      settledCount++;
      if (classified.item.openGapCount > 0)
        unresolvedExternalKeySet.add(classified.key);
    }
    if (input.includeItems) items.push(classified.item);
  }
  const unresolvedExternalKeys = [...unresolvedExternalKeySet];

  return {
    runId: input.runId ?? null,
    totals: {
      captured: latest.length,
      pendingReconcile,
      materialized,
      itemized: itemizedCount,
      settled: settledCount,
      cancelledZeroNet: cancelledZeroNetCount,
      unresolved: unresolvedExternalKeys.length,
    },
    converged: unresolvedExternalKeys.length === 0,
    unresolvedExternalKeys,
    ...(input.includeItems ? { items } : {}),
  };
}
