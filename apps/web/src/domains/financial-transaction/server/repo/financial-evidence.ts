import { moneyToMinor } from "@cubby/schemas/values/money";

import { advisoryXactLocks } from "~/server/db/advisory-lock";
import {
  repositoryAdmitHouseholdGate,
  repositoryQueries as unwrapDb,
  type RepositoryQueryTransaction as DrizzleTransaction,
} from "~/server/db/repository-access.boundary";
import { createAppError } from "~/server/errors/app-error";

/**
 * Serialize source-owned financial identities before checking their JSONB
 * uniqueness. The rows do not exist yet, so there is nothing useful to lock;
 * a transaction-scoped advisory lock gives every app write the same atomic
 * check-then-write boundary without normalizing the evidence arrays solely to
 * obtain a unique index.
 *
 * Keys are sorted before locking so two writes carrying the same set in a
 * different order cannot deadlock each other; one statement takes every key.
 */
export async function lockFinancialEvidenceKeys(
  tx: DrizzleTransaction,
  namespace:
    | "account-alias"
    | "source"
    | "reviewed-booking"
    | "transaction-ref",
  keys: readonly string[],
): Promise<void> {
  // JSON escaping keeps evidence values containing NUL delimiters valid UTF-8
  // bind parameters while retaining an unambiguous namespace/key boundary.
  // Evidence writers then lock and dirty rows the kernel reads, so they take
  // the household write gate first.
  const q = unwrapDb(tx);
  await repositoryAdmitHouseholdGate(q);
  await advisoryXactLocks(q, namespace, keys);
}

/** Legacy evidence doubles must refuse through the financial constraint boundary. */
export const financialEvidenceAmountMinor = (amount: number): bigint => {
  try {
    return moneyToMinor(amount);
  } catch {
    // SILENT: Replace the low-level conversion error with the owning financial constraint.
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Financial evidence amount must be an exact, supported whole-cent amount.",
    );
  }
};
