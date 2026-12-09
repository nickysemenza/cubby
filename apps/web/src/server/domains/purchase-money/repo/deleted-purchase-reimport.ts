import type { Database } from "~/server/db";
import type {
  expense as expenseRow,
  sourceOrderObservation,
} from "~/server/db/retained-tables";
import type { decision } from "~/server/db/tables/field-provenance";

type SavedExpense = typeof expenseRow.$inferSelect;

export type ReimportDecision = {
  channel: "assignment" | "rejection";
  kind: "set" | "reject";
  subject: string;
  field?: string;
  value?: typeof decision.$inferInsert.value;
};

type Proof = {
  scopeKey: string;
  purchaseId: string;
  expenses: { id: SavedExpense["id"]; cost: bigint | null; snapshot: string }[];
};

/**
 * Retired `RecordKey`/`EvidenceBinding` reimport path (ADR 0036).
 * Direct `reconcilePurchaseOrder` reconciles observations against live Purchases.
 */
export async function prepareDeletedPurchaseReimport(
  _db: Database,
  _observations: readonly (typeof sourceOrderObservation.$inferSelect)[],
): Promise<{ decisions: ReimportDecision[]; proofs: Proof[] }> {
  return { decisions: [], proofs: [] };
}

/** No-op under direct transactional reconciliation (ADR 0036). */
export async function verifyDeletedPurchaseReimport(
  _db: Database,
  _proofs: readonly Proof[],
): Promise<void> {
  return;
}
