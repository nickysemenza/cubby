import type { BrowserClipInput } from "@cubby/schemas/browser-companion";
import {
  productQuantityUnits,
  type ProductQuantityUnit,
} from "@cubby/schemas/expense-fields";
import { normalizeGtin } from "@cubby/schemas/external-id";
import type {
  VendorAccountShortcode,
  VendorShortcode,
} from "@cubby/schemas/identifiers";
import type { OutingKind } from "@cubby/schemas/outing-fields";
import type { ItemizedOrderClaim } from "@cubby/schemas/purchase-itemization";
import {
  ingestRetailerCaptureInput,
  type IngestRetailerCaptureInput,
} from "@cubby/schemas/retailer-capture";
import { browserOrderKey } from "@cubby/schemas/values/browser-order";
import { round2, wholeCentToMinor } from "@cubby/schemas/values/money";

import { normalizeExtractedDate } from "~/lib/printed-date";
import type {
  BrowserExtractedOrder,
  BrowserExtractedProduct,
} from "~/server/ai/policy/prompts/browser-clip";

/**
 * The Browser Companion's receipt gates. An extracted order is only a
 * proposal: it settles only when every gate below passes, and otherwise waits
 * for review before any ledger money moves. A page's own schema.org JSON-LD is
 * never such an order. It can only route, preview or contradict one.
 */

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asArray = (value: unknown): unknown[] =>
  Array.isArray(value)
    ? value
    : value === undefined || value === null
      ? []
      : [value];

const typeIs = (node: JsonObject, type: string) =>
  asArray(node["@type"]).some(
    (value) =>
      typeof value === "string" && value.replace(/^.*[/:]/u, "") === type,
  );

/**
 * Every JSON-LD node, flattening `@graph`, arrays and nested objects (such as
 * `Invoice.referencesOrder` or `partOfOrder`), with a cycle guard and depth
 * cap so nested `Order` nodes are never missed.
 */
function jsonLdNodes(documents: readonly unknown[]): JsonObject[] {
  const out: JsonObject[] = [];
  const seen = new WeakSet<object>();
  const visit = (value: unknown, depth: number) => {
    if (depth > 8 || value === null || typeof value !== "object") return;
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    const node = value as JsonObject;
    out.push(node);
    for (const child of Object.values(node)) {
      if (child !== null && typeof child === "object") visit(child, depth + 1);
    }
  };
  for (const document of documents) visit(document, 0);
  return out;
}

const text = (value: unknown): string | null => {
  if (typeof value === "string") return value.trim() || null;
  if (typeof value === "number") return String(value);
  if (isObject(value)) return text(value.name ?? value["@value"]);
  return null;
};

function decimalValue(value: unknown): number | null {
  const raw = isObject(value) ? (value.price ?? value.value) : value;
  const parsed =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && /^-?\d+(\.\d+)?$/u.test(raw.trim())
        ? Number(raw.trim())
        : null;
  return parsed !== null && Number.isFinite(parsed) ? parsed : null;
}

/** A JSON-LD money value as dollars, refusing anything beyond whole cents. */
function dollars(value: unknown): number | null {
  const parsed = decimalValue(value);
  if (parsed === null) return null;
  try {
    wholeCentToMinor(parsed);
    return parsed;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return null;
  }
}

const isoDay = (value: unknown): string | null =>
  normalizeExtractedDate(text(value))?.slice(0, 10) ?? null;

/**
 * The plain single tenders a page's `paymentMethod` may name, normalized
 * (vocabulary prefix dropped, lowercased, letters only): a card network or
 * card, a wallet over a card, a bank transfer or cash. Stored value (gift
 * cards, vouchers, store credit, rewards, points, balances) and anything
 * unrecognized are never clean.
 */
const CLEAN_PAYMENT_METHODS = new Set([
  "visa",
  "mastercard",
  "amex",
  "americanexpress",
  "discover",
  "creditcard",
  "debitcard",
  "paymentcard",
  "applepay",
  "googlepay",
  "shoppay",
  "ach",
  "banktransfer",
  "checking",
  "cash",
]);

const PAYMENT_METHOD_VOCABULARY =
  /^(?:https?:\/\/schema\.org\/|https?:\/\/purl\.org\/goodrelations\/v1#)/iu;

/**
 * Whether one printed payment method names a clean single tender, on an exact
 * match of the allowlist: "Visa gift card" never passes as Visa.
 */
export const isCleanPaymentMethod = (method: string): boolean => {
  const name = method
    .trim()
    .replace(PAYMENT_METHOD_VOCABULARY, "")
    .trim()
    .toLowerCase();
  return (
    /^[a-z]+(?:[\s-]+[a-z]+)*$/u.test(name) &&
    CLEAN_PAYMENT_METHODS.has(name.replace(/[\s-]+/gu, ""))
  );
};

/**
 * Every schema.org `Order` node, anywhere in the page's JSON-LD — including
 * untyped objects under `referencesOrder` or nodes carrying order identity/
 * status fields (`orderNumber`, `confirmationNumber`, `orderStatus`) so an
 * untyped `Invoice.referencesOrder` carrying `OrderCancelled` is never missed.
 */
const jsonLdOrders = (documents: readonly unknown[]): JsonObject[] => {
  const nodes = jsonLdNodes(documents);
  const out = new Set<JsonObject>();
  for (const node of nodes) {
    if (
      typeIs(node, "Order") ||
      node.orderNumber !== undefined ||
      node.confirmationNumber !== undefined ||
      node.orderStatus !== undefined
    )
      out.add(node);
    for (const ref of asArray(node.referencesOrder)) {
      if (isObject(ref)) out.add(ref);
    }
  }
  return [...out];
};

/** The strings a JSON-LD value spells: plain, in arrays, or across `@value`/`value`/`@id`/`name`/`url`/`alternateName`. */
const texts = (value: unknown, depth = 0): string[] => {
  if (depth > 3) return [];
  if (Array.isArray(value))
    return value.flatMap((item) => texts(item, depth + 1));
  if (isObject(value)) {
    const fields = [
      value["@value"],
      value.value,
      value["@id"],
      value.name,
      value.url,
      value.alternateName,
    ].filter((entry) => entry !== undefined && entry !== null && entry !== "");
    return [...new Set(fields.flatMap((entry) => texts(entry, depth + 1)))];
  }
  const one = text(value);
  return one ? [one] : [];
};

/**
 * Every strong order identity the page's own markup names: each `Order`
 * node's `orderNumber` and `confirmationNumber`, however spelled (a string,
 * an array, a nested value), as printed. Two distinct ones mean the page
 * names two orders.
 */
export function jsonLdOrderIds(documents: readonly unknown[]): string[] {
  return [
    ...new Set(
      jsonLdOrders(documents).flatMap((order) => [
        ...texts(order.orderNumber),
        ...texts(order.confirmationNumber),
      ]),
    ),
  ];
}

/** What a page's own `Order` markup states of its order. It never says what was
 * paid or whether the order stands, so it is never a receipt to book. */
export type MarkupOrder = Pick<
  BrowserExtractedOrder,
  "orderId" | "orderedAt" | "merchantName" | "currency" | "total"
> & {
  lines: Pick<
    BrowserExtractedOrder["lines"][number],
    "title" | "quantity" | "amount"
  >[];
};

/** The schema.org `Order` the page itself publishes. */
export function orderFromJsonLd(
  documents: readonly unknown[],
): MarkupOrder | null {
  const orders = jsonLdOrders(documents);
  // Prefer an explicit schema.org Order (e.g. nested under Invoice.referencesOrder)
  // over a bare enclosing Invoice that only carries orderNumber.
  const order = orders.find((node) => typeIs(node, "Order")) ?? orders[0];
  if (!order) return null;
  const due = order.totalPaymentDue;
  const currency =
    text(isObject(due) ? (due.priceCurrency ?? due.currency) : null) ??
    text(order.priceCurrency ?? order.currency);
  return {
    orderId:
      texts(order.orderNumber)[0] ?? texts(order.confirmationNumber)[0] ?? null,
    orderedAt: isoDay(order.orderDate),
    merchantName: text(order.seller ?? order.merchant),
    // Never assumed: a page may not state its currency.
    currency: currency?.toUpperCase() ?? null,
    total: dollars(due ?? order.price ?? order.priceSpecification),
    lines: [...asArray(order.acceptedOffer), ...asArray(order.orderedItem)]
      .filter(isObject)
      .map((item) => {
        const offered = [item.itemOffered, item.orderedItem].find(isObject);
        const quantity =
          decimalValue(item.orderQuantity ?? item.eligibleQuantity) ?? 1;
        const price = dollars(item.price ?? item.priceSpecification);
        return {
          title: text(offered?.name) ?? text(item.name) ?? "Item",
          quantity,
          amount:
            price === null ? null : Math.round(price * quantity * 100) / 100,
        };
      }),
  };
}

/**
 * How many distinct orders these printed ids name. `normalizeOrderKey` would
 * count `Order #1` and `Return #1` as one and clear the conflict, which is also
 * part of the receipt fingerprints already stored.
 */
const distinctOrderKeys = (ids: readonly string[]) =>
  new Set(ids.map(browserOrderKey).filter(Boolean)).size;

/**
 * schema.org `OrderStatus` values of an order that went through as placed.
 * Any other printed status (`OrderCancelled`, `OrderReturned`,
 * `OrderProblem`, `OrderPaymentDue`, or one Cubby does not know) holds it.
 */
const SETTLED_ORDER_STATUSES: ReadonlySet<string> = new Set([
  "OrderDelivered",
  "OrderInTransit",
  "OrderPickupAvailable",
  "OrderProcessing",
]);

/**
 * Every `orderStatus` an Order prints, vocabulary prefix dropped: a string,
 * a schema.org URL (`https://schema.org/OrderCancelled`), an array of them or
 * a nested object carrying any combination of `@id`/`name`/`@value`/`value`/
 * `url`/`alternateName`. Every populated field on an object is inspected so a
 * contradictory status (e.g. delivered `@id` + cancelled `name`) is never
 * hidden behind the first populated key. A status present but unreadable is
 * `Unknown`, which is never settled.
 */
function orderStatusNames(value: unknown, depth = 0): string[] {
  if (value === undefined || value === null || value === "") return [];
  if (depth > 4) return ["Unknown"];
  if (Array.isArray(value))
    return value.flatMap((item) => orderStatusNames(item, depth + 1));
  if (isObject(value)) {
    const fields = [
      value["@id"],
      value.name,
      value["@value"],
      value.value,
      value.url,
      value.alternateName,
    ].filter((entry) => entry !== undefined && entry !== null && entry !== "");
    if (!fields.length) return ["Unknown"];
    return fields.flatMap((entry) => orderStatusNames(entry, depth + 1));
  }
  const raw = text(value);
  if (!raw) return ["Unknown"];
  const name = raw.replace(/^.*[/:#]/u, "").replace(/[^A-Za-z]/gu, "");
  return [name || "Unknown"];
}

/** What an item's or invoice's own status says when it does not stand. */
const UNDONE_STATUS = /cancell?ed|refunded|returned|void/iu;

/**
 * Whether the visible page says "refund", but for a store's refund policy. Only
 * for a page of a receipt already held: that visit is answered before any
 * reader, so nothing else would keep a later release from missing the refund.
 */
export const printsRefund = ({
  title,
  compactText,
  tables = [],
  evidenceDoc,
}: Pick<
  BrowserClipInput,
  "title" | "compactText" | "tables" | "evidenceDoc"
>) =>
  /\brefund(?:ed|s)?\b(?! polic)/iu.test(
    [
      title,
      compactText,
      ...tables.flatMap(({ caption, rows }) => [caption, ...rows.flat()]),
      ...(evidenceDoc?.blocks ?? []).map((block) => block.text),
    ].join("\n"),
  );

/**
 * What a page's own markup says against one paid order: an unsettled status of
 * an order, item or invoice, two order numbers, several payment methods, or one
 * that is stored value. The second reader never sees markup, so no reading
 * clears these. What the page's words mean, both readers answer.
 */
export function pageConflictCues({
  jsonLd = [],
}: {
  jsonLd?: readonly unknown[] | undefined;
}): string[] {
  const orders = jsonLdOrders(jsonLd);
  // Every Order node's lifecycle counts, and every status each one prints.
  const cues = orders
    .flatMap(({ orderStatus }) => orderStatusNames(orderStatus))
    .filter((status) => !SETTLED_ORDER_STATUSES.has(status))
    .map((status) => `order_status_${status.toLowerCase()}`);
  for (const { orderItemStatus, paymentStatus } of jsonLdNodes(jsonLd))
    for (const status of orderStatusNames([orderItemStatus, paymentStatus]))
      if (UNDONE_STATUS.test(status))
        cues.push(`order_status_${status.toLowerCase()}`);
  if (distinctOrderKeys(jsonLdOrderIds(jsonLd)) > 1)
    cues.push("order_identity_conflict");
  const paymentMethods = orders
    .flatMap((node) => asArray(node.paymentMethod))
    .flatMap((method) => texts(method));
  if (new Set(paymentMethods.map((method) => method.toLowerCase())).size > 1)
    cues.push("split_payment_method");
  // A card can be named after its rewards.
  if (
    paymentMethods.some(
      (method) =>
        TENDER_PATTERN.test(method) &&
        !isCleanPaymentMethod(method.replace(CARD_NAME_WORDS, " ")),
    )
  )
    cues.push("page_conflict_cue");
  return [...new Set(cues)];
}

export type MarkupProductPrice =
  | { kind: "stated"; price: number }
  | { kind: "silent" }
  | { kind: "unclear" };

export type MarkupProduct = BrowserExtractedProduct & {
  priceState: MarkupProductPrice;
};

export type MatchedProductIdentity = {
  name: string;
  variant?: string | null;
  identifiers?: readonly BrowserExtractedProduct["identifiers"][number][];
  explicitTarget: boolean;
};

const hasValue = (value: unknown): boolean =>
  value !== undefined &&
  value !== null &&
  !(typeof value === "string" && !value.trim()) &&
  !(Array.isArray(value) && value.length === 0);

/** Positive USD price after rounding to cents; unstated currency counts as USD. */
export function positiveDollarPrice(
  price: number | null | undefined,
  currency?: string | null,
): number | null {
  if (price == null || !Number.isFinite(price)) return null;
  if ((currency?.trim().toUpperCase() || "USD") !== "USD") return null;
  const rounded = round2(price);
  return Number.isFinite(rounded) && rounded > 0 ? rounded : null;
}

const hasForeignCurrency = (node: JsonObject) =>
  [node.priceCurrency, node.currency].some((raw) => {
    if (!hasValue(raw)) return false;
    const codes = texts(raw);
    return !codes.length || codes.some((c) => c.trim().toUpperCase() !== "USD");
  });

const PRICE_KEYS = [
  "price",
  "lowPrice",
  "highPrice",
  "minPrice",
  "maxPrice",
] as const;
const MARKUP_PRICE_KEYS = [
  "offers",
  "priceSpecification",
  "priceCurrency",
  "currency",
  ...PRICE_KEYS,
] as const;

/** Distinct Product nodes, ignoring `@id`-only stub references to a full one. */
function distinctJsonLdProducts(documents: readonly unknown[]): JsonObject[] {
  const raw = jsonLdNodes(documents).filter((node) => typeIs(node, "Product"));
  const isStub = (n: JsonObject) =>
    Object.keys(n).every(
      (k) => k === "@context" || k === "@type" || k === "@id",
    );
  const fullIds = new Set(
    raw.flatMap((n) => (isStub(n) ? [] : texts(n["@id"]).slice(0, 1))),
  );
  return raw.filter((n) => !(isStub(n) && fullIds.has(text(n["@id"]) ?? "")));
}

/** Stated USD price when one Product's offers all agree, `silent` when absent, else `unclear`. */
function markupProductPrice(
  products: readonly JsonObject[],
): MarkupProductPrice {
  if (products.length !== 1)
    return { kind: products.length ? "unclear" : "silent" };
  const [node] = products as [JsonObject];
  if (!MARKUP_PRICE_KEYS.some((k) => hasValue(node[k])))
    return { kind: "silent" };
  if (
    !text(node.name) ||
    hasForeignCurrency(node) ||
    !hasValue(node.offers) ||
    ["priceSpecification", ...PRICE_KEYS].some((k) => hasValue(node[k]))
  )
    return { kind: "unclear" };

  const prices: number[] = [];
  const seen = new WeakSet<object>();
  const readObjectPrices = (
    obj: JsonObject,
    allowRangeAsPrice: boolean,
  ): number | null => {
    if (hasForeignCurrency(obj)) return null;
    if (hasValue(obj.lowPrice) !== hasValue(obj.highPrice)) return null;
    if (hasValue(obj.minPrice) !== hasValue(obj.maxPrice)) return null;
    let count = 0;
    for (const key of PRICE_KEYS) {
      if (!hasValue(obj[key])) continue;
      const raw = obj[key];
      const parsed =
        isObject(raw) && hasForeignCurrency(raw)
          ? null
          : positiveDollarPrice(dollars(raw));
      if (parsed === null) return null;
      prices.push(parsed);
      if (key === "price" || allowRangeAsPrice) count++;
    }
    return count;
  };
  const visitOffer = (raw: unknown, depth: number): boolean => {
    if (!isObject(raw) || depth > 6 || seen.has(raw)) return false;
    seen.add(raw);
    const own = readObjectPrices(raw, false);
    if (own === null) return false;
    let specCount = 0;
    if (hasValue(raw.priceSpecification)) {
      for (const spec of asArray(raw.priceSpecification)) {
        if (!isObject(spec)) return false;
        const n = readObjectPrices(spec, true);
        if (n === null) return false;
        specCount += n;
      }
    }
    return hasValue(raw.offers)
      ? asArray(raw.offers).every((child) => visitOffer(child, depth + 1))
      : own + specCount > 0;
  };

  return asArray(node.offers).every((o) => visitOffer(o, 0)) &&
    prices.length > 0 &&
    new Set(prices).size === 1
    ? { kind: "stated", price: prices[0]! }
    : { kind: "unclear" };
}

/** Tier 1: a schema.org `Product` the page publishes. */
export function productFromJsonLd(
  documents: readonly unknown[],
): MarkupProduct | null {
  const products = distinctJsonLdProducts(documents);
  const [node] = products;
  if (!node) return null;
  const identifiers: BrowserExtractedProduct["identifiers"] = [];
  const gtin = text(
    node.gtin14 ?? node.gtin13 ?? node.gtin12 ?? node.gtin8 ?? node.gtin,
  );
  if (gtin) identifiers.push({ kind: "gtin", value: gtin });
  const mpn = text(node.mpn);
  if (mpn) identifiers.push({ kind: "mpn", value: mpn });
  const sku = text(node.sku);
  if (sku) identifiers.push({ kind: "sku", value: sku });
  const priceState = markupProductPrice(products);
  return {
    title: text(node.name),
    brand: text(node.brand),
    variant: text(node.size ?? node.color),
    price: priceState.kind === "stated" ? priceState.price : null,
    currency: priceState.kind === "stated" ? "USD" : null,
    identifiers,
    confidence: text(node.name) ? "high" : "low",
    priceState,
  };
}

const wordsOf = (s: string | null | undefined): string[] =>
  (s ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .match(/[\p{L}\p{N}]+/gu) ?? [];

const BARCODE_ID_KINDS = new Set(["gtin", "upc", "ean", "isbn"]);

function identifierRelation(
  left: readonly BrowserExtractedProduct["identifiers"][number][],
  right: readonly BrowserExtractedProduct["identifiers"][number][],
) {
  const byGroup = (list: typeof left) => {
    const out = new Map<string, Set<string>>();
    for (const { kind, value } of list) {
      const trimmed = value.trim();
      if (!trimmed) continue;
      const group = BARCODE_ID_KINDS.has(kind)
        ? "barcode"
        : kind === "variant_id"
          ? "sku"
          : kind;
      const clean = trimmed.replace(/[\s-]/gu, "");
      const norm =
        group === "barcode"
          ? (normalizeGtin(clean) ?? clean.toUpperCase())
          : trimmed.toUpperCase();
      (out.get(group) ?? out.set(group, new Set()).get(group)!).add(norm);
    }
    return out;
  };
  const b = byGroup(right);
  let shared = false;
  for (const [group, vals] of byGroup(left)) {
    const other = b.get(group);
    if (!other) continue;
    if ([...vals].some((v) => other.has(v))) shared = true;
    else return { conflict: true, shared: false };
  }
  return { conflict: false, shared };
}

function readerAgreesWithMarkup(
  markup: MarkupProduct,
  reader: BrowserExtractedProduct,
): boolean {
  if (identifierRelation(markup.identifiers, reader.identifiers).conflict)
    return false;
  const [mVar, rVar] = [
    wordsOf(markup.variant).join(" "),
    wordsOf(reader.variant).join(" "),
  ];
  if (mVar && rVar && mVar !== rVar) return false;
  if (!markup.title) return Boolean(reader.title?.trim());
  if (!reader.title) return false;
  const brand = new Set([...wordsOf(markup.brand), ...wordsOf(reader.brand)]);
  const strip = (s: string | null) => {
    const words = wordsOf(s);
    const rest = words.filter((w) => !brand.has(w));
    return (rest.length ? rest : words).join(" ");
  };
  const [mTitle, rTitle] = [strip(markup.title), strip(reader.title)];
  return Boolean(
    mTitle &&
    rTitle &&
    (mTitle === rTitle ||
      strip(`${markup.title} ${markup.variant ?? ""}`) ===
        strip(`${reader.title} ${reader.variant ?? ""}`)),
  );
}

function readingMatchesExisting(
  reading: Pick<BrowserExtractedProduct, "variant" | "identifiers">,
  matched: MatchedProductIdentity,
): boolean {
  if (matched.explicitTarget) return true;
  const rel = identifierRelation(
    reading.identifiers,
    matched.identifiers ?? [],
  );
  if (rel.conflict) return false;
  const rVar = wordsOf(reading.variant);
  if (!rVar.length) return true;
  const mVar = wordsOf(matched.variant);
  return mVar.length
    ? mVar.join(" ") === rVar.join(" ")
    : rel.shared || rVar.every((w) => wordsOf(matched.name).includes(w));
}

/** Single-source product price rule for both new and matched Products. */
export function resolveClipProductPrice({
  markup,
  reader,
  matched,
}: {
  markup: MarkupProduct | null;
  reader: BrowserExtractedProduct | null;
  matched?: MatchedProductIdentity | null;
}): number | null {
  if (markup && markup.priceState.kind !== "silent") {
    return markup.priceState.kind === "stated" &&
      (!matched || readingMatchesExisting(markup, matched))
      ? markup.priceState.price
      : null;
  }
  const price = positiveDollarPrice(reader?.price, reader?.currency);
  if (price === null || !reader) return null;
  if (markup && !readerAgreesWithMarkup(markup, reader)) return null;
  if (matched && !readingMatchesExisting(reader, matched)) return null;
  return price;
}

export type BrowserExtractedOuting = {
  name: string;
  kind: OutingKind;
  startDate: string;
  endDate: string | null;
  placeName: string | null;
  city: string | null;
  region: string | null;
  country: string | null;
  performers: string[];
};

const EVENT_TYPE_TO_OUTING_KIND: Record<string, OutingKind> = {
  MusicEvent: "concert",
  Festival: "festival",
  ComedyEvent: "comedy",
  TheaterEvent: "theater",
  SportsEvent: "sports",
  DanceEvent: "concert",
  SocialEvent: "other",
  Event: "other",
};

/** Tier 1: a schema.org `Event` / `MusicEvent` / `Festival` the page publishes. */
export function outingFromJsonLd(
  documents: readonly unknown[],
): BrowserExtractedOuting | null {
  const nodes = jsonLdNodes(documents);
  const eventNode =
    nodes.find((node) =>
      asArray(node["@type"]).some(
        (value) =>
          typeof value === "string" &&
          Object.hasOwn(
            EVENT_TYPE_TO_OUTING_KIND,
            value.replace(/^.*[/:]/u, ""),
          ),
      ),
    ) ?? null;
  if (!eventNode) return null;
  const name = text(eventNode.name);
  const startDate = isoDay(eventNode.startDate);
  if (!name || !startDate) return null;
  const rawEnd = isoDay(eventNode.endDate);
  const endDate =
    rawEnd && rawEnd >= startDate && rawEnd !== startDate ? rawEnd : null;
  const matchedType = asArray(eventNode["@type"])
    .map((value) =>
      typeof value === "string" ? value.replace(/^.*[/:]/u, "") : "",
    )
    .find((t) => Object.hasOwn(EVENT_TYPE_TO_OUTING_KIND, t));
  const kind: OutingKind =
    (matchedType ? EVENT_TYPE_TO_OUTING_KIND[matchedType] : undefined) ??
    "other";
  const location = isObject(eventNode.location) ? eventNode.location : null;
  const placeName = location ? text(location.name) : text(eventNode.location);
  const address =
    location && isObject(location.address) ? location.address : null;
  const performers = [
    ...new Set(
      [
        ...asArray(eventNode.performer),
        ...asArray(eventNode.subEvent).flatMap((sub) =>
          isObject(sub) ? asArray(sub.performer) : [],
        ),
      ]
        .map((entry) => text(entry))
        .filter((entry): entry is string => Boolean(entry)),
    ),
  ].slice(0, 40);
  return {
    name,
    kind,
    startDate,
    endDate,
    placeName,
    city: address ? text(address.addressLocality) : null,
    region: address ? text(address.addressRegion) : null,
    country: address ? text(address.addressCountry) : null,
    performers,
  };
}

// ---------------------------------------------------------------------------
// Gates
// ---------------------------------------------------------------------------

const cents = (value: number) => Math.round(value * 100);
const wholeCents = (value: number) =>
  Number.isFinite(value) && Math.abs(cents(value) - value * 100) < 1e-6;

const exactWholeCents = (value: number) =>
  Number.isFinite(value) &&
  Math.abs(value) <= 1e12 &&
  // oxlint-disable-next-line cubby/no-raw-to-fixed -- arithmetic whole-cent precision check
  Number(value.toFixed(2)) === value;

/**
 * Derives exact integer-cent line totals when a page prints only a whole-cent
 * unit price, with an integer count or none, and no extended line total. Never
 * overwrites a printed `amount`, never infers weighed/measured lines
 * (`unit !== null`), and leaves non-whole-cent, unsafe-integer, or negative
 * values untouched so downstream conservation still fails closed.
 *
 * A page can print the line total beside a count, where a reader takes it for
 * the price of one. When the prices as printed add up to the printed subtotal
 * (or, without one, to the total less its charges) and the multiplied ones do
 * not, they are the line totals.
 */
export function normalizeCountedLineAmounts(
  order: BrowserExtractedOrder,
): BrowserExtractedOrder {
  let changed = false;
  const lines = order.lines.map((line) => {
    const count = line.quantity ?? 1;
    if (
      line.amount !== null ||
      line.unit !== null ||
      !Number.isSafeInteger(count) ||
      count < 1 ||
      line.unitPrice === null ||
      line.unitPrice < 0 ||
      !exactWholeCents(line.unitPrice)
    )
      return line;
    const totalCents = cents(line.unitPrice) * count;
    if (!Number.isSafeInteger(totalCents)) return line;
    changed = true;
    return { ...line, amount: totalCents / 100 };
  });
  if (!changed) return order;
  const itemsTotal =
    order.subtotal ??
    (order.total === null
      ? null
      : order.charges.reduce((rest, { amount }) => rest - amount, order.total));
  const addsUp = (rows: typeof lines) =>
    itemsTotal !== null &&
    rows.every(({ amount }) => amount !== null) &&
    rows.reduce((sum, { amount }) => sum + cents(amount!), 0) ===
      cents(itemsTotal);
  const asPrinted = order.lines.map((line, index) =>
    line === lines[index]
      ? line
      : { ...line, unitPrice: null, amount: line.unitPrice },
  );
  return {
    ...order,
    lines: !addsUp(lines) && addsUp(asPrinted) ? asPrinted : lines,
  };
}

export type ConservationRefusal =
  | "missing_total"
  | "missing_currency"
  | "foreign_currency"
  | "unpriced_line"
  | "fractional_cents"
  | "sum_mismatch"
  | "subtotal_mismatch"
  | "line_arithmetic"
  | "payment_mismatch"
  | "no_lines";

/** The order's stated ISO 4217 currency, or null when absent or malformed. */
const statedCurrency = (
  order: Pick<BrowserExtractedOrder, "currency">,
): string | null => {
  const code = order.currency?.trim().toUpperCase() ?? "";
  return /^[A-Z]{3}$/u.test(code) ? code : null;
};

/**
 * Exact-cent conservation: every line and charge is printed in whole cents,
 * in explicitly stated US dollars, and they add up to the printed total to
 * the cent. A printed subtotal must equal the lines, a weighed line's printed
 * unit price times its weight must round to its charge, and printed payment
 * amounts (gift cards included) must cover the total exactly. A missing
 * currency is never read as dollars.
 */
export function conservationRefusal(
  order: Pick<
    BrowserExtractedOrder,
    "currency" | "total" | "subtotal" | "charges" | "payments"
  > & {
    lines: Pick<
      BrowserExtractedOrder["lines"][number],
      "quantity" | "amount" | "unitPrice"
    >[];
  },
): ConservationRefusal | null {
  if (!order.lines.length) return "no_lines";
  if (order.total === null) return "missing_total";
  const currency = statedCurrency(order);
  if (!currency) return "missing_currency";
  if (currency !== "USD") return "foreign_currency";
  if (order.lines.some((line) => line.amount === null)) return "unpriced_line";
  const amounts = [
    order.total,
    ...order.lines.map((line) => line.amount!),
    ...order.charges.map((charge) => charge.amount),
  ];
  if (!amounts.every(wholeCents)) return "fractional_cents";
  const lineSum = order.lines.reduce(
    (acc, line) => acc + cents(line.amount!),
    0,
  );
  const sum =
    lineSum +
    order.charges.reduce((acc, charge) => acc + cents(charge.amount), 0);
  if (sum !== cents(order.total)) return "sum_mismatch";
  if (order.subtotal !== null) {
    if (!wholeCents(order.subtotal)) return "fractional_cents";
    if (cents(order.subtotal) !== lineSum) return "subtotal_mismatch";
  }
  // A weighed, measured or multi-unit line's printed unit price times its
  // quantity is its charge, within two cents of rounding. A unit price equal
  // to the line amount never excuses a quantity other than one. An unprinted
  // quantity is one, as the line is booked.
  for (const line of order.lines) {
    if (line.unitPrice === null) continue;
    const quantity = line.quantity ?? 1;
    if (
      !(quantity > 0) ||
      Math.abs(line.unitPrice * quantity * 100 - cents(line.amount!)) > 2.000001
    )
      return "line_arithmetic";
  }
  const payments = order.payments.filter((payment) => payment.amount !== null);
  if (payments.length && payments.length === order.payments.length) {
    if (!payments.every((payment) => wholeCents(payment.amount!)))
      return "fractional_cents";
    const paid = payments.reduce(
      (acc, payment) => acc + cents(payment.amount!),
      0,
    );
    if (paid !== cents(order.total)) return "payment_mismatch";
  }
  return null;
}

const TENDER_PATTERN =
  /\b(gift ?cards?\d*|e-?gift|vouchers?|rewards?|points?|store ?credit|(?:balance|credits?) (?:applied|used)|promo(?:tional)? credit|refund|pending|split (?:payment|tender)|partial(?:ly)? paid|partial payment)\b/iu;
/** Whether a reader's warning is about an order taken back or other money. */
export const doubtsPayment = (warning: string) =>
  /\b(?:cancel|return)/iu.test(warning) || TENDER_PATTERN.test(warning);
const LOYALTY_WORDS = /\b(?:rewards?|points?)\b/giu;
const ONLY_LOYALTY =
  /^(?:[^\p{L}]|\b(?:rewards?|points?|loyalty|member|my|your|cash|certificates?|discount|applied|used|redeemed|redemption|earned)\b)+$/iu;
const LOYALTY_PAYMENT =
  /\b(?:rewards?|points?) (?:payment|credit|balance|applied|used|redeemed)\b|\b(?:paid|pay|redeemed) (?:with|by|using) .*\b(?:rewards?|points?)\b/iu;

/** Rewards and points also name ordinary goods: a priced line called after
 * them is tender only when its title says nothing else, or that they paid. */
const isTenderLine = ({
  title,
  amount,
}: BrowserExtractedOrder["lines"][number]) =>
  TENDER_PATTERN.test(title) &&
  (amount === null ||
    amount <= 0 ||
    ONLY_LOYALTY.test(title) ||
    LOYALTY_PAYMENT.test(title) ||
    TENDER_PATTERN.test(title.replace(LOYALTY_WORDS, " ")));

/**
 * The one discount that the printed prices already contain, or null: with it
 * the order misses its total, and without it every sum holds.
 */
export function includedDiscount(order: BrowserExtractedOrder) {
  if (order.subtotal === null || conservationRefusal(order) !== "sum_mismatch")
    return null;
  const [only = null, ...more] = order.charges.filter(
    (charge) =>
      charge.kind === "discount" &&
      charge.amount < 0 &&
      !TENDER_PATTERN.test(charge.label) &&
      conservationRefusal({
        ...order,
        charges: order.charges.filter((other) => other !== charge),
      }) === null,
  );
  return more.length ? null : only;
}

/**
 * Why an extracted order is only a preview, never an observation: no lines,
 * no printed total or no stated currency (the intake needs all three to
 * record an order). Every reason that applies, so a page missing both its
 * total and its currency is held for both.
 */
export function previewOnlyReasons(
  order: BrowserExtractedOrder,
): ConservationRefusal[] {
  return [
    ...(order.lines.length ? [] : (["no_lines"] as const)),
    ...(order.total === null ? (["missing_total"] as const) : []),
    ...(statedCurrency(order) ? [] : (["missing_currency"] as const)),
  ];
}

const CLEAN_TENDERS = new Set(["card", "bank", "wallet"]);
/** A part of the total, or value that is not the bank's. */
const PART_PAID =
  /\b(?:split|part(?:s|ly|ial(?:ly)?)?|remain(?:der|ing)|rest|balance|redeem(?:ed)?|credits?(?! card)|instal?lments?)\b/iu;
const NON_CARD_LABEL =
  /\b(cash|cheque|check|money ?order|cod|cash on delivery|pay on delivery)\b/iu;

const CARD_NAME_WORDS = /\b(?:rewards?|checks?)\b/giu;
/** What a payment's label can say against its tender. Cards are named after
 * rewards and checking accounts, so beside a card number those words say
 * nothing: both readings of a page must give it, and the page must print it.
 * Without one they can be all that shows points or a paper check. A gift card
 * has a number too, so its name, cash and a refund always count. */
const tenderWords = ({
  label,
  cardLastFour,
  tender,
}: BrowserExtractedOrder["payments"][number]) =>
  tender === "card" &&
  cardLastFour &&
  label.includes(cardLastFour) &&
  label.split(/\s+/u).some(isCleanPaymentMethod)
    ? label.replace(CARD_NAME_WORDS, " ")
    : label;

/**
 * Single plain tender, on positive evidence only: the page prints exactly one
 * card, wallet or bank payment whose printed amount is the whole total, and
 * nothing mentions a gift card, points, store credit or a refund. A
 * `single_payment` label with no printed payment, or a payment with no
 * amount, is not evidence: the order is not clean. Once the bank shows that
 * this payment was the whole total, a label that misses it and a note that
 * names no other money ("Bought with Shop") say nothing, and a gift card with a
 * price is one that was bought.
 */
export function tenderClean(
  order: BrowserExtractedOrder,
  paidInFull = false,
): boolean {
  if (order.refunds.length || order.total === null) return false;
  const [only] = order.payments;
  if (
    order.payments.length !== 1 ||
    !only ||
    !CLEAN_TENDERS.has(only.tender) ||
    TENDER_PATTERN.test(tenderWords(only)) ||
    // A card or wallet payment labelled cash, a check or a money order is
    // not the card it claims to be.
    (only.tender !== "bank" && NON_CARD_LABEL.test(tenderWords(only))) ||
    only.amount === null ||
    !wholeCents(only.amount) ||
    cents(only.amount) !== cents(order.total)
  )
    return false;
  return (
    (order.tender === "single_payment" ||
      (paidInFull && order.tender === "not_printed")) &&
    order.tenderNotes.every(
      (note) =>
        paidInFull &&
        ![TENDER_PATTERN, NON_CARD_LABEL, PART_PAID].some((other) =>
          other.test(note),
        ),
    ) &&
    !order.warnings.some((warning) => TENDER_PATTERN.test(warning)) &&
    !order.charges.some((charge) => TENDER_PATTERN.test(charge.label)) &&
    !order.lines.some(
      (line) =>
        isTenderLine(line) && !(paidInFull && line.amount && line.amount > 0),
    )
  );
}

/**
 * Every reason an extracted order may not settle, none when it may. The page
 * alone never vouches for itself: a printed order number or the page's own
 * JSON-LD is not corroboration, only an independent record is.
 */
export function settlementDoubts(
  order: BrowserExtractedOrder,
  facts: {
    conservation: ConservationRefusal | null;
    /**
     * An independent existing record of this member's order at this vendor: an
     * order Email, exactly one posted or pending spending charge, or the
     * Purchase that is asked for.
     */
    corroborated: boolean;
    /** Whether one final charge is known to be all that was paid. */
    paidInFull?: boolean;
    /** Whether the bank answers for a payment that the order does not give. */
    mayLackPayment?: boolean;
  },
): string[] {
  const isTenderClean =
    facts.mayLackPayment && !order.payments.length
      ? lacksOnlyPaidAmount(order)
      : tenderClean(order, facts.paidInFull);
  return [
    ...(facts.conservation ? [facts.conservation] : []),
    ...(isTenderClean ? [] : ["ambiguous_tender"]),
    ...(order.confidence === "high" ? [] : ["low_confidence"]),
    ...(order.warnings.length ? ["extraction_warnings"] : []),
    ...(order.refunds.length ? ["refund_present"] : []),
    ...(facts.corroborated ? [] : ["uncorroborated"]),
  ];
}

/** What the browser read of a line from its own order row, all of it literal.
 * A color or size is one that both readings of the order gave. */
export type LineLinks = {
  color?: string;
  size?: string;
  productUrl?: string;
  imageUrl?: string;
  sku?: string;
};

const STORED_VALUE_TENDERS = new Set(["gift_card", "store_credit", "points"]);

const paymentTenderOf = (tender: string) =>
  STORED_VALUE_TENDERS.has(tender)
    ? ("stored_value" as const)
    : tender === "card" || tender === "wallet"
      ? ("card" as const)
      : ("unknown" as const);

/**
 * The booked title for an extracted order line: weighed or measured lines keep
 * their printed measure (`Apples (1.2 lb)`) so booking and enrichment match
 * the exact same title.
 */
export function bookedLineTitle(line: {
  title: string;
  quantity: number | null;
  unit: string | null;
}): string {
  const measured =
    line.unit && line.quantity !== null && line.quantity > 0
      ? ` (${line.quantity} ${line.unit.trim().slice(0, 20)})`
      : "";
  const baseTitle = line.title.trim() || "Item";
  return `${baseTitle}${measured}`.trim().slice(0, 500);
}

export function receiptMassUnit(
  unit: string | null,
): ProductQuantityUnit | undefined {
  const printed = unit?.trim().toLowerCase().replace(/\.$/u, "") ?? "";
  if (/^(?:g|grams?)$/u.test(printed)) return productQuantityUnits.gram;
  if (/^(?:kg|kilograms?)$/u.test(printed))
    return productQuantityUnits.kilogram;
  if (/^(?:oz|ounces?)$/u.test(printed)) return productQuantityUnits.ounce;
  if (/^(?:lbs?|pounds?)$/u.test(printed)) return productQuantityUnits.pound;
}

/**
 * The ingest payload for an extracted order. The caller ingests only an
 * order with lines and a stated currency (see {@link conservationRefusal}).
 * Printed payments (gift cards as stored value) and stored-value refunds with
 * a printed reference are kept on the observation for settlement and review;
 * Product links, SKUs, colors and sizes come only from `lineLinks`, literal
 * browser evidence. One that a reader gives a line without it is dropped, as it
 * is unproven.
 */
export function captureInputFromExtraction(
  order: BrowserExtractedOrder,
  target: {
    vendorShortcode: VendorShortcode;
    vendorName: string;
    /** Left out when the capture does not show whose account it is. */
    vendorAccountShortcode: VendorAccountShortcode | undefined;
    externalKey: string;
    lineLinks?: ReadonlyMap<number, LineLinks>;
  },
): IngestRetailerCaptureInput {
  const payments = order.payments.flatMap((payment) =>
    payment.amount !== null && wholeCents(payment.amount) && payment.amount > 0
      ? [
          {
            amount: payment.amount,
            tender: paymentTenderOf(payment.tender),
            ...(payment.cardLastFour && /^\d{4}$/u.test(payment.cardLastFour)
              ? { cardLastFour: payment.cardLastFour }
              : {}),
            description: payment.label.trim().slice(0, 500) || payment.tender,
          },
        ]
      : [],
  );
  const storedValueRefunds = order.refunds.flatMap((refund) => {
    const creditedAt = normalizeExtractedDate(refund.creditedAt);
    return refund.toStoredValue &&
      refund.reference &&
      /^[a-zA-Z0-9_-]{4,100}$/u.test(refund.reference) &&
      creditedAt &&
      /^\d{4}-\d{2}-\d{2}$/u.test(creditedAt) &&
      wholeCents(refund.amount) &&
      refund.amount > 0
      ? [
          {
            reference: refund.reference,
            amount: refund.amount,
            creditedAt,
          },
        ]
      : [];
  });
  const normalizedOrderId = order.orderId?.trim().slice(0, 300) || null;
  const merchant =
    order.merchantName?.trim().slice(0, 300) ||
    target.vendorName.trim().slice(0, 300) ||
    null;
  return ingestRetailerCaptureInput.parse({
    orders: [
      {
        vendorId: target.vendorShortcode,
        vendorAccountId: target.vendorAccountShortcode,
        source: { externalKey: target.externalKey },
        orderId: normalizedOrderId,
        ...(normalizedOrderId
          ? {}
          : { orderLocator: target.externalKey.slice(-128) }),
        orderedAt: normalizeExtractedDate(order.orderedAt),
        merchant,
        currency: statedCurrency(order),
        printedGrandTotal: order.total,
        lines: [
          ...order.lines.map((line, index) => {
            const links = target.lineLinks?.get(index);
            const title = bookedLineTitle(line);
            const quantityUnit =
              line.quantity !== null && line.quantity > 0
                ? receiptMassUnit(line.unit)
                : undefined;
            return {
              title,
              amount: line.amount,
              lineKind: "principal" as const,
              quantity:
                line.quantity !== null && line.quantity > 0 ? line.quantity : 1,
              ...(quantityUnit ? { quantityUnit } : {}),
              ...(links?.color ? { color: links.color } : {}),
              ...(links?.size ? { size: links.size } : {}),
              ...(links?.sku ? { sku: links.sku } : {}),
              ...(links?.productUrl ? { productUrl: links.productUrl } : {}),
              ...(links?.imageUrl ? { imageUrl: links.imageUrl } : {}),
            };
          }),
          ...order.charges.map((charge) => ({
            title: charge.label.trim().slice(0, 500) || charge.kind,
            amount: charge.amount,
            lineKind: charge.kind,
          })),
        ],
        payments,
        ...(storedValueRefunds.length ? { storedValueRefunds } : {}),
      },
    ],
  });
}

const TAKEN_OFF =
  /\b(?:out[ -]of[ -]stock|unavailable|removed|not charged)\b/iu;

/** A page may print an item it could not send, then take its price off again.
 * That charge cancels the one line of that price, unless another line, one
 * unit of any line or a fee costs the same. */
const withoutUnavailable = (order: BrowserExtractedOrder) => {
  let { lines, charges } = order;
  for (const charge of order.charges) {
    const off = -cents(charge.amount);
    if (off <= 0 || !TAKEN_OFF.test(charge.label)) continue;
    const costs = lines.map(({ amount, unitPrice, quantity }) => {
      const total = amount ?? (unitPrice ?? 0) * (quantity ?? 1);
      return [cents(total), cents(total / (quantity || 1))];
    });
    const fees = charges.map((other) => [cents(other.amount)]);
    const at = costs.findIndex(([total]) => total === off);
    const alike = [...costs, ...fees].filter((cost) => cost.includes(off));
    if (at < 0 || alike.length > 1) continue;
    lines = lines.toSpliced(at, 1);
    charges = charges.filter((other) => other !== charge);
  }
  return { ...order, lines, charges };
};

const ESTIMATE_LABEL =
  /^(?=.*\bestimated\b)(?=.*\b(?:total|tax)\b)(?:[^\p{L}\d]|\b(?:order|grand|sales|total|tax|is|labell?ed|as|estimated|not final|to be collected)\b)+$/iu;
/** The only doubt is how the page labels its total or tax. */
export const isOnlyEstimated = (order: { warnings: readonly string[] }) =>
  order.warnings.length > 0 &&
  order.warnings.every((warning) => ESTIMATE_LABEL.test(warning));

/** A receipt can print the price of one from before a discount that its line's
 * amount already has. The amounts still have to make the total. */
const withoutListPrice = (
  line: BrowserExtractedOrder["lines"][number],
): BrowserExtractedOrder["lines"][number] => {
  const { amount, unitPrice, unit, quantity } = line;
  const isListPrice =
    amount !== null &&
    unitPrice !== null &&
    unit === null &&
    // Then it is the amount itself, and the count is in doubt.
    unitPrice !== amount &&
    cents(unitPrice * (quantity ?? 1)) > cents(amount) + 2;
  return isListPrice ? { ...line, unitPrice: null } : line;
};

/** A sole payment printed without an amount paid the whole printed total. A
 * reader that calls such a card "not printed" means its amount. The bank must
 * show that total, which also settles an estimated one. */
export const withWholePayment = (
  given: BrowserExtractedOrder,
): BrowserExtractedOrder => {
  const order = { ...given, lines: given.lines.map(withoutListPrice) };
  return normalizeCountedLineAmounts({
    ...withoutUnavailable(order),
    ...(isOnlyEstimated(order) && { warnings: [], confidence: "high" }),
    tender:
      order.tender === "not_printed" &&
      order.payments.length === 1 &&
      order.payments[0]!.amount === null &&
      CLEAN_TENDERS.has(order.payments[0]!.tender)
        ? "single_payment"
        : order.tender,
    payments:
      order.payments.length === 1
        ? order.payments.map((payment) => ({
            ...payment,
            amount: payment.amount ?? order.total,
          }))
        : order.payments,
  });
};

/** Whether an order says that a gift card, points or the like paid some of it. */
export const paidOtherwise = ({ tender, payments }: BrowserExtractedOrder) =>
  tender === "split_or_stored_value" ||
  payments.some(
    (payment) =>
      STORED_VALUE_TENDERS.has(payment.tender) ||
      TENDER_PATTERN.test(tenderWords(payment)),
  );

/** Whether at most what its one card paid is unclear about the tender: the page
 * prints no payment, one without an amount, or one of the whole total. */
export const lacksOnlyPaidAmount = (order: BrowserExtractedOrder): boolean => {
  const card = { tender: "card" as const, label: "", cardLastFour: null };
  const payments = order.payments.length
    ? order.payments
    : [{ ...card, amount: null }];
  return tenderClean(withWholePayment({ ...order, payments }));
};

const RECORD_ANSWERS = new Set(["ambiguous_tender", "extraction_warnings"]);

/** Whether a receipt is held only for doubts that a Purchase with its exact
 * items, total and posted charge settles. */
export const isAnsweredByRecord = (reasons: readonly string[]): boolean =>
  reasons.length > 0 && reasons.every((reason) => RECORD_ANSWERS.has(reason));

/**
 * The claim in the clip extraction's shape, for the shared receipt gates and
 * intake. Merchant, SKU and link fields stay empty: nothing proved them.
 */
export const claimAsExtraction = (
  order: ItemizedOrderClaim,
): BrowserExtractedOrder =>
  withWholePayment({
    ...order,
    currency: order.currency.toUpperCase(),
    merchantName: null,
    lines: order.lines.map((line) => ({
      ...line,
      title: line.title.replace(/\s+/gu, " "),
      sku: null,
      sourceBlockIds: [],
      productLinkId: null,
      imageId: null,
    })),
    // A charge of nothing books nothing, and no reading confirms its label.
    charges: order.charges.filter((charge) => charge.amount !== 0),
    refunds: order.refunds.map((refund) => ({
      ...refund,
      toStoredValue: false,
      reference: null,
      creditedAt: null,
    })),
  });
