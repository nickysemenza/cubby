import {
  parseEntityId,
  type LedgerPartyId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import {
  browserHoldDetail,
  browserHoldReasons,
} from "@cubby/schemas/purchase-import";

import { printedOrderDate } from "~/domains/purchase-money/server/policy/order-booking";
import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import { reusedNumberPurchases } from "~/domains/purchase-money/server/repo/itemization-undo";
import {
  ownUndoneHolds,
  readItemizations,
} from "~/domains/purchase-money/server/repo/purchase-itemization";
import { loadSiblingVendorIds } from "~/domains/purchase-money/server/repo/sibling-vendors";
import type { Database } from "~/server/db";

import { findUnreleasedHold } from "./held-receipts";

/**
 * The undo holds on another order that printed this number. A much later
 * order may reuse it, and an undo says nothing about that one. An order whose
 * day is unknown reuses nothing.
 */
export async function reusedNumberHolds(
  tx: Database,
  ledgerPartyId: LedgerPartyId,
  vendorIds: readonly string[],
  order: { orderId: string | null; orderedAt: string | null },
): Promise<string[]> {
  const reused = await reusedNumberPurchases(
    tx,
    { vendorIds, ledgerPartyId, candidate: { orderId: order.orderId } },
    order.orderedAt ? printedOrderDate(order.orderedAt) : null,
  );
  const receipts = await Promise.all(
    reused.map((id) => readItemizations(tx, parseEntityId("purchase", id))),
  );
  return ownUndoneHolds(tx, receipts.flat());
}

/**
 * The hold this receipt, however it changed since, waits under. An
 * undo's own hold does not cover a much later order that reuses its number.
 */
export async function waitsUnderHold(
  tx: Database,
  ledgerPartyId: LedgerPartyId,
  receipt: {
    vendorId: VendorId;
    externalKey: string;
    orderId: string | null;
    orderedAt: string | null;
  },
) {
  const vendorIds = [
    receipt.vendorId,
    ...(await loadSiblingVendorIds(tx, receipt.vendorId)),
  ];
  const orderKey = normalizeOrderKey(receipt.orderId ?? "");
  const hold = await findUnreleasedHold(
    tx,
    { ledgerPartyId },
    {
      ...receipt,
      vendorIds,
      aliases: orderKey ? [`order:${orderKey}`] : [],
      exceptIds: await reusedNumberHolds(tx, ledgerPartyId, vendorIds, receipt),
    },
  );
  return hold && browserHoldDetail(browserHoldReasons(hold.extraction));
}
