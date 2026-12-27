import {
  parseEntityId,
  type PurchaseId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";

import { namesOnlyOtherOrders } from "~/domains/purchase-money/server/policy/order-identity";
import { senderProofVendor } from "~/domains/purchase-money/server/repo/sender-vendors";
import { isCarrierVendor } from "~/domains/shipment/server/repo/shipment-vendor";
import type { Database } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam, uuidArrayParam } from "~/server/db/helpers/query";
import type { email } from "~/server/db/schema";

/**
 * The Purchases a parcel may link an Email to by itself. When a Purchase's own
 * store sent the Email and it prints only other orders' numbers, the shared
 * parcel does not make it that Purchase's. A carrier's mail, a mail without a
 * current order number and a Purchase without one keep the parcel's link.
 */
export async function parcelPurchasesOfEmail(
  db: Database,
  mail: Pick<
    typeof email.$inferSelect,
    "sender" | "orderKeys" | "mailKeysChecksum" | "checksum"
  > & { vendorId: VendorId | null },
  purchaseIds: readonly PurchaseId[],
): Promise<PurchaseId[]> {
  const all = [...purchaseIds];
  const orderKeys = mail.orderKeys ?? [];
  if (
    !all.length ||
    !orderKeys.length ||
    !mail.mailKeysChecksum ||
    mail.mailKeysChecksum !== mail.checksum
  )
    return all;
  const vendorId =
    mail.vendorId ?? (await senderProofVendor(db, mail.sender))?.vendor.id;
  if (!vendorId) return all;
  const { rows } = await unwrapDb(db).execute<{
    id: string;
    store: string;
    numbers: (string | null)[];
    parcels: string[];
  }>(sql`
    SELECT p.id, v.name AS store,
      ARRAY(
        SELECT p."orderId"
        UNION SELECT x."externalId" FROM "EntityExternalId" x
          WHERE x."entityKind" = ${"purchase"} AND x."entityId" = p.id AND ${notDeleted("x")}
        UNION SELECT unnest(ARRAY[so."shopifyOrderId", so."displayName"]) FROM "ShopOrder" so
          WHERE so."linkedPurchaseId" = p.id AND ${notDeleted("so")}
      ) AS numbers,
      -- A tracking number no carrier format proves can be keyed as an order's.
      ARRAY(
        SELECT DISTINCT t."trackingKey" FROM "ShipmentTrackingKey" t
        JOIN "Shipment" s ON s.id = t."shipmentId" AND ${notDeleted("s")}
        WHERE t."trackingKey" = ANY(${textArrayParam(orderKeys)})
      ) AS parcels
    FROM "Purchase" p
    JOIN "Vendor" v ON v.id = p."vendorId"
    WHERE p.id = ANY(${uuidArrayParam(all)}) AND p."vendorId" = ${vendorId}::uuid
      AND p."orderId" IS NOT NULL
  `);
  const others = rows.filter(({ store, numbers, parcels }) =>
    namesOnlyOtherOrders(
      orderKeys.filter((key) => !parcels.includes(key)),
      { store, numbers: numbers.filter((number) => number !== null) },
    ),
  );
  const [first] = others;
  if (
    !first ||
    (await isCarrierVendor(db, { id: vendorId, name: first.store }))
  )
    return all;
  const refused = new Set(
    others.map(({ id }) => parseEntityId("purchase", id)),
  );
  return all.filter((id) => !refused.has(id));
}
