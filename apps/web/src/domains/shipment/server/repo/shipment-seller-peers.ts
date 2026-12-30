import { decisionChannel, decisionKind } from "@cubby/schemas/field-provenance";
import type { ShipmentEvidenceSource } from "@cubby/schemas/shipment-evidence";
import { shipmentPurpose } from "@cubby/schemas/shipment-fields";
import { GENERIC_SENDER_ADDRESSES } from "@cubby/schemas/vendor-import-fields";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { tableDirtyCompute } from "~/server/db/derived-compute-names";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam, uuidArrayParam } from "~/server/db/helpers/query";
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
 * nothing of a source capture's old `source`, which holds an SMS sender, or a
 * Shipment's old `carrierId`. A deleted capture needs no case: its bridges
 * must be deleted first.
 */
const lostItsPeers = (write: DerivedWrite) =>
  write.table === "ShipmentObservationCapture"
    ? write.columns.includes("observationId") ||
      (write.created === true && Boolean(write.previous?.captureId?.length))
    : (write.table === "ShipmentSourceCapture" &&
        write.columns.includes("source")) ||
      (write.table === "Shipment" && write.columns.includes("carrierId"));

/**
 * Whether a written Shipment may be its carrier's first or last live one.
 * Every seller rule reads the set of carrier Vendors, so gaining or losing one
 * can change any unlinked Shipment. A Shipment whose own insert or delete is
 * still captured proves nothing about the set before: its drain comes later
 * and would in turn count this one as older.
 */
async function changesCarriers(db: Database, writes: readonly DerivedWrite[]) {
  const ids = writes.flatMap((write) =>
    write.table === "Shipment" &&
    (write.created || write.columns.includes("deletedAt"))
      ? write.ids
      : [],
  );
  if (!ids.length) return false;
  // includes-deleted: a written Shipment may be the one just deleted.
  const { rows } = await unwrapDb(db).execute<{ changed: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM unnest(${uuidArrayParam(ids)}) AS written(id)
      LEFT JOIN "Shipment" s ON s.id = written.id
      WHERE s.id IS NULL
        OR (s."carrierId" IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM "Shipment" other
          WHERE other."carrierId" = s."carrierId"
            AND ${notDeleted("other")}
            AND other.id <> ALL(${uuidArrayParam(ids)})
            AND NOT EXISTS (
              SELECT 1 FROM "DerivedDirtyTarget" d
              WHERE d.compute = ${tableDirtyCompute("Shipment")}
                AND d."entityId" = other.id
                AND (d.columns IS NULL OR d.columns && ARRAY['carrierId', 'deletedAt'])
            )
        ))
    ) AS changed`);
  return rows[0]?.changed ?? true;
}

/**
 * The unlinked incoming Shipments whose seller `writes` can change through
 * evidence they share, or null when a write no longer names them. Mirrors what
 * `shipmentSellerCtesSql` reads past a Shipment's own rows:
 * - every Shipment on a written capture, because a capture counts only while
 *   it cites one tracking number;
 * - every Shipment with a notice from a written capture's SMS or mail sender,
 *   because purchase-linked notices teach a sender's sellers;
 * - every Shipment with a notice or a receipt from a sender whose accepted
 *   orders the writes rebind, because those decide the sender's Vendor;
 * - every Shipment whose notice names an order a written receipt names.
 * Superseded observations still lead to their captures, so losing proof
 * reaches the same Shipments as gaining it.
 */
export async function shipmentSellerPeers(
  db: Database,
  writes: readonly DerivedWrite[],
  limit: number,
): Promise<string[] | null> {
  if (writes.some(lostItsPeers) || (await changesCarriers(db, writes)))
    return null;
  const idsOf = (table: string) =>
    writes.flatMap((write) => (write.table === table ? write.ids : []));
  const previousCaptures = writes.flatMap((write) =>
    write.table === "ShipmentObservationCapture"
      ? (write.previous?.captureId ?? [])
      : [],
  );
  const previousOrderKeys = writes.flatMap((write) =>
    write.table === "Email" ? (write.previous?.["orderKeys[*]"] ?? []) : [],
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
    -- A merge binds the absorbed Purchase's orders to the survivor, and a
    -- later merge repoints them, so read both ends of the redirect.
    written_purchases AS MATERIALIZED (
      SELECT unnest(${uuidArrayParam(idsOf("Purchase"))}) AS id
      UNION
      SELECT p.id FROM "Purchase" p
      WHERE p."vendorAccountId" = ANY(${uuidArrayParam(idsOf("VendorAccount"))})
    ),
    owners AS MATERIALIZED (
      SELECT id FROM written_purchases
      UNION
      SELECT e."mergedIntoId" FROM "Entity" e
      WHERE e."mergedIntoId" IS NOT NULL
        AND e.id = ANY(ARRAY(SELECT id FROM written_purchases))
    ),
    bound_purchases AS MATERIALIZED (
      SELECT id FROM owners
      UNION
      SELECT e.id FROM "Entity" e
      WHERE e."mergedIntoId" = ANY(ARRAY(SELECT id FROM owners))
    ),
    -- A reimport's Decision needs no write of its own here: it is recorded
    -- with the Purchase it names.
    order_observations AS MATERIALIZED (
      SELECT unnest(${uuidArrayParam(idsOf("SourceOrderObservation"))}) AS id
      UNION
      SELECT so.id FROM "SourceOrderObservation" so
      WHERE so."purchaseId" = ANY(ARRAY(SELECT id FROM bound_purchases))
      UNION
      SELECT (reimport.value->>'observationId')::uuid FROM "Decision" reimport
      WHERE reimport.channel = ${sqlEnumConstant(decisionChannel, "assignment")}
        AND reimport.field = 'reimport-purchase'
        AND reimport.kind = ${sqlEnumConstant(decisionKind, "set")}
        AND reimport.value->>'purchaseId' = ANY(ARRAY(SELECT id::text FROM bound_purchases))
    ),
    -- A generic address never proves a Vendor, and its mail is the largest.
    order_senders AS MATERIALIZED (
      SELECT DISTINCT ${senderAddressSql(sql`e.sender`)} AS address
      FROM "Email" e
      WHERE ${senderAddressSql(sql`e.sender`)} <> ALL(${textArrayParam([...GENERIC_SENDER_ADDRESSES])})
        AND e.id = ANY(ARRAY(
        SELECT so."emailId" FROM "SourceOrderObservation" so
        WHERE so.id = ANY(ARRAY(SELECT id FROM order_observations))
      ))
    ),
    -- Every key a written receipt had or has, and the only key of each
    -- receipt from a rebound sender.
    order_keys AS MATERIALIZED (
      SELECT unnest(${textArrayParam(previousOrderKeys)}) AS key
      UNION
      SELECT jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(e."orderKeys") = 'array' THEN e."orderKeys" ELSE '[]'::jsonb END
      )
      FROM "Email" e
      WHERE e.id = ANY(${uuidArrayParam(idsOf("Email"))})
      UNION
      SELECT e."orderKeys"->>0 FROM "Email" e
      WHERE ${notDeleted("e")}
        AND ${senderAddressSql(sql`e.sender`)} = ANY(ARRAY(SELECT address FROM order_senders WHERE address IS NOT NULL))
        AND e."orderKeys" = jsonb_build_array(e."orderKeys"->0)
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
          AND ${senderAddressSql(sql`e.sender`)} = ANY(ARRAY(
            SELECT mail FROM senders WHERE mail IS NOT NULL
            UNION
            SELECT address FROM order_senders WHERE address IS NOT NULL
          ))
      ))
      UNION
      SELECT c.id FROM "ShipmentSourceCapture" c
      WHERE c."emailId" = ANY(ARRAY(
        SELECT e.id FROM "Email" e
        WHERE ${notDeleted("e")}
          AND jsonb_typeof(e."orderKeys") = 'array'
          AND e."orderKeys" ?| ARRAY(SELECT key FROM order_keys)
          AND e."orderKeys" = jsonb_build_array(e."orderKeys"->0)
      ))
    )
    SELECT s.id::text AS id FROM "Shipment" s
    WHERE ${notDeleted("s")}
      AND s."purchaseId" IS NULL
      AND s.purpose = ${sqlEnumConstant(shipmentPurpose, "incoming")}
      AND (s."orderId" = ANY(ARRAY(SELECT key FROM order_keys))
        OR s.id = ANY(ARRAY(
          SELECT o."shipmentId" FROM "ShipmentObservation" o
          WHERE o."supersededById" IS NULL
            AND o.id = ANY(ARRAY(
              SELECT oc."observationId" FROM "ShipmentObservationCapture" oc
              WHERE oc."captureId" = ANY(ARRAY(SELECT id FROM captures))
            ))
        )))
    LIMIT ${limit + 1}`);
  return rows.map((row) => row.id);
}
