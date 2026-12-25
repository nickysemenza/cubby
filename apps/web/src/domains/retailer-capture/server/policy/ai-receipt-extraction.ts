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

import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import { normalizeExtractedDate } from "~/lib/printed-date";
import type {
  BrowserExtractedOrder,
  BrowserExtractedProduct,
} from "~/server/ai/policy/prompts/browser-clip";
import { captureWasm } from "~/server/wasm-capture";

/**
 * The Browser Companion's receipt gates. An extracted order (tier 1 from the
 * page's own schema.org JSON-LD, tier 2 from the AI) is only a proposal: it
 * settles only when every gate below passes, and otherwise waits for review
 * before any ledger money moves.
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
export function jsonLdNodes(documents: readonly unknown[]): JsonObject[] {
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

/** A JSON-LD money value as dollars, refusing anything not whole cents. */
const dollars = (value: unknown): number | null => {
  const raw = isObject(value) ? (value.price ?? value.value) : value;
  const parsed =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && /^-?\d+(\.\d{1,2})?$/u.test(raw.trim())
        ? Number(raw.trim())
        : null;
  return parsed !== null && Number.isFinite(parsed) ? parsed : null;
};

const isoDay = (value: unknown): string | null => {
  const raw = text(value);
  const day = raw?.slice(0, 10) ?? null;
  return day && /^\d{4}-\d{2}-\d{2}$/u.test(day) ? day : null;
};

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

/** Every `paymentMethod` name spelled on a JSON-LD value, normalized. */
const paymentMethodNames = (method: unknown): string[] => {
  const rawValues = texts(method);
  return rawValues
    .map((raw) => {
      const cleaned = raw
        .replace(PAYMENT_METHOD_VOCABULARY, "")
        .trim()
        .toLowerCase();
      if (!cleaned) return null;
      if (!/^[a-z]+(?:[\s-]+[a-z]+)*$/u.test(cleaned)) return cleaned;
      return cleaned.replace(/[\s-]+/gu, "");
    })
    .filter((name): name is string => name !== null);
};

/**
 * Whether one `paymentMethod` names a clean single tender, on an exact match
 * of the allowlist: "Visa gift card", "GiftCard" or a contradictory object
 * (`{"@id": ".../Visa", "name": "GiftCard"}`) never passes as Visa.
 */
export const isCleanPaymentMethod = (method: unknown): boolean => {
  const names = paymentMethodNames(method);
  return (
    names.length > 0 && names.every((name) => CLEAN_PAYMENT_METHODS.has(name))
  );
};

/**
 * Every schema.org `Order` node, anywhere in the page's JSON-LD — including
 * untyped objects under `referencesOrder` or nodes carrying order identity/
 * status fields (`orderNumber`, `confirmationNumber`, `orderStatus`) so an
 * untyped `Invoice.referencesOrder` carrying `OrderCancelled` is never missed.
 */
export const jsonLdOrders = (documents: readonly unknown[]): JsonObject[] => {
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

/** Tier 1: a schema.org `Order` the page itself publishes. */
export function orderFromJsonLd(
  documents: readonly unknown[],
): BrowserExtractedOrder | null {
  const orders = jsonLdOrders(documents);
  // Prefer an explicit schema.org Order (e.g. nested under Invoice.referencesOrder)
  // over a bare enclosing Invoice that only carries orderNumber.
  const order = orders.find((node) => typeIs(node, "Order")) ?? orders[0];
  if (!order) return null;
  const items = [
    ...asArray(order.acceptedOffer),
    ...asArray(order.orderedItem),
  ].filter(isObject);
  const lines = items.map((item) => {
    const offered = isObject(item.itemOffered)
      ? item.itemOffered
      : isObject(item.orderedItem)
        ? item.orderedItem
        : item;
    const quantity = dollars(item.orderQuantity ?? item.eligibleQuantity) ?? 1;
    const unit = dollars(item.price ?? item.priceSpecification);
    return {
      title: text(offered.name) ?? text(item.name) ?? "Item",
      quantity,
      unit: null,
      unitPrice: unit,
      amount: unit === null ? null : Math.round(unit * quantity * 100) / 100,
      sku: text(offered.sku ?? offered.gtin ?? offered.mpn),
      sourceBlockIds: [],
      productLinkId: null,
      imageId: null,
    };
  });
  const total = dollars(
    order.totalPaymentDue ?? order.price ?? order.priceSpecification,
  );
  const currency =
    text(
      isObject(order.totalPaymentDue)
        ? (order.totalPaymentDue.priceCurrency ??
            order.totalPaymentDue.currency)
        : null,
    ) ??
    text(order.priceCurrency ?? order.currency) ??
    null;
  const orderId =
    texts(order.orderNumber)[0] ?? texts(order.confirmationNumber)[0] ?? null;
  const orderedAt = isoDay(order.orderDate);
  // The page's own markup names its tender only through `paymentMethod`,
  // which never states an amount: it is a note for review, never a payment.
  // Nothing here manufactures a payment of the total from a method's name,
  // so a Tier 1 read is never tender-clean on its own.
  const paymentMethods = orders
    .flatMap((node) => asArray(node.paymentMethod))
    .filter(
      (method) => method !== null && method !== undefined && method !== "",
    );
  // Every Order node's lifecycle counts, and every status each one prints.
  const lifecycleWarnings = lifecycleCues(orders);
  const identityWarnings =
    distinctOrderKeys(jsonLdOrderIds(documents)) > 1
      ? ["order_identity_conflict"]
      : [];
  const warnings = [...lifecycleWarnings, ...identityWarnings];
  const complete =
    !!orderId &&
    !!orderedAt &&
    total !== null &&
    lines.length > 0 &&
    lines.every((line) => line.amount !== null);
  return {
    orderId,
    orderedAt,
    merchantName: text(order.seller ?? order.merchant),
    // Never assumed: a page that does not state its currency is held.
    currency: currency?.toUpperCase() ?? null,
    total,
    subtotal: null,
    lines,
    charges: [],
    // No printed payment amount: a `paymentMethod` alone (even "Visa") is
    // not evidence that it paid the whole total, and "Cash" is never a card.
    payments: [],
    refunds: [],
    tenderNotes: paymentMethods.flatMap((method) => texts(method)).slice(0, 5),
    tender:
      paymentMethods.length > 1 ||
      paymentMethods.some((method) => !isCleanPaymentMethod(method))
        ? "split_or_stored_value"
        : "not_printed",
    // A cancelled, returned, refunded or problem order, or markup naming two
    // orders, is never read as a clean receipt: it is no longer high
    // confidence and carries a warning.
    confidence: complete && !warnings.length ? "high" : "medium",
    warnings,
  };
}

/** Where a page's complete order markup contradicts a reading of its text. */
export function jsonLdConflicts(
  markup: BrowserExtractedOrder,
  read: BrowserExtractedOrder,
): string[] {
  if (markup.confidence !== "high") return [];
  const differ = <T>(
    left: T | null,
    right: T | null,
    key: (value: T) => unknown,
  ) => left !== null && right !== null && key(left) !== key(right);
  return [
    ...(differ(markup.currency || null, read.currency || null, (code) =>
      code.toUpperCase(),
    )
      ? ["jsonld_currency_conflict"]
      : []),
    ...(differ(markup.total, read.total, cents)
      ? ["jsonld_total_conflict"]
      : []),
    ...(differ(markup.orderId || null, read.orderId || null, normalizeOrderKey)
      ? ["jsonld_order_id_conflict"]
      : []),
    ...(markup.lines.length > 0 &&
    read.lines.length > 0 &&
    markup.lines.length !== read.lines.length
      ? ["jsonld_line_count_conflict"]
      : []),
  ];
}

/**
 * How many distinct orders these printed ids name. `normalizeOrderKey` would
 * count `Order #1` and `Return #1` as one and clear the conflict, which is also
 * part of the receipt fingerprints already stored.
 */
const distinctOrderKeys = (ids: readonly string[]) =>
  new Set(ids.map(browserOrderKey).filter(Boolean)).size;

/** The lifecycle cue of every unsettled status any Order node prints. */
function lifecycleCues(orders: readonly JsonObject[]): string[] {
  return [
    ...new Set(
      orders.flatMap((node) =>
        orderStatusNames(node.orderStatus).flatMap((status) =>
          SETTLED_ORDER_STATUSES.has(status)
            ? []
            : [`order_status_${status.toLowerCase()}`],
        ),
      ),
    ),
  ];
}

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

type CuePage = {
  title?: string | undefined;
  compactText?: string | undefined;
  tables?:
    | readonly {
        caption?: string | undefined;
        rows: readonly (readonly string[])[];
      }[]
    | undefined;
  evidenceDoc?:
    | { blocks: readonly { text: string; collapsed?: boolean | undefined }[] }
    | undefined;
  jsonLd?: readonly unknown[] | undefined;
};

function settlementCues(bundle: CuePage) {
  const tableText = (bundle.tables ?? [])
    .map((table) =>
      [table.caption ?? "", ...table.rows.map((row) => row.join(" "))].join(
        "\n",
      ),
    )
    .join("\n");
  const evidenceText = (bundle.evidenceDoc?.blocks ?? [])
    .map((block) => block.text)
    .join("\n");
  return captureWasm.detect_settlement_cues(
    [
      bundle.title ?? "",
      bundle.compactText ?? "",
      tableText,
      evidenceText,
    ].join("\n"),
    [...(bundle.jsonLd ?? [])],
  );
}

/** Whether a page's conflict cue is a refund, or has one beside it. */
export const printsRefund = (bundle: CuePage) =>
  settlementCues(bundle).cues.includes("refund");

/**
 * The deterministic conflicts of a page bundle, read straight from it before
 * and independently of any model read: every unsettled lifecycle status any
 * JSON-LD Order prints, markup naming two orders, several printed payment
 * methods, or a cancellation, refund, void, stored-value, split tender or
 * extra charge cue anywhere in the compact bundle (text, tables or JSON-LD).
 * No extraction, Tier 1 or Tier 2, ever clears one. Empty when nothing on
 * the page contradicts a clean receipt.
 */
export function pageConflictCues(bundle: CuePage): string[] {
  const orders = jsonLdOrders(bundle.jsonLd ?? []);
  const cues: string[] = lifecycleCues(orders);
  if (distinctOrderKeys(jsonLdOrderIds(bundle.jsonLd ?? [])) > 1)
    cues.push("order_identity_conflict");
  const paymentMethods = orders
    .flatMap((node) => asArray(node.paymentMethod))
    .flatMap((method) => texts(method));
  if (new Set(paymentMethods.map((method) => method.toLowerCase())).size > 1)
    cues.push("split_payment_method");
  // The lifecycle, refund and tender words a clean receipt never carries are
  // `cubby-capture`'s settlement cues, the same ones the extension reads.
  if (settlementCues(bundle).conflict) cues.push("page_conflict_cue");
  return [...new Set(cues)];
}

const REFUND_BOILERPLATE_DISAMBIGUABLE_CUES = new Set([
  "refund",
  "return",
  "cancel",
  "status",
]);

/**
 * True ONLY when a bundle's `page_conflict_cue` came solely from refund,
 * return, or cancellation wording in page text — never when gift cards, split
 * payments, voids, chargebacks, store credit, points, adjustments, or JSON-LD
 * order fields also triggered a conflict. Used to gate Jev boilerplate
 * disambiguation so unrelated financial holds can never be cleared.
 */
export function hasOnlyRefundReturnCancelConflictCues(
  bundle: CuePage,
): boolean {
  const jsonLd = [...(bundle.jsonLd ?? [])];
  if (
    jsonLd.length > 0 &&
    captureWasm.detect_settlement_cues("", jsonLd).conflict
  ) {
    return false;
  }
  const settlement = settlementCues(bundle);
  if (!settlement.conflict) return false;
  const nonStatus = settlement.cues.filter((cue) => cue !== "status");
  if (nonStatus.length === 0) return false;
  return nonStatus.every((cue) =>
    REFUND_BOILERPLATE_DISAMBIGUABLE_CUES.has(cue),
  );
}

/** Tier 1: a schema.org `Product` the page publishes. */
export function productFromJsonLd(
  documents: readonly unknown[],
): BrowserExtractedProduct | null {
  const node = jsonLdNodes(documents).find((value) => typeIs(value, "Product"));
  if (!node) return null;
  const offer = asArray(node.offers).find(isObject);
  const identifiers: BrowserExtractedProduct["identifiers"] = [];
  const gtin = text(
    node.gtin14 ?? node.gtin13 ?? node.gtin12 ?? node.gtin8 ?? node.gtin,
  );
  if (gtin) identifiers.push({ kind: "gtin", value: gtin });
  const mpn = text(node.mpn);
  if (mpn) identifiers.push({ kind: "mpn", value: mpn });
  const sku = text(node.sku);
  if (sku) identifiers.push({ kind: "sku", value: sku });
  return {
    title: text(node.name),
    brand: text(node.brand),
    variant: text(node.size ?? node.color),
    price: offer ? dollars(offer.price ?? offer.priceSpecification) : null,
    currency: offer ? text(offer.priceCurrency) : null,
    identifiers,
    confidence: text(node.name) ? "high" : "low",
  };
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
 * Derives exact integer-cent line totals when a page prints only an integer
 * count and a whole-cent unit price without an extended line total. Never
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
    if (
      line.amount !== null ||
      line.unit !== null ||
      line.quantity === null ||
      !Number.isSafeInteger(line.quantity) ||
      line.quantity < 1 ||
      line.unitPrice === null ||
      line.unitPrice < 0 ||
      !exactWholeCents(line.unitPrice)
    )
      return line;
    const totalCents = cents(line.unitPrice) * line.quantity;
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
  /\b(gift ?cards?|e-?gift|vouchers?|rewards?|points?|store ?credit|(?:account |gift )?balance (?:applied|used)|promo(?:tional)? credit|refund|pending|split (?:payment|tender)|partial(?:ly)? paid|partial payment)\b/iu;
/** The stored value that can pay an order, in a payment and in a charge. */
export const TENDER_KINDS = {
  points:
    /\b(?:rewards? )?(?:points?|pts|miles)(?: balance)?(?: (?:applied|used|redeemed))?\b/iu,
  credit:
    /\b(?:gift ?(?:cards?|certificates?)|store ?credits?|(?:account|gift|store) balance)(?: balance)?(?: (?:applied|used|redeemed))?\b/iu,
};
export type TenderKind = keyof typeof TENDER_KINDS;
const namesTender = (label: string, amount: number | null) =>
  TENDER_PATTERN.test(label) ||
  ((amount ?? 0) < 0 &&
    Object.values(TENDER_KINDS).some((kind) => kind.test(label)));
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
  namesTender(title, amount) &&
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
      !namesTender(charge.label, charge.amount) &&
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

/**
 * Single plain tender, on positive evidence only: the page prints exactly one
 * card, wallet or bank payment whose printed amount is the whole total, and
 * nothing mentions a gift card, points, store credit or a refund. A
 * `single_payment` label with no printed payment, or a payment with no
 * amount, is not evidence: the order is not clean. Once the bank shows that
 * this payment was the whole total, a label that misses it and a note that
 * names no other money ("Bought with Shop") say nothing.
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
    TENDER_PATTERN.test(only.label) ||
    // A card or wallet payment labelled cash, a check or a money order is
    // not the card it claims to be.
    (only.tender !== "bank" && NON_CARD_LABEL.test(only.label)) ||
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
    !order.charges.some(({ label, amount }) => namesTender(label, amount)) &&
    !order.lines.some(isTenderLine)
  );
}

/** Value gained, taken off a price or given back: it paid for nothing here. A
 * bare "reward" can be a discount. "Rewards points" are points. */
const NO_TENDER =
  /\b(?:earn\w*|promo\w*|discounts?|coupons?|sav(?:ed?|ings?)|rewards?(?! (?:points?|pts)\b)|refund\w*|return\w*|cancel\w*|void\w*|declined|pending|expire[ds]?)\b/iu;
/** The stored value a printed label names as what paid, or null. */
export function tenderKind(label: string): TenderKind | null {
  if (NO_TENDER.test(label) || NON_CARD_LABEL.test(label)) return null;
  const { points, credit } = TENDER_KINDS;
  if (points.test(label)) return credit.test(label) ? null : "points";
  return credit.test(label) ? "credit" : null;
}

export const isStored = ({ tender }: { tender: string }) =>
  STORED_VALUE_TENDERS.has(tender);
/** A payment that a page prints with its amount, and the digits it names. */
export type PrintedTender = {
  kind: TenderKind;
  cents: number;
  endings: string[];
};
/** The order's one stored value payment, if it is the one the page prints. */
const printedLeg = (
  { payments }: Pick<BrowserExtractedOrder, "payments">,
  printed: PrintedTender | null,
) => {
  const [stored, ...more] = payments.filter(isStored);
  return stored?.amount &&
    !more.length &&
    tenderKind(stored.label) === printed?.kind &&
    cents(stored.amount) === printed.cents
    ? { ...stored, amount: stored.amount }
    : null;
};

/**
 * The one points, gift card or store balance payment of an order, and what its
 * one card, bank or wallet paid besides. Null unless the page prints it with
 * its amount, nothing else is named, and the payments make the total to the
 * cent.
 */
export function storedTender(
  order: BrowserExtractedOrder,
  printed: PrintedTender | null,
) {
  const stored = printedLeg(order, printed);
  const [card, ...others] = order.payments.filter((leg) => !isStored(leg));
  if (!stored || !printed || others.length) return null;
  const { kind } = printed;
  if (
    (stored.tender === "points") !== (kind === "points") ||
    (card &&
      (!CLEAN_TENDERS.has(card.tender) ||
        TENDER_PATTERN.test(card.label) ||
        (card.tender !== "bank" && NON_CARD_LABEL.test(card.label)))) ||
    order.payments.some(({ amount }) => amount === null || amount <= 0) ||
    order.tender === "not_printed" ||
    order.refunds.length ||
    conservationRefusal(order) ||
    order.tenderNotes.some(
      (note) =>
        tenderKind(note) !== kind &&
        [TENDER_PATTERN, NON_CARD_LABEL].some((other) => other.test(note)),
    ) ||
    order.charges.some(({ label, amount }) => namesTender(label, amount)) ||
    order.lines.some(isTenderLine)
  )
    return null;
  return {
    kind,
    label: stored.label,
    storedMinor: BigInt(cents(stored.amount)),
    cardMinor: BigInt(cents(card?.amount ?? 0)),
  };
}

/**
 * The full price of an order that stored value paid in part. Some pages print
 * as their total only what was left to pay: the items and charges then make
 * that total and the deduction, to the cent, and their sum is the price. The
 * one card paid the rest, also when its amount is not printed, and nothing
 * when none was left.
 */
export function withFullPrice(
  order: BrowserExtractedOrder,
  printed: PrintedTender | null,
): BrowserExtractedOrder {
  const stored = printedLeg(order, printed);
  if (order.total === null || !stored) return order;
  const full = (cents(order.total) + cents(stored.amount)) / 100;
  const total =
    conservationRefusal({ ...order, payments: [] }) === "sum_mismatch" &&
    conservationRefusal({ ...order, total: full, payments: [] }) === null
      ? full
      : order.total;
  const rest = (cents(total) - cents(stored.amount)) / 100;
  return {
    ...order,
    total,
    payments: order.payments.flatMap((leg) =>
      leg.amount !== null || order.payments.length > 2 || rest < 0
        ? leg
        : rest
          ? { ...leg, amount: rest }
          : [],
    ),
  };
}

export type AutoSettleFacts = {
  conservation: ConservationRefusal | null;
  vendor: "resolved" | "unknown" | "ambiguous";
  tenderClean: boolean;
  /**
   * An independent existing record of this member's order at this vendor: an
   * order Email, or exactly one posted or pending spending charge.
   */
  corroboratedByLedger: boolean;
  confidence: BrowserExtractedOrder["confidence"];
  warnings: readonly string[];
  /** The page prints a refund or return for this order. */
  refundPresent: boolean;
};

/**
 * Whether an extracted order may settle directly, and every reason it may
 * not. The page alone never vouches for itself: a printed order number or
 * the page's own JSON-LD is not corroboration, only an independent record is.
 */
export function autoSettleDecision(facts: AutoSettleFacts): {
  settle: boolean;
  reasons: string[];
} {
  const reasons: string[] = [];
  if (facts.conservation) reasons.push(facts.conservation);
  if (facts.vendor !== "resolved") reasons.push(`vendor_${facts.vendor}`);
  if (!facts.tenderClean) reasons.push("ambiguous_tender");
  if (facts.confidence !== "high") reasons.push("low_confidence");
  if (facts.warnings.length) reasons.push("extraction_warnings");
  if (facts.refundPresent) reasons.push("refund_present");
  if (!facts.corroboratedByLedger) reasons.push("uncorroborated");
  return { settle: reasons.length === 0, reasons };
}

/** Literal per-line links the browser read from the same order row. */
export type LineLinks = { productUrl?: string; imageUrl?: string };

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

/**
 * The ingest payload for an extracted order. The caller ingests only an
 * order with lines and a stated currency (see {@link conservationRefusal}).
 * Printed payments (gift cards as stored value) and stored-value refunds with
 * a printed reference are kept on the observation for settlement and review;
 * Product links come only from `lineLinks`, literal browser evidence.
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
            const sku = line.sku?.trim().slice(0, 200) || undefined;
            return {
              title,
              amount: line.amount,
              lineKind: "principal" as const,
              quantity:
                line.quantity !== null && line.quantity > 0 ? line.quantity : 1,
              ...(sku ? { sku } : {}),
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

/** A sole payment printed without an amount paid the whole printed total. A
 * reader that calls such a card "not printed" means its amount. The bank must
 * show that total, which also settles an estimated one. */
export const withWholePayment = (
  order: BrowserExtractedOrder,
): BrowserExtractedOrder =>
  normalizeCountedLineAmounts({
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
      order.payments.length === 1 && !order.payments.some(isStored)
        ? order.payments.map((payment) => ({
            ...payment,
            amount: payment.amount ?? order.total,
          }))
        : order.payments,
  });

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
