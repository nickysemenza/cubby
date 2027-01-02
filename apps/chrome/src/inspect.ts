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
import type {
  BundleOrderRow as CaptureBundleOrderRow,
  PageInspection as CapturePageInspection,
  PassiveDecision,
  ProductIdentifier as CaptureProductIdentifier,
} from "@cubby/recipebridge/capture-web";
import { browserOrderKey } from "@cubby/schemas/values/browser-order";
import { receiptDigest } from "@cubby/schemas/values/receipt-digest";
import type { ProductIdentifier } from "./api.ts";
import type { BundleOrderRow, PageBundle } from "./compact-bundle.ts";
import { captureWasm } from "./wasm.ts";

export type { PassiveDecision };

export type PageKind =
  | "pdf"
  | "recipe"
  | "order"
  | "order_list"
  | "product"
  | "page";

const PAGE_KIND_SET = new Set<string>(
  Object.keys({
    pdf: true,
    recipe: true,
    order: true,
    order_list: true,
    product: true,
    page: true,
  } satisfies Record<PageKind, true>),
);

const IDENTIFIER_KIND_SET = new Set<string>(
  Object.keys({
    asin: true,
    ean: true,
    gtin: true,
    isbn: true,
    mpn: true,
    sku: true,
    upc: true,
    variant_id: true,
  } satisfies Record<ProductIdentifier["kind"], true>),
);

function narrowPageKind(raw: string | undefined): PageKind {
  return raw !== undefined && PAGE_KIND_SET.has(raw)
    ? (raw as PageKind)
    : "page";
}

function narrowIdentifiers(
  raw: readonly CaptureProductIdentifier[] | undefined,
): ProductIdentifier[] {
  const out: ProductIdentifier[] = [];
  for (const entry of raw ?? []) {
    if (IDENTIFIER_KIND_SET.has(entry.kind)) {
      out.push({
        kind: entry.kind as ProductIdentifier["kind"],
        value: entry.value,
      });
    }
  }
  return out;
}

function narrowOrderRows(
  raw: readonly CaptureBundleOrderRow[] | undefined,
): BundleOrderRow[] {
  const out: BundleOrderRow[] = [];
  for (const row of raw ?? []) {
    if (typeof row.orderId === "string" && typeof row.detailUrl === "string") {
      out.push({
        orderId: row.orderId,
        detailUrl: row.detailUrl,
        ...(row.conflictingDetail ? { conflictingDetail: true } : {}),
      });
    }
  }
  return out;
}

// `cubby-capture` marks structs `#[serde(default)]`, so Tsify emits optional
// fields for serde input compatibility. Tighten the returned shape here while
// keeping the generated WASM type as the single structural source.
export type PageInspection = Required<
  Omit<CapturePageInspection, "kind" | "identifiers" | "visibleOrders">
> & {
  kind: PageKind;
  identifiers: ProductIdentifier[];
  visibleOrders: BundleOrderRow[];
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
  const raw = wasm.inspect_page_bundle(bundle);
  return {
    kind: narrowPageKind(raw.kind),
    title: raw.title ?? "",
    orderId: raw.orderId ?? null,
    strongOrderIds: raw.strongOrderIds ?? [],
    conflictingOrderIds: raw.conflictingOrderIds ?? false,
    candidateOrderIds: raw.candidateOrderIds ?? [],
    orderLocatorUrl: raw.orderLocatorUrl ?? null,
    identifiers: narrowIdentifiers(raw.identifiers),
    visibleOrders: narrowOrderRows(raw.visibleOrders),
    total: raw.total ?? null,
    storeHost: raw.storeHost ?? null,
    receiptSignals: raw.receiptSignals ?? false,
    passiveDecision: raw.passiveDecision ?? {
      action: "ignore",
      reason: "not_a_receipt",
    },
    challenge: raw.challenge ?? false,
    checkoutForm: raw.checkoutForm ?? false,
  };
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
 * The shared digest of a receipt page, told apart by store. Null when the page
 * names no single order, so nothing is deduplicated on a guess.
 */
export async function receiptFingerprint(
  bundle: PageBundle,
  inspection: PageInspection,
): Promise<string | null> {
  if (!inspection.orderId) return null;
  return receiptDigest(bundle, orderKey(inspection.orderId), [
    inspection.storeHost,
  ]);
}
