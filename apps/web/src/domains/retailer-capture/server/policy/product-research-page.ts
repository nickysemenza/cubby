import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import {
  GTIN_KIND,
  GTIN_SOURCE,
  normalizeGtin,
} from "@cubby/schemas/external-id";
import type { ProductCaptureInput } from "@cubby/schemas/product-capture-research";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { z } from "zod";

import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";

import { foldTitle, orderItemEvidence } from "./order-item-evidence";
import { isHistoryPage, sameAddress } from "./unattended-repair";

const factSource = {
  sourceUrl: z.url(),
  observedAt: z.iso.datetime(),
  excerpt: z.string().min(1).max(300),
};
const capturedProductFact = z.union([
  z.strictObject({
    ...factSource,
    field: z.enum(["brand", "category", "model"]),
    value: z.string().min(1).max(180),
    proof: z.enum(["product_family", "exact_variant"]),
  }),
  z.strictObject({
    ...factSource,
    field: z.enum(["size", "color"]),
    value: z.string().min(1).max(180),
    proof: z.literal("exact_variant"),
  }),
  z.strictObject({
    ...factSource,
    field: z.literal("identifier"),
    value: z.strictObject({
      source: z.literal(GTIN_SOURCE),
      kind: z.literal(GTIN_KIND),
      externalId: z.string(),
    }),
    proof: z.literal("exact_variant"),
  }),
]);
export type CapturedProductFact = z.infer<typeof capturedProductFact>;

function historyNumber(url: string) {
  const value = new URL(url).searchParams.get("page") ?? "1";
  return /^\d{1,6}$/u.test(value) ? Number(value) : Infinity;
}

/** The exact visible order ID alone authorizes its paired detail link. */
export function productHistoryLead(
  page: BrowserCommandObservation,
  historyUrl: string,
  orderKey: string,
  visited: readonly string[],
): { kind: "order" | "history"; url: string } | null {
  const matches =
    page.visibleOrders?.filter(
      ({ orderId }) => normalizeOrderKey(orderId) === orderKey,
    ) ?? [];
  if (matches.length > 0) {
    const refs = new Set(matches.map(({ linkRef }) => linkRef));
    const links = [
      ...new Set(
        page.links.filter(({ ref }) => refs.has(ref)).map(({ href }) => href),
      ),
    ];
    const url =
      links.length === 1 && links[0] ? verifiedPageUrl(links[0]) : null;
    return url &&
      new URL(url).origin === new URL(historyUrl).origin &&
      !sameAddress(url, historyUrl) &&
      !isHistoryPage(url, historyUrl)
      ? { kind: "order", url }
      : null;
  }
  if (page.truncated) return null;
  const at = historyNumber(page.finalUrl);
  const [next] = page.links
    .map(({ href }) => href)
    .filter(
      (url) =>
        isHistoryPage(url, historyUrl) &&
        historyNumber(url) > at &&
        historyNumber(url) < Infinity &&
        !visited.some((read) => sameAddress(url, read)),
    )
    .sort((a, b) => historyNumber(a) - historyNumber(b));
  return next ? { kind: "history", url: next } : null;
}

const orderedProduct = z.strictObject({
  title: z.string(),
  color: z.string().nullable(),
  size: z.string().nullable(),
  sku: z.string().nullable(),
  gtin: z.string().nullable(),
});
export type OrderedProduct = z.infer<typeof orderedProduct>;

type OrderedAxes = NonNullable<ProductCaptureInput["orderedAxes"]>;
type OrderVariantHints = NonNullable<ProductCaptureInput["orderVariantHints"]>;

const axisLabels = {
  size: /^size\s*:\s*(.+)$/iu,
  color: /^colou?r\s*:\s*(.+)$/iu,
  sku: /^(?:seller\s+)?sku\s*:\s*(.+)$/iu,
  gtin: /^(?:gtin|upc|ean|barcode)\s*:\s*(.+)$/iu,
};

/** Unbound printed options may rule out a default. Only the exact item row
 * can positively prove an option in an order with multiple lines. */
export function orderVariantHints(
  page: BrowserCommandObservation,
): OrderVariantHints {
  const hints: OrderVariantHints = {};
  for (const field of ["size", "color", "sku"] as const) {
    const values = printedFields(page, axisLabels[field]);
    const first = values[0]?.printed;
    if (!first) continue;
    if (
      first.length > 120 ||
      values.some(({ printed }) => !match(first, printed))
    )
      hints.ambiguous = true;
    else hints[field] = first;
  }
  return hints;
}

/** Only explicit columns in the one visible row carrying this exact title
 * prove which option or code the member ordered. */
export function orderedProductAxes(
  page: BrowserCommandObservation,
  title: string,
): OrderedAxes {
  const key = foldTitle(title);
  const hits = page.tables.flatMap(({ rows: [header, ...rows] }) =>
    header
      ? rows
          .filter((row) => row.some((cell) => foldTitle(cell) === key))
          .map((row) => ({ header, row }))
      : [],
  );
  const exact = hits.length === 1 ? hits[0] : undefined;
  if (!exact) return {};
  const out: OrderedAxes = {};
  for (const [field, label] of [
    ["size", /^size$/iu],
    ["color", /^colou?r$/iu],
    ["sku", /^(?:sku|seller sku)$/iu],
    ["gtin", /^(?:gtin|upc|ean|barcode)$/iu],
  ] as const) {
    const columns = exact.header.flatMap((cell, index) =>
      label.test(cell.trim()) ? [index] : [],
    );
    const at = columns.length === 1 ? columns[0] : undefined;
    const value = at === undefined ? undefined : exact.row[at]?.trim();
    if (!value || value.length > 120 || /[\r\n\t]/u.test(value)) continue;
    const normalized = field === "gtin" ? normalizeGtin(value) : value;
    if (normalized) out[field] = normalized;
  }
  return out;
}

const publicListingPath =
  /\/(?:accounts?|cart|checkouts?|customers?|orders?|receipts?|invoices?|sessions?|tokens?)(?:[/_.-]|$)/iu;

/** One exact label may authorize one listing. A shared link or a link in
 * account UI doesn't select this ordered item. */
export function orderedProductListing(
  page: BrowserCommandObservation,
  title: string,
  otherTitles: readonly string[],
) {
  const matching = foldTitle(title);
  if (!matching || otherTitles.some((other) => foldTitle(other) === matching))
    return null;
  const link = orderItemEvidence(page, [page], title, otherTitles).ownListing;
  if (!link) return null;
  const parsed = new URL(link);
  if (
    parsed.origin !== new URL(page.finalUrl).origin ||
    publicListingPath.test(parsed.pathname) ||
    (parsed.search && !/^\?variant=\d{1,20}$/u.test(parsed.search))
  )
    return null;
  return parsed.href;
}

const catalogue = z.object({
  name: z.string().trim().min(1).max(300),
  brand: z.union([z.string(), z.object({ name: z.string() })]).optional(),
  category: z.string().optional(),
  model: z.string().optional(),
  color: z.string().optional(),
  size: z.string().optional(),
  sku: z.string().optional(),
  gtin: z.string().optional(),
  gtin8: z.string().optional(),
  gtin12: z.string().optional(),
  gtin13: z.string().optional(),
  gtin14: z.string().optional(),
});
type Catalogue = z.infer<typeof catalogue>;

function productListing(summary: string | undefined) {
  if (!summary) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(summary);
  } catch {
    // SILENT: incomplete structured evidence cannot prove a listing.
    return null;
  }
  const products: Array<{ listing: Catalogue; family: boolean }> = [];
  function visit(node: unknown, depth: number) {
    if (depth > 8 || products.length > 1 || !node || typeof node !== "object")
      return;
    if (Array.isArray(node)) {
      for (const value of node) visit(value, depth + 1);
      return;
    }
    const record = node as Record<string, unknown>;
    const types = [record["@type"]]
      .flat()
      .map((type) =>
        typeof type === "string"
          ? type.replace(/^https?:\/\/schema\.org\//u, "")
          : null,
      );
    const isGroup = types.includes("ProductGroup");
    if (types.includes("Product") || isGroup) {
      const listing = catalogue.safeParse(node).data;
      // A malformed second Product still invalidates one we could parse.
      if (!listing) {
        products.splice(0, products.length);
        throw new Error("Incomplete Product node");
      }
      products.push({
        listing,
        family: isGroup || "hasVariant" in record,
      });
    }
    visit(record["@graph"], depth + 1);
    visit(record.mainEntity, depth + 1);
  }
  try {
    visit(raw, 0);
  } catch {
    // SILENT: a malformed Product node prevents a unique match.
    return null;
  }
  return products.length === 1 ? (products[0] ?? null) : null;
}

const match = (a: string, b: string) =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

function printedFields(page: BrowserCommandObservation, label: RegExp) {
  return [
    ...page.text.split("\n"),
    ...page.tables.flatMap(({ rows }) => rows.map((row) => row.join(": "))),
  ].flatMap((line) => {
    const printed = label.exec(line.trim())?.[1]?.trim();
    return printed ? [{ printed, line: line.trim() }] : [];
  });
}

/** A fact must have a single printed value and agree with the product's own
 * structured record. Related cards and undisplayed default axes are ignored. */
function printedField(
  page: BrowserCommandObservation,
  label: RegExp,
  value: string,
) {
  if (!value || value.length > 180 || /[\r\n\t]/u.test(value)) return null;
  const fields = printedFields(page, label);
  const [first] = fields;
  return first &&
    fields.every(({ printed }) => match(printed, value)) &&
    first.line.length <= 300
    ? first.line
    : null;
}

function listingGtinValues(listing: Catalogue) {
  return [
    listing.gtin,
    listing.gtin8,
    listing.gtin12,
    listing.gtin13,
    listing.gtin14,
  ].filter((code): code is string => typeof code === "string");
}

type ProductVariant = {
  size: string | null;
  color: string | null;
  gtins: readonly string[];
};

export function exactListingFacts(
  page: BrowserCommandObservation,
  address: string,
  ordered: OrderedProduct,
  axes: OrderedAxes = {},
  hints: OrderVariantHints = {},
  knownVariant?: ProductVariant,
): CapturedProductFact[] {
  if (
    !sameAddress(page.finalUrl, address) ||
    page.kind !== "product" ||
    page.incomplete ||
    page.truncated ||
    page.challenge.detected
  )
    return [];
  const parsed = productListing(page.jsonLdSummary);
  if (!parsed) return [];
  const { listing, family } = parsed;
  const targetTitle = foldTitle(ordered.title);
  const h1 = page.headings.map(foldTitle);
  if (
    !targetTitle ||
    foldTitle(listing.name) !== targetTitle ||
    !h1.includes(targetTitle)
  )
    return [];
  const axesDisagree = (["size", "color", "sku"] as const).some((field) => {
    const expected = [ordered[field], hints[field]];
    if (field !== "sku") expected.push(knownVariant?.[field]);
    const value = listing[field];
    const values = printedFields(page, axisLabels[field]).map(
      ({ printed }) => printed,
    );
    if (value) values.push(value);
    const present = [...expected, ...values].filter(
      (one): one is string => !!one,
    );
    const first = present[0];
    return !!first && present.some((other) => !match(first, other));
  });
  if (axesDisagree) return [];
  const declaredCodes = listingGtinValues(listing);
  const visibleCodes = printedFields(page, axisLabels.gtin);
  const codes = new Set(
    [
      ...declaredCodes,
      ...visibleCodes.map(({ printed }) => printed),
      ...(ordered.gtin ? [ordered.gtin] : []),
      ...(knownVariant?.gtins ?? []),
    ].map(normalizeGtin),
  );
  if (codes.has(null) || codes.size > 1) return [];
  const printedCode = declaredCodes.length ? visibleCodes[0] : undefined;
  const sameGtin = Boolean(
    printedCode && (ordered.gtin || knownVariant?.gtins.length),
  );
  const sameSku = Boolean(
    listing.sku &&
    axes.sku &&
    match(listing.sku, axes.sku) &&
    printedField(page, axisLabels.sku, listing.sku) &&
    (["color", "size"] as const).every((field) => {
      const expected = knownVariant?.[field];
      return !expected || printedField(page, axisLabels[field], expected);
    }),
  );
  const exact = !family && !hints.ambiguous && (sameGtin || sameSku);
  const origin = { observedAt: page.observedAt, sourceUrl: address };
  const brand =
    typeof listing.brand === "string" ? listing.brand : listing.brand?.name;
  const facts: CapturedProductFact[] = [];
  for (const [field, value, label] of [
    ["brand", brand, /^brand\s*:\s*(.+)$/iu],
    ["category", listing.category, /^category\s*:\s*(.+)$/iu],
    [
      "model",
      exact || family ? listing.model : undefined,
      /^model(?:\s+(?:number|no\.?))?\s*[:#]\s*(.+)$/iu,
    ],
  ] as const) {
    const excerpt = value && printedField(page, label, value);
    if (value && excerpt)
      facts.push({
        ...origin,
        field,
        value,
        proof: exact ? "exact_variant" : "product_family",
        excerpt,
      });
  }
  for (const [field, value, label] of [
    ["size", listing.size, axisLabels.size],
    ["color", listing.color, axisLabels.color],
  ] as const) {
    const excerpt = value && printedField(page, label, value);
    const orderedValue = axes[field];
    if (
      value &&
      excerpt &&
      !hints.ambiguous &&
      (exact || (orderedValue && match(value, orderedValue)))
    )
      facts.push({ ...origin, field, value, proof: "exact_variant", excerpt });
  }
  if (printedCode && exact) {
    if (printedCode.line.length <= 300)
      facts.push({
        ...origin,
        field: "identifier",
        proof: "exact_variant",
        excerpt: printedCode.line,
        value: {
          source: GTIN_SOURCE,
          kind: GTIN_KIND,
          externalId: printedCode.printed,
        },
      });
  }
  return facts;
}
