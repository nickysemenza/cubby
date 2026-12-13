import type {
  VendorAccountShortcode,
  VendorShortcode,
} from "@cubby/schemas/identifiers";
import { receiptRefusal } from "@cubby/schemas/receipt-validator";
import {
  ingestRetailerCaptureInput,
  type IngestRetailerCaptureInput,
} from "@cubby/schemas/retailer-capture";
import { isRetailerOrderPage } from "@cubby/schemas/retailer-intake";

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
        ? order.totalPaymentDue.priceCurrency
        : null,
    ) ??
    text(order.priceCurrency) ??
    null;
  const orderId = text(order.orderNumber ?? order.confirmationNumber);
  const orderedAt = isoDay(order.orderDate);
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
    currency: currency?.toUpperCase() ?? "USD",
    total,
    lines,
    charges: [],
    tenderNotes: [],
    confidence: complete ? "high" : "medium",
    warnings: [],
  };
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
  | "foreign_currency"
  | "unpriced_line"
  | "fractional_cents"
  | "sum_mismatch"
  | "no_lines";

/**
 * Exact-cent conservation: every line and charge is printed in whole cents,
 * in US dollars, and they add up to the printed total to the cent.
 */
export function conservationRefusal(
  order: BrowserExtractedOrder,
): ConservationRefusal | null {
  if (!order.lines.length) return "no_lines";
  if (order.total === null) return "missing_total";
  if ((order.currency ?? "USD").toUpperCase() !== "USD")
    return "foreign_currency";
  if (order.lines.some((line) => line.amount === null)) return "unpriced_line";
  const amounts = [
    order.total,
    ...order.lines.map((line) => line.amount!),
    ...order.charges.map((charge) => charge.amount),
  ];
  if (!amounts.every(wholeCents)) return "fractional_cents";
  const sum =
    order.lines.reduce((acc, line) => acc + cents(line.amount!), 0) +
    order.charges.reduce((acc, charge) => acc + cents(charge.amount), 0);
  return sum === cents(order.total) ? null : "sum_mismatch";
}

const TENDER_PATTERN =
  /\b(gift ?cards?|e-?gift|reward|points?|store credit|balance applied|promo(?:tional)? credit|refund|pending|split payment)\b/iu;

/** Single plain tender: no gift card, points, store credit or pending refund. */
export function tenderClean(order: BrowserExtractedOrder): boolean {
  return (
    order.tenderNotes.length === 0 &&
    !order.charges.some((charge) => TENDER_PATTERN.test(charge.label)) &&
    !order.lines.some((line) => TENDER_PATTERN.test(line.title))
  );
}

/**
 * An Amazon order page has its own deterministic intake and validator; an AI
 * read of one must still satisfy that validator's arithmetic.
 */
export function amazonReceiptRefusal(
  order: BrowserExtractedOrder,
  pageUrl: string,
): string | null {
  if (!isRetailerOrderPage("amazon", pageUrl) || !order.orderId) return null;
  const page = new URL(pageUrl);
  return receiptRefusal({
    retailer: "amazon",
    orderId: order.orderId,
    pageUrl: `${page.origin}${page.pathname}?orderID=${order.orderId}`,
    orderedAt: order.orderedAt,
    currency: order.currency ?? "USD",
    grandTotal: order.total,
    lines: order.lines.map((line) => ({
      title: line.title,
      quantity: line.quantity ?? 1,
      amount: line.amount,
    })),
    charges: order.charges.map((charge) => ({
      kind: charge.kind,
      label: charge.label,
      amount: charge.amount,
    })),
    cardLastFour: null,
    extractorVersion: "browser-clip",
  });
}

export type AutoSettleFacts = {
  autoSettleEnabled: boolean;
  conservation: ConservationRefusal | null;
  validatorRefusal: string | null;
  vendor: "resolved" | "unknown" | "ambiguous";
  tenderClean: boolean;
  /** An existing Email or FinancialTransaction matches the total and date. */
  corroboratedByLedger: boolean;
  confidence: BrowserExtractedOrder["confidence"];
  warnings: readonly string[];
  hasOrderId: boolean;
};

/**
 * Whether an extracted order may settle directly, and every reason it may
 * not. A clean printed order id with high confidence and no warnings counts
 * as corroboration only when nothing else is in doubt.
 */
export function autoSettleDecision(facts: AutoSettleFacts): {
  settle: boolean;
  reasons: string[];
} {
  const reasons: string[] = [];
  if (!facts.autoSettleEnabled) reasons.push("auto_settle_disabled");
  if (facts.conservation) reasons.push(facts.conservation);
  if (facts.validatorRefusal) reasons.push(facts.validatorRefusal);
  if (facts.vendor !== "resolved") reasons.push(`vendor_${facts.vendor}`);
  if (!facts.tenderClean) reasons.push("ambiguous_tender");
  const printedIdCorroborates =
    facts.hasOrderId &&
    facts.confidence === "high" &&
    facts.warnings.length === 0;
  if (!facts.corroboratedByLedger && !printedIdCorroborates)
    reasons.push("uncorroborated");
  return { settle: reasons.length === 0, reasons };
}

/** The ingest payload for an extracted order. */
export function captureInputFromExtraction(
  order: BrowserExtractedOrder,
  target: {
    vendorShortcode: VendorShortcode;
    vendorName: string;
    vendorAccountShortcode: VendorAccountShortcode;
    externalKey: string;
  },
): IngestRetailerCaptureInput {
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
        currency: (order.currency ?? "USD").toUpperCase(),
        printedGrandTotal: order.total,
        lines: [
          ...order.lines.map((line) => ({
            title: line.title,
            amount: line.amount,
            lineKind: "principal" as const,
            quantity: line.quantity ?? 1,
          })),
          ...order.charges.map((charge) => ({
            title: charge.label,
            amount: charge.amount,
            lineKind: charge.kind,
          })),
        ],
        payments: [],
      },
    ],
  });
}
