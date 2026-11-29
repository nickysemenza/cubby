import { parseEntityId } from "@cubby/schemas/identifiers";
import { and, eq, ne, or, sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries as unwrapDb } from "~/server/db/repository-access.boundary";
import { email } from "~/server/db/retained-tables";
import { emailLinkedSql } from "~/server/domains/email/repo/email-sql";

/**
 * Outcomes for one exact sender address, excluding the Email being triaged:
 * other Emails seen and those that became an accepted source or accepted
 * link. Banded so the decision-model input, and the Ask keyed on it, stays
 * stable while a sender's mail accumulates.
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

// Textually equal to "Email_sender_address_idx" so the lookup reads that index.
const normalizedSender = sql`lower(trim(coalesce(substring(${email.sender} from '<([^>]+)>'), ${email.sender})))`;

/** Counts accepted outcomes, never past model verdicts, so a wrong verdict cannot reinforce itself. */
export async function readSenderHistory(
  db: Database,
  input: SenderHistoryLookup & { ledgerPartyId: string },
): Promise<SenderHistory> {
  const [row] = await unwrapDb(db)
    .select({
      emailsSeen: sql<number>`count(*)::int`,
      acceptedAsSource: sql<number>`(count(*) FILTER (WHERE ${emailLinkedSql()}))::int`,
    })
    .from(email)
    .where(
      and(
        notDeleted(email),
        eq(
          email.ledgerPartyId,
          parseEntityId("ledgerParty", input.ledgerPartyId),
        ),
        sql`${normalizedSender} = ${input.address}`,
        or(
          ne(email.mailboxId, input.mailboxId),
          ne(email.messageId, input.messageId),
        ),
      ),
    );
  return {
    emailsSeen: seenBand(row?.emailsSeen ?? 0),
    acceptedAsSource: (row?.acceptedAsSource ?? 0) > 0 ? "1+" : "0",
  };
}
