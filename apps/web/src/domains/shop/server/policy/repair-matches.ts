import { z } from "zod";

import { shopLineVariant } from "../../variant";
import { shopPrintedOrderNumber } from "./order";
import type { ShopRecord } from "./read";

const identifier = z.union([
  z.string().regex(/^[A-Z0-9_-]{1,80}$/iu),
  z.int().nonnegative().transform(String),
]);
const printedNumber = z.string().regex(/^#?[A-Z0-9][A-Z0-9-]{0,39}$/iu);
const trackingNumber = z.string().regex(/^[A-Z0-9-]{1,300}$/iu);
const domain = z
  .string()
  .max(253)
  .regex(/^(?:[A-Z0-9-]+\.)+[A-Z0-9-]+$/iu)
  .transform((value) => value.toLowerCase());
const timestamp = z.iso.datetime({ offset: true }).max(40);
const eventCode = z.string().regex(/^[A-Z0-9_-]{1,64}$/iu);
const eventFields = z.object({
  tracking_number: z.unknown().optional(),
  tracking: z.object({ number: z.unknown() }).nullish().catch(null),
  type: z.unknown().optional(),
  status: z.unknown().optional(),
  delivery_status: z.unknown().optional(),
  occurred_at: z.unknown().optional(),
});
const identity = z.object({
  source: z.literal("shopify"),
  seller: z
    .object({
      domain: z.unknown().optional(),
      myshopify_domain: z.unknown().optional(),
      shopify_shop_id: identifier.nullish(),
    })
    .nullish(),
  shopify_shop_id: identifier.nullish(),
  fulfillment: z.object({ events: z.array(z.unknown()) }),
});
const moneyTotals = z.array(z.object({ type: z.string(), amount: z.int() }));
const lineId = z.union([z.string(), z.number()]).nullish().catch(null);
const orderFields = z.object({
  shopify_order_id: identifier,
  placed_at: timestamp,
  currency: z.string().regex(/^[A-Z]{3}$/u),
  totals: moneyTotals,
  line_items: z
    .array(
      z.object({
        id: lineId,
        variant_id: lineId,
        item: z.object({
          id: lineId,
          title: z
            .string()
            .trim()
            .min(1)
            .max(300)
            .refine(
              (title) => !/(?:\w+:\/\/|\bwww\.|[?&]key=|\p{Cc})/iu.test(title),
            ),
          price: z.int().nullish(),
        }),
        quantity: z.object({ total: z.int().positive() }),
        totals: moneyTotals.nullish(),
      }),
    )
    .max(250),
});

type RepairEvent = {
  trackingNumber: string;
  type: string;
  status: string | null;
  occurredAt: string | null;
};

type OrderEvidence = {
  raw: ShopRecord;
  orderIds: Set<string>;
  events: RepairEvent[];
};

function orderNumberKey(value: string) {
  return value.replace(/^#/u, "").toUpperCase();
}

function consistentNumber(raw: ShopRecord, orderId: string) {
  for (const field of ["order_number", "order_name", "name", "label"]) {
    const value = raw[field];
    if (value === undefined) continue;
    const explicit = field === "order_number" || field === "order_name";
    const printed =
      shopPrintedOrderNumber({ [field]: value }) ??
      (explicit
        ? printedNumber.safeParse(
            typeof value === "number" ? String(value) : value,
          ).data
        : undefined);
    if (printed && orderNumberKey(printed) !== orderNumberKey(orderId))
      return false;
  }
  return true;
}

const linkedEmail = orderFields
  .pick({ placed_at: true, line_items: true })
  .extend({
    id: z.string(),
    source: z.literal("email"),
    delivery_status: eventCode,
  });

export function linkedShopEvidence(
  raw: ShopRecord,
  link: { id: string; orderId: string },
) {
  const order = linkedEmail.safeParse(raw).data;
  if (!order || order.id !== link.id || !consistentNumber(raw, link.orderId))
    return null;
  return {
    orderId: link.orderId,
    source: order.source,
    deliveryStatus: order.delivery_status,
    items: order.line_items.map(({ item, quantity }) => ({
      title: item.title,
      quantity: quantity.total,
    })),
  };
}

function projectOrder(orderId: string, evidence: OrderEvidence) {
  const { raw, events } = evidence;
  if (!consistentNumber(raw, orderId)) return null;
  const order = orderFields.safeParse(raw).data;
  if (!order || events.length > 500) return null;
  const totals = new Set(
    order.totals.filter((row) => row.type === "total").map((row) => row.amount),
  );
  const totalMinor = totals.values().next().value;
  if (totals.size !== 1 || totalMinor === undefined) return null;

  return {
    orderId,
    shopifyOrderId: order.shopify_order_id,
    placedAt: order.placed_at,
    currency: order.currency,
    totalMinor,
    items: order.line_items.map((line) => {
      const { item, quantity, totals } = line;
      const variantId = shopLineVariant(line);
      const lineTotals = new Set(
        totals?.filter((row) => row.type === "total").map((row) => row.amount),
      );
      const amount =
        lineTotals.size === 0 && item.price != null
          ? item.price * quantity.total
          : lineTotals.values().next().value;
      return {
        title: item.title,
        quantity: quantity.total,
        ...(variantId && variantId.length <= 64 && { variantId }),
        amountMinor:
          lineTotals.size > 1 ? null : (z.int().safeParse(amount).data ?? null),
      };
    }),
    events,
  };
}

/** Match verified label numbers against seller-scoped Shop fulfillment events. */
export function repairShopMatches(
  orders: readonly ShopRecord[],
  scope: {
    domains: readonly string[];
    shopIds: readonly string[];
    labels: readonly { orderId: string; number: string }[];
  },
) {
  const domains = new Set(scope.domains.map((value) => value.toLowerCase()));
  const shopIds = new Set(scope.shopIds);
  const idsByTracking = new Map<string, Set<string>>();
  const candidates = new Map<string, Set<OrderEvidence>>();
  const conflicted = new Set<string>();
  for (const label of scope.labels) {
    if (!trackingNumber.safeParse(label.number).success) continue;
    const ids = idsByTracking.get(label.number) ?? new Set<string>();
    ids.add(label.orderId);
    idsByTracking.set(label.number, ids);
    candidates.set(label.orderId, new Set());
  }
  for (const ids of idsByTracking.values()) {
    if (ids.size > 1) {
      for (const id of ids) conflicted.add(id);
    }
  }

  for (const raw of orders) {
    const order = identity.safeParse(raw).data;
    if (!order) continue;
    const outerId = order.shopify_shop_id;
    const sellerId = order.seller?.shopify_shop_id;
    if (outerId && sellerId && outerId !== sellerId) continue;
    const shopId = outerId ?? sellerId;
    const pinnedShop = shopId != null && shopIds.has(shopId);
    if (shopIds.size && shopId != null && !pinnedShop) continue;
    const trustedDomain = [
      order.seller?.domain,
      order.seller?.myshopify_domain,
    ].some((value) => {
      const hostname = domain.safeParse(value).data;
      return hostname !== undefined && domains.has(hostname);
    });
    if (!pinnedShop && !trustedDomain) continue;

    const evidence: OrderEvidence = { raw, orderIds: new Set(), events: [] };
    for (const entry of order.fulfillment.events) {
      const event = eventFields.safeParse(entry).data;
      if (!event) continue;
      const direct = event.tracking_number;
      const nested = event.tracking?.number;
      if (direct != null && nested != null && direct !== nested) {
        for (const number of [direct, nested]) {
          if (typeof number !== "string") continue;
          for (const id of idsByTracking.get(number) ?? []) conflicted.add(id);
        }
        continue;
      }
      const number = direct ?? nested;
      if (typeof number !== "string") continue;
      const ids = idsByTracking.get(number);
      if (!ids) continue;
      for (const id of ids) {
        evidence.orderIds.add(id);
        candidates.get(id)?.add(evidence);
      }
      // Keep scanning for conflicting labels even when the output limit is hit.
      if (evidence.events.length > 500) continue;
      evidence.events.push({
        trackingNumber: number,
        type: eventCode.safeParse(event.type).data ?? "unknown",
        status:
          eventCode.safeParse(event.status ?? event.delivery_status).data ??
          null,
        occurredAt: timestamp.safeParse(event.occurred_at).data ?? null,
      });
    }
  }

  return [...candidates].flatMap(([orderId, matches]) => {
    const evidence = matches.values().next().value;
    if (
      !printedNumber.safeParse(orderId).success ||
      conflicted.has(orderId) ||
      matches.size !== 1 ||
      evidence?.orderIds.size !== 1
    )
      return [];
    const match = projectOrder(orderId, evidence);
    return match ? [match] : [];
  });
}
