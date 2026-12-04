import {
  HASH_LABEL,
  ID_LABEL,
  ORDER_EDGE_SPACE,
  ORDER_HASH,
} from "@cubby/schemas/purchase-order-identity";

const ID_LABEL_RE = new RegExp(ID_LABEL, "iu");
const HASH_LABEL_RE = new RegExp(HASH_LABEL, "iu");
const ORDER_SPACE_RE = new RegExp(ORDER_EDGE_SPACE, "gu");
const ORDER_HASH_RE = new RegExp(ORDER_HASH, "u");
const trimOrder = (value: string) => value.replace(ORDER_SPACE_RE, "");
const withoutHash = (value: string) =>
  trimOrder(value.replace(ORDER_HASH_RE, ""));
export const ORDER_ID_REUSE_DAYS = 60;

/**
 * The order identifier a source printed, without its field label. Extraction
 * keeps what the page shows, so one vendor's order can arrive as `Trip ID: X`
 * in one Email and `X` in another; Purchases store this canonical form.
 */
export const canonicalOrderId = (value: string | null): string | null => {
  if (value === null) return null;
  const stripped = trimOrder(
    value.replace(ID_LABEL_RE, "").replace(HASH_LABEL_RE, ""),
  );
  return withoutHash(stripped) ? stripped : null;
};

/**
 * An order number as keys and Purchase lookups compare it: label removed,
 * trimmed, leading `#` removed, upper-cased. Hyphens and suffixes stay, so an
 * Amazon `NNN-NNNNNNN-NNNNNNN` id or a split-shipment `-2` remains its own key.
 */
export const normalizeOrderKey = (value: string) =>
  withoutHash(canonicalOrderId(value) ?? "").toUpperCase();

/** The fixed-width Vendor UUID keeps the following printed token opaque. */
export function vendorOrderScopeKey(vendorId: string, orderId: string | null) {
  const key = orderId === null ? "" : normalizeOrderKey(orderId);
  return key ? `order:vendor:${vendorId}:${key}` : null;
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
