import { shipmentPurpose } from "@cubby/schemas/shipment-fields";
import { sql } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";
import { outer } from "~/server/db/helpers/related";
import { shipment } from "~/server/db/schema";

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
      -- Resolve the storefront once per query, preserving competing identities.
      SELECT unnest(ARRAY(
        SELECT v.id FROM "Vendor" v
        WHERE ${notDeleted("v")} AND lower(rtrim(v.website, '/')) IN ('https://amazon.com','https://www.amazon.com')
      ))
      WHERE (
          (mail.sender IN ('shipment-tracking@amazon.com','order-update@amazon.com','ship-confirm@amazon.com')
            AND c."searchText" ~ '[0-9]{3}-[0-9]{7}-[0-9]{7}')
          OR (mail.sender IN ('track@packagetrackr.com','team@packagetrackr.com')
            AND e.subject ~* '^(Packagetrackr: Update [[][^]]+[]] of |RE: Your )Amazon[.]com order ')
        )
    ) candidate
    WHERE o."shipmentId" = ${outer(shipment.id)} AND o."supersededById" IS NULL
    HAVING count(DISTINCT candidate.id) = 1
  )
END`;
