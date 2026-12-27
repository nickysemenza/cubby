import type { LedgerPartyId, VendorId } from "@cubby/schemas/identifiers";
import type { importSourceKind } from "@cubby/schemas/purchase-import";
import {
  canonicalOrderId,
  normalizeOrderKey,
} from "@cubby/schemas/purchase-order-identity";
import type { z } from "zod";

import { compactVendorNameKey } from "~/domains/vendor/server/policy/vendor-identity";
import { plainDateDaysBetween } from "~/lib/household-date";

export { canonicalOrderId, normalizeOrderKey };

export const ORDER_ID_REUSE_DAYS = 60;
export const RECEIPT_DAYS = 3;

/**
 * An order number without the store's own name before it: a store prints
 * "123456" in one place and "STORE-123456" in another. Any other prefix, and
 * every suffix, can be a return, a part shipment or a period, so those stay.
 */
export function withoutStoreName(orderId: string, store: string) {
  const key = normalizeOrderKey(orderId);
  const [, name = "", digits] = /^(.+)[-_ #](\d{5,})$/u.exec(key) ?? [];
  const named = compactVendorNameKey(store);
  return digits && named && compactVendorNameKey(name) === named ? digits : key;
}

/**
 * Whether a store's own mail prints order numbers, and every one is another
 * order's than the one with these numbers. A number that only adds a suffix can
 * be a part shipment of the same order, so it proves no other order.
 */
export function namesOnlyOtherOrders(
  printed: readonly string[],
  own: { store: string; numbers: readonly string[] },
) {
  const keys = (id: string) => [
    normalizeOrderKey(id),
    withoutStoreName(id, own.store),
  ];
  const adds = (long: string, short: string) =>
    long.startsWith(short) && /^[-_/#. ]/u.test(long.slice(short.length));
  const held = own.numbers.flatMap(keys).filter(Boolean);
  const named = printed.flatMap(keys).filter(Boolean);
  return (
    held.length > 0 &&
    named.length > 0 &&
    !named.some((key) =>
      held.some((id) => key === id || adds(key, id) || adds(id, key)),
    )
  );
}

/** Only a member's explicit receipt selection carries household authority. */
export function explicitReceiptTarget<Id extends string>(
  sourceKind: z.infer<typeof importSourceKind>,
  requestedId: Id | null | undefined,
): Id | null {
  return sourceKind === "receipt_photo" ? (requestedId ?? null) : null;
}

/** Keep the receipt's assignment local to that observation within the order. */
export const receiptPhotoTargetField = (observationId: string) =>
  `receipt-photo-target:${observationId}`;

/** The fixed-width Vendor UUID keeps the following printed token opaque. */
function vendorOrderScopeKey(vendorId: string, orderId: string | null) {
  const key = orderId === null ? "" : normalizeOrderKey(orderId);
  return key ? `order:vendor:${vendorId}:${key}` : null;
}

export type PurchaseOwnerRequest<Vendor extends string = VendorId> = {
  vendorId: Vendor;
  orderId: string | null;
  date: string | null;
  explicit?: string | null;
  explicitAuthority?: "member" | "source";
  receiptTargetId?: string | null;
  partyId?: LedgerPartyId | null;
  amountMinor?: bigint | null;
  distinctFrom?: readonly string[];
};

type Owner = {
  id: string;
  vendorId: VendorId;
  orderId: string | null;
  shortcode: string;
  date: string | null;
  deletedAt: Date | null;
};

type OwnerReview =
  | "ambiguous_order"
  | "reused_order_id"
  | "other_party"
  | "target_conflict"
  | "idless_candidates";

export function resolvePurchaseOwner<T extends Owner>(
  req: PurchaseOwnerRequest<string>,
  candidates: {
    purchases: readonly T[];
    idless?: readonly string[];
    partyOf?: (row: T) => LedgerPartyId | null | undefined;
    hasLiveExpense?: (row: T) => boolean;
  },
):
  | { kind: "existing"; purchase: T }
  | { kind: "new"; scopeKey: string | null }
  | { kind: "review"; reason: OwnerReview; candidates: string[] } {
  const review = (reason: OwnerReview, rows: readonly T[]) => ({
    kind: "review" as const,
    reason,
    candidates: rows.map((row) => row.shortcode),
  });
  const key = normalizeOrderKey(req.orderId ?? "");
  const live = candidates.purchases.filter((row) => !row.deletedAt);
  const owners = key
    ? live.filter(
        (row) =>
          row.vendorId === req.vendorId &&
          row.orderId !== null &&
          normalizeOrderKey(row.orderId) === key,
      )
    : [];
  const explicit = live.find((row) => row.id === req.explicit);
  if (req.explicit != null) {
    if (
      !explicit ||
      (req.explicitAuthority !== "member" &&
        explicit.vendorId !== req.vendorId) ||
      (key &&
        explicit.orderId !== null &&
        normalizeOrderKey(explicit.orderId) !== key)
    )
      return review(
        "target_conflict",
        explicit ? [...new Set([explicit, ...owners])] : [],
      );
    const others = owners.filter((row) => row.id !== explicit.id);
    if (
      others.length &&
      (!owners.includes(explicit) ||
        others.some((row) => candidates.hasLiveExpense?.(row) !== false))
    )
      return review("ambiguous_order", owners);
  } else if (owners.length > 1) {
    return review("ambiguous_order", owners);
  }
  const target = explicit ?? owners[0];
  if (target) {
    const party = candidates.partyOf?.(target);
    if (
      req.partyId &&
      party &&
      party !== req.partyId &&
      !(explicit && explicit.id === req.receiptTargetId)
    )
      return review("other_party", [target]);
    if (
      !explicit &&
      target.date &&
      req.date &&
      Math.abs(plainDateDaysBetween(target.date, req.date)) >
        ORDER_ID_REUSE_DAYS
    )
      return review("reused_order_id", [target]);
    return { kind: "existing", purchase: target };
  }
  const unreviewed = candidates.idless?.filter(
    (code) => !req.distinctFrom?.includes(code),
  );
  if (unreviewed?.length)
    return {
      kind: "review",
      reason: "idless_candidates",
      candidates: unreviewed,
    };
  return {
    kind: "new",
    scopeKey: vendorOrderScopeKey(req.vendorId, req.orderId),
  };
}

type PurchaseMergeViolation<Id extends string = string> =
  | { kind: "cross-vendor"; offendingIds: Id[] }
  | { kind: "order-collision"; offendingIds: Id[]; orderIds: string[] };

/**
 * Purchases can merge only within one Vendor and without combining two
 * distinct non-null vendor order identifiers.
 */
export const checkPurchaseMergeSet = <Id extends string, VId extends string>(
  rows: readonly { id: Id; vendorId: VId; orderId: string | null }[],
  keeper: { id: Id; vendorId: VId },
): PurchaseMergeViolation<Id>[] => {
  const violations: PurchaseMergeViolation<Id>[] = [];

  const crossVendor = rows.filter((r) => r.vendorId !== keeper.vendorId);
  if (crossVendor.length > 0) {
    violations.push({
      kind: "cross-vendor",
      offendingIds: crossVendor.map((r) => r.id),
    });
  }

  const orderIdBearers = rows.filter((r) => r.orderId !== null);
  const orderIdentities = new Set(
    orderIdBearers.flatMap((row) =>
      row.orderId === null ? [] : [normalizeOrderKey(row.orderId)],
    ),
  );
  if (orderIdentities.size > 1) {
    violations.push({
      kind: "order-collision",
      offendingIds: orderIdBearers.map((r) => r.id),
      orderIds: orderIdBearers.flatMap((row) =>
        row.orderId === null ? [] : [row.orderId],
      ),
    });
  }

  return violations;
};
