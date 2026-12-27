import type { PurchaseId, VendorId } from "@cubby/schemas/identifiers";
import type { mailImportOutcome } from "@cubby/schemas/suggestion";
import { sql } from "drizzle-orm";
import type { z } from "zod";

import { namesOnlyOtherOrders } from "~/domains/purchase-money/server/policy/order-identity";
import { isCarrierVendor } from "~/domains/shipment/server/repo/shipment-vendor";
import type { Database } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import type { email } from "~/server/db/schema";

/** Only a current judgment can distinguish an order from an invoice or receipt
 * in the mail index. A parcel alone cannot settle a wait for a different order. */
export async function parcelPurchasesOfEmail(
  db: Database,
  mail: Pick<
    typeof email.$inferSelect,
    "orderKeys" | "mailKeysChecksum" | "checksum" | "orderMailId"
  >,
  storeId: VendorId | null,
  judgment: z.infer<typeof mailImportOutcome> | undefined,
  purchaseIds: readonly PurchaseId[],
): Promise<readonly PurchaseId[]> {
  const wait = judgment?.kind === "unresolved" ? judgment.waitingOn : null;
  if (!purchaseIds.length) return purchaseIds;
  // Until Pi judges the mail, keep a conflicting index hit provisional.
  // An active order event identifies the order more precisely than the index.
  const vendorId =
    wait?.kind === "order" ? (wait.vendorId ?? storeId) : storeId;
  if (!vendorId) return purchaseIds;
  let keys = wait?.kind === "order" ? [wait.orderId] : [];
  if (
    !judgment &&
    mail.checksum &&
    mail.mailKeysChecksum === mail.checksum &&
    mail.orderKeys?.length
  ) {
    const events = await unwrapDb(db).execute<{ orderId: string }>(sql`
      SELECT DISTINCT e."orderId" FROM "OrderMailEvent" e
      JOIN "OrderMail" m ON m.id=e."orderMailId"
      WHERE m.id=${mail.orderMailId}::uuid AND m."rawChecksum"=${mail.checksum}
        AND e."supersededAt" IS NULL AND e."orderId" IS NOT NULL`);
    keys = events.rows.length
      ? events.rows.map((e) => e.orderId)
      : mail.orderKeys;
  }
  if (!keys.length) return purchaseIds;
  const { rows } = await unwrapDb(db).execute<{
    id: string;
    store: string;
    numbers: (string | null)[];
  }>(sql`
    SELECT p.id, v.name AS store,
      ARRAY(
        SELECT p."orderId"
        UNION SELECT x."externalId" FROM "EntityExternalId" x
          WHERE x."entityKind" = ${"purchase"} AND x."entityId" = p.id AND ${notDeleted("x")}
        UNION SELECT unnest(ARRAY[so."shopifyOrderId", so."displayName"]) FROM "ShopOrder" so
          WHERE so."linkedPurchaseId" = p.id AND ${notDeleted("so")}
      ) AS numbers
    FROM "Purchase" p
    JOIN "Vendor" v ON v.id = p."vendorId"
    WHERE p.id = ANY(${uuidArrayParam(purchaseIds)}) AND p."vendorId" = ${vendorId}::uuid
      AND p."orderId" IS NOT NULL
  `);
  if (
    !judgment &&
    rows[0] &&
    (await isCarrierVendor(db, { id: vendorId, name: rows[0].store }))
  )
    return purchaseIds;
  const refused = new Set(
    rows
      .filter(({ store, numbers }) =>
        namesOnlyOtherOrders(keys, {
          store,
          numbers: numbers.filter((n) => n !== null),
        }),
      )
      .map(({ id }) => id),
  );
  return purchaseIds.filter((id) => !refused.has(id));
}
