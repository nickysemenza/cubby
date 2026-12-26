import type { PurchaseId } from "@cubby/schemas/identifiers";
import { and, eq, sql } from "drizzle-orm";

import { acceptedOrderPurchasesSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { bookedLines } from "~/domains/purchase-money/server/repo/booked-lines";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { purchase, sourceOrderObservation } from "~/server/db/schema";

/** The order observation a receipt capture recorded. */
export async function readRecordedOrder(db: Database, observationId: string) {
  const [row] = await getDb(db)
    .select()
    .from(sourceOrderObservation)
    .where(eq(sourceOrderObservation.id, observationId));
  return row ?? null;
}

/** The live Purchase another copy of this member's order belongs to. */
export async function readEarlierBoundPurchase(
  db: Database,
  copy: typeof sourceOrderObservation.$inferSelect,
) {
  const [row] = await getDb(db)
    .select({ id: purchase.id, statedTotal: purchase.statedTotal })
    .from(purchase)
    .where(
      and(
        notDeleted(purchase),
        sql`${purchase.id} IN (
          SELECT accepted."boundPurchaseId" FROM ${acceptedOrderPurchasesSql} accepted
          WHERE accepted."orderKey" = ${copy.orderKey}
            AND accepted."ledgerPartyId" IS NOT DISTINCT FROM ${copy.ledgerPartyId}
            AND accepted.id <> ${copy.id})`,
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * Whether the Purchase still holds, at this total, every line some copy of the
 * receipt booked. Copies that differ only in wording book no lines of their own.
 */
export async function isReceiptBooked(
  db: Database,
  input: {
    purchaseId: PurchaseId;
    copy: typeof sourceOrderObservation.$inferSelect;
    totalMinor: bigint;
  },
): Promise<boolean> {
  const { purchaseId, copy, totalMinor } = input;
  const [row] = await getDb(db)
    .select({ statedTotal: purchase.statedTotal })
    .from(purchase)
    .where(and(eq(purchase.id, purchaseId), notDeleted(purchase)));
  if (row?.statedTotal !== totalMinor) return false;
  const { rows: copies } = await getDb(db).execute<{ id: string }>(sql`
    SELECT accepted.id::text AS id FROM ${acceptedOrderPurchasesSql} accepted
    WHERE accepted."orderKey" = ${copy.orderKey}
      AND accepted."ledgerPartyId" IS NOT DISTINCT FROM ${copy.ledgerPartyId}
      AND accepted."boundPurchaseId" = ${purchaseId}`);
  for (const { id } of copies) {
    const lines = await bookedLines(db, id);
    if (lines.gone === 0 && lines.liveCostMinor === totalMinor) return true;
  }
  return false;
}
