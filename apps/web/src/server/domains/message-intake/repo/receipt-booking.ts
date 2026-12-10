import type { LedgerPartyId, VendorId } from "@cubby/schemas/identifiers";
import { and, eq } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { sourceOrderObservation } from "~/server/db/schema";
import { sourceOrderKey } from "~/server/domains/purchase-money/repo/source-order-key";

/** The member's order observation a receipt capture appended, by its order key. */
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
    .limit(1);
  return row ?? null;
}
