import { z } from "zod";
import type { ColorToken, EnumIcon } from "./values/enum-palette.js";

export const shopOrderSource = z.enum(["shopify", "email", "shipment"]);
export type ShopOrderSource = z.infer<typeof shopOrderSource>;

export const SHOP_ORDER_SOURCE_LABELS: Record<ShopOrderSource, string> = {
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
 * Shop's free-text delivery states, labelled for people with condition tones.
 * Shared by the shopOrder entity manifest and the Shop snapshot payload renderer.
 */
export const SHOP_DELIVERY_STATUS_OPTIONS: readonly ShopDeliveryStatusOption[] =
  [
    { value: "pending", label: "Pending", color: "neutral-status" },
    { value: "confirmed", label: "Confirmed", color: "neutral-status" },
    { value: "unfulfilled", label: "Not shipped", color: "neutral-status" },
    {
      value: "partially_fulfilled",
      label: "Partially shipped",
      color: "info",
    },
    { value: "fulfilled", label: "Shipped", color: "info" },
    { value: "label_created", label: "Label created", color: "neutral-status" },
    { value: "label_printed", label: "Label printed", color: "neutral-status" },
    {
      value: "label_purchased",
      label: "Label purchased",
      color: "neutral-status",
    },
    { value: "ready_for_pickup", label: "Ready for pickup", color: "warning" },
    { value: "picked_up", label: "Picked up", color: "info" },
    { value: "carrier_picked_up", label: "Carrier picked up", color: "info" },
    { value: "in_transit", label: "In transit", color: "info" },
    { value: "out_for_delivery", label: "Out for delivery", color: "info" },
    {
      value: "attempted_delivery",
      label: "Delivery attempted",
      color: "warning",
    },
    {
      value: "delivery_attempt",
      label: "Delivery attempted",
      color: "warning",
    },
    { value: "delivered", label: "Delivered", color: "positive" },
    {
      value: "delivered_partially",
      label: "Partially delivered",
      color: "info",
    },
    {
      value: "partially_delivered",
      label: "Partially delivered",
      color: "info",
    },
    { value: "delayed", label: "Delayed", color: "warning" },
    { value: "on_hold", label: "On hold", color: "warning" },
    { value: "exception", label: "Exception", color: "destructive" },
    { value: "failure", label: "Failed", color: "destructive" },
    { value: "not_delivered", label: "Not delivered", color: "destructive" },
    { value: "returned", label: "Returned", color: "destructive" },
    { value: "cancelled", label: "Cancelled", color: "destructive" },
    { value: "canceled", label: "Cancelled", color: "destructive" },
    { value: "unknown", label: "Unknown", color: "neutral-status" },
  ] as const;

const SHOP_DELIVERY_STATUS_MAP = new Map<string, ShopDeliveryStatusOption>(
  SHOP_DELIVERY_STATUS_OPTIONS.map((option) => [option.value, option]),
);

/** Human label for a Shop delivery/fulfillment status token, falling back cleanly. */
export function shopDeliveryStatusLabel(value: string): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replaceAll(/[\s-]+/g, "_");
  const known = SHOP_DELIVERY_STATUS_MAP.get(normalized);
  if (known) return known.label;
  const words = normalized.replaceAll("_", " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : value;
}

/** Semantic tone for a Shop delivery/fulfillment status token. */
export function shopDeliveryStatusTone(
  value: string,
): "positive" | "info" | "warning" | "destructive" | "secondary" {
  const normalized = value
    .trim()
    .toLowerCase()
    .replaceAll(/[\s-]+/g, "_");
  const color = SHOP_DELIVERY_STATUS_MAP.get(normalized)?.color;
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
