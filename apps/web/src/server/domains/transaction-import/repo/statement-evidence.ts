import { sourceOccurrence, sourceTransactionRecord } from "~/server/db/schema";
import { defineEvidence, rowKey } from "~/server/kernel/api";
import { jsonSnapshot } from "~/server/lib/canonical-json";

export const occurrenceEvidence = defineEvidence({
  kind: "sourceOccurrence",
  table: sourceOccurrence,
  entity: "sourceOccurrence",
  keys: (row) => [rowKey("SourceOccurrence", row.id), `occurrence:${row.id}`],
  discovers: (row) => [{ kind: "bankEvent", key: row.id }],
});

export const statementEvidence = defineEvidence({
  kind: "statementObservation",
  table: sourceTransactionRecord,
  content: ({ occurrenceId, factFingerprint, providerData, deletedAt }) =>
    jsonSnapshot.parse({
      occurrenceId,
      factFingerprint,
      providerData,
      deletedAt: deletedAt?.toISOString() ?? null,
    }),
  entity: "sourceTransactionRecord",
  keys: (row) => [
    rowKey("SourceTransactionRecord", row.id),
    `occurrence:${row.occurrenceId}`,
  ],
  discovers: (row) => [{ kind: "bankEvent", key: row.occurrenceId }],
});
