import { entitySchema } from "@cubby/schemas/entity";
import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import { expenseLineBasisSchema } from "@cubby/schemas/expense-line-kind";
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
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { uniq } from "es-toolkit";

import type { Database } from "~/server/db";
import { actualExpenseSql, notDeleted } from "~/server/db/helpers/predicates";
import { recordKey, scopeDirty, workItem } from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  financialTransactionAllocation,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { orderEventKey } from "~/server/domains/purchase-import/repo/order-evidence";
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
    candidate?: { orderId?: string | null };
  };
  createdAt: Date;
};

function classifyConvergenceRow(
  row: ObservationSummaryRow,
  lookup: {
    dirtyScopeSet: ReadonlySet<string>;
    purchaseIdByScope: ReadonlyMap<string, PurchaseId>;
    purchaseById: ReadonlyMap<
      string,
      { id: PurchaseId; shortcode: string; lifecycleDisposition: string | null }
    >;
    expensesByPurchase: ReadonlyMap<
      PurchaseId,
      { expenseCount: number; itemized: boolean; netSpendMinor: string }
    >;
    settledByPurchase: ReadonlyMap<PurchaseId, bigint>;
    gapsByScope: ReadonlyMap<string, string[]>;
    gapsByPurchase: ReadonlyMap<string, string[]>;
  },
) {
  const key = row.sourceExternalKey || row.orderKey;
  const event = orderEventKey(row);
  const isDirty = lookup.dirtyScopeSet.has(event);
  const resolvedPurchaseId =
    lookup.purchaseIdByScope.get(event) ?? row.purchaseId;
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
  const itemized = Boolean(exp?.itemized);
  const expenseCount = exp?.expenseCount ?? 0;
  const lifecycleDisposition = purchaseRow?.lifecycleDisposition ?? null;

  const reasons = uniq([
    ...(row.extraction.status === "needs_review" && row.extraction.reason
      ? [`extraction:${row.extraction.reason}`]
      : []),
    ...(isDirty ? ["reconciliation_pending"] : []),
    ...(lookup.gapsByScope.get(event) ?? []),
    ...(resolvedPurchaseId
      ? (lookup.gapsByPurchase.get(resolvedPurchaseId) ?? [])
      : []),
  ]);

  const isCancelledZeroNet =
    purchaseRow !== undefined &&
    lifecycleDisposition === purchaseLifecycleDisposition.enum.cancelled &&
    netSpendMinor === 0n;
  const isSettled =
    purchaseRow !== undefined &&
    netSpendMinor !== 0n &&
    settledMinor === netSpendMinor;

  let status: CaptureConvergenceItemOut["status"];
  if (row.extraction.status === "needs_review") {
    status = "needs_review";
  } else if (isDirty || !purchaseRow) {
    status = "pending_reconcile";
  } else if (isCancelledZeroNet) {
    status = "cancelled_zero_net";
  } else if (isSettled) {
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

  // Deduplicate to the latest observation per sourceExternalKey (preserving order).
  const latestByKey = new Map<string, (typeof observations)[number]>();
  for (const row of observations) {
    const key = row.sourceExternalKey || row.orderKey;
    if (!latestByKey.has(key)) latestByKey.set(key, row);
  }
  const latest = [...latestByKey.values()];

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
        unresolved: 0,
      },
      converged: true,
      unresolvedExternalKeys: [],
      ...(input.includeItems ? { items: [] } : {}),
    };
  }

  const eventKeys = uniq(latest.map((row) => orderEventKey(row)));
  const purchaseEntity = sqlEnumConstant(
    entitySchema,
    entitySchema.enum.purchase,
  );
  const vendorRole = sqlEnumConstant(
    expenseEconomicRoleSchema,
    expenseEconomicRoleSchema.enum.vendor,
  );
  const itemLineBasis = sqlEnumConstant(
    expenseLineBasisSchema,
    expenseLineBasisSchema.enum.item_line,
  );

  const [ownerKeys, dirtyScopes, scopeGaps] = await Promise.all([
    q
      .select({
        scopeKey: recordKey.scopeKey,
        entityId: recordKey.entityId,
      })
      .from(recordKey)
      .where(
        and(
          eq(recordKey.scopeKind, "purchaseEvent"),
          eq(recordKey.entity, "purchase"),
          inArray(recordKey.scopeKey, eventKeys),
          isNull(recordKey.rejectedAt),
          isNull(recordKey.mergedAt),
        ),
      ),
    q
      .select({ scopeKey: scopeDirty.scopeKey })
      .from(scopeDirty)
      .where(
        and(
          eq(scopeDirty.scopeKind, "purchaseEvent"),
          inArray(scopeDirty.scopeKey, eventKeys),
        ),
      ),
    q
      .select({
        scopeKey: workItem.scopeKey,
        gapKind: workItem.gapKind,
      })
      .from(workItem)
      .where(
        and(
          eq(workItem.scopeKind, "purchaseEvent"),
          inArray(workItem.scopeKey, eventKeys),
        ),
      ),
  ]);

  const purchaseIdByScope = new Map<string, PurchaseId>();
  for (const row of ownerKeys) {
    if (!purchaseIdByScope.has(row.scopeKey)) {
      // SAFETY: filtered by `entity = 'purchase'`.
      purchaseIdByScope.set(row.scopeKey, row.entityId as PurchaseId);
    }
  }
  const dirtyScopeSet = new Set(dirtyScopes.map((row) => row.scopeKey));
  const gapsByScope = new Map<string, string[]>();
  for (const row of scopeGaps) {
    const list = gapsByScope.get(row.scopeKey) ?? [];
    list.push(row.gapKind);
    gapsByScope.set(row.scopeKey, list);
  }

  const materializedPurchaseIds = uniq(
    latest.flatMap((row) => {
      const resolved =
        purchaseIdByScope.get(orderEventKey(row)) ?? row.purchaseId;
      return resolved ? [resolved] : [];
    }),
  );

  const [purchaseRows, expenseRows, allocationRows, purchaseGaps] =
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
              expenseCount: sql<number>`count(*)::int`,
              itemized: sql<boolean>`bool_or(${expense.lineBasis} = ${itemLineBasis})`,
              netSpendMinor: sql<string>`coalesce(sum(${expense.cost}), 0)::text`,
            })
            .from(expense)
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
              settledMinor: sql<string>`coalesce(sum(${financialTransactionAllocation.amountMinor}), 0)::text`,
            })
            .from(financialTransactionAllocation)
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
          q
            .select({
              entityId: workItem.entityId,
              gapKind: workItem.gapKind,
            })
            .from(workItem)
            .where(
              and(
                eq(workItem.scopeKind, "purchaseEvent"),
                sql`${workItem.entity} = ${purchaseEntity}`,
                inArray(workItem.entityId, materializedPurchaseIds),
              ),
            ),
        ])
      : [[], [], [], []];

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
  const gapsByPurchase = new Map<string, string[]>();
  for (const row of purchaseGaps) {
    const list = gapsByPurchase.get(row.entityId) ?? [];
    list.push(row.gapKind);
    gapsByPurchase.set(row.entityId, list);
  }

  let pendingReconcile = 0;
  let materialized = 0;
  let itemizedCount = 0;
  let settledCount = 0;
  let cancelledZeroNetCount = 0;
  let unresolvedCount = 0;
  const unresolvedExternalKeys: string[] = [];
  const items: CaptureConvergenceItemOut[] = [];
  const lookup = {
    dirtyScopeSet,
    purchaseIdByScope,
    purchaseById,
    expensesByPurchase,
    settledByPurchase,
    gapsByScope,
    gapsByPurchase,
  };

  for (const row of latest) {
    const classified = classifyConvergenceRow(row, lookup);
    if (classified.materialized) materialized++;
    if (classified.itemized) itemizedCount++;
    if (classified.status === "pending_reconcile") {
      pendingReconcile++;
      unresolvedCount++;
      unresolvedExternalKeys.push(classified.key);
    } else if (
      classified.status === "needs_review" ||
      classified.status === "materialized_unsettled"
    ) {
      unresolvedCount++;
      unresolvedExternalKeys.push(classified.key);
    } else if (classified.status === "cancelled_zero_net") {
      cancelledZeroNetCount++;
    } else {
      settledCount++;
    }
    if (input.includeItems) items.push(classified.item);
  }

  return {
    runId: input.runId ?? null,
    totals: {
      captured: latest.length,
      pendingReconcile,
      materialized,
      itemized: itemizedCount,
      settled: settledCount,
      cancelledZeroNet: cancelledZeroNetCount,
      unresolved: unresolvedCount,
    },
    converged: unresolvedCount === 0,
    unresolvedExternalKeys,
    ...(input.includeItems ? { items } : {}),
  };
}
