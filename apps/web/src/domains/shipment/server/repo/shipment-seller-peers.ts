import type { ShipmentEvidenceSource } from "@cubby/schemas/shipment-evidence";
import { shipmentPurpose } from "@cubby/schemas/shipment-fields";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { senderAddressSql } from "~/server/db/helpers/sender-address";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import type { DerivedWrite } from "~/server/generic/derived/repo/write-targets";

const SMS_KINDS_SQL = sql.raw(
  (["sms_export", "sms_message"] satisfies ShipmentEvidenceSource["kind"][])
    .map((kind) => `'${kind}'`)
    .join(","),
);

/**
 * Whether a write dropped the only name of what it used to reach: capture
 * records a bridge's old `captureId` but not its old `observationId`, and
 * nothing of a source capture's old `source`, which holds an SMS sender. A
 * deleted capture needs no case: its bridges must be deleted first.
 */
const lostItsPeers = (write: DerivedWrite) =>
  write.table === "ShipmentObservationCapture"
    ? write.columns.includes("observationId") ||
      (write.created === true && Boolean(write.previous?.captureId?.length))
    : write.table === "ShipmentSourceCapture" &&
      write.columns.includes("source");

/**
 * The unlinked incoming Shipments whose seller `writes` can change through
 * evidence they share, or null when a write no longer names them. Mirrors what
 * `shipmentSellerCtesSql` reads past a Shipment's own rows:
 * - every Shipment on a written capture, because a capture counts only while
 *   it cites one tracking number;
 * - every Shipment with a notice from a written capture's SMS or mail sender,
 *   because purchase-linked notices teach a sender's sellers.
 * Superseded observations still lead to their captures, so losing proof
 * reaches the same Shipments as gaining it.
 */
export async function shipmentSellerPeers(
  db: Database,
  writes: readonly DerivedWrite[],
  limit: number,
): Promise<string[] | null> {
  if (writes.some(lostItsPeers)) return null;
  const idsOf = (table: string) =>
    writes.flatMap((write) => (write.table === table ? write.ids : []));
  const previousCaptures = writes.flatMap((write) =>
    write.table === "ShipmentObservationCapture"
      ? (write.previous?.captureId ?? [])
      : [],
  );
  const { rows } = await unwrapDb(db).execute<{ id: string }>(sql`
    WITH written_shipments AS MATERIALIZED (
      SELECT unnest(${uuidArrayParam(idsOf("Shipment"))}) AS id
      UNION
      SELECT s.id FROM "Shipment" s
      WHERE s."purchaseId" = ANY(${uuidArrayParam(idsOf("Purchase"))})
    ),
    written_observations AS MATERIALIZED (
      SELECT unnest(${uuidArrayParam(idsOf("ShipmentObservation"))}) AS id
      UNION
      SELECT o.id FROM "ShipmentObservation" o
      WHERE o."shipmentId" = ANY(ARRAY(SELECT id FROM written_shipments))
    ),
    written_captures AS MATERIALIZED (
      SELECT unnest(${uuidArrayParam(idsOf("ShipmentSourceCapture"))}) AS id
      UNION
      SELECT unnest(${uuidArrayParam(previousCaptures)}) AS id
      UNION
      SELECT oc."captureId" FROM "ShipmentObservationCapture" oc
      WHERE oc.id = ANY(${uuidArrayParam(idsOf("ShipmentObservationCapture"))})
      UNION
      SELECT oc."captureId" FROM "ShipmentObservationCapture" oc
      WHERE oc."observationId" = ANY(ARRAY(SELECT id FROM written_observations))
    ),
    senders AS MATERIALIZED (
      SELECT DISTINCT
        CASE WHEN c.source->>'kind' IN (${SMS_KINDS_SQL})
          THEN c.source->>'sender' END AS sms,
        ${senderAddressSql(sql`e.sender`)} AS mail
      FROM "ShipmentSourceCapture" c
      LEFT JOIN "Email" e ON e.id = c."emailId"
      WHERE c.id = ANY(ARRAY(SELECT id FROM written_captures))
    ),
    captures AS MATERIALIZED (
      SELECT id FROM written_captures
      UNION
      SELECT c.id FROM "ShipmentSourceCapture" c
      WHERE EXISTS (SELECT 1 FROM senders WHERE sms IS NOT NULL)
        AND c.source->>'kind' IN (${SMS_KINDS_SQL})
        AND c.source->>'sender' = ANY(ARRAY(SELECT sms FROM senders WHERE sms IS NOT NULL))
      UNION
      SELECT c.id FROM "ShipmentSourceCapture" c
      WHERE c."emailId" = ANY(ARRAY(
        SELECT e.id FROM "Email" e
        WHERE ${notDeleted("e")}
          AND ${senderAddressSql(sql`e.sender`)} = ANY(ARRAY(SELECT mail FROM senders WHERE mail IS NOT NULL))
      ))
    )
    SELECT s.id::text AS id FROM "Shipment" s
    WHERE ${notDeleted("s")}
      AND s."purchaseId" IS NULL
      AND s.purpose = ${sqlEnumConstant(shipmentPurpose, "incoming")}
      AND s.id = ANY(ARRAY(
        SELECT o."shipmentId" FROM "ShipmentObservation" o
        WHERE o."supersededById" IS NULL
          AND o.id = ANY(ARRAY(
            SELECT oc."observationId" FROM "ShipmentObservationCapture" oc
            WHERE oc."captureId" = ANY(ARRAY(SELECT id FROM captures))
          ))
      ))
    LIMIT ${limit + 1}`);
  return rows.map((row) => row.id);
}
