import { financeReviewFields } from "@cubby/schemas/field-suggestion-policy";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { sql } from "drizzle-orm";

import { expenseRepeatPeersSql } from "~/domains/expense/server/repo/expense-category-resolution";
import { getBackgroundQueue } from "~/server/cf-env";
import type { Database, DrizzleTransaction } from "~/server/db";
import { runAfterCommit } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { createLogger } from "~/server/observability/log";
import { enqueueBackgroundJobs } from "~/server/worker/background-jobs";

import type { PurchaseEventTable } from "./purchase-event-records";

const log = createLogger("spending-predictions");
type Change = {
  entity: PurchaseEventTable | "financialTransaction" | "product";
  id: string;
  purchaseId?: string | null;
  vendorId?: string | null;
  removed?: boolean;
  correction?: boolean;
};

/** The same committed order may arrive from a settlement, its receipt and
 * several edited lines. Read its relationships once, outside the money lock. */
async function publish(db: Database, changes: Change[]) {
  const orders = new Set<string>();
  const lines = new Set<string>();
  const vendors = new Set<string>();
  const products = new Set<string>();
  const payments = new Set<string>();
  const corrections = new Set<string>();
  for (const change of changes) {
    if (change.entity === "product") {
      products.add(change.id);
      continue;
    }
    if (change.entity === "financialTransaction") {
      payments.add(change.id);
      continue;
    }
    const order = change.entity === "purchase" ? change.id : change.purchaseId;
    if (change.entity === "expense") {
      if (change.correction) corrections.add(change.id);
      if (change.removed) lines.delete(change.id);
      else lines.add(change.id);
    }
    if (change.vendorId) vendors.add(change.vendorId);
    if (!order) continue;
    orders.add(order);
  }
  if (corrections.size) {
    const peers = await repositoryQueries(db).execute<{ id: string }>(
      expenseRepeatPeersSql([...corrections]),
    );
    for (const peer of peers.rows) lines.add(peer.id);
  }
  if (payments.size) {
    const allocations = await repositoryQueries(db).execute<{
      purchaseId: string;
    }>(sql`
      SELECT DISTINCT a."purchaseId" FROM "FinancialTransactionAllocation" a
      WHERE a."transactionId" = ANY(${uuidArrayParam([...payments])}) AND ${notDeleted("a")}
    `);
    for (const { purchaseId } of allocations.rows) {
      orders.add(purchaseId);
    }
  }
  if (orders.size) {
    const related = await repositoryQueries(db).execute<{
      vendorId: string | null;
      expenseId: string | null;
    }>(sql`
      SELECT p."vendorId", e.id AS "expenseId" FROM "Purchase" p
      LEFT JOIN "Expense" e ON e."purchaseId" = p.id AND ${notDeleted("e")}
      WHERE p.id = ANY(${uuidArrayParam([...orders])}) AND ${notDeleted("p")}
    `);
    for (const row of related.rows) {
      if (row.expenseId) lines.add(row.expenseId);
      if (row.vendorId) vendors.add(row.vendorId);
    }
  }
  // Product facts feed the linked line, its order and the seller's profile.
  // Sibling lines use only their own product evidence.
  if (products.size) {
    const related = await repositoryQueries(db).execute<{
      expenseId: string;
      purchaseId: string;
      vendorId: string | null;
    }>(sql`
      SELECT e.id AS "expenseId", p.id AS "purchaseId", p."vendorId"
      FROM "Expense" e JOIN "Purchase" p ON p.id=e."purchaseId" AND ${notDeleted("p")}
      WHERE e."productId" = ANY(${uuidArrayParam([...products])}) AND ${notDeleted("e")}
    `);
    for (const row of related.rows) {
      lines.add(row.expenseId);
      orders.add(row.purchaseId);
      if (row.vendorId) vendors.add(row.vendorId);
    }
  }
  const targets = { purchase: orders, expense: lines, vendor: vendors };
  await enqueueBackgroundJobs(
    Object.entries(targets).flatMap(([entity, ids]) =>
      [...ids].map((recordId) => ({
        version: 4 as const,
        kind: "field_fill" as const,
        entity,
        recordId,
        fields: [
          ...financeReviewFields(entity === "vendor" ? "vendor" : "finance"),
        ],
      })),
    ),
  );
}

async function schedule(db: Database | DrizzleTransaction, items: Change[]) {
  if (!items.length || !getBackgroundQueue()) return;
  await runAfterCommit(db, {
    key: "spending:predictions",
    items,
    flush: async (committed, changes) => {
      try {
        await publish(committed, changes);
      } catch (error) {
        log.warn("spending_prediction_enqueue_failed", {
          changes: changes.length,
          error: getErrorMessage(error),
        });
      }
    },
  });
}

/** Resolve the former group while the old identity is still readable.
 * Only the IDs survive commit. The worker reloads all facts from scratch. */
export async function refreshPriorExpenseMatches(
  tx: Database | DrizzleTransaction,
  ids: string[],
) {
  if (!ids.length || !getBackgroundQueue()) return;
  const peers = await repositoryQueries(tx).execute<{ id: string }>(
    expenseRepeatPeersSql(ids),
  );
  await schedule(
    tx,
    peers.rows.map(({ id }) => ({ entity: "expense", id })),
  );
}

export async function beforeExpenseRemoval(
  tx: DrizzleTransaction,
  ids: string[],
) {
  if (!getBackgroundQueue()) return;
  const removed = await repositoryQueries(tx).execute<{
    id: string;
    purchaseId: string | null;
    assigned: boolean;
  }>(sql`SELECT id, "purchaseId", "spendingCategoryId" IS NOT NULL AS assigned
    FROM "Expense" WHERE id=ANY(${uuidArrayParam(ids)})`);
  await refreshPriorExpenseMatches(
    tx,
    removed.rows.filter((row) => row.assigned).map((row) => row.id),
  );
  await schedule(
    tx,
    removed.rows.map(({ id, purchaseId }) => ({
      entity: "expense",
      id,
      purchaseId,
      removed: true,
    })),
  );
}

export async function enqueueSpendingPredictions(
  db: Database | DrizzleTransaction,
  entity: PurchaseEventTable,
  row: {
    id: string | null;
    purchaseId?: string | null;
    vendorId?: string | null;
    removed?: boolean;
  },
  correction = false,
) {
  if (entity === "ExpenseAttribution" || !row.id) return;
  await schedule(db, [
    {
      entity,
      id: row.id,
      purchaseId: row.purchaseId,
      vendorId: row.vendorId,
      removed: row.removed,
      correction,
    },
  ]);
}

export async function refreshPaymentEvidence(tx: Database, id: string) {
  await schedule(tx, [{ entity: "financialTransaction", id }]);
}

export async function refreshPaidPurchases(
  tx: DrizzleTransaction,
  ids: readonly string[],
) {
  await schedule(
    tx,
    ids.map((id) => ({ entity: "purchase", id })),
  );
}

export async function refreshProductEvidence(
  tx: DrizzleTransaction,
  id: string,
  changedFields: readonly string[],
) {
  if (
    ["name", "brandId", "model", "notes", "categoryId"].some((key) =>
      changedFields.includes(key),
    )
  )
    await schedule(tx, [{ entity: "product", id }]);
}
