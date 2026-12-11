import type { ExpenseId } from "@cubby/schemas/identifiers";

import type { Database, DrizzleTransaction } from "~/server/db";
import { DECLARED_EDGE_DELETE_POLICIES } from "~/server/generated/declared-edges.gen";
import { removeDeclaredChildren } from "~/server/generic/removal/repo/dispositions";

/**
 * The Expense children its declared delete policy removes (party shares and
 * import source references), for a path that soft-deletes Expense rows itself
 * rather than through the policy delete: a split, a lump merge or a reconcile
 * rewrite. Call it in the same transaction as the Expense soft-delete.
 */
export const removeExpenseChildren = (
  db: Database | DrizzleTransaction,
  ids: readonly ExpenseId[],
): Promise<void> =>
  removeDeclaredChildren(db, {
    entity: "expense",
    policy: DECLARED_EDGE_DELETE_POLICIES.expense,
    ids,
  });
