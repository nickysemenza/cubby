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

export function readProductListingStructure(html: string): {
  family: StructuredProductListing | null;
  variants: readonly StructuredProductListing[];
} | null {
  if (html.length > maxHtmlLength) return null;
  const roots: Node[] = [];
  let remaining = maxNodes;
  let blocks = 0;
  function visit(value: unknown, depth: number): boolean {
    if (--remaining < 0 || depth > 16) return false;
    if (Array.isArray(value))
      return value.every((child) => visit(child, depth + 1));
    if (!isNode(value)) return true;
    if (hasType(value, "Product") || hasType(value, "ProductGroup")) {
      roots.push(value);
      return roots.length === 1;
    }
    return (
      visit(value["@graph"], depth + 1) &&
      (!hasType(value, "WebPage") || visit(value.mainEntity, depth + 1))
    );
  }
  const source = html.replace(/<!--[\s\S]*?-->/gu, "");
  for (const [, attributes = "", raw = ""] of source.matchAll(script)) {
    if (!jsonLdType.test(attributes)) continue;
    if (++blocks > maxBlocks || raw.length > maxBlockLength) return null;
    try {
      if (!visit(JSON.parse(raw), 0)) return null;
    } catch {
      // An unreadable block could carry a second Product or conflicting values.
      return null;
    }
  }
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
