import type { ParcelCarrierCode } from "@cubby/schemas/parcel";
import type { ShipmentEvidenceSource } from "@cubby/schemas/shipment-evidence";
import { shipmentPurpose } from "@cubby/schemas/shipment-fields";
import {
  GENERIC_SENDER_ADDRESSES,
  vendorEmailSenderPolicies,
} from "@cubby/schemas/vendor-import-fields";
import { sql, type SQL } from "drizzle-orm";

import { acceptedOrderPurchasesSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam } from "~/server/db/helpers/query";
import { outer } from "~/server/db/helpers/related";
import { shipment } from "~/server/db/schema";

// Follow readSenderAttributions for member and learned addresses. Keep this
// uncorrelated so Postgres builds the map once per expression. A learned
// address needs live accepted orders. A competing seller vetoes even a
// confirmed address. Carrier notices can describe unrelated merchants.
const senderPolicy = vendorEmailSenderPolicies.valueType.enum;
const orderSenders = sql`(
  SELECT jsonb_object_agg(address, seller)
  FROM (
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
  ) owners
)`;

// A shipper can be a warehouse or a drop shipper. Learn an exact label only
// from independent purchases that agree, and only for the seller's own name
// or storefront domain. Never learn from a projected seller.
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
const fedexSellers = sql`(
  SELECT jsonb_object_agg(label, seller)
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
  WHERE label IN (upper(replace(v.name, ' ', '')), 'THE' || upper(replace(v.name, ' ', '')),
    regexp_replace(upper(rtrim(v.website, '/')), '^HTTPS://(WWW[.])?', ''))
)`;

// A package notice may cover multiple orders. Resolve the seller for display
// without choosing a purchase or using the merchant as carrier evidence.
export const shipmentSellerIdSql = sql`CASE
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
      SELECT (${orderSenders} ->> mail.sender)::uuid
      WHERE e.checksum = c.checksum
        AND length(${outer(shipment.trackingNumber)}) >= 8
        AND position(${outer(shipment.trackingNumber)} in c."searchText") > 0
        AND coalesce(e.subject, '') !~* '(shipping label|return label|you sold)'
      UNION ALL
      SELECT nullif((${fedexSellers} ->> ${fedexLabel})::uuid, ${outer(shipment.carrierId)})
      WHERE ${fedexNotice(outer(shipment.trackingNumber))}
      UNION ALL
      -- Resolve the storefront once per query, preserving competing identities.
      SELECT unnest(ARRAY(
        SELECT v.id FROM "Vendor" v
        WHERE ${notDeleted("v")} AND lower(rtrim(v.website, '/')) IN ('https://amazon.com','https://www.amazon.com')
      ))
      WHERE (
          (mail.sender IN ('shipment-tracking@amazon.com','order-update@amazon.com','ship-confirm@amazon.com')
            AND c."searchText" ~ '[0-9]{3}-[0-9]{7}-[0-9]{7}')
          -- Parcel carries the order number here. Require a current confirmation
          -- from the same member. Containment uses Email's partial GIN index,
          -- equality excludes notices spanning multiple orders.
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
