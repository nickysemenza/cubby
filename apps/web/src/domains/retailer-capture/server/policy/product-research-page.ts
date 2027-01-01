import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import {
  GTIN_KIND,
  GTIN_SOURCE,
  normalizeGtin,
} from "@cubby/schemas/external-id";
import type { ProductCaptureInput } from "@cubby/schemas/product-capture-research";
import { extractUrlAsin } from "@cubby/schemas/values/browser-domains";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { z } from "zod";

import {
  familyListingValue,
  variantListingFamilyValue,
  listingAxes,
  listingAxesAgree,
  listingBarcodesAgree,
  listingEvidenceUrl,
  listingFamilyFields,
  printedListingFields,
  readCapturedListingStructure,
  readListingGtinEvidence,
  sameListingText,
  singleListingGtin,
  visibleListingField,
  type ListingField,
} from "~/domains/product/server/policy/product-listing-evidence";
import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";

import {
  foldTitle,
  orderItemEvidence,
  stripNamedTitles,
} from "./order-item-evidence";
import { sameAddress } from "./unattended-repair";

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

/** Project the read-only controls of the approved history, without its URL. */
export function productHistoryView(url: string, historyUrl: string) {
  if (verifiedPageUrl(url) !== url) return null;
  const page = new URL(url);
  const history = new URL(historyUrl);
  if (page.origin !== history.origin || page.pathname !== history.pathname)
    return null;
  const view: Record<string, string> = {};
  for (const [name, rawValue] of page.searchParams) {
    const key = name.toLowerCase();
    const value = rawValue.toLowerCase();
    if (Object.hasOwn(view, key)) return null;
    if (/^(?:page|year|month|offset|startindex)$/u.test(key)) {
      if (!/^\d{1,6}$/u.test(value)) return null;
    } else if (/^(?:period|range|timefilter)$/u.test(key)) {
      if (
        !/^(?:\d{4}|year-\d{4}|months?-\d{1,2}|last-\d{1,3}-(?:days|months)|all)$/u.test(
          value,
        )
      )
        return null;
    } else return null;
    view[key] = value;
  }
  return view;
}

/** Undefined means absent. Null means the exact visible order has no unique, safe detail link. */
export function exactProductHistoryOrder(
  page: BrowserCommandObservation,
  historyUrl: string,
  orderKey: string,
): string | null | undefined {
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
      !productHistoryView(url, historyUrl)
      ? url
      : null;
  }
  return undefined;
}

export function observedProductHistoryViews(
  page: BrowserCommandObservation,
  historyUrl: string,
  visited: readonly string[],
) {
  if (page.truncated) return [];
  const orderRefs = new Set(page.visibleOrders?.map(({ linkRef }) => linkRef));
  const views: {
    url: string;
    view: NonNullable<ReturnType<typeof productHistoryView>>;
  }[] = [];
  for (const { kind, href, ref } of page.links) {
    if (kind !== "other" || orderRefs.has(ref)) continue;
    const view = productHistoryView(href, historyUrl);
    if (
      !view ||
      sameAddress(href, page.finalUrl) ||
      visited.some((read) => sameAddress(href, read)) ||
      views.some(({ url }) => sameAddress(href, url))
    )
      continue;
    views.push({ url: href, view });
  }
  return views;
}

const orderedProduct = z.strictObject({
  title: z.string(),
  color: z.string().nullable(),
  size: z.string().nullable(),
  sku: z.string().nullable(),
  gtin: z.string().nullable(),
  weighted: z.boolean().optional(),
});
type OrderedProduct = z.infer<typeof orderedProduct>;

type OrderedAxes = NonNullable<ProductCaptureInput["orderedAxes"]>;
type OrderVariantHints = NonNullable<ProductCaptureInput["orderVariantHints"]>;

function printedLines(page: BrowserCommandObservation) {
  return [
    ...page.text.split("\n"),
    ...page.tables.flatMap(({ rows }) => rows.map((row) => row.join(": "))),
  ].map((line) => line.trim());
}

/** Unbound printed options may rule out a default. Only the exact item row
 * can positively prove an option in an order with multiple lines. */
export function orderVariantHints(
  page: BrowserCommandObservation,
): OrderVariantHints {
  const hints: OrderVariantHints = {};
  const lines = printedLines(page);
  for (const field of listingAxes) {
    const values = printedListingFields(lines, field);
    const first = values[0]?.printed;
    if (!first) continue;
    if (
      first.length > 120 ||
      values.some(({ printed }) => !sameListingText(first, printed))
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

const SUBSTITUTION_CUE =
  /\b(?:substituted(?:\s+(?:with|for|item))?|substitutions?|substitute(?:\s+(?:for|with|item))?|replaced(?:\s+(?:with|by))?|replacements?(?:\s+(?:item|for))?|item\s+substituted|unavailable\s+item|out\s+of\s+stock)\b/iu;

const SUBSTITUTION_BOILERPLATE: readonly RegExp[] = [
  // Customer preference, settings, and policy UI around substitutions/replacements.
  /\b(?:substitutions?|replacements?)\s+(?:preferences?|settings?|options?|instructions?|polic(?:y|ies)|rules?|guidelines?)\b/giu,
  /\b(?:about|how)[ \t]+(?:substitutions?|replacements?)\b/giu,
  /\b(?:no[ \t]+(?:substitutions?|replacements?)(?:[ \t]+(?:allowed|requested|made|selected|needed))?(?![ \t]+(?:available|found)\b)|0[ \t]+(?:substitutions?|replacements?)|(?:substitutions?|replacements?)[ \t]*:[ \t]*(?:0|none|not[ \t]+allowed|allowed|disabled|enabled)|(?:do[ \t]+not|don['\u2019]t|never)[ \t]+substitute|allow(?:ed)?[ \t]+(?:shopper[ \t]+)?(?:substitutions?|replacements?))\b/giu,
  /\bif[ \t]+(?:(?:(?:an?|this|the)[ \t]+)?items?(?:[ \t]+(?:is|are))?[ \t]+)?(?:out\s+of\s+stock|unavailable(?:\s+item)?)\b/giu,
  // Post-order return, refund, exchange, and warranty replacement UI options.
  /\b(?:returns?|refunds?|exchanges?)(?:\s*,\s*(?:(?:and|or|&)\s+)?|\s+(?:and|or|&)\s+|\s*[/&]\s*)replacements?(?!\s*[:#]|\s+(?:for|item)\b)(?:(?:\s*,?\s*(?:and|or|&)\s+|\s*[/&]\s*)(?:returns?|refunds?|exchanges?))?(?:\s+(?:options?|polic(?:y|ies)|eligib(?:le|ility)|window|period|items?))?\b/giu,
  /\breplacements?(?:(?:\s*,\s*(?:returns?|refunds?|exchanges?))*\s*,?\s*(?:and|or|&)\s+|\s*[/&]\s*)(?:returns?|refunds?|exchanges?)(?:\s+(?:options?|polic(?:y|ies)|eligib(?:le|ility)|window|period))?\b/giu,
  /\b(?:(?:eligible[ \t]+for|request|ask[ \t]+for|start|get|need)[ \t]+(?:a[ \t]+)?replacements?|replacements?[ \t]+(?:eligib(?:le|ility)|window|period|warrant(?:y|ies)|guarantees?|protection|coverage))\b/giu,
];

function scrubSubstitutionNoise(text: string, titles: readonly string[]) {
  let scrubbed = stripNamedTitles(text, titles);
  for (const pattern of SUBSTITUTION_BOILERPLATE)
    scrubbed = scrubbed.replace(pattern, " | ");
  return scrubbed;
}

/**
 * Whether the order page's section around this item shows a substitution or
 * unavailability notice (above, on, or below the item line). Holding
 * substituted lines avoids attributing another product's detail page while
 * ignoring item titles that naturally contain those words and standard
 * order-page preference or return/replacement boilerplate.
 */
export function orderLineHasSubstitution(
  page: BrowserCommandObservation,
  title: string,
  otherTitles: readonly string[],
): boolean {
  const titles = [title, ...otherTitles];
  return orderItemEvidence(page, [page], title, otherTitles).context.some(
    (block) => SUBSTITUTION_CUE.test(scrubSubstitutionNoise(block, titles)),
  );
}

const ASIN_CODE = /^[A-Z0-9]{10}$/u;

/**
 * Whether an Amazon listing link's ASIN conflicts with an accepted ASIN SKU on
 * the order line. Returns false when either side is not an Amazon ASIN.
 */
export function orderListingAsinConflicts(
  listingUrl: string,
  sku: string | null | undefined,
): boolean {
  const urlAsin = extractUrlAsin(listingUrl);
  const candidate = sku?.trim().toUpperCase();
  if (!urlAsin || !candidate || !ASIN_CODE.test(candidate)) return false;
  return urlAsin !== candidate;
}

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
  const parsed = listingEvidenceUrl(link);
  return parsed?.origin === new URL(page.finalUrl).origin ? parsed.href : null;
}

type ProductVariant = {
  size: string | null;
  color: string | null;
  gtins: readonly string[];
};

function sameCapturedListingAddress(
  raw: string | undefined,
  source: URL,
  family: boolean,
) {
  if (raw === undefined) return true;
  const declared = URL.parse(raw, source);
  if (!raw || !declared || !listingEvidenceUrl(declared.href)) return false;
  if (!family) return sameAddress(declared.href, source.href);
  const unselected = new URL(source);
  unselected.search = "";
  declared.search = "";
  return sameAddress(declared.href, unselected.href);
}

function matchingCapturedListing(
  page: BrowserCommandObservation,
  address: string,
  title: string,
) {
  const source = listingEvidenceUrl(address);
  if (
    !source ||
    !sameAddress(page.finalUrl, address) ||
    page.kind !== "product" ||
    page.incomplete ||
    page.truncated ||
    page.challenge.detected
  )
    return;
  const structure = readCapturedListingStructure(page.jsonLdSummary);
  if (!structure) return;
  const { family, product } = structure;
  if (!sameCapturedListingAddress(product?.url, source, false)) return;
  if (!sameCapturedListingAddress(family?.url, source, true)) return;
  const targetTitle = foldTitle(title);
  if (!targetTitle || !page.headings.map(foldTitle).includes(targetTitle))
    return;
  const namedProduct =
    product?.name && foldTitle(product.name) === targetTitle ? product : null;
  const listing = namedProduct ?? family;
  if (!listing?.name || foldTitle(listing.name) !== targetTitle) return;

  return { ...structure, product: namedProduct, listing };
}

function capturedFamilyField(
  {
    family,
    product,
    variants,
  }: NonNullable<ReturnType<typeof matchingCapturedListing>>,
  field: (typeof listingFamilyFields)[number],
) {
  if (family?.[field]) return familyListingValue(field, family, variants);
  if (field !== "model") return product?.[field];
}

export function exactListingFacts(
  page: BrowserCommandObservation,
  address: string,
  ordered: OrderedProduct,
  axes: OrderedAxes = {},
  hints: OrderVariantHints = {},
  knownVariant?: ProductVariant,
): CapturedProductFact[] {
  const matched = matchingCapturedListing(page, address, ordered.title);
  if (!matched) return [];
  const { family, product, gtins, listing } = matched;
  const lines = printedLines(page);
  const visibleCodes = printedListingFields(lines, "gtin");
  const printedGtin = singleListingGtin(
    visibleCodes.map(({ printed }) => printed),
  );
  const knownGtin = singleListingGtin([
    ...(ordered.gtin ? [ordered.gtin] : []),
    ...(axes.gtin ? [axes.gtin] : []),
    ...(knownVariant?.gtins ?? []),
  ]);
  const barcodes = readListingGtinEvidence(lines.join("\n"));
  if (knownGtin === null || !barcodes) return [];
  const allCodes = new Set([
    ...gtins,
    ...barcodes.printed,
    ...(knownGtin ? [knownGtin] : []),
  ]);
  if (!listingBarcodesAgree(allCodes, matched)) return [];
  // A group can print more than one valid code. A single Product cannot use
  // an ambiguous or invalid printed identifier as corroboration.
  if (printedGtin === null && (!family || barcodes.printed.size < 2)) return [];

  const shown = (field: ListingField, value: string) =>
    visibleListingField(lines, field, value, { unique: false });
  const shownAmazonAsin = (value: string) => {
    const urlAsin = extractUrlAsin(address);
    if (!urlAsin || urlAsin !== value.trim().toUpperCase()) return undefined;
    const matches = lines.flatMap((line) => {
      const printed = /^(?:- )?ASIN\s*(?::|\||#)\s*(.+?)\s*\|?$/iu
        .exec(line)?.[1]
        ?.trim();
      return printed ? [{ printed, line }] : [];
    });
    const [first] = matches;
    return first &&
      first.line.length <= 300 &&
      matches.every(({ printed }) => sameListingText(printed, value))
      ? first.line
      : undefined;
  };
  const agrees =
    !!product &&
    !hints.ambiguous &&
    listingAxesAgree(listing, lines, ordered, axes, hints, knownVariant ?? {});
  const printedCode =
    listing.gtin && printedGtin === listing.gtin ? visibleCodes[0] : undefined;
  const sameGtin = !!printedCode && printedGtin === knownGtin;
  const sameSku = Boolean(
    listing.sku &&
    axes.sku &&
    sameListingText(listing.sku, axes.sku) &&
    (shown("sku", listing.sku) || shownAmazonAsin(listing.sku)) &&
    (["color", "size"] as const).every((field) => {
      const expected = knownVariant?.[field];
      return !expected || shown(field, expected);
    }),
  );
  const exact = agrees && (sameGtin || sameSku);
  const origin = { observedAt: page.observedAt, sourceUrl: address };
  const facts: CapturedProductFact[] = [];
  for (const field of listingFamilyFields) {
    const variantValue = variantListingFamilyValue(
      field,
      family,
      exact ? listing : undefined,
    );
    const value = variantValue ?? capturedFamilyField(matched, field);
    if (!value) continue;
    const excerpt = shown(field, value);
    if (excerpt)
      facts.push({
        ...origin,
        field,
        value,
        proof: variantValue ? "exact_variant" : "product_family",
        excerpt,
      });
  }
  for (const field of ["size", "color"] as const) {
    // Weighted items (sold by variable weight such as produce in lb) never
    // stamp a variable order weight onto a Product's fixed package size.
    if (field === "size" && ordered.weighted) continue;
    const value = listing[field];
    const excerpt = value && shown(field, value);
    const orderedValue = axes[field];
    if (
      value &&
      excerpt &&
      agrees &&
      (exact || (orderedValue && sameListingText(value, orderedValue)))
    )
      facts.push({ ...origin, field, value, proof: "exact_variant", excerpt });
  }
  if (printedCode && exact && printedCode.line.length <= 300)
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
  return facts;
}
