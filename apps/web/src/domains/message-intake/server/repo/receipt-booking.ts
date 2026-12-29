import type {
  LedgerPartyId,
  PurchaseId,
  VendorId,
} from "@cubby/schemas/identifiers";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, asc, eq, ne, sql } from "drizzle-orm";

import { acceptedOrderPurchasesSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { bookedLines } from "~/domains/purchase-money/server/repo/booked-lines";
import { sourceOrderKey } from "~/domains/purchase-money/server/repo/source-order-key";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { purchase, sourceOrderObservation } from "~/server/db/schema";

/**
 * Use a full-token locator for new long links. A legacy locator can be reused
 * only when its retained sources identify the same receipt.
 */
export async function resolveToastOrderLocator(
  db: Database,
  vendorId: VendorId,
  token: string,
): Promise<string | null> {
  const legacy = token.slice(0, 128);
  if (token.length < 128) return token;
  const orderKey = sourceOrderKey({
    vendorId,
    orderId: null,
    orderLocator: legacy,
  });
  const externalKey = `toast:${token}`;
  const exact = eq(sourceOrderObservation.sourceExternalKey, externalKey);
  const [identity] = await getDb(db)
    .select({
      own: sql<boolean>`coalesce(bool_or(${exact}), false)`,
      other: sql<boolean>`coalesce(bool_or(${ne(sourceOrderObservation.sourceExternalKey, externalKey)}), false)`,
    })
    .from(sourceOrderObservation)
    .where(eq(sourceOrderObservation.orderKey, orderKey));
  if (identity?.own) return identity.other ? null : legacy;
  if (token.length === 128 && !identity?.other) return token;
  return `toast-sha256:${await sha256Hex(token)}`;
}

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
    externalKey: string;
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
        eq(sourceOrderObservation.sourceExternalKey, input.externalKey),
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
