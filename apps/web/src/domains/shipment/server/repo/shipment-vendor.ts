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
import { DERIVED_BROAD_ENTITY_ID } from "~/server/db/derived-write-schema";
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
  'table:ShipmentObservationCapture',
  'table:ShipmentSourceCapture',
  'table:Purchase',
  'table:ShopOrder',
  'table:Email',
  'table:Vendor'
`;

const DERIVED_BROAD_ENTITY_ID_SQL = sql.raw(
  `'${DERIVED_BROAD_ENTITY_ID}'::uuid`,
);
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
            d.columns IS NULL
            OR d.columns && ARRAY['shipmentId', 'sourceCaptureId', 'supersededById']::text[]
          )
        )
        OR d.compute IN (
          'table:ShipmentObservationCapture',
          'table:ShipmentSourceCapture',
          'table:ShopOrder',
          'table:Email',
          'table:Vendor'
        )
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

export const SHIPMENT_MULTIPLE_MERCHANTS_KEY = "__multiple_merchants__";
export const SHIPMENT_MULTIPLE_MERCHANTS_LABEL = "Multiple merchants";

/**
 * Distinct live merchant Vendors associated with a Shipment across both direct
 * seller evidence (direct Purchase link or unlinked incoming capture) and
 * item-level Purchase links (`ShipmentItem -> Expense -> Purchase`).
 */
const shipmentMerchantEvidenceSql = sql`
  SELECT DISTINCT v.id, v.shortcode, v.name
  FROM (
    SELECT (${shipmentSellerIdSql}) AS vendor_id
    UNION ALL
    SELECT p2."vendorId" AS vendor_id
    FROM "ShipmentItem" si
    JOIN "Expense" ex ON ex.id = si."expenseId" AND ${notDeleted("ex")}
    JOIN "Purchase" p2 ON p2.id = ex."purchaseId" AND ${notDeleted("p2")}
    WHERE si."shipmentId" = ${outer(shipment.id)}
      AND p2."vendorId" IS NOT NULL
  ) ev
  JOIN "Vendor" v ON v.id = ev.vendor_id AND ${notDeleted("v")}
`;

/**
 * Additive merchant grouping key for a Shipment:
 * - single live merchant -> that Vendor's shortcode
 * - multiple distinct live merchants -> {@link SHIPMENT_MULTIPLE_MERCHANTS_KEY}
 * - no resolved merchant -> NULL (unresolved)
 */
export const shipmentMerchantGroupKeySql = sql<string | null>`(
  SELECT CASE
    WHEN count(*) = 1 THEN min(m.shortcode)
    WHEN count(*) > 1 THEN ${SHIPMENT_MULTIPLE_MERCHANTS_KEY}::text
    ELSE NULL::text
  END
  FROM (${shipmentMerchantEvidenceSql}) m
)`;

/**
 * Nullable single-merchant shortcode projection for Shipment list/detail reads.
 * Multi-merchant Shipments project NULL here so `vendorId` stays a valid Vendor
 * shortcode while `vendorName` renders {@link SHIPMENT_MULTIPLE_MERCHANTS_LABEL}.
 */
export const shipmentSingleMerchantShortcodeSql = sql<string | null>`(
  SELECT CASE
    WHEN count(*) = 1 THEN min(m.shortcode)
    ELSE NULL::text
  END
  FROM (${shipmentMerchantEvidenceSql}) m
)`;

/**
 * Display merchant name for a Shipment across direct and item Purchase evidence:
 * single merchant name, {@link SHIPMENT_MULTIPLE_MERCHANTS_LABEL}, or NULL.
 */
export const shipmentMerchantNameSql = sql<string | null>`(
  SELECT CASE
    WHEN count(*) = 1 THEN min(m.name)
    WHEN count(*) > 1 THEN ${SHIPMENT_MULTIPLE_MERCHANTS_LABEL}::text
    ELSE NULL::text
  END
  FROM (${shipmentMerchantEvidenceSql}) m
)`;

/** Whether a Shipment combines more than one distinct live merchant Vendor. */
export const shipmentHasMultipleMerchantsSql = sql<boolean>`(
  SELECT count(*) > 1
  FROM (${shipmentMerchantEvidenceSql}) m
)`;

/** Distinct count of live merchant Vendors associated with a Shipment. */
export const shipmentMerchantCountSql = sql<number>`(
  SELECT count(*)::int
  FROM (${shipmentMerchantEvidenceSql}) m
)`;

/**
 * Nullable single-merchant Vendor UUID across direct and item Purchase evidence.
 * Returns the live Vendor ID only when a Shipment resolves to exactly one merchant.
 */
export const shipmentSingleMerchantIdSql = sql<string | null>`(
  SELECT CASE
    WHEN count(*) = 1 THEN (array_agg(m.id))[1]
    ELSE NULL::uuid
  END
  FROM (${shipmentMerchantEvidenceSql}) m
)`;

/**
 * Recompute and materialize `Shipment.resolvedSellerVendorId` for the given
 * Shipment IDs (or all live Shipments when `shipmentIds` is omitted).
 * Evaluates `orderSenders`, `fedexSellers`, and Amazon storefront lookup ONCE
 * per batch, scoped only to sender addresses / FedEx labels actually present
 * among unlinked incoming Shipments in the batch (short-circuiting completely
 * when a batch has no such captures).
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
    batch_captures AS MATERIALIZED (
      SELECT
        s.id AS shipment_id,
        s."carrierId",
        s."trackingNumber",
        s."orderId",
        c.checksum AS capture_checksum,
        c."searchText" AS search_text,
        c.source AS capture_source,
        so."vendorId" AS shop_vendor_id,
        e.checksum AS email_checksum,
        e.subject AS email_subject,
        lower(trim(coalesce(substring(e.sender from '<([^>]+)>'), e.sender))) AS mail_sender,
        ${fedexLabel} AS fedex_label,
        (${fedexNotice(sql`s."trackingNumber"`)}) AS is_fedex_notice
      FROM scoped s
      JOIN "ShipmentObservation" o ON o."shipmentId" = s.id AND o."supersededById" IS NULL
      JOIN "ShipmentObservationCapture" oc ON oc."observationId" = o.id
      JOIN "ShipmentSourceCapture" c ON c.id = oc."captureId"
      LEFT JOIN "ShopOrder" so ON so.id = c."shopOrderId" AND ${notDeleted("so")}
      LEFT JOIN "Email" e ON e.id = c."emailId" AND ${notDeleted("e")}
      WHERE s."purchaseId" IS NULL
        AND s.purpose = ${shipmentPurpose.enum.incoming}
    ),
    needed_senders AS MATERIALIZED (
      SELECT DISTINCT bc.mail_sender AS address
      FROM batch_captures bc
      WHERE bc.mail_sender IS NOT NULL
        AND bc.mail_sender <> ALL(${textArrayParam([...GENERIC_SENDER_ADDRESSES])})
        AND bc.email_checksum = bc.capture_checksum
        AND length(bc."trackingNumber") >= 8
        AND position(bc."trackingNumber" in bc.search_text) > 0
        AND coalesce(bc.email_subject, '') !~* '(shipping label|return label|you sold)'
    ),
    needed_fedex_labels AS MATERIALIZED (
      SELECT DISTINCT bc.fedex_label AS label
      FROM batch_captures bc
      WHERE bc.is_fedex_notice
        AND bc.fedex_label IS NOT NULL
    ),
    vendor_senders AS MATERIALIZED (
      SELECT
        v.id AS vendor_id,
        u.address,
        coalesce(v."orderEmailSenderPolicies"->>u.address, ${senderPolicy.confirmed}) AS policy
      FROM "Vendor" v
      CROSS JOIN LATERAL unnest(v."orderEmailSenders") AS u(address)
      JOIN needed_senders ns ON ns.address = u.address
      WHERE ${notDeleted("v")}
        AND u.address <> ALL(${textArrayParam([...GENERIC_SENDER_ADDRESSES])})
    ),
    order_senders AS MATERIALIZED (
      SELECT vs.address, (array_agg(DISTINCT vs.vendor_id))[1] AS seller
      FROM vendor_senders vs
      LEFT JOIN (
        SELECT DISTINCT lower(trim(coalesce(substring(m.sender from '<([^>]+)>'), m.sender))) AS sender,
          p."vendorId"
        FROM ${acceptedOrderPurchasesSql} src
        JOIN "Email" m ON m.id = src."emailId" AND ${notDeleted("m")}
          AND m.checksum = src.checksum AND m."ledgerPartyId" = src."ledgerPartyId"
        JOIN (SELECT DISTINCT address FROM vendor_senders) ls
          ON ls.address = lower(trim(coalesce(substring(m.sender from '<([^>]+)>'), m.sender)))
        JOIN "Purchase" p ON p.id = src."boundPurchaseId" AND ${notDeleted("p")}
        LEFT JOIN "VendorAccount" a ON a.id = p."vendorAccountId" AND ${notDeleted("a")}
        WHERE EXISTS (SELECT 1 FROM vendor_senders)
          AND (a."ledgerPartyId" IS NULL OR a."ledgerPartyId" = m."ledgerPartyId")
      ) proof ON proof.sender = vs.address
      GROUP BY vs.address
      HAVING count(DISTINCT vs.vendor_id) = 1
        AND bool_and(vs.policy = ${senderPolicy.confirmed}
          OR (vs.policy = ${senderPolicy.learned} AND proof."vendorId" IS NOT NULL))
        AND bool_and(proof."vendorId" IS NULL OR proof."vendorId" = vs.vendor_id)
        AND NOT bool_or(EXISTS (
          SELECT 1 FROM "Shipment" sh WHERE sh."carrierId" = vs.vendor_id AND ${notDeleted("sh")}
        ))
    ),
    fedex_sellers AS MATERIALIZED (
      SELECT proof.label, proof.seller
      FROM (
        SELECT ${fedexLabel} AS label, (array_agg(DISTINCT p."vendorId"))[1] AS seller
        FROM "Shipment" sh
        JOIN "Purchase" p ON p.id = sh."purchaseId" AND ${notDeleted("p")}
        JOIN "ShipmentObservation" o ON o."shipmentId" = sh.id AND o."supersededById" IS NULL
        JOIN "ShipmentObservationCapture" oc ON oc."observationId" = o.id
        JOIN "ShipmentSourceCapture" c ON c.id = oc."captureId"
        WHERE EXISTS (SELECT 1 FROM needed_fedex_labels)
          AND ${notDeleted("sh")} AND sh.purpose = ${shipmentPurpose.enum.incoming}
          AND ${fedexNotice(sql`sh."trackingNumber"`)}
          AND ${fedexLabel} IN (SELECT label FROM needed_fedex_labels)
        GROUP BY 1
        HAVING count(DISTINCT p.id) >= 2 AND count(DISTINCT p."vendorId") = 1
          AND bool_and(p."vendorId" IS NOT NULL AND p."vendorId" IS DISTINCT FROM sh."carrierId")
      ) proof
      JOIN "Vendor" v ON v.id = proof.seller AND ${notDeleted("v")}
      WHERE proof.label IN (upper(replace(v.name, ' ', '')), 'THE' || upper(replace(v.name, ' ', '')),
        regexp_replace(upper(rtrim(v.website, '/')), '^HTTPS://(WWW[.])?', ''))
    ),
    amazon_vendors AS MATERIALIZED (
      SELECT v.id
      FROM "Vendor" v
      WHERE EXISTS (SELECT 1 FROM batch_captures)
        AND ${notDeleted("v")}
        AND lower(rtrim(v.website, '/')) IN ('https://amazon.com', 'https://www.amazon.com')
    ),
    incoming_candidates AS (
      SELECT
        bc.shipment_id,
        candidate.id AS vendor_id
      FROM batch_captures bc
      LEFT JOIN order_senders os ON os.address = bc.mail_sender
      LEFT JOIN fedex_sellers fs ON fs.label = bc.fedex_label
      CROSS JOIN LATERAL (
        SELECT bc.shop_vendor_id AS id
        WHERE bc.shop_vendor_id IS NOT NULL AND bc.shop_vendor_id IS DISTINCT FROM bc."carrierId"
        UNION ALL
        SELECT os.seller AS id
        WHERE os.seller IS NOT NULL
          AND bc.email_checksum = bc.capture_checksum
          AND length(bc."trackingNumber") >= 8
          AND position(bc."trackingNumber" in bc.search_text) > 0
          AND coalesce(bc.email_subject, '') !~* '(shipping label|return label|you sold)'
        UNION ALL
        SELECT nullif(fs.seller, bc."carrierId") AS id
        WHERE fs.seller IS NOT NULL AND bc.is_fedex_notice
        UNION ALL
        SELECT av.id
        FROM amazon_vendors av
        WHERE (
          (bc.mail_sender IN ('shipment-tracking@amazon.com','order-update@amazon.com','ship-confirm@amazon.com')
            AND bc.search_text ~ '[0-9]{3}-[0-9]{7}-[0-9]{7}')
          OR (bc.capture_source->>'kind' = ${"carrier_api" satisfies ShipmentEvidenceSource["kind"]}
            AND bc.capture_source->>'provider' = ${"parcel" satisfies Extract<ShipmentEvidenceSource, { kind: "carrier_api" }>["provider"]}
            AND bc.capture_source->>'carrierCode' = ${"amzlus" satisfies ParcelCarrierCode}
            AND bc."orderId" ~ '^[0-9]{3}-[0-9]{7}-[0-9]{7}$'
            AND bc.capture_source->>'trackingNumber' = bc."orderId"
            AND EXISTS (
              SELECT 1 FROM "Email" receipt
              WHERE ${notDeleted("receipt")} AND receipt."mailKeysChecksum" = receipt.checksum
                AND jsonb_typeof(receipt."orderKeys") = 'array'
                AND receipt."orderKeys" @> jsonb_build_array(bc."orderId")
                AND receipt."orderKeys" = jsonb_build_array(bc."orderId")
                AND bc.capture_source->>'externalAccountKey' = 'parcel:' || receipt."ledgerPartyId"::text
                AND lower(trim(coalesce(substring(receipt.sender from '<([^>]+)>'), receipt.sender))) = 'auto-confirm@amazon.com'
            ))
          OR (bc.mail_sender = 'auto-confirm@amazon.com' AND bc.email_checksum = bc.capture_checksum
            AND bc.email_subject ~* '^(Your stuff arrived: Get your pickup code|Amazon@.+: [0-9]+ packages? (has|have) arrived)$'
            AND length(bc."trackingNumber") >= 8
            AND position(bc."trackingNumber" in bc.search_text) > 0)
          OR (bc.mail_sender IN ('track@packagetrackr.com','team@packagetrackr.com')
            AND bc.email_subject ~* '^(Packagetrackr: Update [[][^]]+[]] of |RE: Your )Amazon[.]com order ')
        )
      ) candidate
      WHERE candidate.id IS NOT NULL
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
