import { parseEntityId } from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";

import { emailLinkedSql } from "~/domains/email/server/repo/email-sql";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { senderAddressSql } from "~/server/db/helpers/sender-address";
import { repositoryQueries as unwrapDb } from "~/server/db/repository-access.boundary";
import { email } from "~/server/db/retained-tables";

/**
 * Outcomes for one exact sender address, excluding the Email being triaged:
 * other Emails seen (including identity-only `MailboxMessage` rows) and those
 * that became an accepted source or accepted link. Banded so the decision-model
 * input, and the Ask keyed on it, stays stable while a sender's mail accumulates.
 */
export type SenderHistory = {
  emailsSeen: "0" | "1-4" | "5-19" | "20+";
  acceptedAsSource: "0" | "1+";
};

/** The sender address and the Gmail identity of the Email being triaged. */
export type SenderHistoryLookup = {
  address: string;
  mailboxId: string;
  messageId: string;
};

const seenBand = (count: number): SenderHistory["emailsSeen"] =>
  count >= 20 ? "20+" : count >= 5 ? "5-19" : count >= 1 ? "1-4" : "0";

export function unpromotedMailboxMessageSql(alias = "mm") {
  const ref = sql.raw(alias);
  return sql`NOT EXISTS (
    SELECT 1 FROM "Email" live_e
    WHERE live_e."ledgerPartyId" = ${ref}."ledgerPartyId"
      AND live_e.provider = ${ref}.provider
      AND live_e."mailboxId" = ${ref}."mailboxId"
      AND live_e."messageId" = ${ref}."messageId"
      AND ${notDeleted("live_e")}
  )`;
}

/** Counts accepted outcomes, never past model verdicts, so a wrong verdict cannot reinforce itself. */
export async function readSenderHistory(
  db: Database,
  input: SenderHistoryLookup & { ledgerPartyId: string },
): Promise<SenderHistory> {
  const partyId = parseEntityId("ledgerParty", input.ledgerPartyId);
  const { rows } = await unwrapDb(db).execute<{
    emailsSeen: number;
    acceptedAsSource: number;
  }>(sql`
    SELECT
      count(*)::int AS "emailsSeen",
      (count(*) FILTER (WHERE linked))::int AS "acceptedAsSource"
    FROM (
      SELECT (${emailLinkedSql()}) AS linked
      FROM "Email"
      WHERE ${notDeleted("Email")}
        AND "Email"."ledgerPartyId" = ${partyId}::uuid
        AND ${senderAddressSql(email.sender)} = ${input.address}
        AND (
          "Email"."mailboxId" <> ${input.mailboxId}
          OR "Email"."messageId" <> ${input.messageId}
        )
      UNION ALL
      SELECT false AS linked
      FROM "MailboxMessage" mm
      WHERE mm."emailId" IS NULL
        AND mm."ledgerPartyId" = ${partyId}::uuid
        AND mm."senderAddress" IS NOT NULL
        AND ${senderAddressSql(sql`mm."senderAddress"`)} = ${input.address}
        AND (
          mm."mailboxId" <> ${input.mailboxId}
          OR mm."messageId" <> ${input.messageId}
        )
        AND ${unpromotedMailboxMessageSql("mm")}
    ) seen
  `);
  const row = rows[0];
  return {
    emailsSeen: seenBand(row?.emailsSeen ?? 0),
    acceptedAsSource: (row?.acceptedAsSource ?? 0) > 0 ? "1+" : "0",
  };
}
