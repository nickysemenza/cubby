import { sql, type SQL } from "drizzle-orm";

import { shopTrackingOnlyPayloadSql } from "~/domains/shipment/server/policy/carrier-notification";
import { shipmentTrackingKeySql } from "~/domains/shipment/server/repo/shipment-identity-sql";
import { notDeleted } from "~/server/db/helpers/predicates";
import { shopOrder } from "~/server/db/schema";

function nonBlankTextSql(value: SQL) {
  return sql`CASE WHEN jsonb_typeof(${value}) = 'string'
    THEN nullif(regexp_replace(${value} #>> '{}', '^[[:space:]]+|[[:space:]]+$', '', 'g'), '') END`;
}

/** Shop list membership derived from the retained payload and its parcel evidence. */
export function shopTrackingEvidenceSql(): SQL<boolean> {
  const raw = shopOrder.rawPayload;
  const events = sql`${raw}->'fulfillment'->'events'`;
  const parentNumber = nonBlankTextSql(sql`${raw}->'tracking_number'`);
  const directPurchase = shopOrder.linkedPurchaseId;

  return sql<boolean>`(CASE WHEN
    ${shopTrackingOnlyPayloadSql(sql`"ShopOrder"`)}
    AND jsonb_typeof(${raw}) = 'object'
    AND ${shopOrder.orderStatusToken} IS NULL
    AND ${shopOrder.lineSum} IS NULL
    AND ${shopOrder.unitemizedDelta} IS NULL
    AND ${shopOrder.financialChecksum} IS NULL
    AND NOT (${raw} ?| ARRAY['order_name', 'shopify_order_id', 'payment_status'])
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_path_query(${raw}, 'strict $.**.line_items', '{}'::jsonb, true) AS item_list(value)
      WHERE item_list.value NOT IN ('[]'::jsonb, 'null'::jsonb)
    )
    AND (${directPurchase} IS NULL OR EXISTS (
      SELECT 1 FROM "Purchase" p WHERE p.id = ${directPurchase} AND ${notDeleted("p")}
    ))
  THEN (
    WITH current_parcels AS (
      -- Follow shopShipmentCaptures: prefer fulfillment events and fall back to
      -- the parent's number when an event doesn't state one.
      SELECT DISTINCT
        ${shipmentTrackingKeySql(sql`parcel.number`)} AS tracking_key,
        upper(coalesce(
          ${nonBlankTextSql(sql`event.value->'carrier'`)},
          ${nonBlankTextSql(sql`event.value->'tracking'->'carrier'`)},
          CASE WHEN parcel.number = ${parentNumber} THEN ${nonBlankTextSql(sql`${raw}->'carrier'`)} END
        )) AS carrier
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${events}) = 'array' AND ${events} <> '[]'::jsonb
        THEN ${events} ELSE jsonb_build_array(${raw}) END) AS event(value)
      CROSS JOIN LATERAL (SELECT coalesce(
        ${nonBlankTextSql(sql`event.value->'tracking_number'`)},
        ${nonBlankTextSql(sql`event.value->'tracking'->'number'`)},
        ${parentNumber}
      ) AS number) parcel
      WHERE parcel.number IS NOT NULL
    ), live_captures AS (
      SELECT
        ${shipmentTrackingKeySql(sql`capture.source->>'trackingNumber'`)} AS tracking_key,
        upper(trim(capture.source->>'carrierName')) AS carrier,
        parcel."purchaseId" AS purchase_id
      FROM "ShipmentSourceCapture" capture
      JOIN LATERAL (
        SELECT link."observationId"
        FROM "ShipmentObservationCapture" link WHERE link."captureId" = capture.id
        UNION
        SELECT original.id FROM "ShipmentObservation" original WHERE original."sourceCaptureId" = capture.id
      ) observations ON true
      JOIN "ShipmentObservation" observation ON observation.id = observations."observationId"
      JOIN "Shipment" parcel ON parcel.id = observation."shipmentId" AND ${notDeleted("parcel")}
      WHERE capture."shopOrderId" = ${shopOrder.id}
    )
    SELECT EXISTS (SELECT 1 FROM current_parcels) AND NOT EXISTS (
      SELECT 1 FROM current_parcels current_parcel
      LEFT JOIN live_captures capture ON capture.tracking_key = current_parcel.tracking_key
        AND (current_parcel.carrier IS NULL OR current_parcel.carrier = capture.carrier)
      WHERE capture.tracking_key IS NULL
        OR (${directPurchase} IS NOT NULL AND capture.purchase_id <> ${directPurchase})
    )
  ) ELSE false END)`;
}
