import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { importSourceKind } from "@cubby/schemas/purchase-import";
import { runStatus } from "@cubby/schemas/run-fields";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { reportRows } from "~/domains/observability/server/repo/query";
import { currentMailSourceSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { isoTimestampSql } from "~/server/db/helpers/query";

const instant = z.iso.datetime();
const importRow = z.object({
  run: z.string(),
  bookedAt: instant,
  committedAt: instant,
  runCompletedAt: instant.nullable(),
  email: z.string().nullable(),
  receivedAt: instant.nullable(),
  capturedAt: instant.nullable(),
});

/** Join the creator Run's purchase-specific commit item to its immutable preparation. */
export async function readPurchaseTraceImport(
  db: Database,
  purchaseId: string,
  member: LedgerPartyId | null,
) {
  const rows = await reportRows(
    db,
    importRow,
    sql`WITH creation AS (
      SELECT p.id, p."createdAt" AS booked, r.id AS "runId", r.shortcode AS run,
        CASE WHEN r.status=${runStatus.enum.completed} THEN r."endedAt" END AS ended,
        op."completedAt" AS committed,
        item->>'stableOrderId' AS order_key
      FROM "Purchase" p
      JOIN "Run" r ON r.id=p."runId" AND ${notDeleted("r")}
        AND (r."ledgerPartyId" IS NULL OR r."ledgerPartyId"=${member}::uuid)
      JOIN "RunOperation" op ON op."runId"=r.id
        AND op.kind=${"commit_purchase_import"} AND op.state=${"completed"}
        AND op."completedAt">=p."createdAt"
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(op.result->'items')='array' THEN op.result->'items' ELSE '[]'::jsonb END
      ) item
      WHERE p.id=${purchaseId}::uuid AND ${notDeleted("p")}
        AND item->>'purchaseId'=p.shortcode AND item->>'outcome'=${"created"}
      LIMIT 2
    )
    SELECT c.run, ${isoTimestampSql(sql`c.booked`)} AS "bookedAt",
      ${isoTimestampSql(sql`c.committed`)} AS "committedAt",
      ${isoTimestampSql(sql`CASE WHEN c.ended >= c.committed THEN c.ended END`)} AS "runCompletedAt",
      e.shortcode AS email, ${isoTimestampSql(sql`e."receivedAt"`)} AS "receivedAt",
      ${isoTimestampSql(sql`e."createdAt"`)} AS "capturedAt"
    FROM creation c
    LEFT JOIN "ImportPreparedOrder" prep ON prep."runId"=c."runId"
      AND prep."stableOrderId"=c.order_key AND prep."createdAt"<=c.booked
    LEFT JOIN LATERAL (
      WITH candidates AS (
        SELECT o."emailId", o.checksum, o."sourceKind", o."ledgerPartyId"
        FROM "SourceOrderObservation" o
        WHERE o."purchaseId"=c.id AND o."runId"=c."runId"
          AND o."sourceKind"=prep."sourceKind" AND o."sourceExternalKey"=prep."sourceExternalKey"
          AND o.checksum=prep."sourceChecksum" AND o."createdAt"<=c.committed
          AND o."sourceKind" IN (${importSourceKind.enum.mail_message}, ${importSourceKind.enum.mail_attachment})
        LIMIT 2
      )
      SELECT * FROM candidates WHERE (SELECT count(*) FROM candidates)=1
    ) original ON true
    LEFT JOIN "Email" e ON e.id=original."emailId" AND ${notDeleted("e")}
      AND original."ledgerPartyId"=e."ledgerPartyId" AND e."ledgerPartyId"=${member}::uuid
      AND ${currentMailSourceSql(sql`original`, sql`e`)}
    LIMIT 2`,
  );
  return rows.length === 1 ? rows[0] : undefined;
}

export type PurchaseTraceImport = Awaited<
  ReturnType<typeof readPurchaseTraceImport>
>;
