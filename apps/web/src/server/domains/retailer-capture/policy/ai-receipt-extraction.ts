import type {
  VendorAccountShortcode,
  VendorShortcode,
} from "@cubby/schemas/identifiers";
import {
  ingestRetailerCaptureInput,
  type IngestRetailerCaptureInput,
} from "@cubby/schemas/retailer-capture";

import type {
  BrowserExtractedOrder,
  BrowserExtractedProduct,
} from "~/server/ai/policy/prompts/browser-clip";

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

/** Every JSON-LD node, flattening `@graph` and nested arrays. */
function jsonLdNodes(documents: readonly unknown[]): JsonObject[] {
  const out: JsonObject[] = [];
  const visit = (value: unknown, depth: number) => {
    if (depth > 4) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (!isObject(value)) return;
    out.push(value);
    if (value["@graph"]) visit(value["@graph"], depth + 1);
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

/** One `paymentMethod` value's normalized name, or null when it names none. */
const paymentMethodName = (method: unknown): string | null => {
  const raw = isObject(method)
    ? text(method["@id"] ?? method.name ?? method["@value"])
    : text(method);
  if (!raw) return null;
  const cleaned = raw
    .replace(PAYMENT_METHOD_VOCABULARY, "")
    .trim()
    .toLowerCase();
  if (!cleaned) return null;
  // Only plain letters, spaces and hyphens name a clean payment method;
  // digits or punctuation like "Visa 50%" or "Visa/Gift" never collapse to
  // "visa", and still count as a named tender so split checks keep them.
  if (!/^[a-z]+(?:[\s-]+[a-z]+)*$/u.test(cleaned)) return cleaned;
  return cleaned.replace(/[\s-]+/gu, "");
};

/**
 * Whether one `paymentMethod` names a clean single tender, on an exact match
 * of the allowlist: "Visa gift card" or "GiftCard" never passes as Visa.
 */
export const isCleanPaymentMethod = (method: unknown): boolean => {
  const name = paymentMethodName(method);
  return name !== null && CLEAN_PAYMENT_METHODS.has(name);
};

/** Tier 1: a schema.org `Order` the page itself publishes. */
export function orderFromJsonLd(
  documents: readonly unknown[],
): BrowserExtractedOrder | null {
  const order = jsonLdNodes(documents).find((node) => typeIs(node, "Order"));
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
  const orderId = text(order.orderNumber ?? order.confirmationNumber);
  const orderedAt = isoDay(order.orderDate);
  // The page's own markup names its tender only through `paymentMethod`:
  // one allowlisted method is one plain payment; several (even if one is
  // unparseable or an array-valued object) are a split; one stored-value or
  // unrecognized method is never clean; none says nothing.
  const paymentMethods = asArray(order.paymentMethod).filter(
    (method) => method !== null && method !== undefined && method !== "",
  );
  const singleClean =
    paymentMethods.length === 1 && isCleanPaymentMethod(paymentMethods[0]);
  const status = orderStatusName(order.orderStatus);
  const lifecycleWarnings =
    status && !SETTLED_ORDER_STATUSES.has(status)
      ? [`order_status_${status.toLowerCase()}`]
      : [];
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
    // One allowlisted `paymentMethod` on the Order is the page's own
    // statement that it alone paid the order's total; nothing else is.
    payments:
      singleClean && total !== null
        ? [
            {
              tender: "card" as const,
              label: text(paymentMethods[0]) ?? "Card",
              amount: total,
              cardLastFour: null,
            },
          ]
        : [],
    refunds: [],
    tenderNotes: singleClean
      ? []
      : paymentMethods.flatMap((method) => text(method) ?? []).slice(0, 5),
    tender: singleClean
      ? "single_payment"
      : paymentMethods.length > 0
        ? "split_or_stored_value"
        : "not_printed",
    // A cancelled, returned, refunded or problem order is never read as a
    // clean receipt: it is no longer high confidence and carries a warning.
    confidence: complete && !lifecycleWarnings.length ? "high" : "medium",
    warnings: lifecycleWarnings,
  };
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

/** The `orderStatus` an Order prints, vocabulary prefix dropped, or null. */
function orderStatusName(value: unknown): string | null {
  const raw = isObject(value)
    ? text(value["@id"] ?? value.name ?? value["@value"])
    : text(value);
  if (!raw) return null;
  const name = raw.replace(/^.*[/:#]/u, "").replace(/[^A-Za-z]/gu, "");
  return name || "Unknown";
}

/** Lifecycle, refund and tender words a receipt page should not carry clean. */
const PAGE_CONFLICT_CUES =
  /\b(cancel(?:l)?ed|cancellation|refund(?:ed|s)?|returned|return (?:started|initiated|received)|gift ?cards?|e-?gift|store ?credit|split (?:payment|tender)|promo(?:tional)? credit|reward points|points (?:applied|redeemed)|balance (?:applied|used)|additional charges?|price adjustment)\b/iu;

/**
 * Why a page's own Order markup cannot stand as a clean Tier 1 read: its
 * printed lifecycle status, or a cancellation, refund, stored-value, split
 * tender or extra charge cue anywhere in the compact bundle (text, tables or
 * JSON-LD). Empty when the markup may be trusted as printed.
 */
export function pageConflictCues(bundle: {
  compactText?: string | undefined;
  tables?: readonly { rows: readonly (readonly string[])[] }[] | undefined;
  jsonLd?: readonly unknown[] | undefined;
}): string[] {
  const cues: string[] = [];
  for (const node of jsonLdNodes(bundle.jsonLd ?? [])) {
    if (!typeIs(node, "Order")) continue;
    const status = orderStatusName(node.orderStatus);
    if (status && !SETTLED_ORDER_STATUSES.has(status))
      cues.push(`order_status_${status.toLowerCase()}`);
  }
  const tableText = (bundle.tables ?? [])
    .map((table) => table.rows.map((row) => row.join(" ")).join("\n"))
    .join("\n");
  const jsonText = bundle.jsonLd?.length ? JSON.stringify(bundle.jsonLd) : "";
  if (
    PAGE_CONFLICT_CUES.test(bundle.compactText ?? "") ||
    PAGE_CONFLICT_CUES.test(tableText) ||
    PAGE_CONFLICT_CUES.test(jsonText)
  )
    cues.push("page_conflict_cue");
  return [...new Set(cues)];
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

// ---------------------------------------------------------------------------
// Gates
// ---------------------------------------------------------------------------

const cents = (value: number) => Math.round(value * 100);
const wholeCents = (value: number) =>
  Number.isFinite(value) && Math.abs(cents(value) - value * 100) < 1e-6;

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
const statedCurrency = (order: BrowserExtractedOrder): string | null => {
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
  order: BrowserExtractedOrder,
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

/**
 * Single plain tender, on positive evidence only: the page prints exactly one
 * card, wallet or bank payment whose printed amount is the whole total, and
 * nothing mentions a gift card, points, store credit or a refund. A
 * `single_payment` label with no printed payment, or a payment with no
 * amount, is not evidence: the order is not clean.
 */
export function tenderClean(order: BrowserExtractedOrder): boolean {
  if (order.refunds.length || order.total === null) return false;
  const [only] = order.payments;
  if (
    order.payments.length !== 1 ||
    !only ||
    !CLEAN_TENDERS.has(only.tender) ||
    TENDER_PATTERN.test(only.label) ||
    only.amount === null ||
    !wholeCents(only.amount) ||
    cents(only.amount) !== cents(order.total)
  )
    return false;
  return (
    order.tender === "single_payment" &&
    order.tenderNotes.length === 0 &&
    !order.warnings.some((warning) => TENDER_PATTERN.test(warning)) &&
    !order.charges.some((charge) => TENDER_PATTERN.test(charge.label)) &&
    !order.lines.some((line) => TENDER_PATTERN.test(line.title))
  );
}

export type AutoSettleFacts = {
  autoSettleEnabled: boolean;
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
  if (!facts.autoSettleEnabled) reasons.push("auto_settle_disabled");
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
    vendorAccountShortcode: VendorAccountShortcode;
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
            description: payment.label.slice(0, 500) || payment.tender,
          },
        ]
      : [],
  );
  const storedValueRefunds = order.refunds.flatMap((refund) =>
    refund.toStoredValue &&
    refund.reference &&
    /^[a-zA-Z0-9_-]{4,100}$/u.test(refund.reference) &&
    refund.creditedAt &&
    /^\d{4}-\d{2}-\d{2}$/u.test(refund.creditedAt) &&
    wholeCents(refund.amount) &&
    refund.amount > 0
      ? [
          {
            reference: refund.reference,
            amount: refund.amount,
            creditedAt: refund.creditedAt,
          },
        ]
      : [],
  );
  return ingestRetailerCaptureInput.parse({
    orders: [
      {
        vendorId: target.vendorShortcode,
        vendorAccountId: target.vendorAccountShortcode,
        source: { externalKey: target.externalKey },
        orderId: order.orderId,
        ...(order.orderId
          ? {}
          : { orderLocator: target.externalKey.slice(-128) }),
        orderedAt: order.orderedAt,
        merchant: order.merchantName ?? target.vendorName,
        currency: statedCurrency(order),
        printedGrandTotal: order.total,
        lines: [
          ...order.lines.map((line, index) => {
            const links = target.lineLinks?.get(index);
            // A weighed or measured line keeps its printed measure in the
            // title, as the receipt reads (`Apples (1.2 lb)`).
            const measured =
              line.unit && line.quantity !== null && line.quantity > 0
                ? ` (${line.quantity} ${line.unit.slice(0, 20)})`
                : "";
            return {
              title: `${line.title}${measured}`,
              amount: line.amount,
              lineKind: "principal" as const,
              quantity:
                line.quantity !== null && line.quantity > 0 ? line.quantity : 1,
              ...(line.sku ? { sku: line.sku.slice(0, 200) } : {}),
              ...(links?.productUrl ? { productUrl: links.productUrl } : {}),
              ...(links?.imageUrl ? { imageUrl: links.imageUrl } : {}),
            };
          }),
          ...order.charges.map((charge) => ({
            title: charge.label,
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
