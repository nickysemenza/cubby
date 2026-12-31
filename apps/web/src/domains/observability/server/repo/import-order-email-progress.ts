import { emailLinkState } from "@cubby/schemas/email-fields";
import { mailboxClassification } from "@cubby/schemas/mailbox-research";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { email as emailTable } from "~/server/db/retained-tables";

export const UNLINKED_EMAIL_STATES = [
  emailLinkState.enum.none,
  emailLinkState.enum.suggested,
  emailLinkState.enum.dismissed,
  emailLinkState.enum.distinct,
] as const;

/**
 * Single shared linked / unlinked partition for `import_order_email`.
 * Both predicates partition `Email.linkState` (NOT NULL, enum-backed) so every
 * live related Email for a live member is counted in exactly one of `done`
 * (linked) or the 4 unlinked buckets — never both, never neither — while
 * keeping unlinked bucket queries indexed on
 * `Email_linkState_receivedAt_live_idx`.
 */
export const IMPORT_ORDER_EMAIL_LINKED_SQL = sql`"Email"."linkState" = ${emailLinkState.enum.linked}`;
export const IMPORT_ORDER_EMAIL_UNLINKED_SQL = sql`"Email"."linkState" = ANY(${textArrayParam(UNLINKED_EMAIL_STATES)})`;

/**
 * Household-wide `import_order_email` fraction (`done = linked`,
 * `total = linked + live unlinked related emails`), using the exact same
 * population and linked definition as `buildUnlinkedMailAccountsSql`.
 */
export async function readImportOrderEmailFraction(
  db: Database,
): Promise<{ done: number; total: number }> {
  const row = (
    await repositoryQueries(db).execute<{ done: number; unlinked: number }>(sql`
      SELECT
        count(*) FILTER (WHERE ${IMPORT_ORDER_EMAIL_LINKED_SQL})::int AS done,
        count(*) FILTER (WHERE ${IMPORT_ORDER_EMAIL_UNLINKED_SQL})::int AS unlinked
      FROM "Email"
      JOIN "LedgerParty" lp ON lp.id = "Email"."ledgerPartyId" AND ${notDeleted("lp")}
      WHERE ${notDeleted(emailTable)}
        AND "Email".classification = ${mailboxClassification.enum.related}
    `)
  ).rows[0];
  const done = Math.max(0, row?.done ?? 0);
  const unlinked = Math.max(0, row?.unlinked ?? 0);
  return { done, total: done + unlinked };
}
