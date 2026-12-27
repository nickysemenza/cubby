import type { PurchaseId } from "@cubby/schemas/identifiers";
import type { mailImportOutcome } from "@cubby/schemas/suggestion";
import { sql } from "drizzle-orm";
import type { z } from "zod";

import { namesOnlyOtherOrders } from "~/domains/purchase-money/server/policy/order-identity";
import type { Database } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";

/** Only a current judgment can distinguish an order from an invoice or receipt
 * in the mail index. A parcel alone cannot settle a wait for a different order. */
export async function parcelPurchasesOfEmail(
  db: Database,
  judgment: z.infer<typeof mailImportOutcome> | undefined,
  purchaseIds: readonly PurchaseId[],
): Promise<readonly PurchaseId[]> {
  const wait = judgment?.kind === "unresolved" ? judgment.waitingOn : null;
  if (!purchaseIds.length || wait?.kind !== "order" || !wait.vendorId)
    return purchaseIds;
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
    WHERE p.id = ANY(${uuidArrayParam(purchaseIds)}) AND p."vendorId" = ${wait.vendorId}::uuid
      AND p."orderId" IS NOT NULL
  `);
  const refused = new Set(
    rows
      .filter(({ store, numbers }) =>
        namesOnlyOtherOrders([wait.orderId], {
          store,
          numbers: numbers.filter((n) => n !== null),
        }),
      )
      .map(({ id }) => id),
  );
  return purchaseIds.filter((id) => !refused.has(id));
}
