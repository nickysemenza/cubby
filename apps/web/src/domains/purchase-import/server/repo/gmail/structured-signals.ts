import type {
  EmailStructuredOrder,
  EmailStructuredParcel,
  EmailStructuredSignals,
} from "@cubby/schemas/email-fields";
import type { shipmentEventKind } from "@cubby/schemas/shipment-evidence";
import type { z } from "zod";

import { normalizeTrackingNumber } from "~/domains/shipment/server/repo/carrier-recognition";
import {
  isBrandedSendgrid,
  isClickWrapper,
  redactTrackingUrl,
  TRACKING_ANCHOR_CUE,
  trackingPortalKind,
  UNSAFE_LINK_WORDING,
} from "~/domains/shipment/server/repo/tracking-portals";

import {
  carrierWordingStatus,
  parseCarrierEmail,
} from "./carrier-email-parsers";

type ShipmentEventKind = z.infer<typeof shipmentEventKind>;
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

/**
 * Deterministic structured signals of one Email original: schema.org
 * `ParcelDelivery`, `Order` and `Invoice` markup (JSON-LD and microdata), a
 * carrier-direct feed's parcels, and links whose anchor names tracking. Pure;
 * the caller stores the result with the Email's mail keys.
 */

const MAX_SCRIPTS = 20;
const MAX_SCRIPT_CHARS = 200_000;
const MAX_NODES = 500;

const isObject = (value: Json | undefined): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: Json | undefined, max = 500): string | null => {
  if (typeof value === "number") return String(value);
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
};

/** The schema.org type names a node declares, without their vocabulary URL. */
function typesOf(node: JsonObject): string[] {
  const raw = node["@type"];
  const values = Array.isArray(raw) ? raw : [raw];
  return values.flatMap((value) =>
    typeof value === "string"
      ? [value.replace(/^https?:\/\/schema\.org\//iu, "")]
      : [],
  );
}

/** A schema.org enumeration token (`http://schema.org/OrderDelivered` → `OrderDelivered`). */
const token = (value: Json | undefined) => {
  const raw = isObject(value) ? (value["@id"] ?? value.name) : value;
  return text(raw)?.replace(/^https?:\/\/schema\.org\//iu, "") ?? null;
};

const name = (value: Json | undefined): string | null =>
  isObject(value) ? text(value.name) : text(value);

/** A calendar day from an ISO date or datetime, as printed. */
const day = (value: Json | undefined) => {
  const raw = text(value);
  return raw && /^\d{4}-\d{2}-\d{2}/u.test(raw) ? raw.slice(0, 10) : null;
};

const ORDER_STATUS: Record<string, ShipmentEventKind | null> = {
  OrderDelivered: "delivered",
  OrderInTransit: "in_transit",
  OrderPickupAvailable: "out_for_delivery",
  OrderProblem: "exception",
  OrderCancelled: "cancelled",
  OrderReturned: "returned",
  OrderProcessing: "unknown",
  OrderPaymentDue: null,
};

function statusOf(value: Json | undefined): ShipmentEventKind | null {
  const raw = token(value);
  if (!raw) return null;
  if (raw in ORDER_STATUS) return ORDER_STATUS[raw] ?? null;
  return carrierWordingStatus(raw.replace(/([a-z])([A-Z])/gu, "$1 $2"));
}

/** Every object node of a JSON-LD document, following arrays, `@graph` and nesting. */
function nodesOf(root: Json): JsonObject[] {
  const found: JsonObject[] = [];
  const stack: Json[] = [root];
  while (stack.length && found.length < MAX_NODES) {
    const value = stack.pop()!;
    if (Array.isArray(value)) stack.push(...value);
    else if (isObject(value)) {
      found.push(value);
      for (const child of Object.values(value))
        if (typeof child === "object" && child !== null) stack.push(child);
    }
  }
  return found;
}

const itemNames = (value: Json | undefined) =>
  (Array.isArray(value) ? value : value === undefined ? [] : [value])
    .flatMap((item) => {
      const itemName = isObject(item)
        ? (name(item.itemOffered) ?? name(item))
        : null;
      return itemName ? [itemName.slice(0, 500)] : [];
    })
    .slice(0, 50);

function parcelFrom(
  node: JsonObject,
  source: EmailStructuredParcel["source"],
): EmailStructuredParcel {
  const order = isObject(node.partOfOrder) ? node.partOfOrder : null;
  const tracking = text(node.trackingNumber);
  return {
    source,
    trackingNumber: tracking ? normalizeTrackingNumber(tracking) : null,
    carrierName: name(node.carrier) ?? name(node.provider),
    status:
      statusOf(node.deliveryStatus) ?? statusOf(order?.orderStatus) ?? null,
    rawStatus: token(node.deliveryStatus) ?? token(order?.orderStatus),
    eventDay: null,
    expectedArrivalFrom: day(node.expectedArrivalFrom),
    expectedArrivalUntil: day(node.expectedArrivalUntil),
    trackingUrl: text(node.trackingUrl, 2000),
    orderNumber: text(order?.orderNumber),
    items: itemNames(node.itemShipped),
  };
}

function orderFrom(
  node: JsonObject,
  kind: EmailStructuredOrder["kind"],
  source: EmailStructuredOrder["source"],
): EmailStructuredOrder {
  const offers = node.acceptedOffer ?? node.orderedItem;
  const lines = Array.isArray(offers) ? offers.length : offers ? 1 : 0;
  const referenced = isObject(node.referencesOrder)
    ? node.referencesOrder
    : null;
  return {
    source,
    kind,
    orderNumber:
      text(node.orderNumber) ??
      text(referenced?.orderNumber) ??
      text(node.confirmationNumber),
    orderStatus: token(node.orderStatus) ?? token(node.paymentStatus),
    merchantName:
      name(node.merchant) ?? name(node.seller) ?? name(node.provider),
    lineItemCount: lines,
    totalPrice:
      text(node.price) ??
      text(
        isObject(node.totalPaymentDue) ? node.totalPaymentDue.price : null,
      ) ??
      text(node.totalPaymentDue),
    currency:
      text(node.priceCurrency) ??
      text(
        isObject(node.totalPaymentDue)
          ? node.totalPaymentDue.priceCurrency
          : null,
      ),
  };
}

const decodeEntities = (value: string) =>
  value
    .replaceAll("&quot;", '"')
    .replaceAll("&#34;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");

/** JSON-LD `ParcelDelivery`, `Order` and `Invoice` nodes of an HTML body. */
export function jsonLdSignals(html: string) {
  const parcels: EmailStructuredParcel[] = [];
  const orders: EmailStructuredOrder[] = [];
  const scripts = html.matchAll(
    /<script\b[^>]*\btype\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/giu,
  );
  let count = 0;
  for (const [, body] of scripts) {
    if (++count > MAX_SCRIPTS) break;
    if (!body || body.length > MAX_SCRIPT_CHARS) continue;
    let parsed: Json;
    try {
      // SAFETY: JSON.parse returns only JSON values.
      parsed = JSON.parse(body.trim()) as Json;
    } catch {
      try {
        // SAFETY: JSON.parse returns only JSON values.
        parsed = JSON.parse(decodeEntities(body.trim())) as Json;
      } catch {
        // SILENT: malformed markup is no structured signal.
        continue;
      }
    }
    for (const node of nodesOf(parsed)) {
      const types = typesOf(node);
      if (types.includes("ParcelDelivery"))
        parcels.push(parcelFrom(node, "json_ld"));
      else if (types.includes("Order"))
        orders.push(orderFrom(node, "order", "json_ld"));
      else if (types.includes("Invoice"))
        orders.push(orderFrom(node, "invoice", "json_ld"));
    }
  }
  return { parcels, orders };
}

/**
 * Microdata `itemprop` values of the first `ParcelDelivery`, `Order` or
 * `Invoice` scope. Nested scopes are flattened: microdata in mail is shallow,
 * and the caller treats every value as a hint a writer verifies.
 */
function microdataSignals(html: string) {
  const parcels: EmailStructuredParcel[] = [];
  const orders: EmailStructuredOrder[] = [];
  // Ignore comments and raw-text elements, where tag-like text is not markup.
  const tags =
    /<!--[\s\S]*?-->|<(script|style|textarea|title)\b[^>]*>[\s\S]*?<\/\1\s*>|<(\/?)([a-z][a-z0-9:-]*)\b((?:"[^"]*"|'[^']*'|[^"'<>])*)>([^<]*)/giu;
  const voidElement =
    /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/u;
  const stack: string[] = [];
  const props: JsonObject = {};
  let kind: string | undefined;
  let start = 0;
  for (const match of html.matchAll(tags)) {
    const [, ignored, closing, rawTag, attributes = "", inner = ""] = match;
    if (ignored || !rawTag) continue;
    const tag = rawTag.toLowerCase();
    const attrs = new Map(
      [
        ...attributes.matchAll(
          /(?:^|\s)([^\s="'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/gu,
        ),
      ].map(([, name, double, single, unquoted]) => [
        name!.toLowerCase(),
        double ?? single ?? unquoted ?? "",
      ]),
    );
    if (!kind) {
      if (closing || voidElement.test(tag)) continue;
      kind = /^https?:\/\/schema\.org\/(ParcelDelivery|Order|Invoice)$/u.exec(
        attrs.get("itemtype") ?? "",
      )?.[1];
      if (kind) {
        start = match.index;
        stack.push(tag);
      }
      continue;
    }
    if (match.index - start > 100_000) return { parcels, orders };
    if (closing) {
      if (stack.pop() !== tag) return { parcels, orders };
      if (!stack.length) break;
      continue;
    }
    if (!voidElement.test(tag)) stack.push(tag);
    const prop = attrs.get("itemprop");
    if (!prop || !/^[A-Za-z]+$/u.test(prop) || prop in props) continue;
    const content =
      attrs.get("content") ??
      attrs.get("href") ??
      attrs.get("datetime") ??
      inner;
    const value = decodeEntities(content).trim();
    if (value) props[prop] = value;
  }
  if (!kind || stack.length) return { parcels, orders };
  if (kind === "ParcelDelivery")
    parcels.push(
      parcelFrom(
        {
          ...props,
          carrier: props.carrier ?? props.name ?? null,
          partOfOrder: {
            orderNumber: props.orderNumber ?? null,
            orderStatus: props.orderStatus ?? null,
          },
        },
        "microdata",
      ),
    );
  else
    orders.push(
      orderFrom(props, kind === "Invoice" ? "invoice" : "order", "microdata"),
    );
  return { parcels, orders };
}

/**
 * Links worth following for a public tracking page: a direct allowlisted
 * portal, or a click wrapper whose anchor names tracking. Action links
 * (unsubscribe, cancel, sign in, review) never qualify, whatever the anchor.
 */
export function selectTrackingLinks(
  links: readonly { href: string; text: string }[],
  limit = 20,
) {
  const seen = new Set<string>();
  const selected: { href: string; text: string; wrapped: boolean }[] = [];
  for (const link of links) {
    if (selected.length >= limit) break;
    if (seen.has(link.href)) continue;
    const anchor = link.text.replace(/\s+/gu, " ").trim();
    const wrapped = isClickWrapper(link.href);
    if (UNSAFE_LINK_WORDING.test(anchor)) continue;
    if (
      wrapped &&
      isBrandedSendgrid(new URL(link.href)) &&
      !/^(?:track(?:\s+(?:my|your|the))?\s+(?:order|package|shipment|delivery)|view (?:my|your) order|track now)$/iu.test(
        anchor,
      )
    )
      continue;
    if (
      !trackingPortalKind(link.href) &&
      !(wrapped && TRACKING_ANCHOR_CUE.test(anchor))
    )
      continue;
    seen.add(link.href);
    selected.push({ href: link.href, text: anchor.slice(0, 200), wrapped });
  }
  return selected;
}

/** `selectTrackingLinks` with secrets redacted, as the Email retains them. */
function trackingLinkCandidates(
  links: readonly { href: string; text: string }[],
): EmailStructuredSignals["trackingLinks"] {
  return selectTrackingLinks(links).map((link) => ({
    ...link,
    href: redactTrackingUrl(link.href),
  }));
}

/** Every structured signal of one original. */
export function extractStructuredSignals(input: {
  sender: string | null;
  subject: string | null;
  html: string | null;
  text: string;
  links: readonly { href: string; text: string }[];
  receivedDay: string | null;
}): EmailStructuredSignals {
  const jsonLd = input.html
    ? jsonLdSignals(input.html)
    : { parcels: [], orders: [] };
  const microdata =
    input.html && !jsonLd.parcels.length && !jsonLd.orders.length
      ? microdataSignals(input.html)
      : { parcels: [], orders: [] };
  const feed = parseCarrierEmail({
    sender: input.sender,
    subject: input.subject,
    text: input.text,
    links: input.links.map((link) => link.href),
    receivedDay: input.receivedDay,
  });
  const carrierParcels: EmailStructuredParcel[] = (feed?.packages ?? []).map(
    (parcel) => ({
      source: "carrier_email",
      trackingNumber: parcel.trackingNumber,
      carrierName: feed!.carrierName,
      status: parcel.status,
      rawStatus: parcel.rawStatus.slice(0, 500) || null,
      eventDay: parcel.eventDay,
      expectedArrivalFrom: null,
      expectedArrivalUntil: parcel.expectedDay,
      trackingUrl: null,
      orderNumber: null,
      items: [],
    }),
  );
  return {
    version: 1,
    parcels: [...jsonLd.parcels, ...microdata.parcels, ...carrierParcels].slice(
      0,
      50,
    ),
    orders: [...jsonLd.orders, ...microdata.orders].slice(0, 20),
    carrierFeed: feed?.feed ?? null,
    letterOnly: feed?.letterOnly ?? false,
    trackingLinks: trackingLinkCandidates(input.links),
  };
}
