import type { ParcelCarrierCode } from "@cubby/schemas/parcel";
import type { ShipmentEvidenceSource } from "@cubby/schemas/shipment-evidence";
import { shipmentPurpose } from "@cubby/schemas/shipment-fields";
import {
  GENERIC_SENDER_ADDRESSES,
  vendorEmailSenderPolicies,
} from "@cubby/schemas/vendor-import-fields";
import { sql, type SQL } from "drizzle-orm";

import { acceptedOrderPurchasesSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  DERIVED_BROAD_ENTITY_ID,
  derivedWriteOpSchema,
} from "~/server/db/derived-write-schema";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam, uuidArrayParam } from "~/server/db/helpers/query";
import { outer } from "~/server/db/helpers/related";
import { shipment } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { derivedSink } from "~/server/generic/derived/repo/compute";

// Follow readSenderAttributions for member and learned addresses. Built once
// per materialization batch rather than correlated per row on every Shipment read.
const senderPolicy = vendorEmailSenderPolicies.valueType.enum;
const orderSendersCte = sql`
  SELECT address, (array_agg(DISTINCT v.id))[1] AS seller
  FROM "Vendor" v
  CROSS JOIN LATERAL unnest(v."orderEmailSenders") address
  LEFT JOIN (
    SELECT DISTINCT lower(trim(coalesce(substring(m.sender from '<([^>]+)>'), m.sender))) AS sender,
      p."vendorId"
    FROM ${acceptedOrderPurchasesSql} src
    JOIN "Email" m ON m.id = src."emailId" AND ${notDeleted("m")}
      AND m.checksum = src.checksum AND m."ledgerPartyId" = src."ledgerPartyId"
    JOIN "Purchase" p ON p.id = src."boundPurchaseId" AND ${notDeleted("p")}
    LEFT JOIN "VendorAccount" a ON a.id = p."vendorAccountId" AND ${notDeleted("a")}
    WHERE a."ledgerPartyId" IS NULL OR a."ledgerPartyId" = m."ledgerPartyId"
  ) proof ON proof.sender = address
  WHERE ${notDeleted("v")} AND address <> ALL(${textArrayParam([...GENERIC_SENDER_ADDRESSES])})
  GROUP BY address
  HAVING count(DISTINCT v.id) = 1
    AND bool_and(coalesce(v."orderEmailSenderPolicies"->>address, ${senderPolicy.confirmed}) = ${senderPolicy.confirmed}
      OR (v."orderEmailSenderPolicies"->>address = ${senderPolicy.learned} AND proof."vendorId" IS NOT NULL))
    AND bool_and(proof."vendorId" IS NULL OR proof."vendorId" = v.id)
    AND NOT bool_or(v.id IN (
      SELECT sh."carrierId" FROM "Shipment" sh WHERE sh."carrierId" IS NOT NULL AND ${notDeleted("sh")}
    ))
`;

const smsKinds = [
  "sms_export",
  "sms_message",
] satisfies ShipmentEvidenceSource["kind"][];
const fedexLabel = sql`substring(c."searchText" from 'FEDEX:(?:A|YOUR)PACKAGEFROM([A-Z0-9.]+?)(?:WASDELIVERED|ISOUTFORDELIVERY)')`;
const fedexNotice = (tracking: SQL) => sql`
  c.source->>'kind' = ANY(${textArrayParam(smsKinds)}) AND c.source->>'sender' = '46339'
  AND ${tracking} ~ '^[0-9]{12,22}$'
  AND position('FEDEX.COM/T/' || ${tracking} || '/' in c."searchText") > 0
  AND c."searchText" NOT LIKE '%FEDEX.COM/T/%FEDEX.COM/T/%'
  AND c."searchText" NOT LIKE '%PACKAGEFROM%PACKAGEFROM%'`;

const fedexSellersCte = sql`
  SELECT proof.label, proof.seller
  FROM (
    SELECT ${fedexLabel} AS label, (array_agg(DISTINCT p."vendorId"))[1] AS seller
    FROM "Shipment" sh
    JOIN "Purchase" p ON p.id = sh."purchaseId" AND ${notDeleted("p")}
    JOIN "ShipmentObservation" o ON o."shipmentId" = sh.id AND o."supersededById" IS NULL
    JOIN "ShipmentObservationCapture" oc ON oc."observationId" = o.id
    JOIN "ShipmentSourceCapture" c ON c.id = oc."captureId"
    WHERE ${notDeleted("sh")} AND sh.purpose = ${shipmentPurpose.enum.incoming}
      AND ${fedexNotice(sql`sh."trackingNumber"`)}
    GROUP BY 1
    HAVING count(DISTINCT p.id) >= 2 AND count(DISTINCT p."vendorId") = 1
      AND bool_and(p."vendorId" IS NOT NULL AND p."vendorId" IS DISTINCT FROM sh."carrierId")
  ) proof
  JOIN "Vendor" v ON v.id = proof.seller AND ${notDeleted("v")}
  WHERE proof.label IN (upper(replace(v.name, ' ', '')), 'THE' || upper(replace(v.name, ' ', '')),
    regexp_replace(upper(rtrim(v.website, '/')), '^HTTPS://(WWW[.])?', ''))
`;

const orderSendersMapSql = sql`coalesce(
  (SELECT jsonb_object_agg(address, seller) FROM (${orderSendersCte}) senders),
  '{}'::jsonb
)`;

const fedexSellersMapSql = sql`coalesce(
  (SELECT jsonb_object_agg(label, seller) FROM (${fedexSellersCte}) fedex_sellers),
  '{}'::jsonb
)`;

const liveShipmentSellerIdSql = sql`CASE
  WHEN ${outer(shipment.purchaseId)} IS NOT NULL THEN (
    SELECT p."vendorId" FROM "Purchase" p
    WHERE p.id = ${outer(shipment.purchaseId)} AND ${notDeleted("p")}
  )
  WHEN ${outer(shipment.purpose)} = ${shipmentPurpose.enum.incoming} THEN (
    SELECT (array_agg(DISTINCT candidate.id))[1]
    FROM "ShipmentObservation" o
    JOIN "ShipmentObservationCapture" oc ON oc."observationId" = o.id
    JOIN "ShipmentSourceCapture" c ON c.id = oc."captureId"
    LEFT JOIN "ShopOrder" so ON so.id = c."shopOrderId" AND ${notDeleted("so")}
    LEFT JOIN "Email" e ON e.id = c."emailId" AND ${notDeleted("e")}
    CROSS JOIN LATERAL (
      SELECT lower(trim(coalesce(substring(e.sender from '<([^>]+)>'),e.sender))) AS sender
    ) mail
    CROSS JOIN LATERAL (
      SELECT so."vendorId" AS id WHERE so."vendorId" IS NOT NULL AND so."vendorId" IS DISTINCT FROM ${outer(shipment.carrierId)}
      UNION ALL
      SELECT (${orderSendersMapSql} ->> mail.sender)::uuid
      WHERE e.checksum = c.checksum
        AND length(${outer(shipment.trackingNumber)}) >= 8
        AND position(${outer(shipment.trackingNumber)} in c."searchText") > 0
        AND coalesce(e.subject, '') !~* '(shipping label|return label|you sold)'
      UNION ALL
      SELECT nullif((${fedexSellersMapSql} ->> ${fedexLabel})::uuid, ${outer(shipment.carrierId)})
      WHERE ${fedexNotice(outer(shipment.trackingNumber))}
      UNION ALL
      SELECT unnest(ARRAY(
        SELECT v.id FROM "Vendor" v
        WHERE ${notDeleted("v")} AND lower(rtrim(v.website, '/')) IN ('https://amazon.com','https://www.amazon.com')
      ))
      WHERE (
          (mail.sender IN ('shipment-tracking@amazon.com','order-update@amazon.com','ship-confirm@amazon.com')
            AND c."searchText" ~ '[0-9]{3}-[0-9]{7}-[0-9]{7}')
          OR (c.source->>'kind' = ${"carrier_api" satisfies ShipmentEvidenceSource["kind"]} AND c.source->>'provider' = ${"parcel" satisfies Extract<ShipmentEvidenceSource, { kind: "carrier_api" }>["provider"]}
            AND c.source->>'carrierCode' = ${"amzlus" satisfies ParcelCarrierCode}
            AND ${outer(shipment.orderId)} ~ '^[0-9]{3}-[0-9]{7}-[0-9]{7}$'
            AND c.source->>'trackingNumber' = ${outer(shipment.orderId)}
            AND EXISTS (
              SELECT 1 FROM "Email" receipt
              WHERE ${notDeleted("receipt")} AND receipt."mailKeysChecksum" = receipt.checksum
                AND jsonb_typeof(receipt."orderKeys") = 'array'
                AND receipt."orderKeys" @> jsonb_build_array(${outer(shipment.orderId)})
                AND receipt."orderKeys" = jsonb_build_array(${outer(shipment.orderId)})
                AND c.source->>'externalAccountKey' = 'parcel:' || receipt."ledgerPartyId"::text
                AND lower(trim(coalesce(substring(receipt.sender from '<([^>]+)>'),receipt.sender))) = 'auto-confirm@amazon.com'
            ))
          OR (mail.sender = 'auto-confirm@amazon.com' AND e.checksum = c.checksum
            AND e.subject ~* '^(Your stuff arrived: Get your pickup code|Amazon@.+: [0-9]+ packages? (has|have) arrived)$'
            AND length(${outer(shipment.trackingNumber)}) >= 8
            AND position(${outer(shipment.trackingNumber)} in c."searchText") > 0)
          OR (mail.sender IN ('track@packagetrackr.com','team@packagetrackr.com')
            AND e.subject ~* '^(Packagetrackr: Update [[][^]]+[]] of |RE: Your )Amazon[.]com order ')
        )
    ) candidate
    WHERE o."shipmentId" = ${outer(shipment.id)} AND o."supersededById" IS NULL
      AND candidate.id IS NOT NULL
    HAVING count(DISTINCT candidate.id) = 1
  )
END`;

const SHIPMENT_SELLER_DIRTY_COMPUTES = sql`
  'sweep:shipment.seller',
  'shipment.seller',
  'table:Shipment',
  'table:ShipmentObservation',
  'table:Purchase',
  'table:ShopOrder',
  'table:Email',
  'table:Vendor'
`;

const DERIVED_BROAD_ENTITY_ID_SQL = sql.raw(
  `'${DERIVED_BROAD_ENTITY_ID}'::uuid`,
);
const DERIVED_DELETE_OP_SQL = sqlEnumConstant(derivedWriteOpSchema, "delete");
const SHIPMENT_INCOMING_PURPOSE_SQL = sqlEnumConstant(
  shipmentPurpose,
  "incoming",
);

const SHIPMENT_SELLER_DIRTY_SQL = sql`EXISTS (
  SELECT 1 FROM "DerivedDirtyTarget" d
  WHERE d.compute = 'sweep:shipment.seller'
    OR (
      d."entityId" = ${DERIVED_BROAD_ENTITY_ID_SQL}
      AND d.compute IN (${SHIPMENT_SELLER_DIRTY_COMPUTES})
    )
    OR (
      d.compute IN ('shipment.seller', 'table:Shipment')
      AND d."entityId" = ${outer(shipment.id)}
    )
    OR (
      d.compute = 'table:Purchase'
      AND ${outer(shipment.purchaseId)} IS NOT NULL
      AND d."entityId" = ${outer(shipment.purchaseId)}
    )
    OR (
      ${outer(shipment.purchaseId)} IS NULL
      AND ${outer(shipment.purpose)} = ${SHIPMENT_INCOMING_PURPOSE_SQL}
      AND (
        (
          d.compute = 'table:ShipmentObservation'
          AND (
            EXISTS (
              SELECT 1 FROM "ShipmentObservation" so
              WHERE so.id = d."entityId"
                AND so."shipmentId" = ${outer(shipment.id)}
            )
            OR coalesce(d.previous->'shipmentId', '[]'::jsonb) ? (${outer(shipment.id)})::text
            OR d.op = ${DERIVED_DELETE_OP_SQL}
          )
        )
        OR d.compute IN ('table:ShopOrder', 'table:Email', 'table:Vendor')
      )
    )
)`;

/**
 * Hot-read reference to the materialized seller Vendor ID on `"Shipment"`.
 * Reads `"Shipment"."resolvedSellerVendorId"` in O(1) when `"DerivedDirtyTarget"`
 * has no pending seller inputs, falling back to live resolution while dirty.
 */
export const shipmentSellerIdSql = sql`CASE
  WHEN NOT (${SHIPMENT_SELLER_DIRTY_SQL}) THEN ${outer(shipment.resolvedSellerVendorId)}
  ELSE (${liveShipmentSellerIdSql})
END`;

/**
 * Recompute and materialize `Shipment.resolvedSellerVendorId` for the given
 * Shipment IDs (or all live Shipments when `shipmentIds` is omitted).
 * Evaluates `orderSenders`, `fedexSellers`, and Amazon storefront lookup ONCE per batch.
 */
export async function refreshShipmentSellers(
  db: Database | DrizzleTransaction,
  shipmentIds?: readonly string[],
): Promise<number> {
  if (shipmentIds && shipmentIds.length === 0) return 0;
  const scopeFilter = shipmentIds
    ? sql`AND s.id = ANY(${uuidArrayParam(shipmentIds)})`
    : sql``;
  const result = await unwrapDb(db).execute<{ id: string }>(sql`
    WITH scoped AS MATERIALIZED (
      SELECT s.id, s."purchaseId", s.purpose, s."carrierId", s."trackingNumber", s."orderId"
      FROM "Shipment" s
      WHERE ${notDeleted("s")}
        ${scopeFilter}
    ),
    order_senders AS MATERIALIZED (
      ${orderSendersCte}
    ),
    fedex_sellers AS MATERIALIZED (
      ${fedexSellersCte}
    ),
    amazon_vendors AS MATERIALIZED (
      SELECT v.id
      FROM "Vendor" v
      WHERE ${notDeleted("v")}
        AND lower(rtrim(v.website, '/')) IN ('https://amazon.com', 'https://www.amazon.com')
    ),
    incoming_candidates AS (
      SELECT
        s.id AS shipment_id,
        candidate.id AS vendor_id
      FROM scoped s
      JOIN "ShipmentObservation" o ON o."shipmentId" = s.id AND o."supersededById" IS NULL
      JOIN "ShipmentObservationCapture" oc ON oc."observationId" = o.id
      JOIN "ShipmentSourceCapture" c ON c.id = oc."captureId"
      LEFT JOIN "ShopOrder" so ON so.id = c."shopOrderId" AND ${notDeleted("so")}
      LEFT JOIN "Email" e ON e.id = c."emailId" AND ${notDeleted("e")}
      CROSS JOIN LATERAL (
        SELECT lower(trim(coalesce(substring(e.sender from '<([^>]+)>'), e.sender))) AS sender
      ) mail
      LEFT JOIN order_senders os ON os.address = mail.sender
      LEFT JOIN fedex_sellers fs ON fs.label = ${fedexLabel}
      CROSS JOIN LATERAL (
        SELECT so."vendorId" AS id
        WHERE so."vendorId" IS NOT NULL AND so."vendorId" IS DISTINCT FROM s."carrierId"
        UNION ALL
        SELECT os.seller AS id
        WHERE os.seller IS NOT NULL
          AND e.checksum = c.checksum
          AND length(s."trackingNumber") >= 8
          AND position(s."trackingNumber" in c."searchText") > 0
          AND coalesce(e.subject, '') !~* '(shipping label|return label|you sold)'
        UNION ALL
        SELECT nullif(fs.seller, s."carrierId") AS id
        WHERE fs.seller IS NOT NULL AND ${fedexNotice(sql`s."trackingNumber"`)}
        UNION ALL
        SELECT av.id
        FROM amazon_vendors av
        WHERE (
          (mail.sender IN ('shipment-tracking@amazon.com','order-update@amazon.com','ship-confirm@amazon.com')
            AND c."searchText" ~ '[0-9]{3}-[0-9]{7}-[0-9]{7}')
          OR (c.source->>'kind' = ${"carrier_api" satisfies ShipmentEvidenceSource["kind"]}
            AND c.source->>'provider' = ${"parcel" satisfies Extract<ShipmentEvidenceSource, { kind: "carrier_api" }>["provider"]}
            AND c.source->>'carrierCode' = ${"amzlus" satisfies ParcelCarrierCode}
            AND s."orderId" ~ '^[0-9]{3}-[0-9]{7}-[0-9]{7}$'
            AND c.source->>'trackingNumber' = s."orderId"
            AND EXISTS (
              SELECT 1 FROM "Email" receipt
              WHERE ${notDeleted("receipt")} AND receipt."mailKeysChecksum" = receipt.checksum
                AND jsonb_typeof(receipt."orderKeys") = 'array'
                AND receipt."orderKeys" @> jsonb_build_array(s."orderId")
                AND receipt."orderKeys" = jsonb_build_array(s."orderId")
                AND c.source->>'externalAccountKey' = 'parcel:' || receipt."ledgerPartyId"::text
                AND lower(trim(coalesce(substring(receipt.sender from '<([^>]+)>'), receipt.sender))) = 'auto-confirm@amazon.com'
            ))
          OR (mail.sender = 'auto-confirm@amazon.com' AND e.checksum = c.checksum
            AND e.subject ~* '^(Your stuff arrived: Get your pickup code|Amazon@.+: [0-9]+ packages? (has|have) arrived)$'
            AND length(s."trackingNumber") >= 8
            AND position(s."trackingNumber" in c."searchText") > 0)
          OR (mail.sender IN ('track@packagetrackr.com','team@packagetrackr.com')
            AND e.subject ~* '^(Packagetrackr: Update [[][^]]+[]] of |RE: Your )Amazon[.]com order ')
        )
      ) candidate
      WHERE s."purchaseId" IS NULL
        AND s.purpose = ${shipmentPurpose.enum.incoming}
        AND candidate.id IS NOT NULL
    ),
    incoming_resolved AS (
      SELECT shipment_id, (array_agg(DISTINCT vendor_id))[1] AS vendor_id
      FROM incoming_candidates
      GROUP BY shipment_id
      HAVING count(DISTINCT vendor_id) = 1
    ),
    computed AS (
      SELECT
        s.id,
        CASE
          WHEN s."purchaseId" IS NOT NULL THEN p."vendorId"
          WHEN s.purpose = ${shipmentPurpose.enum.incoming} THEN ir.vendor_id
          ELSE NULL::uuid
        END AS seller_id
      FROM scoped s
      LEFT JOIN "Purchase" p ON p.id = s."purchaseId" AND ${notDeleted("p")}
      LEFT JOIN incoming_resolved ir ON ir.shipment_id = s.id
    )
    UPDATE "Shipment" target
    SET "resolvedSellerVendorId" = c.seller_id
    FROM computed c
    WHERE target.id = c.id
      AND target."resolvedSellerVendorId" IS DISTINCT FROM c.seller_id
    RETURNING target.id
  `);
  return result.rows.length;
}

export const shipmentSellerSink = derivedSink({
  preparationBatchSize: 200,
  prepare: async (_db, ids) => ids,
  publish: async (tx, ids) => {
    await refreshShipmentSellers(tx, ids);
  },
});
