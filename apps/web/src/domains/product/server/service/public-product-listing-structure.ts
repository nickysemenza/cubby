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
const script = /<script\b([^>]*)>([\s\S]*?)<\/script>/giu;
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

function hasConflictingProductGtin(node: Node): boolean {
  if (hasConflictingListingGtin(node)) return true;
  let known: string | undefined;
  for (const field of ["gtin", "gtin14", "gtin13", "gtin12", "gtin8"]) {
    if (!Object.hasOwn(node, field)) continue;
    const value = node[field];
    const claims: unknown[] = Array.isArray(value) ? value : [value];
    if (!claims.length) return true;
    for (const claim of claims) {
      const gtin =
        typeof claim === "string" || typeof claim === "number"
          ? normalizeGtin(String(claim).trim())
          : null;
      if (!gtin || (known && gtin !== known)) return true;
      known = gtin;
    }
  }
  return false;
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
  url?: string;
};

function productFields(node: Node): StructuredProductListing {
  return {
    name: fullText(node.name, 180),
    brand: namedField(node.brand),
    category: namedField(node.category),
    model: namedField(node.model),
    size: namedField(node.size),
    color: fullText(node.color),
    sku: fullText(node.sku),
    mpn: fullText(node.mpn),
    url: fullText(node.url, 2_048),
  };
}

function inspectListingGraph(html: string) {
  const roots: Node[] = [];
  let complete = html.length <= maxHtmlLength;
  let gtinConflict = false;
  let remaining = maxNodes;
  let blocks = 0;
  function visit(value: unknown, depth: number, rootScope: boolean): boolean {
    if (!value || typeof value !== "object") return true;
    if (--remaining < 0 || depth > 16) return false;
    if (Array.isArray(value))
      return value.every((child) => visit(child, depth + 1, rootScope));
    if (!isNode(value)) return true;
    const listing = hasType(value, "Product") || hasType(value, "ProductGroup");
    if (listing) {
      if (hasConflictingProductGtin(value)) {
        gtinConflict = true;
        return false;
      }
      if (rootScope && roots.length < 2) roots.push(value);
    }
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
  const source = html.slice(0, maxHtmlLength).replace(/<!--[\s\S]*?-->/gu, "");
  for (const [, attributes = "", raw = ""] of source.matchAll(script)) {
    if (!jsonLdType.test(attributes)) continue;
    if (++blocks > maxBlocks) {
      complete = false;
      break;
    }
    if (raw.length > maxBlockLength) {
      complete = false;
      continue;
    }
    try {
      if (!visit(JSON.parse(raw), 0, true)) {
        complete = false;
        if (gtinConflict || remaining < 0) break;
      }
    } catch {
      // SILENT: An unreadable block cannot establish complete listing proof.
      complete = false;
    }
  }
  return { roots, complete, gtinConflict };
}

export function hasStructuredListingGtinConflict(html: string): boolean {
  return inspectListingGraph(html).gtinConflict;
}

export function readProductListingStructure(html: string): {
  family: StructuredProductListing | null;
  variants: readonly StructuredProductListing[];
} | null {
  const { roots, complete } = inspectListingGraph(html);
  if (!complete || roots.length !== 1) return null;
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
      family: productFields(root),
      variants: variants.map(productFields),
    };
  }
  if (root.hasVariant) return null;
  if (root.isVariantOf === undefined)
    return { family: null, variants: [productFields(root)] };
  const group = root.isVariantOf;
  if (
    !isNode(group) ||
    !hasType(group, "ProductGroup") ||
    hasType(group, "Product") ||
    group.hasVariant
  )
    return null;
  return { family: productFields(group), variants: [productFields(root)] };
}
