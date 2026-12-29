import { shipmentCarrierFamily } from "@cubby/schemas/shipment-fields";
import { sql, type SQL } from "drizzle-orm";

import {
  shopCheckoutPayloadKeys,
  shopTrackingCandidateSql,
} from "~/domains/shipment/server/policy/carrier-notification";
import { carrierFamilyName } from "~/domains/shipment/server/repo/carrier-recognition";
import { shipmentTrackingKeySql } from "~/domains/shipment/server/repo/shipment-identity-sql";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam } from "~/server/db/helpers/query";
import { shopOrder } from "~/server/db/schema";

const carrierAliases = JSON.stringify(
  Object.fromEntries(
    [
      ...shipmentCarrierFamily.options,
      "United Parcel Service",
      "Federal Express",
      "FedEx Ground",
      "United States Postal Service",
      "U.S. Postal Service",
      "LaserShip",
      "Amazon Logistics",
      "Swiship",
      "Cirro",
      "DHL Express",
      "DHL eCommerce",
    ].map((name) => [
      name.toLowerCase().replace(/[^a-z0-9]/gu, ""),
      carrierFamilyName(name),
    ]),
  ),
);

function knownCarrierSql(value: SQL) {
  return sql`(${carrierAliases}::jsonb->>regexp_replace(lower(${value}), '[^a-z0-9]', '', 'g'))`;
}

function optionalJsonTypeSql(value: SQL, type: "object" | "array" | "string") {
  return sql`coalesce(jsonb_typeof(${value}), 'null') IN (${type}, 'null')`;
}

function nonBlankTextSql(value: SQL) {
  return sql`CASE WHEN jsonb_typeof(${value}) = 'string'
    THEN nullif(regexp_replace(${value} #>> '{}', '^[[:space:]]+|[[:space:]]+$', '', 'g'), '') END`;
}

/** Match the eventFields object read by shopShipmentCaptures. */
function validShopEventSql(event: SQL) {
  const id = sql`${event}->'id'`;
  const numericId = sql`(${id} #>> '{}')::numeric`;
  const tracking = sql`${event}->'tracking'`;
  const textFields = [
    "tracking_number",
    "tracking_url",
    "carrier",
    "type",
    "status",
    "delivery_status",
    "occurred_at",
    "updated_at",
    "description",
  ];

  return sql`jsonb_typeof(${event}) = 'object'
    AND (CASE WHEN jsonb_typeof(${id}) = ${"number"}
      THEN ${numericId} BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}
        AND ${numericId} = trunc(${numericId})
      ELSE ${optionalJsonTypeSql(id, "string")} END)
    AND ${optionalJsonTypeSql(tracking, "object")}
    AND ${optionalJsonTypeSql(sql`${tracking}->'number'`, "string")}
    AND ${optionalJsonTypeSql(sql`${tracking}->'carrier'`, "string")}
    AND ${sql.join(
      textFields.map((field) =>
        optionalJsonTypeSql(sql`${event}->${field}::text`, "string"),
      ),
      sql` AND `,
    )}`;
}

/** Shop list membership derived from the retained payload and its parcel evidence. */
export function shopTrackingEvidenceSql(): SQL<boolean> {
  const raw = shopOrder.rawPayload;
  const events = sql`${raw}->'fulfillment'->'events'`;
  const parentNumber = nonBlankTextSql(sql`${raw}->'tracking_number'`);
  const directPurchase = shopOrder.linkedPurchaseId;
  const eventCarrier = sql`coalesce(
    ${nonBlankTextSql(sql`event.value->'carrier'`)},
    ${nonBlankTextSql(sql`event.value->'tracking'->'carrier'`)},
    CASE WHEN parcel.number = ${parentNumber} THEN ${nonBlankTextSql(sql`${raw}->'carrier'`)} END
  )`;
  const captureCarrier = sql`capture.source->>'carrierName'`;
  const knownSeller = knownCarrierSql(sql`${shopOrder.sellerName}`);

  return sql<boolean>`(CASE WHEN
    ${shopTrackingCandidateSql(sql`"ShopOrder"`, sql`${knownSeller} IS NOT NULL`)}
    AND jsonb_typeof(${raw}) = 'object'
    AND ${optionalJsonTypeSql(sql`${raw}->'fulfillment'`, "object")}
    AND ${optionalJsonTypeSql(events, "array")}
    AND ${optionalJsonTypeSql(sql`${raw}->'tracking_number'`, "string")}
    AND ${shopOrder.orderStatusToken} IS NULL
    AND ${shopOrder.lineSum} IS NULL
    AND ${shopOrder.unitemizedDelta} IS NULL
    AND ${shopOrder.financialChecksum} IS NULL
    AND NOT (
      jsonb_strip_nulls(${raw}) ?| ${textArrayParam([
        ...shopCheckoutPayloadKeys.filter((key) => key !== "totals"),
        "order_name",
        "shopify_order_id",
        "payment_status",
      ])}
    )
    AND coalesce(${raw}->'totals', 'null'::jsonb) IN ('null'::jsonb, '[]'::jsonb)
    AND NOT EXISTS (
      -- Shop's merchant order number can also be printed as a name or label.
      SELECT 1 FROM (VALUES (${raw}->>'name'), (${raw}->>'label')) AS printed(value)
      WHERE printed.value ~* '^[[:space:]]*(order[[:space:]]*)?#?[[:space:]]*[A-Z0-9][A-Z0-9-]{2,39}[[:space:]]*$'
        AND printed.value ~ '[0-9]{3}'
    )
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
        CASE WHEN ${validShopEventSql(sql`event.value`)}
          AND char_length(parcel.number) <= 300
          THEN ${shipmentTrackingKeySql(sql`parcel.number`)} END AS tracking_key,
        coalesce(${knownCarrierSql(eventCarrier)}, lower(${eventCarrier})) AS carrier
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${events}) = 'array' AND ${events} <> '[]'::jsonb
        THEN ${events} ELSE jsonb_build_array(${raw}) END) AS event(value)
      CROSS JOIN LATERAL (SELECT coalesce(
        ${nonBlankTextSql(sql`event.value->'tracking_number'`)},
        ${nonBlankTextSql(sql`event.value->'tracking'->'number'`)},
        ${parentNumber}
      ) AS number) parcel
    ), live_captures AS (
      SELECT
        ${shipmentTrackingKeySql(sql`capture.source->>'trackingNumber'`)} AS tracking_key,
        coalesce(${knownCarrierSql(captureCarrier)}, lower(${captureCarrier})) AS carrier,
        parcel."purchaseId" AS purchase_id
      FROM "ShipmentSourceCapture" capture
      JOIN LATERAL (
        -- Repeated observations can retain the new capture through the junction.
        SELECT link."observationId"
        FROM "ShipmentObservationCapture" link WHERE link."captureId" = capture.id
        UNION
        SELECT original.id
        FROM "ShipmentObservation" original
        WHERE original."sourceCaptureId" = capture.id AND original."supersededById" IS NULL
      ) observations ON true
      JOIN "ShipmentObservation" observation ON observation.id = observations."observationId"
        AND observation."supersededById" IS NULL
      JOIN "Shipment" parcel ON parcel.id = observation."shipmentId" AND ${notDeleted("parcel")}
      WHERE capture."shopOrderId" = ${shopOrder.id}
    )
    SELECT EXISTS (SELECT 1 FROM current_parcels) AND NOT EXISTS (
      SELECT 1 FROM current_parcels current_parcel
      LEFT JOIN live_captures capture ON capture.tracking_key = current_parcel.tracking_key
        AND (current_parcel.carrier IS NULL OR current_parcel.carrier = capture.carrier)
      WHERE capture.tracking_key IS NULL
        OR (${directPurchase} IS NOT NULL AND capture.purchase_id IS DISTINCT FROM ${directPurchase})
    )
  ) ELSE false END)`;
}
