import type { VendorId } from "@cubby/schemas/identifiers";

import { normalizeOrderKey } from "~/domains/purchase-money/server/repo/order-identity";
import type { Database } from "~/server/db";

import type { CaptureMember } from "../repo/grants";
import {
  findMemberPurchasesByOrder,
  locatorsByKey,
  locatorsByUrl,
  orderMemoryKey,
  readMemberPurchase,
  type KnownPurchase,
} from "../repo/order-memory";
import type { StoreVendor } from "../repo/store-resolver";
import type {
  ClipOrderMemory,
  ClipPurchase,
  ClipStoreVendor,
} from "./clip-handler";

export const clipVendorOf = (vendor: StoreVendor): ClipStoreVendor => ({
  vendorId: vendor.vendorId,
  vendorShortcode: vendor.vendorShortcode,
  vendorName: vendor.vendorName,
  domains: vendor.domains,
  vendorIds: vendor.vendorIds,
});

export const clipPurchaseOf = (
  known: KnownPurchase | null,
): ClipPurchase | null =>
  known
    ? {
        id: known.id,
        shortcode: known.shortcode,
        orderId: known.orderId,
        vendorId: known.vendorId,
        totalMinor: known.total,
        state: known.state,
      }
    : null;

/** The member's existing order, by order number or a recorded locator URL. */
export async function readOrderMemory(
  db: Database,
  member: CaptureMember,
  {
    vendorIds,
    orderId,
    pageKey,
    urls,
  }: {
    vendorIds: readonly VendorId[];
    orderId: string | null;
    pageKey: string;
    urls: readonly string[];
  },
): Promise<ClipOrderMemory> {
  const located = await locatorsByUrl(db, member, vendorIds, urls);
  const locatedOrderIds = [
    ...new Set(located.flatMap((row) => (row.orderId ? [row.orderId] : []))),
  ];
  const locatedOrderId =
    locatedOrderIds.length === 1 ? locatedOrderIds[0]! : null;
  const effective = orderId ?? locatedOrderId;
  const key = (effective && orderMemoryKey(effective)) || pageKey;
  let found: KnownPurchase[];
  if (effective)
    found =
      (
        await findMemberPurchasesByOrder(db, member, vendorIds, [effective])
      ).get(normalizeOrderKey(effective)) ?? [];
  else {
    const ids = [
      ...new Set(
        located.flatMap((row) => (row.purchaseId ? [row.purchaseId] : [])),
      ),
    ];
    const only =
      ids.length === 1 ? await readMemberPurchase(db, member, ids[0]!) : null;
    found = only ? [only] : [];
  }
  const memory = await locatorsByKey(db, member, vendorIds, [key]);
  return {
    locatedOrderId,
    purchase: found.length === 1 ? clipPurchaseOf(found[0]!) : null,
    ambiguous: found.length > 1,
    fingerprint:
      memory.find((row) => row.receiptFingerprint)?.receiptFingerprint ?? null,
  };
}
