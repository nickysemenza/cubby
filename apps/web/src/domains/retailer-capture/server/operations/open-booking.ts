import type { ActorContext } from "@cubby/schemas/context";
import type { PurchaseId, VendorId } from "@cubby/schemas/identifiers";

import {
  matchUndoneOrder,
  releaseUndoneOrder,
} from "~/domains/purchase-money/server/repo/itemization-undo";
import {
  ownUndoneHolds,
  releaseUndoneItemization,
  type readItemizations,
} from "~/domains/purchase-money/server/repo/purchase-itemization";
import { sourceOrderKey } from "~/domains/purchase-money/server/repo/source-order-key";
import type { Database } from "~/server/db";

import {
  lockCapture,
  orderAccountConflict,
  type CaptureBinding,
} from "../repo/grants";
import { findUnreleasedHolds } from "../repo/held-receipts";
import { reusedNumberHolds } from "../repo/receipt-hold";

/**
 * Who wants an order booked. Only a `member` who names the Purchase brings back
 * what a member undid. A `passive` page visit and a `scheduled` Run never do.
 */
export type BookingAuthority = "member" | "passive" | "scheduled";

type BookingRequest = {
  authority: BookingAuthority;
  store: Pick<CaptureBinding, "vendorId" | "ledgerPartyId">;
  /** The store's Vendor and its sibling retailers. */
  vendorIds: readonly VendorId[];
  /** The member's account there, when a page shows whose it is. */
  account: CaptureBinding | null;
  grantId: string | null;
  order: { orderId: string | null; orderedAt: string | null };
  /** Tells an order without a number from the store's others. */
  orderLocator: string;
  externalKey: string;
  alternateExternalKeys?: readonly string[];
  aliases: readonly string[];
};
type BookingTarget = {
  id: PurchaseId;
  vendorId: VendorId;
  receipts: Awaited<ReturnType<typeof readItemizations>>;
  totalMinor: bigint;
};
type Opened = {
  /** The order's copies that wait for a member. The caller answers them. */
  holds: Awaited<ReturnType<typeof findUnreleasedHolds>>;
  /** The target's own undo holds, which are not among `holds`. */
  ownHolds: string[];
};
type Fence = NonNullable<Awaited<ReturnType<typeof lockCapture>>>;
type Refused<Reason> = { refused: Reason | Fence | "account_conflict" };

/**
 * What every booking of a captured order does before it writes: lock the order
 * at the store and its siblings, recheck the browser and the account, and find
 * what a member held or undid. The caller owns the transaction, holds its money
 * lock, and rolls back or keeps the evidence as it refuses.
 *
 * Without a target no undo is refused or released here, whoever asks:
 * settlement recognizes it, books nothing and keeps the evidence.
 */
export async function openBooking(
  tx: Database,
  actor: ActorContext,
  request: BookingRequest & { target: BookingTarget },
): Promise<Opened | Refused<"undone">>;
export async function openBooking(
  tx: Database,
  actor: ActorContext,
  request: BookingRequest & { target?: undefined },
): Promise<Opened | Refused<never>>;
export async function openBooking(
  tx: Database,
  actor: ActorContext,
  request: BookingRequest & { target?: BookingTarget },
): Promise<Opened | Refused<"undone">> {
  const { store, vendorIds, order, externalKey, target } = request;
  const { orderId } = order;
  const { ledgerPartyId } = store;
  const alternateExternalKeys = request.alternateExternalKeys ?? [];
  const keyAt = (vendorId: VendorId) =>
    sourceOrderKey({ vendorId, orderId, orderLocator: request.orderLocator });
  // Siblings can show one order, so each capture of it takes every store's
  // lock, in one order.
  const refused = await lockCapture(
    tx,
    request.account,
    [...vendorIds.map(keyAt), externalKey, ...alternateExternalKeys].toSorted(),
    request.grantId,
  );
  if (refused) return { refused };
  if (
    (orderId !== null || target) &&
    (await orderAccountConflict(
      tx,
      store,
      keyAt(store.vendorId),
      orderId,
      externalKey,
      target?.id,
    ))
  )
    return { refused: "account_conflict" };

  const ownHolds = target ? await ownUndoneHolds(tx, target.receipts) : [];
  const holds = await findUnreleasedHolds(tx, store, {
    vendorIds,
    externalKey,
    alternateExternalKeys,
    orderId,
    aliases: request.aliases,
    exceptIds: target
      ? ownHolds
      : await reusedNumberHolds(tx, ledgerPartyId, vendorIds, order),
  });
  if (!target) return { holds, ownHolds };

  const undoneScope = {
    vendorIds: [...vendorIds, target.vendorId],
    ledgerPartyId,
    candidate: { orderId },
  };
  const booking = { totalMinor: target.totalMinor, date: order.orderedAt };
  if (request.authority !== "member")
    return (await matchUndoneOrder(tx, {
      ...undoneScope,
      booking,
      hasMemberTarget: false,
      linkedPurchaseId: target.id,
    }))
      ? { refused: "undone" }
      : { holds, ownHolds };
  const undone = target.receipts.find((entry) => entry.undone);
  if (undone) await releaseUndoneItemization(tx, actor, undone.receipt);
  await releaseUndoneOrder(tx, actor, undoneScope, undefined, {
    ...booking,
    linkedPurchaseId: target.id,
  });
  return { holds, ownHolds };
}
