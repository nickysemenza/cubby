import { type ActorContext, systemActor } from "@cubby/schemas/context";
import type { ExpenseId } from "@cubby/schemas/identifiers";
import { and, eq, inArray } from "drizzle-orm";

import { removeExpenseChildren } from "~/domains/expense/server/repo/remove-children";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { searchDocument } from "~/server/db/retained-tables";
import {
  redirectAndTombstoneEntityIdentities,
  tombstoneEntityIdentities,
} from "~/server/entity-kernel/repo/entity-identity-writer";
import { auditedInRun } from "~/server/generic/audit-log/repo/audit-log";

/** Cubby's own step inside another actor's write: never a member's edit, but part of the same Run. */
export function internalStep({
  runId,
  receiptRunId,
}: ActorContext): ActorContext {
  const within = runId ?? receiptRunId;
  return within ? auditedInRun(systemActor(), within) : systemActor();
}

export async function softDeleteEntityRows(
  tx: Database,
  entityKind: "purchase" | "expense",
  ids: readonly string[],
  now: Date,
  mergedIntoId?: string,
): Promise<void> {
  if (ids.length === 0) return;
  const q = repositoryQueries(tx);
  if (entityKind === "expense")
    // SAFETY: every "expense" caller passes Expense row ids.
    await removeExpenseChildren(tx, ids as readonly ExpenseId[]);
  if (mergedIntoId) {
    await redirectAndTombstoneEntityIdentities(tx, mergedIntoId, ids, now);
  } else {
    await tombstoneEntityIdentities(tx, ids, now, { pruneSnapshots: false });
  }
  await q
    .update(searchDocument)
    .set({ deletedAt: now })
    .where(
      and(
        eq(searchDocument.entityKind, entityKind),
        inArray(searchDocument.entityId, [...ids]),
        notDeleted(searchDocument),
      ),
    );
}
