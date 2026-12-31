import { mailboxClassification } from "@cubby/schemas/mailbox-research";
import { sql } from "drizzle-orm";

import {
  IMPORT_ORDER_EMAIL_LINKED_SQL,
  IMPORT_ORDER_EMAIL_UNLINKED_SQL,
  UNLINKED_EMAIL_STATES,
} from "~/domains/email/server/repo/import-order-email-sql";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { email as emailTable } from "~/server/db/retained-tables";

export { IMPORT_ORDER_EMAIL_UNLINKED_SQL, UNLINKED_EMAIL_STATES };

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
