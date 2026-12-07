import { sql } from "drizzle-orm";
import { z } from "zod";

import { notDeleted } from "~/server/db/helpers/predicates";
import { canonicalUuids, uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  firstAllocationBooking,
  firstAllocationReadBack,
} from "~/server/domains/purchase-money/policy/first-allocation";
import type { DriftPolicy } from "~/server/kernel/declare";

const chargeKey = z.uuid();

/**
 * A charge scope's first booking over an empty cutover baseline, proven
 * conserved against its posted charge. Before the writes the charge has no
 * live allocation and none of the booking's rows exist, even deleted; after
 * them the stored Purchase, its live Expenses and the charge's live
 * allocations must read back the facts the proposed rows did. Read inside the
 * approval's write transaction.
 */
export const conservedChargeFirstAllocation: NonNullable<
  DriftPolicy["conservesFirstAllocation"]
> = async (tx, scope, rows, written) => {
  if (scope.kind !== "purchaseEvent") return null;
  const key = chargeKey.safeParse(scope.key);
  if (!key.success) return null;
  const proposed = firstAllocationBooking(rows);
  if (!proposed) return null;
  const ids = (entries: readonly { id: string }[]) => {
    const values = entries.map((entry) => entry.id);
    return canonicalUuids(values).length === values.length ? values : null;
  };
  const purchaseIds = ids(proposed.purchases);
  const expenseIds = ids(proposed.expenses);
  const allocationIds = ids(proposed.allocations);
  if (!purchaseIds || !expenseIds || !allocationIds) return null;
  const q = repositoryQueries(tx);
  const [charge] = (
    await q.execute<{
      id: string;
      amount: string;
      accountId: string;
      kind: string;
      status: string;
      transactionDate: string | null;
      postedDate: string | null;
      ledgerTransferId: string | null;
      deleted: boolean;
    }>(sql`
      -- includes-deleted: a deleted charge reads back as deleted and refuses the proof.
      SELECT t.id::text, t."amountMinor"::text AS amount, t."accountId"::text AS "accountId",
        t.kind, t.status, t."transactionDate"::text AS "transactionDate",
        t."postedDate"::text AS "postedDate", t."ledgerTransferId"::text AS "ledgerTransferId",
        t."deletedAt" IS NOT NULL AS deleted
      FROM "FinancialTransaction" t WHERE t.id = ${key.data}::uuid`)
  ).rows;
  if (!charge) return null;
  const facts = { ...charge, amountMinor: BigInt(charge.amount) };
  if (!written) {
    const taken = await q.execute<{ found: number }>(sql`
      -- includes-deleted: a first booking reuses no row id, even a deleted one.
      SELECT 1 AS found FROM "FinancialTransactionAllocation" a
      WHERE a."transactionId" = ${key.data}::uuid AND ${notDeleted("a")}
      UNION ALL SELECT 1 FROM "FinancialTransactionAllocation" a
      WHERE a.id = ANY(${uuidArrayParam(allocationIds)})
      UNION ALL SELECT 1 FROM "Purchase" p WHERE p.id = ANY(${uuidArrayParam(purchaseIds)})
      UNION ALL SELECT 1 FROM "Expense" e WHERE e.id = ANY(${uuidArrayParam(expenseIds)})
      LIMIT 1`);
    return taken.rows.length ? null : firstAllocationReadBack(facts, proposed);
  }
  const [purchases, expenses, allocations] = await Promise.all([
    q.execute<{ id: string; statedTotal: string | null; deleted: boolean }>(sql`
      -- includes-deleted: a deleted Purchase reads back as deleted and refuses the proof.
      SELECT p.id::text, p."statedTotalMinor"::text AS "statedTotal",
        p."deletedAt" IS NOT NULL AS deleted
      FROM "Purchase" p WHERE p.id = ANY(${uuidArrayParam(purchaseIds)})
      ORDER BY 1`),
    q.execute<{ id: string; purchaseId: string; cost: string | null }>(sql`
      SELECT e.id::text, e."purchaseId"::text AS "purchaseId", e."costMinor"::text AS cost
      FROM "Expense" e
      WHERE e."purchaseId" = ANY(${uuidArrayParam(purchaseIds)}) AND ${notDeleted("e")}
      ORDER BY 1`),
    q.execute<{
      id: string;
      transactionId: string;
      purchaseId: string;
      amountMinor: string;
    }>(sql`
      SELECT a.id::text, a."transactionId"::text AS "transactionId",
        a."purchaseId"::text AS "purchaseId", a."amountMinor"::text AS "amountMinor"
      FROM "FinancialTransactionAllocation" a
      WHERE a."transactionId" = ${key.data}::uuid AND ${notDeleted("a")}
      ORDER BY 1`),
  ]);
  return firstAllocationReadBack(facts, {
    purchases: purchases.rows.map((row) => ({
      ...row,
      statedTotal: row.statedTotal === null ? null : BigInt(row.statedTotal),
    })),
    expenses: expenses.rows.map((row) => ({
      ...row,
      cost: row.cost === null ? null : BigInt(row.cost),
    })),
    allocations: allocations.rows.map((row) => ({
      ...row,
      amountMinor: BigInt(row.amountMinor),
    })),
  });
};
