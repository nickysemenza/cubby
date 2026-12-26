import type {
  LedgerPartyId,
  PurchaseId,
  VendorId,
} from "@cubby/schemas/identifiers";
import { and, asc, eq, sql } from "drizzle-orm";

import { acceptedOrderPurchasesSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { bookedLines } from "~/domains/purchase-money/server/repo/booked-lines";
import { sourceOrderKey } from "~/domains/purchase-money/server/repo/source-order-key";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { purchase, sourceOrderObservation } from "~/server/db/schema";

/**
 * The first copy of a receipt this member sent. Only it is settled: a later
 * copy waits, unlinked, for the bank-charge path to prove a changed total.
 */
export async function readReceiptOrderObservation(
  db: Database,
  input: {
    ledgerPartyId: LedgerPartyId;
    vendorId: VendorId;
    orderLocator: string;
  },
) {
  const orderKey = sourceOrderKey({
    vendorId: input.vendorId,
    orderId: null,
    orderLocator: input.orderLocator,
  });
  const [row] = await getDb(db)
    .select()
    .from(sourceOrderObservation)
    .where(
      and(
        eq(sourceOrderObservation.ledgerPartyId, input.ledgerPartyId),
        eq(sourceOrderObservation.orderKey, orderKey),
      ),
    )
    .orderBy(
      asc(sourceOrderObservation.createdAt),
      asc(sourceOrderObservation.id),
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
