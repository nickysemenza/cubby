import { z } from "zod";
import type { ColorToken, EnumIcon } from "./values/enum-palette.js";

export const shopOrderSource = z.enum(["shopify", "email", "shipment"]);
type ShopOrderSource = z.infer<typeof shopOrderSource>;

const SHOP_ORDER_SOURCE_LABELS: Record<ShopOrderSource, string> = {
  shopify: "Shopify",
  email: "Email",
  shipment: "Shipment",
};

const SHOP_ORDER_SOURCE_GLYPHS: Record<ShopOrderSource, EnumIcon> = {
  shopify: "shopOrder",
  email: "email",
  shipment: "shipment",
};

export const SHOP_ORDER_SOURCE_OPTIONS = shopOrderSource.options.map(
  (value) => ({
    value,
    label: SHOP_ORDER_SOURCE_LABELS[value],
    glyph: SHOP_ORDER_SOURCE_GLYPHS[value],
  }),
);

type ShopDeliveryStatusOption = {
  readonly value: string;
  readonly label: string;
  readonly color: ColorToken;
};

/**
 * Shop's canonical delivery states, labelled for people with condition tones.
 * Raw Shop spelling variants map here via `normalizeShopDeliveryStatus`.
 * Shared by the shopOrder entity manifest and the Shop snapshot payload renderer.
 */
export const SHOP_DELIVERY_STATUS_OPTIONS: readonly ShopDeliveryStatusOption[] =
  [
    { value: "pending", label: "Pending", color: "neutral-status" },
    {
      value: "partially_fulfilled",
      label: "Partially shipped",
      color: "info",
    },
    { value: "fulfilled", label: "Shipped", color: "info" },
    { value: "label_created", label: "Label created", color: "neutral-status" },
    { value: "ready_for_pickup", label: "Ready for pickup", color: "warning" },
    { value: "picked_up", label: "Picked up", color: "info" },
    { value: "in_transit", label: "In transit", color: "info" },
    { value: "out_for_delivery", label: "Out for delivery", color: "info" },
    {
      value: "attempted_delivery",
      label: "Delivery attempted",
      color: "warning",
    },
    { value: "delivered", label: "Delivered", color: "positive" },
    {
      value: "delivered_partially",
      label: "Partially delivered",
      color: "info",
    },
    { value: "delayed", label: "Delayed", color: "warning" },
    { value: "exception", label: "Exception", color: "destructive" },
    { value: "returned", label: "Returned", color: "destructive" },
    { value: "cancelled", label: "Cancelled", color: "destructive" },
    { value: "unknown", label: "Unknown", color: "neutral-status" },
  ] as const;

const SHOP_DELIVERY_STATUS_ALIASES: Readonly<Record<string, string>> = {
  confirmed: "pending",
  unfulfilled: "pending",
  label_printed: "label_created",
  label_purchased: "label_created",
  carrier_picked_up: "in_transit",
  delivery_attempt: "attempted_delivery",
  partially_delivered: "delivered_partially",
  on_hold: "delayed",
  failure: "exception",
  not_delivered: "exception",
  canceled: "cancelled",
};

const SHOP_DELIVERY_STATUS_MAP = new Map<string, ShopDeliveryStatusOption>(
  SHOP_DELIVERY_STATUS_OPTIONS.map((option) => [option.value, option]),
);

/** Normalize a raw Shop delivery/fulfillment token to its canonical value, keeping unknown tokens lowercase. */
export function normalizeShopDeliveryStatus(
  value: string | null | undefined,
): string | null {
  const normalized = value
    ?.trim()
    .toLowerCase()
    .replaceAll(/[\s-]+/g, "_");
  if (!normalized) return null;
  return SHOP_DELIVERY_STATUS_ALIASES[normalized] ?? normalized;
}

/** Human label for a Shop delivery/fulfillment status token, falling back cleanly. */
export function shopDeliveryStatusLabel(value: string): string {
  const canonical = normalizeShopDeliveryStatus(value);
  if (!canonical) return value;
  const known = SHOP_DELIVERY_STATUS_MAP.get(canonical);
  if (known) return known.label;
  const words = canonical.replaceAll("_", " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : value;
}

/** Semantic tone for a Shop delivery/fulfillment status token. */
export function shopDeliveryStatusTone(
  value: string,
): "positive" | "info" | "warning" | "destructive" | "secondary" {
  const canonical = normalizeShopDeliveryStatus(value);
  const color = canonical
    ? SHOP_DELIVERY_STATUS_MAP.get(canonical)?.color
    : undefined;
  if (
    color === "positive" ||
    color === "info" ||
    color === "warning" ||
    color === "destructive"
  )
    return color;
  return "secondary";
}

export const shopRateLimitSource = z.enum([
  "http_429",
  "upstream_tool",
  "local_gate",
]);
