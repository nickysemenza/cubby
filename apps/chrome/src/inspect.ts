/**
 * Generic page inspection: what a page read by `compactPageBundle` is, which
 * order it names, and what it can tell Cubby, for any store.
 *
 * Order identity is ranked, strongest first:
 * - JSON-LD `Order.orderNumber`;
 * - a labeled heading or line (`Order #103565`, `Order Number: SYN-1001`,
 *   `Confirmation #A1B2C3`) or the page title (`Order #103565 - Shop`);
 * - an `orderID` / `orderNumber` / `order_id` query parameter the page also
 *   shows.
 * A query parameter the page does not show, or a path id, is only a weak
 * candidate. A number nobody labels (a price, a phone number, a tracking
 * number such as `1Z…` or a long carrier number) is never an order number.
 *
 * An opaque detail path (`/orders/8172986007750` naming order `#103565`) is a
 * navigation locator, kept apart as `orderLocatorUrl` with no query string.
 * Two different strong order numbers on one page are a conflict: the page
 * names no single order, so passive capture backs off.
 */
import type { LineEvidence, ProductIdentifier } from "./api.ts";
import { bareUrl, isHttpsUrl } from "./api.ts";
import type {
  BundleLine,
  BundleOrderRow,
  PageBundle,
} from "./compact-bundle.ts";

export type PageKind =
  | "pdf"
  | "recipe"
  | "order"
  | "order_list"
  | "product"
  | "page";

/** One order row as the worker keeps it: wire fields plus its fetchable image. */
type InspectedLine = LineEvidence & { imageSrc?: string };

export type PageInspection = {
  kind: PageKind;
  title: string;
  /** The single unambiguous strong order number, or null. */
  orderId: string | null;
  /** Strong order numbers, strongest first; more than one is a conflict. */
  strongOrderIds: string[];
  conflictingOrderIds: boolean;
  /** Up to 5 order numbers, strongest first, for Cubby's context lookup. */
  candidateOrderIds: string[];
  /** The opaque same-origin detail URL, origin and path only. */
  orderLocatorUrl: string | null;
  identifiers: ProductIdentifier[];
  /** Row-associated order lines (order pages only), at most 100. */
  lineEvidence: InspectedLine[];
  /** Same-row order numbers and detail links of an order list. */
  visibleOrders: BundleOrderRow[];
  /** The order's printed total, when the page states one. */
  total: number | null;
  /** The page's store host, without a leading `www.`. */
  storeHost: string | null;
  /**
   * Refund, return, cancellation, adjustment and status lines the page
   * prints, normalized; part of the receipt fingerprint, never sent.
   */
  statusCues: string[];
  /**
   * Every JSON-LD Order's and Invoice's facts (status, payment, prices,
   * items); part of the receipt fingerprint, never sent.
   */
  orderFacts: unknown[];
  /** The page reads as a finished receipt: lines, an Order, or a total. */
  receiptSignals: boolean;
  challenge: boolean;
  checkoutForm: boolean;
};

const ORDER_LABEL =
  /\b(?:order|confirmation)\b(?:\s+(?:number|no\.?|num|id|code))?\s*(?:[:#]|is)?\s*#?\s*([A-Z0-9](?:[A-Z0-9-]{0,62}[A-Z0-9])?)/giu;

/**
 * An order number as Cubby keys it: trimmed, a leading `#` dropped,
 * upper-cased. Hyphens and suffixes stay, so `#SYN-1001` and `syn-1001`
 * compare equal while `SYN-1001` and `SYN1001` (or a split shipment's `-2`)
 * stay different orders.
 */
export const orderKey = (value: string) =>
  value.trim().replace(/^#\s*/u, "").toUpperCase();

/** Whether `value` can be an order number rather than a word or a tracking number. */
function plausibleOrderId(value: string) {
  return (
    value.length >= 3 &&
    value.length <= 64 &&
    /\d/u.test(value) &&
    !/^1Z[0-9A-Z]{16}$/iu.test(value) &&
    !/^\d{20,}$/u.test(value)
  );
}

/** Order numbers `text` labels as such, in reading order. */
function labeledOrderIds(text: string): string[] {
  const ids: string[] = [];
  for (const match of text.matchAll(ORDER_LABEL)) {
    const id = match[1] ?? "";
    if (plausibleOrderId(id)) ids.push(id);
  }
  return ids;
}

/** Every `orderNumber` of an Order or Invoice in scrubbed JSON-LD. */
function jsonLdOrderNumbers(node: unknown, found: string[] = [], depth = 0) {
  if (!node || typeof node !== "object" || depth > 8) return found;
  if (Array.isArray(node)) {
    for (const item of node) jsonLdOrderNumbers(item, found, depth + 1);
    return found;
  }
  const record = node as Record<string, unknown>;
  for (const field of ["orderNumber", "confirmationNumber"] as const) {
    const raw = record[field];
    for (const value of Array.isArray(raw) ? raw : [raw]) {
      if (typeof value === "string" || typeof value === "number") {
        const id = String(value).trim().replace(/^#/u, "");
        if (plausibleOrderId(id)) found.push(id);
      }
    }
  }
  for (const key of [
    "@graph",
    "mainEntity",
    "partOfInvoice",
    "referencesOrder",
  ])
    jsonLdOrderNumbers(record[key], found, depth + 1);
  return found;
}

/** Fields of a JSON-LD order that say what was bought, paid and changed. */
const ORDER_FACT_FIELDS = new Set([
  "@type",
  "@id",
  "@value",
  "orderNumber",
  "confirmationNumber",
  "orderDate",
  "orderStatus",
  "orderItemStatus",
  "orderItemNumber",
  "orderQuantity",
  "orderedItem",
  "itemOffered",
  "acceptedOffer",
  "paymentMethod",
  "paymentStatus",
  "paymentDueDate",
  "price",
  "totalPrice",
  "priceCurrency",
  "currency",
  "value",
  "totalPaymentDue",
  "priceSpecification",
  "discount",
  "discountCurrency",
  "orderDelivery",
  "deliveryStatus",
  "name",
  "alternateName",
  "url",
  "sku",
  "seller",
  "merchant",
  "partOfInvoice",
  "referencesOrder",
]);

/** A JSON-LD value reduced to its order facts, with stable key order. */
function orderFacts(node: unknown, depth = 0): unknown {
  if (depth > 8 || node === null || node === undefined) return null;
  if (typeof node === "string")
    return node
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\/(?:www\.)?schema\.org\//u, "");
  if (typeof node === "number" || typeof node === "boolean") return node;
  if (Array.isArray(node))
    return node.slice(0, 100).map((item) => orderFacts(item, depth + 1));
  if (typeof node !== "object") return null;
  const record = node as Record<string, unknown>;
  return Object.keys(record)
    .filter((key) => ORDER_FACT_FIELDS.has(key))
    .sort()
    .map((key) => [key, orderFacts(record[key], depth + 1)]);
}

/** Whether a JSON-LD node is an Order or Invoice. */
function isOrderNode(record: Record<string, unknown>) {
  const types = [record["@type"]]
    .flat()
    .filter((type): type is string => typeof type === "string")
    .map((type) => type.replace(/^.*[/:#]/u, "").toLowerCase());
  return (
    record["orderNumber"] !== undefined ||
    types.includes("order") ||
    types.includes("invoice")
  );
}

/**
 * The facts of every JSON-LD Order and Invoice on the page: number, status
 * (a string, list or object), payment methods and status, prices, currency,
 * and each item's quantity, price and status. A JSON-LD-only change, such as
 * an order turning `OrderCancelled` or a refund, changes them.
 */
function jsonLdOrderFacts(
  node: unknown,
  found: unknown[] = [],
  depth = 0,
): unknown[] {
  if (!node || typeof node !== "object" || depth > 8 || found.length >= 20)
    return found;
  if (Array.isArray(node)) {
    for (const item of node) jsonLdOrderFacts(item, found, depth + 1);
    return found;
  }
  const record = node as Record<string, unknown>;
  if (isOrderNode(record)) found.push(orderFacts(record));
  for (const key of [
    "@graph",
    "mainEntity",
    "partOfInvoice",
    "referencesOrder",
  ])
    jsonLdOrderFacts(record[key], found, depth + 1);
  return found;
}

/** The printed order total from JSON-LD or a `Total` line. */
function orderTotal(bundle: PageBundle): number | null {
  const fromLd = (node: unknown, depth = 0): number | null => {
    if (!node || typeof node !== "object" || depth > 6) return null;
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = fromLd(item, depth + 1);
        if (found !== null) return found;
      }
      return null;
    }
    const record = node as Record<string, unknown>;
    if (record["orderNumber"] !== undefined) {
      const due = record["totalPaymentDue"] as
        | Record<string, unknown>
        | undefined;
      const value = due?.["price"] ?? due?.["value"] ?? record["price"];
      const amount = Number(value);
      if (value !== undefined && Number.isFinite(amount)) return amount;
    }
    return fromLd(record["@graph"], depth + 1);
  };
  const ld = fromLd(bundle.jsonLd);
  if (ld !== null) return ld;
  let total: number | null = null;
  for (const line of bundle.lines) {
    const match =
      /^(?:order\s+|grand\s+)?total(?:\s+paid)?\s*:?\s*(?:USD\s*)?(-?)\s*[$€£]?\s*(\d[\d,]*\.\d{2})/iu.exec(
        line,
      );
    if (match)
      total = Number(match[2]!.replaceAll(",", "")) * (match[1] ? -1 : 1);
  }
  return total;
}

/** Adds `value` to `list` unless an equal order number is there already. */
function addOrderId(list: string[], value: string) {
  if (!list.some((existing) => orderKey(existing) === orderKey(value)))
    list.push(value);
}

const IDENTIFIER_KIND: Record<string, ProductIdentifier["kind"]> = {
  asin: "asin",
  gtin: "gtin",
  gtin8: "gtin",
  gtin14: "gtin",
  gtin12: "upc",
  gtin13: "ean",
  isbn: "isbn",
  mpn: "mpn",
  sku: "sku",
  variant_id: "variant_id",
};

function productIdentifiers(bundle: PageBundle): ProductIdentifier[] {
  const identifiers: ProductIdentifier[] = [];
  for (const [key, raw] of Object.entries(bundle.identifiers)) {
    const kind = IDENTIFIER_KIND[key];
    const value = raw.trim();
    if (
      kind &&
      value &&
      value.length <= 64 &&
      !identifiers.some((id) => id.kind === kind && id.value === value)
    )
      identifiers.push({ kind, value });
  }
  return identifiers.slice(0, 10);
}

/** An order row as the clip contract takes it, keeping its fetchable image. */
function lineEvidence(line: BundleLine): InspectedLine | null {
  const title = line.title.replace(/\s+/gu, " ").trim().slice(0, 500);
  if (!title) return null;
  const variant = line.variant?.trim().slice(0, 200);
  const sku = line.sku?.trim().slice(0, 100);
  const image =
    line.imageSrc && isHttpsUrl(line.imageSrc) ? line.imageSrc : undefined;
  // Cubby learns where a picture lives, never its signed query.
  const imageUrl = image ? (bareUrl(image) ?? undefined) : undefined;
  return {
    title,
    ...(variant ? { variant } : {}),
    ...(line.quantity !== undefined &&
    line.quantity > 0 &&
    line.quantity <= 10_000
      ? { quantity: line.quantity }
      : {}),
    ...(line.amount !== undefined && Number.isFinite(line.amount)
      ? { amount: line.amount }
      : {}),
    ...(sku ? { sku } : {}),
    ...(line.productUrl && isHttpsUrl(line.productUrl)
      ? { productUrl: line.productUrl }
      : {}),
    ...(imageUrl && isHttpsUrl(imageUrl) ? { imageUrl } : {}),
    ...(image ? { imageSrc: image } : {}),
  };
}

const LIST_PATH =
  /\/(?:orders?|order-history|purchases|purchase-history)\/?$|\/account\/?$/iu;

/** A line about what happened to the order after it was placed. */
const STATUS_CUE =
  /\b(?:refund(?:ed|s)?|return(?:ed|s)?|cancel(?:l?ed|lations?)?|void(?:ed)?|charge ?back|gift ?cards?|e-?gift|store ?credit|split (?:payment|tender)|promo(?:tional)? credit|reward points|points (?:applied|redeemed)|balance (?:applied|used)|additional charges?|price adjustment|substitut(?:ed|ion)|adjust(?:ed|ment)s?|credit(?:ed)?|replace(?:d|ment)|status|shipped|delivered|partially)\b/iu;

const pathOf = (url: URL) => url.pathname.replace(/\/+$/u, "") || "/";

/** Query parameters that name which order a page shows. */
const IDENTITY_PARAM =
  /^(?:id|order|orderid|order_id|ordernumber|order_number|number|code)$/iu;

/**
 * A URL's path and its order-identity query parameters, sorted, so
 * `/orders` and `/orders?id=AB123` are different pages while a tracking
 * parameter changes nothing.
 */
function pageIdentity(url: URL) {
  const identity = [...url.searchParams]
    .filter(([key]) => IDENTITY_PARAM.test(key))
    .map(([key, value]) => `${key.toLowerCase()}=${value.trim()}`)
    .sort();
  return [pathOf(url), ...identity].join("&");
}

/**
 * Whether order rows make the page an order list: two or more rows, or one
 * row on a list path (`/orders`) whose detail link leads to another page (a
 * different path, or the same path naming an order the page URL does not,
 * as `/orders?id=AB123` does from `/orders`) or that names no single strong
 * order. Such a card names its own order, never the page's.
 */
function isOrderList(
  rows: readonly BundleOrderRow[],
  page: URL | null,
  strongCount: number,
) {
  if (rows.length >= 2) return true;
  const [only] = rows;
  if (!only || !page || !LIST_PATH.test(page.pathname)) return false;
  const linksElsewhere =
    URL.canParse(only.detailUrl) &&
    pageIdentity(new URL(only.detailUrl)) !== pageIdentity(page);
  return strongCount !== 1 || linksElsewhere;
}

/** The page's refund, return, cancellation, adjustment and status lines. */
const statusCues = (lines: readonly string[]) =>
  [
    ...new Set(
      lines
        .filter((line) => STATUS_CUE.test(line))
        .map((line) => line.toLowerCase().replace(/\s+/gu, " ").trim()),
    ),
  ].slice(0, 40);

/** Ranks a page bundle's evidence into one generic inspection. */
export function inspectBundle(bundle: PageBundle): PageInspection {
  const strong: string[] = [];
  for (const id of jsonLdOrderNumbers(bundle.jsonLd)) addOrderId(strong, id);
  for (const id of labeledOrderIds(bundle.title)) addOrderId(strong, id);
  for (const line of bundle.lines)
    for (const id of labeledOrderIds(line)) addOrderId(strong, id);
  for (const { value, shown } of bundle.queryOrderIds)
    if (shown && plausibleOrderId(value)) addOrderId(strong, value);

  const visibleOrders = bundle.orderRows.slice(0, 100);
  const page = URL.canParse(bundle.pageUrl) ? new URL(bundle.pageUrl) : null;
  const isList = isOrderList(visibleOrders, page, strong.length);

  // On a list every card names its own order; none of them is the page's.
  const strongIds = isList ? [] : strong;
  const conflicting = strongIds.length > 1;
  const orderId = strongIds.length === 1 ? strongIds[0]! : null;

  const candidates: string[] = [...strongIds];
  for (const { value } of bundle.queryOrderIds)
    if (plausibleOrderId(value)) addOrderId(candidates, value);
  const pathId = page
    ? /\/orders?\/([A-Za-z0-9-]{3,64})\/?$/u.exec(page.pathname)?.[1]
    : undefined;
  if (!isList && !strongIds.length && pathId && plausibleOrderId(pathId))
    addOrderId(candidates, pathId);

  const total = orderTotal(bundle);
  const hasOrderLd = jsonLdOrderNumbers(bundle.jsonLd).length > 0;
  const lines = bundle.orderLines
    .map(lineEvidence)
    .filter((line): line is InspectedLine => line !== null);
  const receiptSignals =
    hasOrderLd ||
    (strongIds.length > 0 && (lines.length > 0 || total !== null));

  let kind: PageKind;
  if (bundle.kind === "pdf" || bundle.kind === "recipe") kind = bundle.kind;
  else if (isList) kind = "order_list";
  else if (
    !bundle.checkoutForm &&
    (hasOrderLd ||
      (strongIds.length > 0 && (lines.length > 0 || total !== null)))
  )
    kind = "order";
  else if (bundle.kind === "product") kind = "product";
  else if (bundle.kind === "order" || strongIds.length > 0) kind = "order";
  else kind = "page";

  // An opaque detail path is a locator, never the order number itself.
  const orderLocatorUrl =
    kind === "order" &&
    orderId &&
    pathId &&
    orderKey(pathId) !== orderKey(orderId) &&
    !orderKey(pathId).endsWith(orderKey(orderId))
      ? bareUrl(bundle.pageUrl)
      : null;

  return {
    kind,
    title: bundle.title,
    orderId,
    strongOrderIds: strongIds,
    conflictingOrderIds: conflicting,
    candidateOrderIds: candidates.slice(0, 5),
    orderLocatorUrl,
    identifiers: productIdentifiers(bundle),
    lineEvidence: kind === "order" ? lines.slice(0, 100) : [],
    visibleOrders: kind === "order_list" ? visibleOrders : [],
    total,
    storeHost: page?.hostname.toLowerCase().replace(/^www\./u, "") ?? null,
    statusCues: statusCues([
      ...(bundle.title ? [bundle.title] : []),
      ...bundle.tables.flatMap((table) =>
        table.caption ? [table.caption] : [],
      ),
      ...bundle.lines,
    ]),
    orderFacts: jsonLdOrderFacts(bundle.jsonLd),
    receiptSignals: kind === "order" && receiptSignals,
    challenge: bundle.challenge,
    checkoutForm: bundle.checkoutForm,
  };
}

/** Whether `inspection` shows exactly the order `expected` and no other. */
export function showsOrder(inspection: PageInspection, expected: string) {
  return (
    inspection.orderId !== null &&
    !inspection.conflictingOrderIds &&
    orderKey(inspection.orderId) === orderKey(expected)
  );
}

/**
 * A deterministic SHA-256 hex digest of the receipt facts: the store host,
 * normalized order number, each line's title, quantity, amount, product link
 * and photo (origin and path), the total, every refund, return,
 * cancellation, adjustment or status line, and every JSON-LD Order's status,
 * payment and price facts. The same receipt read twice gives the same
 * fingerprint; another store, a changed line or photo, a new refund or a new
 * status (printed or only in JSON-LD) does not.
 */
export async function receiptFingerprint(
  inspection: PageInspection,
): Promise<string | null> {
  if (!inspection.orderId) return null;
  const facts = JSON.stringify({
    host: inspection.storeHost,
    order: orderKey(inspection.orderId),
    lines: inspection.lineEvidence.map((line) => [
      line.title.toLowerCase().replace(/\s+/gu, " ").trim(),
      line.quantity ?? null,
      line.amount ?? null,
      line.productUrl ?? null,
      line.imageUrl ?? null,
    ]),
    total: inspection.total,
    status: inspection.statusCues,
    orders: inspection.orderFacts,
  });
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(facts),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}
