/**
 * Readable Markdown from fetched HTML, and the semantic check that tells a
 * real page from a JavaScript or bot-challenge shell.
 */

import { normalizeGtin } from "@cubby/schemas/external-id";

import { capturedLabel } from "~/lib/listing-label";
const MIN_DIRECT_HTML_TEXT_CHARS = 120;
const CHALLENGE_CHECK_MAX_CHARS = 1_500;

export const CHALLENGE_SHELL_PATTERNS = [
  /\b(?:enable|turn on)\s+javascript\b/iu,
  /\bjavascript\s+(?:is\s+required|must\s+be\s+enabled)\b/iu,
  /\b(?:checking your browser|just a moment|verify you are human|are you a robot|robot or human|pardon our interruption|access denied|attention required)\b/iu,
  /\bplease\s+enable\s+cookies\b/iu,
];

const decodeHtmlEntities = (text: string): string =>
  text
    .replace(
      /&#(?:x([0-9a-f]+)|(\d+));/giu,
      (_, hex?: string, dec?: string) => {
        const code = hex
          ? Number.parseInt(hex, 16)
          : Number.parseInt(dec ?? "", 10);
        return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
          ? String.fromCodePoint(code)
          : "\uFFFD";
      },
    )
    .replace(/&nbsp;/giu, " ")
    .replace(/&amp;/giu, "&")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&quot;/giu, '"')
    .replace(/&apos;/giu, "'");

const cleanInlineHtml = (html: string): string =>
  decodeHtmlEntities(html.replace(/<[^>]+>/gu, ""))
    .replace(/\s+/gu, " ")
    .trim();

export function htmlToReadableMarkdown(html: string): {
  title: string | null;
  markdown: string;
} {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/iu.exec(html);
  const title = titleMatch?.[1] ? cleanInlineHtml(titleMatch[1]) || null : null;

  let text = html
    .replace(/<!--[\s\S]*?-->/gu, " ")
    .replace(
      /<(script|style|noscript|svg|template|iframe)\b[^>]*>[\s\S]*?<\/\1>/giu,
      " ",
    )
    .replace(
      /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/giu,
      (_, level: string, inner: string) => {
        const heading = cleanInlineHtml(inner);
        return heading ? `\n\n${"#".repeat(Number(level))} ${heading}\n\n` : "";
      },
    )
    .replace(
      /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/giu,
      (_, href: string, inner: string) => {
        const label = cleanInlineHtml(inner);
        if (!label) return "";
        const safeHref = href.trim();
        if (
          (safeHref.startsWith("https://") ||
            safeHref.startsWith("http://") ||
            safeHref.startsWith("/")) &&
          safeHref !== label
        ) {
          return `[${label}](${safeHref})`;
        }
        return label;
      },
    )
    .replace(/<li\b[^>]*>/giu, "\n- ")
    .replace(/<br\s*\/?>/giu, "\n")
    .replace(/<\/(?:td|th)>/giu, " | ")
    .replace(
      /<\/(?:p|div|section|article|main|header|footer|aside|nav|ul|ol|li|tr|table|blockquote|pre|dl|dt|dd)>/giu,
      "\n",
    )
    .replace(/<[^>]+>/gu, " ");

  text = decodeHtmlEntities(text)
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/gu, " ").trim())
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();

  return { title, markdown: text };
}

const matchesChallengeShell = (
  markdown: string,
  nonWhitespaceLength: number,
): boolean =>
  nonWhitespaceLength < CHALLENGE_CHECK_MAX_CHARS &&
  CHALLENGE_SHELL_PATTERNS.some((pattern) => pattern.test(markdown));

export function isMinimalScriptPage(markdown: string, html: string) {
  const length = markdown.replace(/\s+/gu, "").length;
  return (
    length > 0 &&
    length < MIN_DIRECT_HTML_TEXT_CHARS &&
    /<script\b/iu.test(html) &&
    !matchesChallengeShell(markdown, length)
  );
}

export function detectJsShellOrChallenge(
  markdown: string,
  rawHtml: string,
): string | null {
  const nonWhitespaceLength = markdown.replace(/\s+/gu, "").length;
  if (nonWhitespaceLength === 0) {
    return "direct fetch returned empty HTML content";
  }
  if (matchesChallengeShell(markdown, nonWhitespaceLength)) {
    return "direct fetch returned a JavaScript or bot-challenge shell";
  }
  if (
    nonWhitespaceLength < MIN_DIRECT_HTML_TEXT_CHARS &&
    /<script\b/iu.test(rawHtml)
  ) {
    return `direct fetch returned a minimal JS shell (${nonWhitespaceLength} chars)`;
  }
  return null;
}

/** One schema.org `Product` (or `ProductGroup` variant) read from JSON-LD. */
type JsonLdProduct = {
  name?: string;
  brand?: string;
  sku?: string;
  mpn?: string;
  gtin?: string;
  /** Supplied barcode claims could not establish one identity. */
  gtinConflict?: true;
  /** The offer price exactly as published (decimal text, never a float). */
  price?: string;
  currency?: string;
  /** The schema.org availability term without its URL prefix, e.g. `InStock`. */
  availability?: string;
  images?: string[];
  url?: string;
};

/**
 * Page metadata the readable-text pass strips with `<script>` and `<meta>`:
 * the canonical URL, Open Graph title/image/description and JSON-LD products.
 */
export type HtmlStructuredMetadata = {
  canonicalUrl: string | null;
  ogTitle: string | null;
  ogImage: string | null;
  ogDescription: string | null;
  jsonLdProducts: JsonLdProduct[];
  listingLabel?: ReturnType<typeof capturedLabel>;
};

const MAX_STRUCTURED_SCAN_CHARS = 2_000_000;
const MAX_JSON_LD_BLOCKS = 24;
const MAX_JSON_LD_BLOCK_CHARS = 512_000;
const MAX_JSON_LD_NODES = 2_000;
const MAX_JSON_LD_PRODUCTS = 12;
const MAX_PRODUCT_IMAGES = 8;
const MAX_STRUCTURED_TEXT_CHARS = 500;

const ATTRIBUTE =
  /([^\s"'<>/=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gu;

function tagAttributes(tag: string): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const match of tag.matchAll(ATTRIBUTE)) {
    const name = match[1]!.toLowerCase();
    if (!attributes.has(name))
      attributes.set(
        name,
        decodeHtmlEntities(match[2] ?? match[3] ?? match[4] ?? ""),
      );
  }
  return attributes;
}

const boundedText = (value: unknown): string | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string") return undefined;
  const text = decodeHtmlEntities(value).replace(/\s+/gu, " ").trim();
  return text ? text.slice(0, MAX_STRUCTURED_TEXT_CHARS) : undefined;
};

/** An absolute http(s) URL, resolved against the page when relative. */
function absoluteHttpUrl(value: unknown, baseUrl?: string): string | null {
  if (typeof value !== "string") return null;
  const text = decodeHtmlEntities(value).trim();
  if (!text) return null;
  try {
    const url = baseUrl ? new URL(text, baseUrl) : new URL(text);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.href
      : null;
  } catch {
    return null;
  }
}

const asArray = (value: unknown): unknown[] =>
  Array.isArray(value)
    ? value
    : value === undefined || value === null
      ? []
      : [value];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const schemaTypes = (node: Record<string, unknown>): string[] =>
  asArray(node["@type"]).flatMap((type) =>
    typeof type === "string"
      ? [type.replace(/^https?:\/\/schema\.org\//u, "")]
      : [],
  );

const namedText = (value: unknown): string | undefined =>
  boundedText(value) ??
  (isRecord(value) ? boundedText(value.name) : undefined) ??
  (Array.isArray(value) ? namedText(value[0]) : undefined);

function productImages(value: unknown, baseUrl?: string): string[] {
  const images: string[] = [];
  for (const entry of asArray(value)) {
    const url = absoluteHttpUrl(
      isRecord(entry) ? (entry.url ?? entry.contentUrl) : entry,
      baseUrl,
    );
    if (url && !images.includes(url)) images.push(url);
    if (images.length >= MAX_PRODUCT_IMAGES) break;
  }
  return images;
}

function firstOffer(value: unknown): Record<string, unknown> | null {
  for (const offer of asArray(value)) {
    if (!isRecord(offer)) continue;
    if (schemaTypes(offer).includes("AggregateOffer")) {
      const nested = firstOffer(offer.offers);
      return nested ?? offer;
    }
    return offer;
  }
  return null;
}

function productGtin(
  node: Record<string, unknown>,
): Pick<JsonLdProduct, "gtin" | "gtinConflict"> {
  const claims = ["gtin", "gtin14", "gtin13", "gtin12", "gtin8"].flatMap(
    (key) => {
      if (!Object.hasOwn(node, key)) return [];
      const value = node[key];
      return Array.isArray(value) && value.length ? value : [value];
    },
  );
  if (!claims.length) return {};
  const values = claims.map((claim) => boundedText(claim));
  const [gtin] = values;
  const normalized = gtin && normalizeGtin(gtin);
  return gtin &&
    normalized &&
    values.every((value) => value && normalizeGtin(value) === normalized)
    ? { gtin }
    : { gtinConflict: true };
}

function jsonLdProduct(
  node: Record<string, unknown>,
  baseUrl: string | undefined,
  inherited: JsonLdProduct = {},
): JsonLdProduct {
  const offer = firstOffer(node.offers);
  const priceSpecification = offer
    ? firstOffer(offer.priceSpecification)
    : null;
  const gtin = inherited.gtinConflict
    ? { gtinConflict: true as const }
    : productGtin(node);
  const images = productImages(node.image, baseUrl);
  const name = boundedText(node.name) ?? inherited.name;
  const brand = namedText(node.brand) ?? inherited.brand;
  const sku = boundedText(node.sku);
  const mpn = boundedText(node.mpn) ?? inherited.mpn;
  const price =
    boundedText(offer?.price) ??
    boundedText(priceSpecification?.price) ??
    boundedText(offer?.lowPrice);
  const currency =
    boundedText(offer?.priceCurrency) ??
    boundedText(priceSpecification?.priceCurrency);
  const availability = boundedText(offer?.availability)?.replace(
    /^https?:\/\/schema\.org\//u,
    "",
  );
  const productImagesOrInherited = images.length ? images : inherited.images;
  const url = absoluteHttpUrl(node.url ?? offer?.url, baseUrl) ?? inherited.url;
  // Absent fields are omitted rather than set to undefined.
  return {
    ...(name !== undefined && { name }),
    ...(brand !== undefined && { brand }),
    ...(sku !== undefined && { sku }),
    ...(mpn !== undefined && { mpn }),
    ...gtin,
    ...(price !== undefined && { price }),
    ...(currency !== undefined && { currency }),
    ...(availability !== undefined && { availability }),
    ...(productImagesOrInherited !== undefined && {
      images: productImagesOrInherited,
    }),
    ...(url !== undefined && { url }),
  };
}

/** Products from parsed JSON-LD: `@graph`, arrays, nested entities and `ProductGroup` variants. */
function collectJsonLdProducts(
  root: unknown,
  baseUrl: string | undefined,
  products: JsonLdProduct[],
) {
  const stack: unknown[] = [root];
  let visited = 0;
  while (stack.length && visited < MAX_JSON_LD_NODES) {
    const value = stack.pop();
    visited += 1;
    if (Array.isArray(value)) {
      for (let index = value.length - 1; index >= 0; index--)
        stack.push(value[index]);
      continue;
    }
    if (!isRecord(value)) continue;
    const types = schemaTypes(value);
    if (types.includes("ProductGroup")) {
      const group = jsonLdProduct(value, baseUrl);
      const variants = asArray(value.hasVariant).filter(isRecord);
      if (!variants.length) products.push(group);
      for (const variant of variants)
        products.push(
          jsonLdProduct(variant, baseUrl, {
            name: group.name,
            brand: group.brand,
            gtinConflict: group.gtinConflict,
            mpn: group.mpn,
            images: group.images,
            url: group.url,
          }),
        );
      continue;
    }
    if (types.includes("Product")) {
      products.push(jsonLdProduct(value, baseUrl));
      continue;
    }
    for (const child of Object.values(value).reverse())
      if (typeof child === "object" && child !== null) stack.push(child);
  }
}

/**
 * Read a page's canonical URL, Open Graph tags and JSON-LD products before
 * the readable-text pass strips `<script>` and `<meta>`. Pure and bounded:
 * malformed JSON-LD is skipped, never thrown, and oversized pages, blocks and
 * product lists are capped.
 */
export function extractHtmlStructuredMetadata(
  html: string,
  baseUrl?: string,
  collectListingLabel = false,
): HtmlStructuredMetadata {
  const source = html.slice(0, MAX_STRUCTURED_SCAN_CHARS);

  let canonicalUrl: string | null = null;
  for (const [tag] of source.matchAll(/<link\b[^>]*>/giu)) {
    const attributes = tagAttributes(tag);
    if (
      (attributes.get("rel") ?? "")
        .toLowerCase()
        .split(/\s+/u)
        .includes("canonical")
    ) {
      canonicalUrl = absoluteHttpUrl(attributes.get("href"), baseUrl);
      if (canonicalUrl) break;
    }
  }

  const meta = new Map<string, string>();
  for (const [tag] of source.matchAll(/<meta\b[^>]*>/giu)) {
    const attributes = tagAttributes(tag);
    const key = (attributes.get("property") ?? attributes.get("name"))
      ?.trim()
      .toLowerCase();
    const content = attributes.get("content");
    if (key && content !== undefined && !meta.has(key)) meta.set(key, content);
  }

  const products: JsonLdProduct[] = [];
  // Keep the graph only during parsing. A skipped block or truncated
  // scan cannot establish that one package owns the panel.
  const graphs: unknown[] = [];
  let complete =
    collectListingLabel &&
    source.length === html.length &&
    source.includes('"nutrition"');
  let blocks = 0;
  for (const match of source.matchAll(
    /<script\b[^>]*\btype\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/giu,
  )) {
    if (++blocks > MAX_JSON_LD_BLOCKS) {
      complete = false;
      break;
    }
    const body = (match[1] ?? "")
      .trim()
      .replace(/^<!--|-->$/gu, "")
      .replace(/^\s*\/\/\s*<!\[CDATA\[|\/\/\s*\]\]>\s*$/gu, "")
      .trim();
    if (!body || body.length > MAX_JSON_LD_BLOCK_CHARS) {
      complete = false;
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
      if (complete) graphs.push(parsed);
    } catch {
      // SILENT: malformed JSON-LD is common publisher markup; the block is skipped.
      complete = false;
      continue;
    }
    collectJsonLdProducts(parsed, baseUrl, products);
    if (products.length >= MAX_JSON_LD_PRODUCTS) {
      complete = false;
      break;
    }
  }

  const seen = new Set<string>();
  const jsonLdProducts = products
    .filter((product) => Object.keys(product).length > 0)
    .filter((product) => {
      const key = JSON.stringify(product);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, MAX_JSON_LD_PRODUCTS);

  const listingLabel =
    complete &&
    products.length === 1 &&
    !products[0]?.gtinConflict &&
    blocks === (source.match(/application\/ld\+json/giu) ?? []).length
      ? capturedLabel(graphs)
      : undefined;
  return {
    ...(listingLabel && { listingLabel }),
    canonicalUrl,
    ogTitle: boundedText(meta.get("og:title")) ?? null,
    ogImage: absoluteHttpUrl(
      meta.get("og:image:secure_url") ?? meta.get("og:image"),
      baseUrl,
    ),
    ogDescription: boundedText(meta.get("og:description")) ?? null,
    jsonLdProducts,
  };
}

/** Whether the page published a named JSON-LD product. */
export const hasStructuredProduct = (
  metadata: HtmlStructuredMetadata | null | undefined,
): boolean => Boolean(metadata?.jsonLdProducts.some((product) => product.name));

/** Whether any structured field was found. */
export const hasStructuredMetadata = (
  metadata: HtmlStructuredMetadata | null | undefined,
): metadata is HtmlStructuredMetadata =>
  Boolean(
    metadata &&
    (metadata.canonicalUrl ||
      metadata.ogTitle ||
      metadata.ogImage ||
      metadata.ogDescription ||
      metadata.jsonLdProducts.length),
  );

/** Whether readable text matches a bot-challenge or "enable JavaScript" shell. */
export const isChallengeShellText = (markdown: string): boolean =>
  matchesChallengeShell(markdown, markdown.replace(/\s+/gu, "").length);
