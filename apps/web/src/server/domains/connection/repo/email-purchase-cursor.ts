import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { emailSuggestedEvidenceSql } from "~/server/domains/email/repo/email-purchase-links";

const EMAIL_SCAN_LIMIT = 200;
const EMAIL_CANDIDATE_LIMIT = 50;
const discoveryPage = z.object({
  emails: z.array(z.object({ id: z.uuid(), shortcode: z.string() })),
  after: z.uuid().nullable(),
});

/** Keep the scan and preparation independently bounded. */
export async function readEmailPurchaseDiscoveryPage(
  db: Database,
  after: string | null,
) {
  const rows = await getDb(db).execute(
    sql`
      WITH page AS MATERIALIZED (
        SELECT "id", "shortcode", "orderMailId", "ledgerPartyId", "receivedAt", "deletedAt"
        FROM "Email"
        ${after ? sql`WHERE "id" > ${after}::uuid` : sql``}
        ORDER BY "id" LIMIT ${EMAIL_SCAN_LIMIT}
      ), suggested AS MATERIALIZED (
        SELECT "Email"."id", "Email"."shortcode"
        FROM page "Email"
        WHERE ${notDeleted("Email")} AND EXISTS (${emailSuggestedEvidenceSql()})
        ORDER BY "Email"."id" LIMIT ${EMAIL_CANDIDATE_LIMIT + 1}
      )
      SELECT
        -- Overflow leaves the next positive beyond the checkpoint.
        CASE WHEN EXISTS (SELECT 1 FROM suggested OFFSET ${EMAIL_CANDIDATE_LIMIT})
          THEN (SELECT id FROM suggested ORDER BY id OFFSET ${EMAIL_CANDIDATE_LIMIT - 1} LIMIT 1)
          ELSE (SELECT id FROM page ORDER BY id OFFSET ${EMAIL_SCAN_LIMIT - 1} LIMIT 1)
        END AS after,
        coalesce((SELECT jsonb_agg(to_jsonb(kept) ORDER BY id)
          FROM (SELECT id, shortcode FROM suggested ORDER BY id LIMIT ${EMAIL_CANDIDATE_LIMIT}) kept),
          '[]'::jsonb) AS emails
    `,
    "objects",
  );
  return z.tuple([discoveryPage]).parse(rows)[0];
}
