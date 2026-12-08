import { sql } from "drizzle-orm";

import { textArrayParam } from "~/server/db/helpers/array-param";
import { sourceTransactionRecord } from "~/server/db/schema";
import { defineEvidence, rowKey } from "~/server/kernel/declare";
import { jsonSnapshot } from "~/server/lib/canonical-json";

export const statementEvidence = defineEvidence({
  kind: "statementObservation",
  table: sourceTransactionRecord,
  content: ({ eventId, factFingerprint, providerData, deletedAt }) =>
    jsonSnapshot.parse({
      eventId,
      factFingerprint,
      providerData,
      deletedAt: deletedAt?.toISOString() ?? null,
    }),
  entity: "sourceTransactionRecord",
  keys: (row) => [
    rowKey("SourceTransactionRecord", row.id),
    `occurrence:${row.eventId}`,
  ],
  lookup: {
    "occurrence:": (ids) =>
      sql`${sourceTransactionRecord.eventId} = ANY(${textArrayParam(ids)}::uuid[])`,
  },
  discovers: (row) => [{ kind: "bankEvent", key: row.eventId }],
});

type OccurrenceIdentity = Pick<
  typeof sourceTransactionRecord.$inferSelect,
  | "id"
  | "source"
  | "identityKind"
  | "identityScope"
  | "providerIdentity"
  | "physicalImportId"
  | "physicalPosition"
>;

/** A provider namespace or an immutable statement positions the two events independently. */
export function independentBankOccurrences(
  a: OccurrenceIdentity,
  b: OccurrenceIdentity,
): boolean {
  return (
    a.id !== b.id &&
    a.source === b.source &&
    ((a.identityKind === "provider" &&
      b.identityKind === "provider" &&
      a.identityScope === b.identityScope &&
      a.providerIdentity !== null &&
      b.providerIdentity !== null &&
      a.providerIdentity !== b.providerIdentity) ||
      (a.identityKind === "positioned" &&
        b.identityKind === "positioned" &&
        a.physicalImportId !== null &&
        a.physicalImportId === b.physicalImportId &&
        a.physicalPosition !== null &&
        b.physicalPosition !== null &&
        a.physicalPosition !== b.physicalPosition))
  );
}
