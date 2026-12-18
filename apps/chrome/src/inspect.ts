/**
 * Generic page inspection: what a page read by `compactPageBundle` is, which
 * order it names, and what it can tell Cubby, for any store.
 *
 * Order identity is ranked, strongest first:
 * - JSON-LD `Order.orderNumber`;
 * - a labeled heading or line (`Order #501234`, `Order Number: SYN-1001`,
 *   `Confirmation #A1B2C3`) or the page title (`Order #501234 - Shop`);
 * - an `orderID` / `orderNumber` / `order_id` query parameter the page also
 *   shows.
 * A query parameter the page does not show, or a path id, is only a weak
 * candidate. A number nobody labels (a price, a phone number, a tracking
 * number such as `1Z…` or a long carrier number) is never an order number.
 *
 * An opaque detail path (`/orders/9000001234567` naming order `#501234`) is a
 * navigation locator, kept apart as `orderLocatorUrl` with no query string.
 * Two different strong order numbers on one page are a conflict: the page
 * names no single order, so passive capture backs off.
 *
 * The ranking itself runs in Rust (`crates/cubby-capture`, compiled to WASM
 * and loaded by `wasm.ts`), the same code the Cubby server runs; only the
 * live DOM reading in `compact-bundle.ts` stays in page-world JavaScript.
 */
import { browserOrderKey } from "@cubby/schemas/values/browser-order";
import type { LineEvidence, ProductIdentifier } from "./api.ts";
import type { BundleOrderRow, PageBundle } from "./compact-bundle.ts";
import { captureWasm } from "./wasm.ts";

export type PageKind =
  | "pdf"
  | "recipe"
  | "order"
  | "order_list"
  | "product"
  | "page";

/** One order row as the worker keeps it: wire fields plus its fetchable image. */
type InspectedLine = LineEvidence & { imageSrc?: string };

export type PassiveDecision =
  | { action: "capture"; orderId: string; basis: string }
  | { action: "suggest"; reason: string }
  | { action: "ignore"; reason: string };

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
  /** Deterministic passive-browsing decision computed in Rust. */
  passiveDecision: PassiveDecision;
  challenge: boolean;
  checkoutForm: boolean;
};

/**
 * An order number as Cubby keys it: trimmed, a leading `#` dropped,
 * upper-cased. Hyphens and suffixes stay, so `#SYN-1001` and `syn-1001`
 * compare equal while `SYN-1001` and `SYN1001` (or a split shipment's `-2`)
 * stay different orders. Kept synchronous for map keys; it is the same rule
 * as `cubby-capture`'s `normalize_order_key`.
 */
export const orderKey = browserOrderKey;

/**
 * Ranks a page bundle's evidence into one generic inspection, in
 * `cubby-capture` (`inspect_page_bundle`).
 */
export async function inspectBundle(
  bundle: PageBundle,
): Promise<PageInspection> {
  const wasm = await captureWasm();
  const inspection = wasm.inspect_page_bundle(bundle) as PageInspection;
  // Conflicting cards still identify a list, never an individual receipt.
  // WASM projects only orderId and detailUrl, so consult the original cards.
  if (
    inspection.visibleOrders.length &&
    bundle.orderRows.some((row) => row.conflictingDetail)
  ) {
    const conflicts = new Set(
      bundle.orderRows
        .filter((row) => row.conflictingDetail)
        .map((row) => orderKey(row.orderId)),
    );
    inspection.visibleOrders = inspection.visibleOrders.filter(
      (row) => !conflicts.has(orderKey(row.orderId)),
    );
  }
  return inspection;
}

/** An unresolved set of order IDs can start account review. It cannot
 * establish an individual receipt, even when the page prints a total. */
export function reviewKind(inspection: PageInspection): PageKind {
  return inspection.kind === "order" && inspection.conflictingOrderIds
    ? "order_list"
    : inspection.kind;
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
 * status (printed or only in JSON-LD) does not. Computed by `cubby-capture`
 * (`receipt_fingerprint`) over the same text the extension's JavaScript
 * digested before, so a receipt seen by an older version keeps its
 * fingerprint.
 */
export async function receiptFingerprint(
  inspection: PageInspection,
): Promise<string | null> {
  if (!inspection.orderId) return null;
  const wasm = await captureWasm();
  return wasm.receipt_fingerprint(inspection) ?? null;
}
