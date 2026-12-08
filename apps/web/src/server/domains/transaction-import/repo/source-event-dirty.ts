import type { DrizzleTransaction } from "~/server/db";
import { databaseForTransaction } from "~/server/db/helpers/core";
import { sourceTransactionRecord } from "~/server/db/schema";
import { changed } from "~/server/kernel/api";

export function dirtySourceOccurrences(
  tx: DrizzleTransaction,
  ids: readonly string[],
): Promise<number> {
  if (!ids.length) return Promise.resolve(0);
  return changed(databaseForTransaction(tx), {
    table: sourceTransactionRecord,
    ids,
    columns: [
      "currentObservationId",
      "accountId",
      "reviewState",
      "disposition",
      "withdrawnAt",
      "acceptedTransactionId",
      "supersededByEventId",
    ],
    discovers: ids.map((key) => ({ kind: "bankEvent", key })),
  });
}
