import { normalizeGtin } from "@cubby/schemas/external-id";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";

const privateListingPath =
  /\/(?:accounts?|carts?|checkouts?|customers?|orders?|receipts?|invoices?|sessions?|tokens?|my-account)(?:[/_.-]|$)/iu;

/** Common address checks. The caller still needs authority for the source. */
export function listingEvidenceUrl(raw: string): URL | null {
  const safe = verifiedPageUrl(raw);
  if (!safe) return null;
  const url = new URL(safe);
  return url.pathname.includes("%") ||
    privateListingPath.test(url.pathname) ||
    (url.search && !/^\?variant=\d{1,20}$/u.test(url.search))
    ? null
    : url;
}

/**
 * The gateway's flattened JSON-LD products are useful for discovery. Fact
 * proof needs the original scope of a value: a ProductGroup's model, for
 * example, cannot be recovered from a variant after inheritance.
 */
const maxHtmlLength = 2_000_000;
const maxBlocks = 24;
const maxBlockLength = 512_000;
const maxNodes = 2_000;
const maxVariants = 100;
const script = /<!--[\s\S]*?-->|<script\b([^>]*)>([\s\S]*?)(<\/script>|$)/giu;
const jsonLdType =
  /(?:^|\s)type\s*=\s*(?:"application\/ld\+json"|'application\/ld\+json'|application\/ld\+json)(?:\s|$)/iu;

type Node = Record<string, unknown>;
const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function hasType(node: Node, type: string): boolean {
  const types: unknown[] = Array.isArray(node["@type"])
    ? node["@type"]
    : [node["@type"]];
  return types.some(
    (value) =>
      value === type ||
      value === `https://schema.org/${type}` ||
      value === `http://schema.org/${type}`,
  );
}

export const compactListingText = (text: string) =>
  text.replace(/\s+/gu, " ").trim();

export const listingTextKey = (value: string) =>
  compactListingText(value).toLowerCase();
export const sameListingText = (left: string, right: string) =>
  listingTextKey(left) === listingTextKey(right);

export const listingAxes = ["size", "color", "sku"] as const;
const fieldLabels = {
  brand: "Brand",
  category: "Category",
  model: "Model(?:\\s+(?:No\\.?|Number))?",
  size: "Size|Net\\s+(?:Weight|Wt\\.?)|Package\\s+Size",
  color: "Colou?r",
  sku: "(?:(?:Seller|Retailer)\\s+)?SKU",
  mpn: "(?:Manufacturer\\s+)?Part Number|MPN",
  gtin: "GTIN(?:[- ]?(?:8|12|13|14))?|UPC(?:[- ]?[AE])?|EAN(?:[- ]?(?:8|13))?|Barcode",
} as const;
export type ListingField = keyof typeof fieldLabels;

export function printedListingFields(
  lines: readonly string[],
  field: ListingField,
) {
  const label = new RegExp(
    `^(?:- )?(?:${fieldLabels[field]})\\s*(?::|\\||#)\\s*(.+?)\\s*\\|?$`,
    "iu",
  );
  return lines.flatMap((line) => {
    const printed = label.exec(line)?.[1]?.trim();
    return printed ? [{ printed, line }] : [];
  });
}

export function visibleListingField(
  lines: readonly string[],
  field: ListingField,
  value: string,
  { exact = false, unique = true } = {},
) {
  const candidates = printedListingFields(lines, field);
  const [first] = candidates;
  const agrees = exact
    ? (printed: string) => printed === value
    : (printed: string) => sameListingText(printed, value);
  return first &&
    (!unique || candidates.length === 1) &&
    first.line.length <= 300 &&
    candidates.every(({ printed }) => agrees(printed))
    ? first.line
    : undefined;
}

/** A variant claim cannot survive disagreement between the listing, its visible
 * options and independently held values. Missing fields alone do not conflict. */
export function listingAxesAgree(
  listing: StructuredProductListing,
  lines: readonly string[],
  ...expected: ReadonlyArray<
    Partial<Record<(typeof listingAxes)[number], string | null>>
  >
) {
  return listingAxes.every((field) => {
    const claims = [
      listing[field],
      ...printedListingFields(lines, field).map(({ printed }) => printed),
      ...expected.map((source) => source[field]),
    ].filter((value): value is string => !!value);
    const [first] = claims;
    return (
      first === undefined ||
      claims.every((claim) => sameListingText(first, claim))
    );
  });
}

/** Undefined means absent. Null means invalid or contradictory identity. */
export function singleListingGtin(
  claims: readonly unknown[],
): string | null | undefined {
  let known: string | undefined;
  for (const claim of claims) {
    const gtin =
      typeof claim === "string" || typeof claim === "number"
        ? normalizeGtin(String(claim).trim())
        : null;
    if (!gtin || (known && gtin !== known)) return null;
    known = gtin;
  }
  return known;
}

export function hasConflictingListingGtin(listing: object): boolean {
  return "gtinConflict" in listing && listing.gtinConflict === true;
}

function structuredGtin(node: Node): string | null | undefined {
  if (hasConflictingListingGtin(node)) return null;
  const claims: unknown[] = [];
  for (const field of ["gtin", "gtin14", "gtin13", "gtin12", "gtin8"]) {
    if (!Object.hasOwn(node, field)) continue;
    const value = node[field];
    if (Array.isArray(value) && !value.length) return null;
    claims.push(...(Array.isArray(value) ? value : [value]));
  }
  return singleListingGtin(claims);
}

const bareBarcode = /(?<![\p{L}\p{N}])(?:\d{12,14}|\d{8})(?![\p{L}\p{N}])/gu;
const labelledBarcodes =
  /\b(?:gtin(?:[- ]?(?:8|12|13|14))?|upc(?:[- ]?[ae])?|ean(?:[- ]?(?:8|13))?|barcode)\b(?:\s+(?:number|code))?(?:\s*[:#|=]\s*|\s+)(\d+(?:[ \t-]+\d+)*(?:[ \t]*[/,;|·][ \t]*\d+(?:[ \t-]+\d+)*)*)/giu;

function printedGtins(text: string) {
  const codes = new Set<string>();
  for (const [digits] of text.matchAll(bareBarcode)) {
    const code = normalizeGtin(digits);
    if (code) codes.add(code);
  }
  for (const [, claims = ""] of text.matchAll(labelledBarcodes)) {
    for (const [index, claim] of claims.split(/[/,;|·]/u).entries()) {
      const digits = claim.trim();
      const first = /^\d{8,}/u.exec(digits)?.[0];
      const raw = first ?? digits.replace(/[ \t-]/gu, "");
      // A count after a separator is not another barcode claim.
      if (index > 0 && raw.length < 8) continue;
      const code = normalizeGtin(raw);
      if (!code) return;
      codes.add(code);
    }
  }
  return codes;
}

function fullText(value: unknown, max = 48): string | undefined {
  if (typeof value !== "string") return;
  const text = compactListingText(value);
  if (text && text.length <= max && !/(?:\.\.\.|…)$|[\p{Cc}]/u.test(text))
    return text;
}

function namedField(value: unknown) {
  return fullText(isNode(value) ? value.name : value);
}

export type StructuredProductListing = {
  name?: string;
  brand?: string;
  category?: string;
  model?: string;
  size?: string;
  color?: string;
  sku?: string;
  offerUrl?: string;
  mpn?: string;
  gtin?: string;
  url?: string;
};

export const listingFamilyFields = ["brand", "category", "model"] as const;

/** A family field must be declared on the family and agree wherever variants repeat it. */
export function familyListingValue(
  field: (typeof listingFamilyFields)[number],
  root: StructuredProductListing,
  variants: readonly StructuredProductListing[],
) {
  const shared = root[field];
  return shared &&
    variants.every(
      (variant) => !variant[field] || sameListingText(variant[field], shared),
    )
    ? shared
    : undefined;
}

/** An exact variant may supply its own model or category, but a brand
 * that contradicts the declared family cannot establish brand identity. */
export function variantListingFamilyValue(
  field: (typeof listingFamilyFields)[number],
  family: StructuredProductListing | null,
  variant: StructuredProductListing | undefined,
) {
  const value = variant?.[field];
  if (
    field === "brand" &&
    family?.brand &&
    value &&
    !sameListingText(family.brand, value)
  )
    return undefined;
  return value;
}

function productFields(
  node: Node,
  gtins: ReadonlyMap<Node, string>,
): StructuredProductListing {
  return {
    name: fullText(node.name, 180),
    brand: namedField(node.brand),
    category: namedField(node.category),
    model: namedField(node.model),
    size: namedField(node.size),
    color: fullText(node.color),
    sku: fullText(node.sku),
    offerUrl:
      isNode(node.offers) && hasType(node.offers, "Offer")
        ? fullText(node.offers.url, 2_048)
        : undefined,
    mpn: fullText(node.mpn),
    gtin: gtins.get(node),
    url: Object.hasOwn(node, "url")
      ? (fullText(node.url, 2_048) ?? "")
      : undefined,
  };
}

function inspectListingGraph(documents: Iterable<string>) {
  const roots: Node[] = [];
  const gtins = new Map<Node, string>();
  let remaining = maxNodes;
  let blocks = 0;
  function visit(value: unknown, depth: number, rootScope: boolean): boolean {
    if (!value || typeof value !== "object") return true;
    if (--remaining < 0 || depth > 16) return false;
    if (Array.isArray(value))
      return value.every((child) => visit(child, depth + 1, rootScope));
    if (!isNode(value)) return true;
    const listing = hasType(value, "Product") || hasType(value, "ProductGroup");
    const gtin = structuredGtin(value);
    if (gtin === null) return false;
    if (gtin) gtins.set(value, gtin);
    if (listing && rootScope && roots.length < 2) roots.push(value);
    // Scan barcode claims below every node, including variants past the
    // gateway's discovery cap. Only the declared listing paths can name a root.
    return Object.entries(value).every(([field, child]) =>
      visit(
        child,
        depth + 1,
        rootScope &&
          !listing &&
          (field === "@graph" ||
            (field === "mainEntity" && hasType(value, "WebPage"))),
      ),
    );
  }
  for (const body of documents) {
    if (++blocks > maxBlocks || body.length > maxBlockLength) return;
    try {
      if (!visit(JSON.parse(body), 0, true)) return;
    } catch {
      // SILENT: An unreadable block cannot establish complete listing proof.
      return;
    }
  }
  return { roots, gtins };
}

function inspectHtmlListingGraph(html: string) {
  if (html.length > maxHtmlLength) return;
  const documents: string[] = [];
  for (const [, attributes = "", raw = "", close] of html.matchAll(script)) {
    if (!jsonLdType.test(attributes)) continue;
    if (!close || documents.length >= maxBlocks || raw.length > maxBlockLength)
      return;
    documents.push(
      raw
        .trim()
        .replace(/^<!--|-->$/gu, "")
        .replace(/^\s*\/\/\s*<!\[CDATA\[|\/\/\s*\]\]>\s*$/gu, "")
        .trim(),
    );
  }
  return inspectListingGraph(documents);
}

/** Capture supplies a bounded JSON summary instead of the fetched HTML. */
export function readCapturedListingStructure(summary: string | undefined) {
  if (!summary) return null;
  const graph = inspectListingGraph([summary]);
  if (!graph) return null;
  const structure = readProductListingStructure(graph, {
    allowFamilyReference: true,
  });
  return structure ? { ...structure, gtins: [...graph.gtins.values()] } : null;
}

/** Multiple identities may coexist only as declared members of a family. */
export function listingBarcodesAgree(
  codes: ReadonlySet<string>,
  {
    family,
    variants,
  }: NonNullable<ReturnType<typeof readProductListingStructure>>,
) {
  if (codes.size <= 1) return true;
  if (!family) return false;
  const declared = new Set([family, ...variants].map(({ gtin }) => gtin));
  return [...codes].every((code) => declared.has(code));
}

/** Raw claims stay separate by node until verification decides the listing's scope. */
export function readListingGtinEvidence(
  markdown: string,
  quote?: string,
  html?: string,
) {
  const graph = html === undefined ? undefined : inspectHtmlListingGraph(html);
  if (html !== undefined && !graph) return;
  const visible = printedGtins(markdown);
  const quoted = printedGtins(quote ?? "");
  if (!visible || !quoted) return;
  const printed = new Set([...visible, ...quoted]);
  const structured = new Set(graph?.gtins.values());
  return {
    graph,
    printed,
    quoted,
    structured,
    all: new Set([...printed, ...structured]),
  };
}

export function readProductListingStructure(
  graph: NonNullable<ReturnType<typeof inspectListingGraph>>,
  { allowFamilyReference = false } = {},
): {
  product: StructuredProductListing | null;
  family: StructuredProductListing | null;
  variants: readonly StructuredProductListing[];
} | null {
  const { roots, gtins } = graph;
  if (roots.length !== 1) return null;
  const [root] = roots;
  if (!root) return null;
  if (hasType(root, "ProductGroup")) {
    if (hasType(root, "Product")) return null;
    const members = root.hasVariant ?? [];
    const variants: unknown[] = Array.isArray(members) ? members : [members];
    if (
      variants.length > maxVariants ||
      !variants.every(
        (node): node is Node =>
          isNode(node) &&
          hasType(node, "Product") &&
          !hasType(node, "ProductGroup") &&
          !Object.hasOwn(node, "hasVariant"),
      )
    )
      return null;
    return {
      product: null,
      family: productFields(root, gtins),
      variants: variants.map((variant) => productFields(variant, gtins)),
    };
  }
  if (Object.hasOwn(root, "hasVariant")) return null;
  const product = productFields(root, gtins);
  const group = root.isVariantOf;
  // A Capture reference can describe a relation without supplying any group
  // fields. It cannot add facts or resolve to another listing.
  const reference =
    typeof group === "string"
      ? fullText(group, 2_048)
      : isNode(group) &&
        Object.keys(group).length === 1 &&
        fullText(group["@id"], 2_048);
  if (group === undefined || (allowFamilyReference && reference))
    return { product, family: null, variants: [product] };
  if (
    !isNode(group) ||
    (!hasType(group, "ProductGroup") &&
      !(
        allowFamilyReference &&
        !Object.hasOwn(group, "@type") &&
        (fullText(group.name) || fullText(group.productGroupID))
      )) ||
    hasType(group, "Product") ||
    Object.hasOwn(group, "hasVariant")
  )
    return null;
  return {
    product,
    family: productFields(group, gtins),
    variants: [product],
  };
}
