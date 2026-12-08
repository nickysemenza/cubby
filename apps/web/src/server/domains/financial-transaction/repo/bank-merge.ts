import { parseEntityId } from "@cubby/schemas/identifiers";
import { and, inArray, isNull } from "drizzle-orm";

import { withTransaction } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  financialTransaction,
  financialTransactionAllocation,
  sourceTransactionRecord,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { finalizeMerge } from "~/server/generic/merge/repo/core";
import { repointOwnedReference, changed } from "~/server/kernel/api";
import type { MergePort } from "~/server/kernel/declare";

/** Reviewed duplicate bank events preserve the older identity and every settlement. */
export const mergeBankEvents: MergePort = async (
  db,
  { keepId, loserIds, actor },
) => {
  const q = repositoryQueries(db);
  const ids = [keepId, ...loserIds].map((id) =>
    parseEntityId("financialTransaction", id),
  );
  const rows = await q
    .select()
    .from(financialTransaction)
    .where(inArray(financialTransaction.id, ids));
  const keep = rows.find((row) => row.id === keepId);
  if (
    !keep ||
    rows.length !== ids.length ||
    rows.some(
      (row) =>
        row.deletedAt ||
        row.ledgerTransferId ||
        row.accountId !== keep.accountId ||
        row.amount !== keep.amount ||
        row.kind !== keep.kind,
    )
  )
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Attach requires live transactions with the same account, movement and kind, outside a transfer pair.",
    );
  const allocations = await q
    .select()
    .from(financialTransactionAllocation)
    .where(
      and(
        inArray(financialTransactionAllocation.transactionId, ids),
        isNull(financialTransactionAllocation.deletedAt),
      ),
    );
  const allocated = new Set(allocations.map((row) => row.transactionId));
  if (allocated.size > 1)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Both transactions already hold spending. Reconcile their allocations before attaching this statement.",
    );
  await repointOwnedReference(db, {
    table: financialTransactionAllocation,
    column: "transactionId",
    fromIds: loserIds,
    toId: keep.id,
  });
  const moved = await q
    .update(sourceTransactionRecord)
    .set({ acceptedTransactionId: keep.id })
    .where(
      inArray(
        sourceTransactionRecord.acceptedTransactionId,
        loserIds.map((id) => parseEntityId("financialTransaction", id)),
      ),
    )
    .returning({ id: sourceTransactionRecord.id });
  await changed(db, {
    table: sourceTransactionRecord,
    ids: moved.map((row) => row.id),
    columns: ["acceptedTransactionId"],
  });
  await withTransaction(db, (tx) =>
    finalizeMerge(tx, {
      entity: "financialTransaction",
      table: financialTransaction,
      keepId: keep.id,
      loserIds: loserIds.map((id) => parseEntityId("financialTransaction", id)),
      removal: "soft",
      actor,
    }),
  );
};
