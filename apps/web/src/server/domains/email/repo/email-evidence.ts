import { sql, type SQL } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";
import { email, emailClassificationObservation } from "~/server/db/schema";
import { defineEvidence, rowKey } from "~/server/kernel/declare";

/** Immutable mail sources resolve through the current, live member party. */
export function mailOwnerUserIdSql(partyId: SQL): SQL {
  return sql`(SELECT owner."userId" FROM "LedgerParty" owner
    WHERE owner.id=${partyId} AND ${notDeleted("owner")})`;
}

export const emailEvidence = defineEvidence({
  kind: "email",
  table: email,
  entity: "email",
  keys: (row) => [
    rowKey("Email", row.id),
    `mail:${row.ledgerPartyId}:${row.provider}:${row.mailboxId}:${row.messageId}`,
  ],
  discovers: (row) => [{ kind: "emailState", key: row.id }],
  ownership: {
    key: sql`${email.ledgerPartyId}`,
    userId: mailOwnerUserIdSql(sql`${email.ledgerPartyId}`),
  },
});

export const emailPredictionEvidence = defineEvidence({
  kind: "email.prediction",
  table: emailClassificationObservation,
  keys: (row) => [
    rowKey("Email", row.emailId),
    rowKey("EmailClassificationObservation", row.id),
  ],
  discovers: (row) => [{ kind: "emailState", key: row.emailId }],
  // includes-deleted: an immutable prediction retains the source Email's ownership after deletion.
  ownership: {
    key: sql`${emailClassificationObservation.emailId}`,
    userId: sql`(SELECT ${mailOwnerUserIdSql(sql`original."ledgerPartyId"`)}
      FROM "Email" original WHERE original.id=${emailClassificationObservation.emailId})`,
  },
});

export const emailStateColumns = [
  "classification",
  "classificationStage",
  "classificationReason",
  "classificationVersion",
] as const;
