import { normalizeGtin } from "@cubby/schemas/external-id";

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

export function hasConflictingListingGtin(listing: object): boolean {
  return "gtinConflict" in listing && listing.gtinConflict === true;
}

function structuredGtin(node: Node): string | null | undefined {
  if (hasConflictingListingGtin(node)) return null;
  let known: string | undefined;
  for (const field of ["gtin", "gtin14", "gtin13", "gtin12", "gtin8"]) {
    if (!Object.hasOwn(node, field)) continue;
    const value = node[field];
    const claims: unknown[] = Array.isArray(value) ? value : [value];
    if (!claims.length) return null;
    for (const claim of claims) {
      const gtin =
        typeof claim === "string" || typeof claim === "number"
          ? normalizeGtin(String(claim).trim())
          : null;
      if (!gtin || (known && gtin !== known)) return null;
      known = gtin;
    }
  }
  return known;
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
  mpn?: string;
  gtin?: string;
  url?: string;
};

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
    mpn: fullText(node.mpn),
    gtin: gtins.get(node),
    url: fullText(node.url, 2_048),
  };
}

function inspectListingGraph(html: string) {
  const roots: Node[] = [];
  if (html.length > maxHtmlLength) return;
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
  for (const [, attributes = "", raw = "", close] of html.matchAll(script)) {
    if (!jsonLdType.test(attributes)) continue;
    if (!close || ++blocks > maxBlocks || raw.length > maxBlockLength) return;
    const body = raw
      .trim()
      .replace(/^<!--|-->$/gu, "")
      .replace(/^\s*\/\/\s*<!\[CDATA\[|\/\/\s*\]\]>\s*$/gu, "")
      .trim();
    try {
      if (!visit(JSON.parse(body), 0, true)) return;
    } catch {
      // SILENT: An unreadable block cannot establish complete listing proof.
      return;
    }
  }
  return { roots, gtins };
}

/** Raw claims stay separate by node until verification decides the listing's scope. */
export function readListingGtinEvidence(
  markdown: string,
  quote?: string,
  html?: string,
) {
  const graph = html === undefined ? undefined : inspectListingGraph(html);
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
): {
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
          !node.hasVariant,
      )
    )
      return null;
    return {
      family: productFields(root, gtins),
      variants: variants.map((variant) => productFields(variant, gtins)),
    };
  }
  if (root.hasVariant) return null;
  if (root.isVariantOf === undefined)
    return { family: null, variants: [productFields(root, gtins)] };
  const group = root.isVariantOf;
  if (
    !isNode(group) ||
    !hasType(group, "ProductGroup") ||
    hasType(group, "Product") ||
    group.hasVariant
  )
    return null;
  return {
    family: productFields(group, gtins),
    variants: [productFields(root, gtins)],
  };
}
