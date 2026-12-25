import type { VendorId } from "@cubby/schemas/identifiers";
import type { ShipmentEvidenceSource } from "@cubby/schemas/shipment-evidence";
import { shipmentPurpose } from "@cubby/schemas/shipment-fields";
import {
  SHIPMENT_MULTIPLE_MERCHANTS_KEY,
  SHIPMENT_MULTIPLE_MERCHANTS_LABEL,
} from "@cubby/schemas/values/filter";
import {
  GENERIC_SENDER_ADDRESSES,
  vendorEmailSenderPolicies,
} from "@cubby/schemas/vendor-import-fields";
import { sql, type SQL } from "drizzle-orm";

import { acceptedOrderPurchasesSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { carrierFamilyName } from "~/domains/shipment/server/repo/carrier-recognition";
import { shipmentSellerPeers } from "~/domains/shipment/server/repo/shipment-seller-peers";
import type { Database, DrizzleTransaction } from "~/server/db";
import { DERIVED_BROAD_ENTITY_ID } from "~/server/db/derived-write-schema";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { outer } from "~/server/db/helpers/related";
import { senderAddressSql } from "~/server/db/helpers/sender-address";
import { shipment } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { derivedSink } from "~/server/generic/derived/repo/compute";

// Shared SQL fragment helpers for both live and materialized seller resolution.
// Static schema/policy literals are emitted inline to keep prepared statement
// parameter counts minimal across large materialization queries.
const sqlLiteral = (value: string) =>
  sql.raw(`'${value.replaceAll("'", "''")}'`);
const sqlStringListLiteral = (values: readonly string[]) =>
  sql.raw(values.map((v) => `'${v.replaceAll("'", "''")}'`).join(","));

const EXCLUDED_SUBJECT_RE_SQL = sqlLiteral(
  "(shipping label|return label|you sold)",
);
const TRACKING_PAGE_KIND_SQL = sqlLiteral(
  "tracking_page" satisfies ShipmentEvidenceSource["kind"],
);
const SHIPMENT_INCOMING_PURPOSE_SQL = sqlEnumConstant(
  shipmentPurpose,
  "incoming",
);

const smsKinds = [
  "sms_export",
  "sms_message",
] satisfies ShipmentEvidenceSource["kind"][];
const SMS_KINDS_IN_SQL = sqlStringListLiteral(smsKinds);
const GENERIC_SENDER_ADDRESSES_IN_SQL = sqlStringListLiteral([
  ...GENERIC_SENDER_ADDRESSES,
]);

const citesTracking = (tracking: SQL, text: SQL) =>
  sql`(length(${tracking}) >= 8 AND position(${tracking} in ${text}) > 0)`;

const citesOrder = (orderId: SQL, source: SQL, searchText: SQL) =>
  // oxlint-disable-next-line cubby/no-ad-hoc-order-key -- a containment search in text stripped the same way, not a comparison of two order numbers
  sql`(length(${orderId}) >= 8 AND (${source}->>'trackingNumber' = ${orderId} OR position(upper(regexp_replace(${orderId}, '\\s', '', 'g')) in ${searchText}) > 0))`;

const urlHost = (url: SQL) =>
  sql`lower(regexp_replace(rtrim(${url}, '/'), '^(?:https?://)?(?:[^/?#@]+@)?(?:www[.])?([^/?#:]+).*$', '\\1', 'i'))`;

const vendorTokens = (vAlias: string) =>
  sql`ARRAY[upper(replace(${sql.raw(vAlias)}.name, ' ', '')), regexp_replace(upper(rtrim(${sql.raw(vAlias)}.website, '/')), '^HTTPS?://(WWW[.])?', '')]`;

const relayHaystack = (searchText: SQL, subject: SQL) =>
  sql`(${searchText} || ' ' || upper(regexp_replace(coalesce(${subject}, ''), '\\s', '', 'g')))`;

/** Captures whose live observations all cite one tracking number. */
const singleTrackingCapturesCte = sql`
  SELECT oc2."captureId" AS capture_id
  FROM "ShipmentObservationCapture" oc2
  JOIN "ShipmentObservation" o2
    ON o2.id = oc2."observationId" AND o2."supersededById" IS NULL
  JOIN "Shipment" s2 ON s2.id = o2."shipmentId"
  GROUP BY oc2."captureId"
  HAVING count(DISTINCT s2."trackingNumber") = 1
`;

const singleTrackingCapturesMapSql = sql`coalesce(
  (SELECT jsonb_object_agg(capture_id::text, true) FROM (${singleTrackingCapturesCte}) stc),
  '{}'::jsonb
)`;

const smsNoticeBaseSql = (tracking: SQL, cAlias: string) => sql`(
  ${sql.raw(cAlias)}.source->>'kind' IN (${SMS_KINDS_IN_SQL})
  AND ${sql.raw(cAlias)}.source->>'sender' IS NOT NULL
  AND ${citesTracking(tracking, sql.raw(`${cAlias}."searchText"`))}
)`;

const r2EmailEligibleSql = ({
  emailChecksum,
  captureChecksum,
  emailSubject,
  trackingNumber,
  searchText,
  orderId,
  emailMailKeysChecksum,
  emailOrderKeys,
}: {
  emailChecksum: SQL;
  captureChecksum: SQL;
  emailSubject: SQL;
  trackingNumber: SQL;
  searchText: SQL;
  orderId: SQL;
  emailMailKeysChecksum: SQL;
  emailOrderKeys: SQL;
}) => sql`(
  ${emailChecksum} = ${captureChecksum}
  AND coalesce(${emailSubject}, '') !~* ${EXCLUDED_SUBJECT_RE_SQL}
  AND (
    ${citesTracking(trackingNumber, searchText)}
    OR (
      length(${orderId}) >= 8
      AND ${emailMailKeysChecksum} = ${emailChecksum}
      AND jsonb_typeof(${emailOrderKeys}) = 'array'
      AND ${emailOrderKeys} @> jsonb_build_array(${orderId})
    )
    OR (
      ${trackingNumber} IS NULL
      AND (
        ${orderId} IS NULL
        OR (
          ${emailMailKeysChecksum} = ${emailChecksum}
          AND jsonb_typeof(${emailOrderKeys}) = 'array'
          AND (
            ${emailOrderKeys} = '[]'::jsonb
            OR ${emailOrderKeys} @> jsonb_build_array(${orderId})
          )
        )
      )
    )
  )
)`;

const refKeySql = ({
  orderId,
  captureSource,
  searchText,
  emailChecksum,
  captureChecksum,
  emailMailKeysChecksum,
  emailOrderKeys,
}: {
  orderId: SQL;
  captureSource: SQL;
  searchText: SQL;
  emailChecksum: SQL;
  captureChecksum: SQL;
  emailMailKeysChecksum: SQL;
  emailOrderKeys: SQL;
}) => sql`CASE
  WHEN ${citesOrder(orderId, captureSource, searchText)} THEN ${orderId}
  WHEN ${orderId} IS NULL
    AND ${emailChecksum} = ${captureChecksum}
    AND ${emailMailKeysChecksum} = ${emailChecksum}
    AND jsonb_typeof(${emailOrderKeys}) = 'array'
    AND jsonb_array_length(${emailOrderKeys}) = 1
    AND length(${emailOrderKeys}->>0) >= 8
  THEN ${emailOrderKeys}->>0
  ELSE NULL::text
END`;

const relayEmailEligibleBaseSql = ({
  emailChecksum,
  captureChecksum,
  emailSubject,
  trackingNumber,
  searchText,
}: {
  emailChecksum: SQL;
  captureChecksum: SQL;
  emailSubject: SQL;
  trackingNumber: SQL;
  searchText: SQL;
}) => sql`(
  ${emailChecksum} = ${captureChecksum}
  AND coalesce(${emailSubject}, '') !~* ${EXCLUDED_SUBJECT_RE_SQL}
  AND ${citesTracking(trackingNumber, searchText)}
)`;

// Follow readSenderAttributions for member and learned addresses. Built once
// per materialization batch rather than correlated per row on every Shipment read.
const senderPolicy = vendorEmailSenderPolicies.valueType.enum;
const SENDER_POLICY_CONFIRMED_SQL = sqlLiteral(senderPolicy.confirmed);
const SENDER_POLICY_LEARNED_SQL = sqlLiteral(senderPolicy.learned);
const orderSendersCte = sql`
  SELECT address, (array_agg(DISTINCT v.id))[1] AS seller
  FROM "Vendor" v
  CROSS JOIN LATERAL unnest(v."orderEmailSenders") address
  LEFT JOIN (
    SELECT DISTINCT ${senderAddressSql(sql`m.sender`)} AS sender,
      p."vendorId"
    FROM ${acceptedOrderPurchasesSql} src
    JOIN "Email" m ON m.id = src."emailId" AND ${notDeleted("m")}
      AND m.checksum = src.checksum AND m."ledgerPartyId" = src."ledgerPartyId"
    JOIN "Purchase" p ON p.id = src."boundPurchaseId" AND ${notDeleted("p")}
    LEFT JOIN "VendorAccount" a ON a.id = p."vendorAccountId" AND ${notDeleted("a")}
    WHERE a."ledgerPartyId" IS NULL OR a."ledgerPartyId" = m."ledgerPartyId"
  ) proof ON proof.sender = address
  WHERE ${notDeleted("v")} AND address NOT IN (${GENERIC_SENDER_ADDRESSES_IN_SQL})
  GROUP BY address
  HAVING count(DISTINCT v.id) = 1
    AND bool_and(coalesce(v."orderEmailSenderPolicies"->>address, ${SENDER_POLICY_CONFIRMED_SQL}) = ${SENDER_POLICY_CONFIRMED_SQL}
      OR (v."orderEmailSenderPolicies"->>address = ${SENDER_POLICY_LEARNED_SQL} AND proof."vendorId" IS NOT NULL))
    AND bool_and(proof."vendorId" IS NULL OR proof."vendorId" = v.id)
    AND NOT bool_or(v.id IN (
      SELECT sh."carrierId" FROM "Shipment" sh WHERE sh."carrierId" IS NOT NULL AND ${notDeleted("sh")}
    ))
`;

const orderSendersMapSql = sql`coalesce(
  (SELECT jsonb_object_agg(address, seller) FROM (${orderSendersCte}) senders),
  '{}'::jsonb
)`;

const websiteHostsCte = sql`
  SELECT
    ${urlHost(sql`v.website`)} AS host,
    (array_agg(DISTINCT v.id))[1] AS seller
  FROM "Vendor" v
  WHERE ${notDeleted("v")}
    AND v.website IS NOT NULL
    AND ${urlHost(sql`v.website`)} <> ''
    AND ${urlHost(sql`v.website`)} LIKE '%.%'
  GROUP BY 1
  HAVING count(DISTINCT v.id) = 1
    AND NOT bool_or(EXISTS (
      SELECT 1 FROM "Shipment" sh WHERE sh."carrierId" = v.id AND ${notDeleted("sh")}
    ))
`;

const websiteHostsMapSql = sql`coalesce(
  (SELECT jsonb_object_agg(host, seller) FROM (${websiteHostsCte}) website_hosts),
  '{}'::jsonb
)`;

const carrierTokensCte = sql`
  SELECT DISTINCT tok.token
  FROM "Vendor" v
  CROSS JOIN LATERAL unnest(${vendorTokens("v")}) AS tok(token)
  WHERE ${notDeleted("v")}
    AND tok.token IS NOT NULL
    AND length(tok.token) >= 3
    AND EXISTS (
      SELECT 1 FROM "Shipment" sh WHERE sh."carrierId" = v.id AND ${notDeleted("sh")}
    )
`;

const carrierTokensArrSql = sql`coalesce(
  (SELECT array_agg(token) FROM (${carrierTokensCte}) ct),
  ARRAY[]::text[]
)`;

// Uncorrelated statement-level maps so Postgres evaluates each rule set once
// as an InitPlan during live dirty reads rather than rescanning per capture.
const smsSellersMapSql = sql`coalesce(
  (
    WITH single_tracking_captures AS MATERIALIZED (${singleTrackingCapturesCte}),
    sms_linked_base AS MATERIALIZED (
      SELECT
        c_in.source->>'sender' AS sender,
        p.id AS purchase_id,
        p."vendorId" AS seller,
        sh."carrierId" AS carrier_id,
        c_in."searchText" AS search_text
      FROM "Shipment" sh
      JOIN "Purchase" p ON p.id = sh."purchaseId" AND ${notDeleted("p")}
      JOIN "ShipmentObservation" o_in ON o_in."shipmentId" = sh.id AND o_in."supersededById" IS NULL
      JOIN "ShipmentObservationCapture" oc_in ON oc_in."observationId" = o_in.id
      JOIN single_tracking_captures stc ON stc.capture_id = oc_in."captureId"
      JOIN "ShipmentSourceCapture" c_in ON c_in.id = oc_in."captureId"
      WHERE ${notDeleted("sh")}
        AND sh.purpose = ${SHIPMENT_INCOMING_PURPOSE_SQL}
        AND ${smsNoticeBaseSql(sql`sh."trackingNumber"`, "c_in")}
    ),
    sms_candidates AS (
      SELECT
        b.sender,
        b.seller,
        tok.token
      FROM sms_linked_base b
      JOIN "Vendor" v ON v.id = b.seller AND ${notDeleted("v")}
      CROSS JOIN LATERAL unnest(${vendorTokens("v")}) AS tok(token)
      WHERE b.seller IS NOT NULL
        AND b.seller IS DISTINCT FROM b.carrier_id
        AND tok.token IS NOT NULL
        AND length(tok.token) >= 3
        AND position(tok.token in b.search_text) > 0
      GROUP BY 1, 2, 3
      HAVING count(DISTINCT b.purchase_id) >= 2
    ),
    sms_sellers AS (
      SELECT sc.sender, sc.seller, sc.token
      FROM sms_candidates sc
      WHERE NOT EXISTS (
        SELECT 1
        FROM sms_linked_base d
        WHERE d.sender = sc.sender
          AND position(sc.token in d.search_text) > 0
          AND d.seller IS DISTINCT FROM sc.seller
      )
    )
    SELECT jsonb_object_agg(grouped.sender, grouped.entries)
    FROM (
      SELECT
        sender,
        jsonb_agg(jsonb_build_object('seller', seller, 'token', token)) AS entries
      FROM sms_sellers
      GROUP BY sender
    ) grouped
  ),
  '{}'::jsonb
)`;

const relaySellersMapSql = sql`coalesce(
  (
    WITH single_tracking_captures AS MATERIALIZED (${singleTrackingCapturesCte}),
    order_sender_set AS MATERIALIZED (
      SELECT address FROM (${orderSendersCte}) senders
    ),
    relay_linked_base AS MATERIALIZED (
      SELECT
        ${senderAddressSql(sql`e_in.sender`)} AS sender,
        p.id AS purchase_id,
        p."vendorId" AS seller,
        sh."carrierId" AS carrier_id,
        ${relayHaystack(sql`c_in."searchText"`, sql`e_in.subject`)} AS relay_haystack
      FROM "Shipment" sh
      JOIN "Purchase" p ON p.id = sh."purchaseId" AND ${notDeleted("p")}
      JOIN "ShipmentObservation" o_in ON o_in."shipmentId" = sh.id AND o_in."supersededById" IS NULL
      JOIN "ShipmentObservationCapture" oc_in ON oc_in."observationId" = o_in.id
      JOIN single_tracking_captures stc ON stc.capture_id = oc_in."captureId"
      JOIN "ShipmentSourceCapture" c_in ON c_in.id = oc_in."captureId"
      JOIN "Email" e_in ON e_in.id = c_in."emailId" AND ${notDeleted("e_in")}
      WHERE ${notDeleted("sh")}
        AND sh.purpose = ${SHIPMENT_INCOMING_PURPOSE_SQL}
        AND ${senderAddressSql(sql`e_in.sender`)} IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM order_sender_set os WHERE os.address = ${senderAddressSql(sql`e_in.sender`)}
        )
        AND ${relayEmailEligibleBaseSql({
          emailChecksum: sql`e_in.checksum`,
          captureChecksum: sql`c_in.checksum`,
          emailSubject: sql`e_in.subject`,
          trackingNumber: sql`sh."trackingNumber"`,
          searchText: sql`c_in."searchText"`,
        })}
    ),
    relay_candidates AS (
      SELECT
        b.sender,
        b.seller,
        tok.token
      FROM relay_linked_base b
      JOIN "Vendor" v ON v.id = b.seller AND ${notDeleted("v")}
      CROSS JOIN LATERAL unnest(${vendorTokens("v")}) AS tok(token)
      WHERE b.seller IS NOT NULL
        AND b.seller IS DISTINCT FROM b.carrier_id
        AND tok.token IS NOT NULL
        AND length(tok.token) >= 3
        AND position(tok.token in b.relay_haystack) > 0
      GROUP BY 1, 2, 3
      HAVING count(DISTINCT b.purchase_id) >= 2
    ),
    relay_sellers AS (
      SELECT rc.sender, rc.seller, rc.token
      FROM relay_candidates rc
      WHERE NOT EXISTS (
        SELECT 1
        FROM relay_linked_base d
        WHERE d.sender = rc.sender
          AND position(rc.token in d.relay_haystack) > 0
          AND d.seller IS DISTINCT FROM rc.seller
      )
    )
    SELECT jsonb_object_agg(grouped.sender, grouped.entries)
    FROM (
      SELECT
        sender,
        jsonb_agg(jsonb_build_object('seller', seller, 'token', token)) AS entries
      FROM relay_sellers
      GROUP BY sender
    ) grouped
  ),
  '{}'::jsonb
)`;

const liveShipmentSellerIdSql = sql`CASE
  WHEN ${outer(shipment.purchaseId)} IS NOT NULL THEN (
    SELECT p."vendorId" FROM "Purchase" p
    WHERE p.id = ${outer(shipment.purchaseId)} AND ${notDeleted("p")}
  )
  WHEN ${outer(shipment.purpose)} = ${SHIPMENT_INCOMING_PURPOSE_SQL} THEN (
    SELECT (array_agg(DISTINCT candidate.id))[1]
    FROM (
      SELECT
        (${orderSendersMapSql}) AS order_senders,
        (${websiteHostsMapSql}) AS website_hosts,
        (${smsSellersMapSql}) AS sms_sellers,
        (${relaySellersMapSql}) AS relay_sellers,
        (${carrierTokensArrSql}) AS carrier_tokens,
        (${singleTrackingCapturesMapSql}) AS single_tracking_captures
    ) maps
    JOIN "ShipmentObservation" o
      ON o."shipmentId" = ${outer(shipment.id)} AND o."supersededById" IS NULL
    JOIN "ShipmentObservationCapture" oc ON oc."observationId" = o.id
    JOIN "ShipmentSourceCapture" c ON c.id = oc."captureId"
    LEFT JOIN "ShopOrder" so ON so.id = c."shopOrderId" AND ${notDeleted("so")}
    LEFT JOIN "Email" e ON e.id = c."emailId" AND ${notDeleted("e")}
    CROSS JOIN LATERAL (
      SELECT
        ${senderAddressSql(sql`e.sender`)} AS sender,
        ${refKeySql({
          orderId: outer(shipment.orderId),
          captureSource: sql`c.source`,
          searchText: sql`c."searchText"`,
          emailChecksum: sql`e.checksum`,
          captureChecksum: sql`c.checksum`,
          emailMailKeysChecksum: sql`e."mailKeysChecksum"`,
          emailOrderKeys: sql`e."orderKeys"`,
        })} AS ref_key,
        ${relayHaystack(sql`c."searchText"`, sql`e.subject`)} AS relay_haystack
    ) mail
    CROSS JOIN LATERAL (
      -- R1: linked ShopOrder
      SELECT so."vendorId" AS id
      WHERE so."vendorId" IS NOT NULL AND so."vendorId" IS DISTINCT FROM ${outer(shipment.carrierId)}
      UNION ALL
      -- R2: seller email sender via orderSenders
      SELECT (maps.order_senders ->> mail.sender)::uuid AS id
      WHERE ${r2EmailEligibleSql({
        emailChecksum: sql`e.checksum`,
        captureChecksum: sql`c.checksum`,
        emailSubject: sql`e.subject`,
        trackingNumber: outer(shipment.trackingNumber),
        searchText: sql`c."searchText"`,
        orderId: outer(shipment.orderId),
        emailMailKeysChecksum: sql`e."mailKeysChecksum"`,
        emailOrderKeys: sql`e."orderKeys"`,
      })}
      UNION ALL
      -- R2b: seller tracking_page host matching a unique non-carrier Vendor website
      SELECT nullif((maps.website_hosts ->> ${urlHost(sql`c.source->>'url'`)})::uuid, ${outer(shipment.carrierId)}) AS id
      WHERE c.source->>'kind' = ${TRACKING_PAGE_KIND_SQL}
        AND ${citesTracking(outer(shipment.trackingNumber), sql`c."searchText"`)}
      UNION ALL
      -- R3: order corroboration via a unique single-order receipt from orderSenders
      SELECT (maps.order_senders ->> ${senderAddressSql(sql`receipt.sender`)})::uuid AS id
      FROM "Email" receipt
      WHERE mail.ref_key IS NOT NULL
        AND ${notDeleted("receipt")}
        AND receipt."mailKeysChecksum" = receipt.checksum
        AND jsonb_typeof(receipt."orderKeys") = 'array'
        AND receipt."orderKeys" @> jsonb_build_array(mail.ref_key)
        AND receipt."orderKeys" = jsonb_build_array(mail.ref_key)
        AND (
          receipt."ledgerPartyId" = e."ledgerPartyId"
          OR c.source->>'externalAccountKey' = (c.source->>'provider') || ':' || receipt."ledgerPartyId"::text
        )
      UNION ALL
      -- R4a: learned SMS mentions (longest match wins)
      SELECT nullif(ss.seller, ${outer(shipment.carrierId)}) AS id
      FROM jsonb_to_recordset(
        coalesce(maps.sms_sellers -> (c.source->>'sender'), '[]'::jsonb)
      ) AS ss(seller uuid, token text)
      WHERE ${smsNoticeBaseSql(outer(shipment.trackingNumber), "c")}
        AND (maps.single_tracking_captures ? c.id::text)
        AND position(ss.token in c."searchText") > 0
        AND NOT EXISTS (
          SELECT 1
          FROM jsonb_to_recordset(
            coalesce(maps.sms_sellers -> (c.source->>'sender'), '[]'::jsonb)
          ) AS w(seller uuid, token text)
          WHERE length(w.token) > length(ss.token)
            AND position(ss.token in w.token) > 0
            AND position(w.token in c."searchText") > 0
        )
      UNION ALL
      -- R4b: learned non-order-sender relay email mentions (longest match wins; carrier tokens block)
      SELECT nullif(rs.seller, ${outer(shipment.carrierId)}) AS id
      FROM jsonb_to_recordset(
        coalesce(maps.relay_sellers -> mail.sender, '[]'::jsonb)
      ) AS rs(seller uuid, token text)
      WHERE mail.sender IS NOT NULL
        AND ${relayEmailEligibleBaseSql({
          emailChecksum: sql`e.checksum`,
          captureChecksum: sql`c.checksum`,
          emailSubject: sql`e.subject`,
          trackingNumber: outer(shipment.trackingNumber),
          searchText: sql`c."searchText"`,
        })}
        AND (maps.single_tracking_captures ? c.id::text)
        AND NOT (maps.order_senders ? mail.sender)
        AND position(rs.token in mail.relay_haystack) > 0
        AND NOT EXISTS (
          SELECT 1
          FROM jsonb_to_recordset(
            coalesce(maps.relay_sellers -> mail.sender, '[]'::jsonb)
          ) AS w(seller uuid, token text)
          WHERE length(w.token) > length(rs.token)
            AND position(rs.token in w.token) > 0
            AND position(w.token in mail.relay_haystack) > 0
        )
        AND NOT EXISTS (
          SELECT 1
          FROM unnest(maps.carrier_tokens) AS ct(token)
          WHERE length(ct.token) > length(rs.token)
            AND position(rs.token in ct.token) > 0
            AND position(ct.token in mail.relay_haystack) > 0
        )
    ) candidate
    WHERE candidate.id IS NOT NULL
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

export { SHIPMENT_MULTIPLE_MERCHANTS_KEY, SHIPMENT_MULTIPLE_MERCHANTS_LABEL };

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

const DECISION_CHANNEL_ASSIGNMENT_SQL = sqlLiteral("assignment");
const DECISION_FIELD_REIMPORT_PURCHASE_SQL = sqlLiteral("reimport-purchase");
const DECISION_KIND_SET_SQL = sqlLiteral("set");

/**
 * Scoped single-tracking -> linked incoming Purchase -> learned token rules
 * for either SMS (`sms_sellers`) or non-order-sender relay emails
 * (`relay_sellers`). Uses `= ANY(ARRAY(...))` hops so Postgres picks Bitmap
 * Heap Scans (visiting each heap page at most once, proportional to the
 * reachable captures/observations/shipments/purchases) instead of scanning the
 * entire household or nested-looping PK probes per capture.
 */
function learnedRuleCtesSql({
  prefix,
  scopedCapturesSql,
  haystackColumn,
}: {
  prefix: "sms" | "relay";
  scopedCapturesSql: SQL;
  haystackColumn: "search_text" | "relay_haystack";
}): SQL {
  const scopedCaptures = sql.raw(`${prefix}_scoped_captures`);
  const obsLinks = sql.raw(`${prefix}_obs_links`);
  const obsShipments = sql.raw(`${prefix}_obs_shipments`);
  const shipments = sql.raw(`${prefix}_shipments`);
  const linkedPairs = sql.raw(`${prefix}_linked_pairs`);
  const purchases = sql.raw(`${prefix}_purchases`);
  const linkedBase = sql.raw(`${prefix}_linked_base`);
  const vendorTokensCte = sql.raw(`${prefix}_vendor_tokens`);
  const candidates = sql.raw(`${prefix}_candidates`);
  const sellers = sql.raw(`${prefix}_sellers`);
  const haystack = sql.raw(haystackColumn);
  return sql`
    ${scopedCaptures} AS MATERIALIZED (
      ${scopedCapturesSql}
    ),
    ${obsLinks} AS MATERIALIZED (
      SELECT oc."captureId" AS capture_id, oc."observationId" AS observation_id
      FROM "ShipmentObservationCapture" oc
      WHERE EXISTS (SELECT 1 FROM ${scopedCaptures})
        AND oc."captureId" = ANY(ARRAY(SELECT capture_id FROM ${scopedCaptures}))
    ),
    ${obsShipments} AS MATERIALIZED (
      SELECT o.id AS observation_id, o."shipmentId" AS shipment_id
      FROM "ShipmentObservation" o
      WHERE EXISTS (SELECT 1 FROM ${obsLinks})
        AND o."supersededById" IS NULL
        AND o.id = ANY(ARRAY(SELECT observation_id FROM ${obsLinks}))
    ),
    ${shipments} AS MATERIALIZED (
      SELECT s2.id, s2."trackingNumber", s2."purchaseId", s2."carrierId", s2.purpose, s2."deletedAt"
      FROM "Shipment" s2
      WHERE EXISTS (SELECT 1 FROM ${obsShipments})
        AND s2.id = ANY(ARRAY(SELECT shipment_id FROM ${obsShipments}))
    ),
    ${linkedPairs} AS MATERIALIZED (
      SELECT DISTINCT
        cs.capture_id,
        cs."purchaseId" AS purchase_id,
        cs."carrierId" AS carrier_id,
        cs."trackingNumber" AS tracking_number
      FROM (
        SELECT
          l.capture_id,
          s2."trackingNumber",
          s2."purchaseId",
          s2."carrierId",
          s2.purpose,
          s2."deletedAt",
          -- Identical to HAVING count(DISTINCT s2."trackingNumber") = 1:
          -- min/max ignore NULLs, and equal non-null min/max iff exactly one
          -- distinct non-null tracking number appears on the capture.
          min(s2."trackingNumber") OVER (PARTITION BY l.capture_id) AS min_tracking,
          max(s2."trackingNumber") OVER (PARTITION BY l.capture_id) AS max_tracking
        FROM ${obsLinks} l
        JOIN ${obsShipments} o ON o.observation_id = l.observation_id
        JOIN ${shipments} s2 ON s2.id = o.shipment_id
      ) cs
      WHERE cs.min_tracking = cs.max_tracking
        AND ${notDeleted("cs")}
        AND cs.purpose = ${SHIPMENT_INCOMING_PURPOSE_SQL}
        AND cs."purchaseId" IS NOT NULL
        AND length(cs."trackingNumber") >= 8
    ),
    ${purchases} AS MATERIALIZED (
      SELECT p.id, p."vendorId"
      FROM "Purchase" p
      WHERE EXISTS (SELECT 1 FROM ${linkedPairs})
        AND ${notDeleted("p")}
        AND p.id = ANY(ARRAY(SELECT purchase_id FROM ${linkedPairs}))
    ),
    ${linkedBase} AS MATERIALIZED (
      SELECT
        sc.sender,
        p.id AS purchase_id,
        p."vendorId" AS seller,
        lp.carrier_id,
        sc.${haystack} AS ${haystack}
      FROM ${linkedPairs} lp
      JOIN ${scopedCaptures} sc ON sc.capture_id = lp.capture_id
      JOIN ${purchases} p ON p.id = lp.purchase_id
      WHERE position(lp.tracking_number in sc.search_text) > 0
    ),
    ${vendorTokensCte} AS MATERIALIZED (
      SELECT DISTINCT v.id AS vendor_id, tok.token
      FROM (SELECT DISTINCT seller FROM ${linkedBase} WHERE seller IS NOT NULL) s_vendors
      JOIN "Vendor" v ON v.id = s_vendors.seller AND ${notDeleted("v")}
      CROSS JOIN LATERAL unnest(${vendorTokens("v")}) AS tok(token)
      WHERE tok.token IS NOT NULL AND length(tok.token) >= 3
    ),
    ${candidates} AS MATERIALIZED (
      SELECT
        b.sender,
        b.seller,
        vt.token
      FROM ${linkedBase} b
      JOIN ${vendorTokensCte} vt ON vt.vendor_id = b.seller
      WHERE b.seller IS NOT NULL
        AND b.seller IS DISTINCT FROM b.carrier_id
        AND position(vt.token in b.${haystack}) > 0
      GROUP BY 1, 2, 3
      HAVING count(DISTINCT b.purchase_id) >= 2
    ),
    ${sellers} AS MATERIALIZED (
      SELECT c.sender, c.seller, c.token
      FROM ${candidates} c
      WHERE NOT EXISTS (
        SELECT 1
        FROM ${linkedBase} d
        WHERE d.sender = c.sender
          AND position(c.token in d.${haystack}) > 0
          AND d.seller IS DISTINCT FROM c.seller
      )
    )
  `;
}

/**
 * Every hop reads its rows by one `= ANY(ARRAY(...))` lookup, not one probe per
 * joined row: a batch's captures share observations, Shipments and senders.
 */
function shipmentSellerCtesSql(shipmentIds?: readonly string[]): SQL {
  const scopeFilter = shipmentIds
    ? sql`AND s.id = ANY(${uuidArrayParam(shipmentIds)})`
    : sql``;
  return sql`
    WITH scoped AS MATERIALIZED (
      SELECT s.id, s."purchaseId", s.purpose, s."carrierId", s."trackingNumber", s."orderId"
      FROM "Shipment" s
      WHERE ${notDeleted("s")}
        ${scopeFilter}
    ),
    batch_observations AS MATERIALIZED (
      SELECT o.id AS observation_id, o."shipmentId" AS shipment_id
      FROM "ShipmentObservation" o
      WHERE o."supersededById" IS NULL
        AND o."shipmentId" = ANY(ARRAY(
          SELECT s.id FROM scoped s
          WHERE s."purchaseId" IS NULL AND s.purpose = ${SHIPMENT_INCOMING_PURPOSE_SQL}
        ))
    ),
    batch_links AS MATERIALIZED (
      SELECT DISTINCT bo.shipment_id, oc."captureId" AS capture_id
      FROM "ShipmentObservationCapture" oc
      JOIN batch_observations bo ON bo.observation_id = oc."observationId"
      WHERE oc."observationId" = ANY(ARRAY(SELECT observation_id FROM batch_observations))
    ),
    -- Every live observation on those captures, whichever Shipment holds it.
    capture_links AS MATERIALIZED (
      SELECT oc."captureId" AS capture_id, oc."observationId" AS observation_id
      FROM "ShipmentObservationCapture" oc
      WHERE oc."captureId" = ANY(ARRAY(SELECT capture_id FROM batch_links))
    ),
    capture_observations AS MATERIALIZED (
      SELECT o.id AS observation_id, o."shipmentId" AS shipment_id
      FROM "ShipmentObservation" o
      WHERE o."supersededById" IS NULL
        AND o.id = ANY(ARRAY(SELECT observation_id FROM capture_links))
    ),
    capture_shipments AS MATERIALIZED (
      SELECT s2.id, s2."trackingNumber"
      FROM "Shipment" s2
      WHERE s2.id = ANY(ARRAY(SELECT shipment_id FROM capture_observations))
    ),
    batch_single_tracking_captures AS MATERIALIZED (
      SELECT cl.capture_id
      FROM capture_links cl
      JOIN capture_observations co ON co.observation_id = cl.observation_id
      JOIN capture_shipments s2 ON s2.id = co.shipment_id
      GROUP BY cl.capture_id
      HAVING count(DISTINCT s2."trackingNumber") = 1
    ),
    batch_sources AS MATERIALIZED (
      SELECT c.id, c.checksum, c."searchText", c.source, c."emailId", c."shopOrderId"
      FROM "ShipmentSourceCapture" c
      WHERE c.id = ANY(ARRAY(SELECT capture_id FROM batch_links))
    ),
    batch_emails AS MATERIALIZED (
      SELECT e.id, e.checksum, e.subject, e.sender, e."ledgerPartyId", e."mailKeysChecksum", e."orderKeys"
      FROM "Email" e
      WHERE ${notDeleted("e")}
        AND e.id = ANY(ARRAY(SELECT "emailId" FROM batch_sources))
    ),
    batch_captures AS MATERIALIZED (
      SELECT
        s.id AS shipment_id,
        c.id AS capture_id,
        s."carrierId",
        s."trackingNumber",
        s."orderId",
        c.checksum AS capture_checksum,
        c."searchText" AS search_text,
        c.source AS capture_source,
        so."vendorId" AS shop_vendor_id,
        e.checksum AS email_checksum,
        e.subject AS email_subject,
        e."ledgerPartyId" AS email_ledger_party_id,
        ${senderAddressSql(sql`e.sender`)} AS mail_sender,
        ${relayHaystack(sql`c."searchText"`, sql`e.subject`)} AS relay_haystack,
        ${r2EmailEligibleSql({
          emailChecksum: sql`e.checksum`,
          captureChecksum: sql`c.checksum`,
          emailSubject: sql`e.subject`,
          trackingNumber: sql`s."trackingNumber"`,
          searchText: sql`c."searchText"`,
          orderId: sql`s."orderId"`,
          emailMailKeysChecksum: sql`e."mailKeysChecksum"`,
          emailOrderKeys: sql`e."orderKeys"`,
        })} AS is_r2_eligible,
        (
          c.source->>'kind' = ${TRACKING_PAGE_KIND_SQL}
          AND ${citesTracking(sql`s."trackingNumber"`, sql`c."searchText"`)}
        ) AS is_tracking_page_eligible,
        ${urlHost(sql`c.source->>'url'`)} AS tracking_page_host,
        ${refKeySql({
          orderId: sql`s."orderId"`,
          captureSource: sql`c.source`,
          searchText: sql`c."searchText"`,
          emailChecksum: sql`e.checksum`,
          captureChecksum: sql`c.checksum`,
          emailMailKeysChecksum: sql`e."mailKeysChecksum"`,
          emailOrderKeys: sql`e."orderKeys"`,
        })} AS ref_key,
        (
          stc.capture_id IS NOT NULL
          AND ${smsNoticeBaseSql(sql`s."trackingNumber"`, "c")}
        ) AS is_sms_notice,
        (
          stc.capture_id IS NOT NULL
          AND ${relayEmailEligibleBaseSql({
            emailChecksum: sql`e.checksum`,
            captureChecksum: sql`c.checksum`,
            emailSubject: sql`e.subject`,
            trackingNumber: sql`s."trackingNumber"`,
            searchText: sql`c."searchText"`,
          })}
        ) AS is_relay_eligible_base
      FROM batch_links bl
      JOIN scoped s ON s.id = bl.shipment_id
      JOIN batch_sources c ON c.id = bl.capture_id
      LEFT JOIN batch_single_tracking_captures stc ON stc.capture_id = c.id
      LEFT JOIN "ShopOrder" so ON so.id = c."shopOrderId" AND ${notDeleted("so")}
      LEFT JOIN batch_emails e ON e.id = c."emailId"
    ),
    carriers AS MATERIALIZED (
      SELECT DISTINCT sh."carrierId" AS vendor_id
      FROM "Shipment" sh
      WHERE sh."carrierId" IS NOT NULL AND ${notDeleted("sh")}
    ),
    batch_receipts AS MATERIALIZED (
      SELECT DISTINCT
        bc.shipment_id,
        bc.capture_id,
        ${senderAddressSql(sql`receipt.sender`)} AS receipt_sender
      FROM batch_captures bc
      JOIN "Email" receipt
        ON ${notDeleted("receipt")}
        AND receipt."mailKeysChecksum" = receipt.checksum
        AND jsonb_typeof(receipt."orderKeys") = 'array'
        AND receipt."orderKeys" @> jsonb_build_array(bc.ref_key)
        AND receipt."orderKeys" = jsonb_build_array(bc.ref_key)
        AND (
          receipt."ledgerPartyId" = bc.email_ledger_party_id
          OR bc.capture_source->>'externalAccountKey' = (bc.capture_source->>'provider') || ':' || receipt."ledgerPartyId"::text
        )
      WHERE bc.ref_key IS NOT NULL
    ),
    needed_senders AS MATERIALIZED (
      SELECT DISTINCT s.address
      FROM (
        SELECT bc.mail_sender AS address
        FROM batch_captures bc
        WHERE bc.is_r2_eligible OR bc.is_relay_eligible_base
        UNION
        SELECT br.receipt_sender AS address
        FROM batch_receipts br
      ) s
      WHERE s.address IS NOT NULL
        AND s.address NOT IN (${GENERIC_SENDER_ADDRESSES_IN_SQL})
    ),
    needed_tracking_hosts AS MATERIALIZED (
      SELECT DISTINCT bc.tracking_page_host AS host
      FROM batch_captures bc
      WHERE bc.is_tracking_page_eligible
        AND bc.tracking_page_host IS NOT NULL
        AND bc.tracking_page_host <> ''
        AND bc.tracking_page_host LIKE '%.%'
    ),
    needed_sms_senders AS MATERIALIZED (
      SELECT DISTINCT bc.capture_source->>'sender' AS sender
      FROM batch_captures bc
      WHERE bc.is_sms_notice
    ),
    vendor_senders AS MATERIALIZED (
      SELECT
        u.address,
        (array_agg(DISTINCT v.id))[1] AS vendor_id,
        (array_agg(DISTINCT coalesce(v."orderEmailSenderPolicies"->>u.address, ${SENDER_POLICY_CONFIRMED_SQL})))[1] AS policy
      FROM "Vendor" v
      CROSS JOIN LATERAL unnest(v."orderEmailSenders") AS u(address)
      JOIN needed_senders ns ON ns.address = u.address
      WHERE EXISTS (SELECT 1 FROM needed_senders)
        AND ${notDeleted("v")}
        AND v."orderEmailSenders" && ARRAY(SELECT address FROM needed_senders)
        AND u.address NOT IN (${GENERIC_SENDER_ADDRESSES_IN_SQL})
      GROUP BY u.address
      HAVING count(DISTINCT v.id) = 1
        AND bool_and(
          coalesce(v."orderEmailSenderPolicies"->>u.address, ${SENDER_POLICY_CONFIRMED_SQL})
            IN (${SENDER_POLICY_CONFIRMED_SQL}, ${SENDER_POLICY_LEARNED_SQL})
        )
        AND NOT bool_or(v.id IN (SELECT vendor_id FROM carriers))
    ),
    -- Read from the index alone, so a sender's other mail costs no lookup below.
    observed_emails AS MATERIALIZED (
      SELECT DISTINCT obs."emailId" AS email_id
      FROM "SourceOrderObservation" obs
      WHERE EXISTS (SELECT 1 FROM vendor_senders)
        AND obs."emailId" IS NOT NULL
    ),
    vendor_sender_emails AS MATERIALIZED (
      SELECT
        m.id,
        m.checksum,
        m."ledgerPartyId",
        ${senderAddressSql(sql`m.sender`)} AS sender
      FROM "Email" m
      WHERE EXISTS (SELECT 1 FROM vendor_senders)
        AND ${notDeleted("m")}
        AND ${senderAddressSql(sql`m.sender`)} = ANY(ARRAY(SELECT address FROM vendor_senders))
        AND m.id IN (SELECT email_id FROM observed_emails)
    ),
    vendor_sender_obs AS MATERIALIZED (
      SELECT
        obs.id,
        obs."emailId",
        obs."purchaseId",
        m.sender,
        m."ledgerPartyId"
      FROM "SourceOrderObservation" obs
      JOIN vendor_sender_emails m
        ON m.id = obs."emailId"
        AND m.checksum = obs.checksum
        AND m."ledgerPartyId" = obs."ledgerPartyId"
      WHERE EXISTS (SELECT 1 FROM vendor_sender_emails)
        AND obs."emailId" = ANY(ARRAY(SELECT id FROM vendor_sender_emails))
    ),
    proof_bindings AS MATERIALIZED (
      SELECT obs.sender, obs."ledgerPartyId", obs."purchaseId" AS purchase_id
      FROM vendor_sender_obs obs
      WHERE obs."purchaseId" IS NOT NULL
      UNION
      SELECT obs.sender, obs."ledgerPartyId", (reimport.value->>'purchaseId')::uuid
      FROM "Decision" reimport
      JOIN vendor_sender_obs obs ON obs.id::text = reimport.value->>'observationId'
      WHERE reimport.channel = ${DECISION_CHANNEL_ASSIGNMENT_SQL}
        AND reimport.field = ${DECISION_FIELD_REIMPORT_PURCHASE_SQL}
        AND reimport.kind = ${DECISION_KIND_SET_SQL}
        AND reimport.value->>'observationId' = ANY(ARRAY(SELECT id::text FROM vendor_sender_obs))
    ),
    proof_owners AS MATERIALIZED (
      SELECT o.id, o."mergedIntoId"
      FROM "Entity" o
      WHERE o."mergedIntoId" IS NOT NULL
        AND o.id = ANY(ARRAY(SELECT purchase_id FROM proof_bindings))
    ),
    bound_proof AS MATERIALIZED (
      SELECT DISTINCT b.sender, b."ledgerPartyId",
        coalesce(owner."mergedIntoId", b.purchase_id) AS purchase_id
      FROM proof_bindings b
      LEFT JOIN proof_owners owner ON owner.id = b.purchase_id
    ),
    proof_purchases AS MATERIALIZED (
      SELECT p.id, p."vendorId", p."vendorAccountId"
      FROM "Purchase" p
      WHERE ${notDeleted("p")}
        AND p.id = ANY(ARRAY(SELECT purchase_id FROM bound_proof))
    ),
    proof_accounts AS MATERIALIZED (
      SELECT a.id, a."ledgerPartyId"
      FROM "VendorAccount" a
      WHERE ${notDeleted("a")}
        AND a.id = ANY(ARRAY(SELECT "vendorAccountId" FROM proof_purchases))
    ),
    vendor_sender_proof AS MATERIALIZED (
      SELECT DISTINCT src.sender, p."vendorId"
      FROM bound_proof src
      JOIN proof_purchases p ON p.id = src.purchase_id
      LEFT JOIN proof_accounts a ON a.id = p."vendorAccountId"
      WHERE a."ledgerPartyId" IS NULL OR a."ledgerPartyId" = src."ledgerPartyId"
    ),
    order_senders AS MATERIALIZED (
      SELECT vs.address, vs.vendor_id AS seller
      FROM vendor_senders vs
      LEFT JOIN vendor_sender_proof proof ON proof.sender = vs.address
      GROUP BY vs.address, vs.vendor_id, vs.policy
      HAVING bool_and(vs.policy = ${SENDER_POLICY_CONFIRMED_SQL}
        OR (vs.policy = ${SENDER_POLICY_LEARNED_SQL} AND proof."vendorId" IS NOT NULL))
        AND bool_and(proof."vendorId" IS NULL OR proof."vendorId" = vs.vendor_id)
    ),
    website_hosts AS MATERIALIZED (
      SELECT
        ${urlHost(sql`v.website`)} AS host,
        (array_agg(DISTINCT v.id))[1] AS seller
      FROM "Vendor" v
      WHERE EXISTS (SELECT 1 FROM needed_tracking_hosts)
        AND ${notDeleted("v")}
        AND v.website IS NOT NULL
        AND ${urlHost(sql`v.website`)} IN (SELECT host FROM needed_tracking_hosts)
      GROUP BY 1
      HAVING count(DISTINCT v.id) = 1
        AND NOT bool_or(v.id IN (SELECT vendor_id FROM carriers))
    ),
    needed_relay_senders AS MATERIALIZED (
      SELECT DISTINCT bc.mail_sender AS sender
      FROM batch_captures bc
      WHERE bc.is_relay_eligible_base
        AND bc.mail_sender IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM order_senders os WHERE os.address = bc.mail_sender
        )
    ),
    ${learnedRuleCtesSql({
      prefix: "sms",
      haystackColumn: "search_text",
      scopedCapturesSql: sql`
        SELECT
          c.id AS capture_id,
          c.source->>'sender' AS sender,
          c."searchText" AS search_text
        FROM "ShipmentSourceCapture" c
        WHERE EXISTS (SELECT 1 FROM needed_sms_senders)
          AND c.source->>'kind' IN (${SMS_KINDS_IN_SQL})
          AND c.source->>'sender' IS NOT NULL
          AND c.source->>'sender' = ANY(ARRAY(SELECT sender FROM needed_sms_senders))
      `,
    })},
    relay_sender_emails AS MATERIALIZED (
      SELECT
        e.id,
        e.checksum,
        e.subject,
        ${senderAddressSql(sql`e.sender`)} AS sender
      FROM "Email" e
      WHERE EXISTS (SELECT 1 FROM needed_relay_senders)
        AND ${notDeleted("e")}
        AND coalesce(e.subject, '') !~* ${EXCLUDED_SUBJECT_RE_SQL}
        AND ${senderAddressSql(sql`e.sender`)} = ANY(ARRAY(SELECT sender FROM needed_relay_senders))
    ),
    ${learnedRuleCtesSql({
      prefix: "relay",
      haystackColumn: "relay_haystack",
      scopedCapturesSql: sql`
        SELECT
          c.id AS capture_id,
          e.sender,
          c."searchText" AS search_text,
          ${relayHaystack(sql`c."searchText"`, sql`e.subject`)} AS relay_haystack
        FROM "ShipmentSourceCapture" c
        JOIN relay_sender_emails e
          ON e.id = c."emailId"
          AND e.checksum = c.checksum
        WHERE EXISTS (SELECT 1 FROM relay_sender_emails)
          AND c."emailId" = ANY(ARRAY(SELECT id FROM relay_sender_emails))
      `,
    })},
    carrier_tokens AS MATERIALIZED (
      SELECT DISTINCT tok.token
      FROM carriers
      JOIN "Vendor" v ON v.id = carriers.vendor_id AND ${notDeleted("v")}
      CROSS JOIN LATERAL unnest(${vendorTokens("v")}) AS tok(token)
      WHERE EXISTS (SELECT 1 FROM relay_sellers)
        AND tok.token IS NOT NULL
        AND length(tok.token) >= 3
    ),
    incoming_candidates AS (
      SELECT
        bc.shipment_id,
        candidate.id AS vendor_id
      FROM batch_captures bc
      LEFT JOIN order_senders os ON os.address = bc.mail_sender
      LEFT JOIN website_hosts wh ON wh.host = bc.tracking_page_host
      CROSS JOIN LATERAL (
        -- R1: linked ShopOrder
        SELECT bc.shop_vendor_id AS id
        WHERE bc.shop_vendor_id IS NOT NULL AND bc.shop_vendor_id IS DISTINCT FROM bc."carrierId"
        UNION ALL
        -- R2: seller email sender via orderSenders
        SELECT os.seller AS id
        WHERE os.seller IS NOT NULL AND bc.is_r2_eligible
        UNION ALL
        -- R2b: seller tracking_page host matching a unique non-carrier Vendor website
        SELECT nullif(wh.seller, bc."carrierId") AS id
        WHERE wh.seller IS NOT NULL AND bc.is_tracking_page_eligible
        UNION ALL
        -- R3: order corroboration via a unique single-order receipt from orderSenders
        SELECT osr.seller AS id
        FROM batch_receipts br
        JOIN order_senders osr ON osr.address = br.receipt_sender
        WHERE br.shipment_id = bc.shipment_id
          AND br.capture_id = bc.capture_id
        UNION ALL
        -- R4a: learned SMS mentions (longest match wins)
        SELECT nullif(ss.seller, bc."carrierId") AS id
        FROM sms_sellers ss
        WHERE bc.is_sms_notice
          AND ss.sender = bc.capture_source->>'sender'
          AND position(ss.token in bc.search_text) > 0
          AND NOT EXISTS (
            SELECT 1
            FROM sms_sellers w
            WHERE w.sender = ss.sender
              AND length(w.token) > length(ss.token)
              AND position(ss.token in w.token) > 0
              AND position(w.token in bc.search_text) > 0
          )
        UNION ALL
        -- R4b: learned non-order-sender relay email mentions (longest match wins; carrier tokens block)
        SELECT nullif(rs.seller, bc."carrierId") AS id
        FROM relay_sellers rs
        WHERE bc.is_relay_eligible_base
          AND bc.mail_sender IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM order_senders os2 WHERE os2.address = bc.mail_sender
          )
          AND rs.sender = bc.mail_sender
          AND position(rs.token in bc.relay_haystack) > 0
          AND NOT EXISTS (
            SELECT 1
            FROM relay_sellers w
            WHERE w.sender = rs.sender
              AND length(w.token) > length(rs.token)
              AND position(rs.token in w.token) > 0
              AND position(w.token in bc.relay_haystack) > 0
          )
          AND NOT EXISTS (
            SELECT 1
            FROM carrier_tokens ct
            WHERE length(ct.token) > length(rs.token)
              AND position(rs.token in ct.token) > 0
              AND position(ct.token in bc.relay_haystack) > 0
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
          WHEN s.purpose = ${SHIPMENT_INCOMING_PURPOSE_SQL} THEN ir.vendor_id
          ELSE NULL::uuid
        END AS seller_id
      FROM scoped s
      LEFT JOIN "Purchase" p ON p.id = s."purchaseId" AND ${notDeleted("p")}
      LEFT JOIN incoming_resolved ir ON ir.shipment_id = s.id
    )
  `;
}

/**
 * Read-only seller attribution query matching {@link refreshShipmentSellers}
 * exactly. Returns `(id, seller_id)` for live Shipments in `shipmentIds`
 * (or all live Shipments when omitted).
 */
export function shipmentSellerComputedSql(
  shipmentIds?: readonly string[],
): SQL {
  if (shipmentIds && shipmentIds.length === 0) {
    return sql`SELECT NULL::uuid AS id, NULL::uuid AS seller_id WHERE false`;
  }
  return sql`
    ${shipmentSellerCtesSql(shipmentIds)}
    SELECT id, seller_id
    FROM computed
  `;
}

/**
 * Recompute and materialize `Shipment.resolvedSellerVendorId` for the given
 * Shipment IDs (or all live Shipments when `shipmentIds` is omitted).
 * Evaluates `orderSenders`, `websiteHosts`, `smsSellers`, `relaySellers`, and
 * `carrierTokens` ONCE per batch, scoped only to senders/hosts actually present
 * among unlinked incoming Shipments in the batch (short-circuiting completely
 * when a batch has no matching captures).
 */
export async function refreshShipmentSellers(
  db: Database | DrizzleTransaction,
  shipmentIds?: readonly string[],
): Promise<number> {
  if (shipmentIds && shipmentIds.length === 0) return 0;
  const result = await unwrapDb(db).execute<{ id: string }>(sql`
    ${shipmentSellerCtesSql(shipmentIds)}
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
  // The largest page: a batch's cost follows its senders more than its Shipments.
  preparationBatchSize: 250,
  prepare: async (_db, ids) => ids,
  peers: shipmentSellerPeers,
  publish: async (tx, ids) => {
    await refreshShipmentSellers(tx, ids);
  },
});

/** Whether a Vendor writes about packages it carries, not orders placed with it. */
export async function isCarrierVendor(
  db: Database,
  vendor: { id: VendorId; name: string },
) {
  if (carrierFamilyName(vendor.name)) return true;
  const { rows } = await unwrapDb(db).execute<Record<string, unknown>>(sql`
    SELECT 1 FROM "Shipment" s WHERE s."carrierId" = ${vendor.id} AND ${notDeleted("s")}
      AND NOT EXISTS (SELECT 1 FROM "Purchase" p WHERE p."vendorId" = ${vendor.id} AND ${notDeleted("p")})
    LIMIT 1`);
  return rows.length > 0;
}
