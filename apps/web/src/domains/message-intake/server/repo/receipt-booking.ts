import type { PurchaseId } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { purchase, sourceOrderObservation } from "~/server/db/schema";

/** The order observation a receipt capture recorded. */
export async function readRecordedOrder(db: Database, observationId: string) {
  const [row] = await getDb(db)
    .select()
    .from(sourceOrderObservation)
    .where(eq(sourceOrderObservation.id, observationId));
  return row ?? null;
}

/** The total a Purchase holds now, which a receipt sent again may not match. */
export async function readPurchaseTotal(db: Database, purchaseId: PurchaseId) {
  const [row] = await getDb(db)
    .select({ statedTotal: purchase.statedTotal })
    .from(purchase)
    .where(eq(purchase.id, purchaseId));
  return row?.statedTotal ?? null;
}
