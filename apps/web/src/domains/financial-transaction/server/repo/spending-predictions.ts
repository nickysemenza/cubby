import { entitySchema } from "@cubby/schemas/entity-core";
import {
  answerProducer,
  decisionChannel,
  decisionKind,
} from "@cubby/schemas/field-provenance";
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
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { createLogger } from "~/server/observability/log";
import { enqueueBackgroundJobs } from "~/server/worker/background-jobs";

import type { PurchaseEventTable } from "./purchase-event-records";

const log = createLogger("spending-predictions");
const productPrefix = `${entitySchema.enum.product}:`;
const assignmentChannel = sqlEnumConstant(
  decisionChannel,
  decisionChannel.enum.assignment,
);
const setDecision = sqlEnumConstant(decisionKind, decisionKind.enum.set);
const modelProducer = sqlEnumConstant(
  answerProducer,
  answerProducer.enum.model,
);
type Change = {
  entity:
    | PurchaseEventTable
    | "sourceTransactionRecord"
    | "financialTransaction"
    | "product"
    | "vendor"
    | "image";
  confirmed?: boolean;
  renamed?: boolean;
  repointed?: boolean;
  selfCovered?: boolean;
  id: string;
  purchaseId?: string | null;
  vendorId?: string | null;
  removed?: boolean;
  correction?: boolean;
};

/** Keeper products with prior category predictions whose brand gained a person-held precedent. */
async function findRepointedBrandPrecedentPeers(
  db: Database,
  repointedBrandProducts: ReadonlyMap<string, string[]>,
): Promise<string[]> {
  if (!repointedBrandProducts.size) return [];
  const movedIds = [...new Set([...repointedBrandProducts.values()].flat())];
  const brandIds = [...repointedBrandProducts.keys()];
  const peers = await repositoryQueries(db).execute<{ id: string }>(sql`
    WITH moved_precedent_brands AS (
      SELECT DISTINCT g."brandId"
      FROM "Product" g
      WHERE g.id = ANY(${uuidArrayParam(movedIds)})
        AND g."brandId" = ANY(${uuidArrayParam(brandIds)})
        AND ${notDeleted("g")}
        AND g."categoryId" IS NOT NULL
        AND (
          SELECT d.kind FROM "Decision" d
          WHERE d.channel = ${assignmentChannel}
            AND d.subject = ${productPrefix} || g.id::text
            AND d.slot = 'categoryId'
          ORDER BY d.at DESC, d.id DESC LIMIT 1
        ) = ${setDecision}
    )
    SELECT g.id
    FROM "Product" g
    JOIN moved_precedent_brands b ON b."brandId" = g."brandId"
    WHERE ${notDeleted("g")}
      AND NOT (g.id = ANY(${uuidArrayParam(movedIds)}))
      AND EXISTS (
        SELECT 1 FROM "Answer" a
        WHERE a."recordKey" = ${productPrefix} || g.id::text
          AND a.field = 'categoryId'
          AND a.feature = 'field-suggestion'
          AND a.producer = ${modelProducer}
      )
  `);
  return peers.rows.map(({ id }) => id);
}

/** The same committed order may arrive from a settlement, its receipt and
 * several edited lines. Read its relationships once, outside the money lock. */
async function publish(db: Database, changes: Change[]) {
  const orders = new Set<string>();
  const repointedOrders = new Set<string>();
  const lines = new Set<string>();
  const removedLines = new Set<string>();
  const vendors = new Set<string>();
  const explicitVendors = new Set<string>();
  const coveredVendors = new Set<string>();
  const products = new Set<string>();
  const repointedBrandProducts = new Map<string, string[]>();
  const sellers = new Set<string>();
  const brands = new Set<string>();
  const categoryTargets = new Set<string>();
  const images = new Set<string>();
  const confirmations = new Set<string>();
  const statements = new Set<string>();
  const payments = new Set<string>();
  const corrections = new Set<string>();
  for (const change of changes) {
    if (change.entity === "image") {
      images.add(change.id);
      if (change.confirmed) confirmations.add(change.id);
      continue;
    }
    if (change.entity === "vendor") {
      if (change.selfCovered) {
        coveredVendors.add(change.id);
        continue;
      }
      sellers.add(change.id);
      if (change.renamed) brands.add(change.id);
      continue;
    }
    if (change.entity === "product") {
      if (change.repointed) {
        categoryTargets.add(change.id);
        if (change.vendorId) {
          const moved = repointedBrandProducts.get(change.vendorId) ?? [];
          moved.push(change.id);
          repointedBrandProducts.set(change.vendorId, moved);
        }
      } else {
        products.add(change.id);
      }
      continue;
    }
    if (change.entity === "sourceTransactionRecord") {
      statements.add(change.id);
      continue;
    }
    if (change.entity === "financialTransaction") {
      payments.add(change.id);
      continue;
    }
    const order = change.entity === "purchase" ? change.id : change.purchaseId;
    if (change.entity === "expense") {
      if (change.correction) corrections.add(change.id);
      if (change.removed) {
        lines.delete(change.id);
        removedLines.add(change.id);
      } else {
        removedLines.delete(change.id);
        lines.add(change.id);
      }
    }
    if (change.vendorId) explicitVendors.add(change.vendorId);
    if (!order) continue;
    orders.add(order);
    if (change.entity === "purchase" && change.repointed)
      repointedOrders.add(order);
  }
  if (statements.size) {
    const linked = await repositoryQueries(db).execute<{ id: string }>(sql`
      SELECT DISTINCT owner."acceptedTransactionId" AS id
      FROM "SourceTransactionRecord" r JOIN "SourceTransactionRecord" owner ON owner.id=r."eventId"
      WHERE r.id=ANY(${uuidArrayParam([...statements])}) AND owner."acceptedTransactionId" IS NOT NULL
        AND ${notDeleted("owner")} AND ${notDeleted("r")}`);
    for (const row of linked.rows) payments.add(row.id);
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
  if (brands.size) {
    const related = await repositoryQueries(db).execute<{ id: string }>(sql`
      SELECT g.id FROM "Product" g
      WHERE g."brandId" = ANY(${uuidArrayParam([...brands])}) AND ${notDeleted("g")}
    `);
    for (const { id } of related.rows) categoryTargets.add(id);
  }
  if (orders.size || sellers.size) {
    const related = await repositoryQueries(db).execute<{
      purchaseId: string;
      vendorId: string | null;
      expenseId: string | null;
      unlinkedOverride: boolean;
    }>(sql`
      SELECT p.id AS "purchaseId", p."vendorId", e.id AS "expenseId",
        (e.id IS NOT NULL AND e."productId" IS NULL AND e."spendingCategoryId" IS NOT NULL) AS "unlinkedOverride"
      FROM "Purchase" p
      LEFT JOIN "Expense" e ON e."purchaseId" = p.id AND ${notDeleted("e")}
      WHERE (p.id = ANY(${uuidArrayParam([...orders])}) OR p."vendorId" = ANY(${uuidArrayParam([...sellers])})) AND ${notDeleted("p")}
    `);
    orders.clear();
    for (const row of related.rows) {
      orders.add(row.purchaseId);
      if (row.expenseId) {
        lines.add(row.expenseId);
        if (repointedOrders.has(row.purchaseId) && row.unlinkedOverride)
          corrections.add(row.expenseId);
      }
      if (row.vendorId) vendors.add(row.vendorId);
    }
  }
  // Product facts feed the linked line, its order and the seller's profile.
  // Sibling lines use only their own product evidence.
  if (products.size || categoryTargets.size) {
    const related = await repositoryQueries(db).execute<{
      expenseId: string;
      productId: string;
      purchaseId: string;
      vendorId: string | null;
    }>(sql`
      SELECT e.id AS "expenseId", e."productId", p.id AS "purchaseId", p."vendorId"
      FROM "Expense" e JOIN "Purchase" p ON p.id=e."purchaseId" AND ${notDeleted("p")}
      WHERE e."productId" = ANY(${uuidArrayParam([...products, ...categoryTargets])}) AND ${notDeleted("e")}
    `);
    for (const row of related.rows) {
      lines.add(row.expenseId);
      orders.add(row.purchaseId);
      // Vendor profiles include product facts but omit the brand.
      if (row.vendorId && products.has(row.productId))
        vendors.add(row.vendorId);
    }
  }
  // Photos inform product categories only. A confirmed correction takes
  // precedence over later automated descriptions of the same original.
  if (images.size) {
    const related = await repositoryQueries(db).execute<{ id: string }>(sql`
      SELECT DISTINCT g.id FROM "EntityAttachment" a
      JOIN "Product" g ON g.id=a."entityId" AND ${notDeleted("g")}
      JOIN "Image" i ON i.id=a."imageId" AND ${notDeleted("i")}
      WHERE a."entityKind"=${entitySchema.enum.product} AND ${notDeleted("a")}
        AND i.id = ANY(${uuidArrayParam([...images])})
        AND (i.id = ANY(${uuidArrayParam([...confirmations])})
          OR i."confirmedDescription" IS NULL OR i."descriptionContentHash" IS DISTINCT FROM i.sha256)
    `);
    for (const { id } of related.rows) categoryTargets.add(id);
  }
  // Moved products with person-held categories add new brand precedents for
  // keeper products that already have category predictions, without changing
  // those keeper products' linked purchase/expense brand evidence.
  for (const id of await findRepointedBrandPrecedentPeers(
    db,
    repointedBrandProducts,
  ))
    categoryTargets.add(id);
  if (corrections.size) {
    const peers = await repositoryQueries(db).execute<{ id: string }>(
      expenseRepeatPeersSql([...corrections]),
    );
    for (const peer of peers.rows) lines.add(peer.id);
  }
  for (const id of removedLines) lines.delete(id);
  for (const id of sellers) {
    vendors.delete(id);
    explicitVendors.delete(id);
  }
  for (const id of coveredVendors) {
    vendors.delete(id);
    explicitVendors.delete(id);
  }
  if (explicitVendors.size) {
    const live = await repositoryQueries(db).execute<{ id: string }>(sql`
      SELECT v.id FROM "Vendor" v
      WHERE v.id = ANY(${uuidArrayParam([...explicitVendors])}) AND ${notDeleted("v")}
    `);
    for (const row of live.rows) vendors.add(row.id);
  }
  const targets = {
    purchase: orders,
    expense: lines,
    vendor: vendors,
    product: categoryTargets,
  };
  const jobs = Object.entries(targets).flatMap(([entity, ids]) =>
    [...ids].map((recordId) => ({
      version: 4 as const,
      kind: "field_fill" as const,
      entity,
      recordId,
      fields:
        entity === "product"
          ? ["categoryId"]
          : [
              ...financeReviewFields(
                entity === "vendor" ? "vendor" : "finance",
              ),
            ],
    })),
  );
  if (jobs.length) await enqueueBackgroundJobs(jobs);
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

/** Bank edits, reconciliation and import share the same after-commit evidence refresh.
 * A moved statement affects both the previous and the new payment. */
export async function refreshPaymentEvidence(
  tx: Database | DrizzleTransaction,
  items: {
    entity: "sourceTransactionRecord" | "financialTransaction";
    id: string;
  }[],
) {
  await schedule(tx, items);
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

/** Repointed purchases bring their lines and unlinked overrides to a new seller. */
export async function refreshRepointedPurchases(
  tx: DrizzleTransaction,
  ids: readonly string[],
) {
  await schedule(
    tx,
    ids.map((id) => ({ entity: "purchase", id, repointed: true })),
  );
}

/** Repointed brand products change their own brand evidence and can add brand precedents. */
export async function refreshRepointedBrandProducts(
  tx: DrizzleTransaction,
  brandId: string,
  ids: readonly string[],
) {
  await schedule(
    tx,
    ids.map((id) => ({
      entity: "product",
      id,
      vendorId: brandId,
      repointed: true,
    })),
  );
}

export async function refreshLinkedEvidence(
  tx: Database,
  entity: "product" | "vendor",
  id: string,
  changedFields: readonly string[],
) {
  if (entity === "vendor") {
    const renamed = changedFields.includes("name");
    if (renamed || changedFields.includes("notes"))
      await schedule(tx, [{ entity, id, renamed }]);
    else if (changedFields.includes("website"))
      await schedule(tx, [{ entity, id, selfCovered: true }]);
    return;
  }
  if (
    ["name", "brandId", "model", "notes", "categoryId"].some((key) =>
      changedFields.includes(key),
    )
  )
    await schedule(tx, [{ entity: "product", id }]);
}

export async function refreshImageEvidence(
  tx: Database | DrizzleTransaction,
  id: string,
  source: "confirmation" | "analysis",
) {
  await schedule(tx, [
    { entity: "image", id, confirmed: source === "confirmation" },
  ]);
}
