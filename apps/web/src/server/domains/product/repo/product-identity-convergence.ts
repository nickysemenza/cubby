import { comparableModel } from "@cubby/schemas/external-id";
import { parseEntityId, type ProductId } from "@cubby/schemas/identifiers";
import { imageSourceEvidence } from "@cubby/schemas/image-capture-fields";
import type { ProductVariantComparison } from "@cubby/schemas/product-variant-comparison";
import { and, asc, eq, inArray, sql, type SQLWrapper } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { entityExternalId, product, vendor } from "~/server/db/schema";
import { liveAliasSqlText } from "~/server/lib/live-row";

import {
  PRODUCT_NON_IDENTITY_QUALIFIERS,
  productIdentityWords,
} from "./product-identity-overlap";
import {
  compareNetQuantities,
  compareVariantQualifiers,
  extractNetQuantities,
  extractVariantQualifiers,
  isNetQuantityText,
  type NetQuantities,
} from "./product-identity-variant-guards";

/** High-confidence visual ANN similarity threshold for automatic convergence when brand/category align. */
export const CONVERGENCE_VISUAL_AUTO_THRESHOLD = 0.88;
/** Visual similarity threshold for automatic convergence when brandId, categoryId, and color all corroborate. */
const CONVERGENCE_VISUAL_CORROBORATED_AUTO_THRESHOLD = 0.82;
/** Visual ANN similarity threshold for surfacing a candidate in the review queue. */
export const CONVERGENCE_VISUAL_REVIEW_THRESHOLD = 0.72;
/** Minimum distinctive-token Jaccard similarity for high-confidence title convergence. */
const CONVERGENCE_TITLE_AUTO_JACCARD = 0.75;
/** Minimum distinctive-token Jaccard similarity for review-queue surfacing within a brand. */
const CONVERGENCE_TITLE_REVIEW_JACCARD = 0.4;

export const CONVERGENCE_AUTO_MATCH_REASON =
  "High-confidence brand, category, and title/model match with compatible variant";
export const CONVERGENCE_REVIEW_MATCH_REASON =
  "Review plausible same-brand/category catalog match before creating a duplicate Product";

export type VariantRelation = "same" | "different" | "unknown";
export type ConvergenceTier =
  | "auto_merge"
  | "review_queue"
  | "distinct_variant"
  | "none";

export type ProductIdentityInput = {
  id?: string | null;
  shortcode?: string | null;
  name: string;
  aliases?: readonly string[];
  /** Explicit Product brand UUID (a mismatch with another explicit brandId is a brandConflict). */
  brandId?: string | null;
  brandName?: string | null;
  /** Purchase seller Vendor UUID hint (matches brandId for direct-to-consumer orders without creating false conflicts for multi-brand retailers). */
  sellerVendorId?: string | null;
  sellerVendorName?: string | null;
  categoryId?: string | null;
  model?: string | null;
  size?: string | null;
  sizeSystem?: string | null;
  color?: string | null;
  fit?: string | null;
  materialComposition?: string | null;
  /** Supplementary text (e.g. OCR label text) used only as fallback when structured fields are absent. */
  evidenceTexts?: readonly string[];
  /** Canonical external identifiers (GTIN-14, ASIN, issuer SKU, etc.). */
  externalIds?: readonly string[];
};

type NormalizedProductIdentity = {
  brandId: string | null;
  brandName: string | null;
  brandTokens: Set<string>;
  sellerVendorId: string | null;
  sellerVendorName: string | null;
  categoryId: string | null;
  normalizedName: string;
  normalizedNames: Set<string>;
  titleTokens: Set<string>;
  distinctiveTokens: Set<string>;
  modelTokens: Set<string>;
  explicitModel: string | null;
  color: string | null;
  colorTokens: Set<string>;
  colorSource: "structured" | "text" | null;
  size: string | null;
  sizeSystem: string | null;
  sizeSource: "structured" | "text" | null;
  fit: string | null;
  /** Structured fit, size system, or a non-quantity size mark the Product as apparel-like. */
  hasApparelSignals: boolean;
  netQuantities: NetQuantities;
  variantQualifiers: Set<string>;
  externalIds: Set<string>;
};

export type ProductConvergenceEvaluation = {
  tier: ConvergenceTier;
  score: number;
  exactIdentifierMatch: boolean;
  exactNameMatch: boolean;
  brandMatch: boolean;
  brandMentionMatch: boolean;
  brandConflict: boolean;
  categoryMatch: boolean;
  categoryCompatible: boolean;
  categoryConflict: boolean;
  exactModelMatch: boolean;
  sharedTitleTokens: string[];
  sharedDistinctiveTokens: string[];
  distinctiveJaccard: number;
  distinctiveOverlapMin: number;
  colorRelation: VariantRelation;
  sizeRelation: VariantRelation;
  /** Declared net weight / volume / pack count from titles and structured size. */
  quantityRelation: VariantRelation;
  /** Flavor / scent / formulation qualifiers; always `unknown` for apparel-like pairs. */
  flavorRelation: VariantRelation;
  hasVariantConflict: boolean;
  visualSimilarity: number | null;
  reasons: string[];
};

const KNOWN_COLOR_WORDS = new Set([
  "black",
  "white",
  "gray",
  "grey",
  "charcoal",
  "silver",
  "navy",
  "blue",
  "indigo",
  "cobalt",
  "teal",
  "turquoise",
  "cyan",
  "red",
  "crimson",
  "burgundy",
  "maroon",
  "wine",
  "pink",
  "rose",
  "coral",
  "peach",
  "orange",
  "rust",
  "terracotta",
  "yellow",
  "mustard",
  "gold",
  "green",
  "olive",
  "sage",
  "emerald",
  "forest",
  "mint",
  "khaki",
  "brown",
  "tan",
  "camel",
  "taupe",
  "beige",
  "sand",
  "cream",
  "ivory",
  "ecru",
  "bone",
  "offwhite",
  "purple",
  "violet",
  "lavender",
  "plum",
  "slate",
]);

const COLOR_MODIFIERS = new Set([
  "dark",
  "light",
  "heather",
  "heathered",
  "washed",
  "vintage",
  "faded",
  "deep",
  "pale",
  "bright",
  "matte",
  "glossy",
  "metallic",
  "jet",
  "triple",
  "core",
  "classic",
  "solid",
  "pure",
  "natural",
  "rich",
  "warm",
  "cool",
  "soft",
  "midnight",
  "true",
  "raw",
  "distressed",
]);

const ALPHA_SIZE_MAP: Readonly<Record<string, string>> = {
  "2xs": "xxs",
  xxs: "xxs",
  "extra extra small": "xxs",
  xs: "xs",
  "x-small": "xs",
  "extra small": "xs",
  s: "s",
  sm: "s",
  small: "s",
  m: "m",
  med: "m",
  medium: "m",
  l: "l",
  lg: "l",
  large: "l",
  xl: "xl",
  "x-large": "xl",
  "extra large": "xl",
  xxl: "xxl",
  "2xl": "xxl",
  "xx-large": "xxl",
  "extra extra large": "xxl",
  xxxl: "xxxl",
  "3xl": "xxxl",
  "xxx-large": "xxxl",
  os: "os",
  osfa: "os",
  onesize: "os",
  "one size": "os",
};

const ALPHA_SIZE_VALUES = new Set(Object.values(ALPHA_SIZE_MAP));

const SIZE_SYSTEM_MAP: Readonly<Record<string, string>> = {
  us: "us",
  usa: "us",
  eu: "eu",
  eur: "eu",
  uk: "uk",
  jp: "jp",
  jpn: "jp",
  cm: "cm",
  alpha: "alpha",
  letter: "alpha",
  numeric: "numeric",
  waist: "waist",
};

function canonicalColorWord(word: string): string {
  const lower = word.toLowerCase();
  if (lower === "grey") return "gray";
  return lower;
}

function splitCamelCase(value: string): string {
  return value
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripBrandFromText(text: string, brandName?: string | null): string {
  const trimmed = brandName?.trim();
  if (!trimmed || trimmed.length < 2) return text;
  return text.replace(new RegExp(escapeRegExp(trimmed), "gi"), " ");
}

/** Normalize a structured color/colorway value into canonical color string and tokens. */
export function normalizeColorValue(raw: string | null | undefined): {
  color: string | null;
  tokens: Set<string>;
} {
  const trimmed = raw?.trim();
  if (!trimmed) return { color: null, tokens: new Set() };
  const lowered = splitCamelCase(trimmed)
    .toLowerCase()
    .replace(/\boff[\s-]+white\b/g, "offwhite")
    .replace(/\bcolour\b/g, "color");
  const rawWords = lowered
    .split(/[^a-z]+/)
    .filter((word) => word.length >= 2)
    .map(canonicalColorWord);
  if (rawWords.length === 0) return { color: null, tokens: new Set() };

  const known = rawWords.filter((word) => KNOWN_COLOR_WORDS.has(word));
  if (known.length > 0) {
    const uniqueKnown = [...new Set(known)];
    return {
      color: uniqueKnown.join(" "),
      tokens: new Set(uniqueKnown),
    };
  }

  const meaningful = rawWords.filter(
    (word) => !COLOR_MODIFIERS.has(word) && word !== "color",
  );
  const kept = meaningful.length > 0 ? meaningful : rawWords;
  const uniqueKept = [...new Set(kept)];
  return {
    color: uniqueKept.join(" "),
    tokens: new Set(uniqueKept),
  };
}

/** Extract a normalized color from unstructured text (title / OCR), excluding brand words. */
export function extractColorFromText(
  text: string,
  brandName?: string | null,
): { color: string | null; tokens: Set<string> } {
  const stripped = stripBrandFromText(text, brandName);
  const labeled = stripped.match(
    /\b(?:color|colour|colorway)\s*[:#-]?\s*([a-z]+(?:\s*[/&-]\s*[a-z]+)?)/i,
  );
  if (labeled?.[1]) {
    const parsed = normalizeColorValue(labeled[1]);
    if (parsed.color) return parsed;
  }

  const normalized = splitCamelCase(stripped)
    .toLowerCase()
    .replace(/\boff[\s-]+white\b/g, "offwhite");
  const found: string[] = [];
  for (const word of normalized.split(/[^a-z]+/)) {
    if (!word) continue;
    const canonical = canonicalColorWord(word);
    if (KNOWN_COLOR_WORDS.has(canonical) && !found.includes(canonical)) {
      found.push(canonical);
    }
  }
  if (found.length === 0) return { color: null, tokens: new Set() };
  return { color: found.join(" "), tokens: new Set(found) };
}

/** Compare two normalized colors symmetrically. */
export function compareNormalizedColor(
  a: { color: string | null; tokens: ReadonlySet<string> },
  b: { color: string | null; tokens: ReadonlySet<string> },
): VariantRelation {
  if (!a.color || !b.color) return "unknown";
  if (a.color === b.color) return "same";

  const shared = [...a.tokens].filter((token) => b.tokens.has(token));
  if (shared.length > 0) {
    // Identical base color sets (e.g. "black white" vs "white black").
    if (shared.length === a.tokens.size && shared.length === b.tokens.size) {
      return "same";
    }
    // Subset (e.g. "black" vs "black/white"): compatible, not a clear disagreement.
    if (shared.length === a.tokens.size || shared.length === b.tokens.size) {
      return "unknown";
    }
  }
  return "different";
}

function normalizeSizeSystem(raw: string | null | undefined): string | null {
  const cleaned = raw
    ?.trim()
    .toLowerCase()
    .replace(/[^a-z]+/g, "");
  if (!cleaned) return null;
  return SIZE_SYSTEM_MAP[cleaned] ?? cleaned;
}

function normalizeFractionText(value: string): string {
  return value
    .replaceAll("½", ".5")
    .replaceAll("¼", ".25")
    .replaceAll("¾", ".75")
    .replace(/(\d+)\s+1\/2\b/g, "$1.5")
    .replace(/(\d+)\s+1\/4\b/g, "$1.25")
    .replace(/(\d+)\s+3\/4\b/g, "$1.75");
}

/** Normalize a structured size + optional sizeSystem value. */
export function normalizeSizeValue(
  rawSize: string | null | undefined,
  rawSystem?: string | null,
): { size: string | null; sizeSystem: string | null } {
  const systemHint = normalizeSizeSystem(rawSystem);
  const trimmed = rawSize?.trim();
  if (!trimmed) return { size: null, sizeSystem: systemHint };

  const cleaned = normalizeFractionText(trimmed)
    .toLowerCase()
    .replace(/^(?:size|sz)\s*[:#-]?\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return { size: null, sizeSystem: systemHint };

  // Waist x length (e.g. "W32 L30", "32x30", "32 / 30")
  const waistLength = cleaned.match(/^w?(\d{2})\s*[x×/\s]\s*l?(\d{2})$/);
  if (waistLength?.[1] && waistLength[2]) {
    return {
      size: `${waistLength[1]}x${waistLength[2]}`,
      sizeSystem: systemHint ?? "waist",
    };
  }

  // System-prefixed numeric size (e.g. "US 9.5", "EU 42", "UK 8M")
  const prefixed = cleaned.match(
    /^(us|usa|eu|eur|uk|jp|jpn|cm)\s*[:#-]?\s*(\d{1,3}(?:\.\d+)?)(?:\s*[md])?$/,
  );
  if (prefixed?.[1] && prefixed[2]) {
    const parsedSystem = normalizeSizeSystem(prefixed[1]);
    return {
      size: String(Number(prefixed[2])),
      sizeSystem: systemHint ?? parsedSystem,
    };
  }

  // Alpha size (e.g. "M", "Large", "XL", "One Size")
  const alphaDirect = ALPHA_SIZE_MAP[cleaned];
  if (alphaDirect) {
    return { size: alphaDirect, sizeSystem: systemHint ?? "alpha" };
  }

  // Plain numeric size with optional standard shoe width M/D (e.g. "9", "9.5", "9M", "42")
  const numeric = cleaned.match(/^(\d{1,3}(?:\.\d+)?)(?:\s*[md])?$/);
  if (numeric?.[1]) {
    return {
      size: String(Number(numeric[1])),
      sizeSystem: systemHint,
    };
  }

  return {
    size: cleaned.replace(/[^a-z0-9.x]+/g, ""),
    sizeSystem: systemHint,
  };
}

/** Extract a normalized size from unstructured title/OCR text. */
export function extractSizeFromText(text: string): {
  size: string | null;
  sizeSystem: string | null;
} {
  const prepared = normalizeFractionText(
    splitCamelCase(text).replace(/\b\d+(?:\.\d+)?\s*%/g, " "),
  );

  // 1. Explicit labeled size ("Size 9", "Size: M", "Sz XL", "Size 32x30")
  const labeled = prepared.match(
    /\b(?:size|sz)\s*[:#-]?\s*((?:us|eu|uk|jp)\s*\d{1,2}(?:\.\d+)?|\d{2}\s*[x×/]\s*\d{2}|\d{1,2}(?:\.\d+)?(?:\s*[md])?|extra\s+extra\s+(?:small|large)|extra\s+(?:small|large)|one\s+size|x-?small|x-?large|xx-?large|xxs|2xs|xs|small|medium|large|sm|med|lg|xxl|2xl|3xl|xxxl|xl|s|m|l|os)\b/i,
  );
  if (labeled?.[1]) {
    return normalizeSizeValue(labeled[1]);
  }

  // 2. System-prefixed numeric size ("US 9.5", "EU 42", "UK 8")
  const systemPrefixed = prepared.match(
    /\b(us|eu|uk|jp)\s*[:#-]?\s*(\d{1,2}(?:\.\d+)?)(?:\s*[md])?\b/i,
  );
  if (systemPrefixed?.[1] && systemPrefixed[2]) {
    return normalizeSizeValue(`${systemPrefixed[1]} ${systemPrefixed[2]}`);
  }

  // 3. Apparel waist x inseam ("W32 L30", "32x30", "32/30")
  const waist = prepared.match(/\bw?(\d{2})\s*[x×/]\s*l?(\d{2})\b/i);
  if (waist?.[1] && waist[2]) {
    const w = Number(waist[1]);
    const l = Number(waist[2]);
    if (w >= 24 && w <= 48 && l >= 26 && l <= 38) {
      return { size: `${w}x${l}`, sizeSystem: "waist" };
    }
  }

  // 4. Multi-letter unambiguous alpha sizes ("Small", "Medium", "Large", "XS", "XL", "XXL", "2XL", "One Size")
  const multiAlpha = prepared.match(
    /\b(extra\s+extra\s+small|extra\s+extra\s+large|extra\s+small|extra\s+large|x-small|x-large|xx-large|one\s+size|osfa|xxs|2xs|xs|small|medium|large|xxl|2xl|3xl|xxxl|xl)\b/i,
  );
  if (multiAlpha?.[1]) {
    return normalizeSizeValue(multiAlpha[1]);
  }

  // 5. Single-letter alpha size (S/M/L) only in explicit variant delimiter positions
  const delimitedAlpha = prepared.match(
    /(?:[-/,(\s]\s*|\()([sml])(?:\s*\)|\s*[-/,]\s*|\s+(?:black|white|gray|grey|charcoal|navy|blue|red|green|olive|slate|brown|tan|beige|cream|ivory|khaki|pink|purple|yellow|orange)\b|\s*$)/i,
  );
  if (delimitedAlpha?.[1]) {
    const matchIndex = delimitedAlpha.index ?? 0;
    const prefix = prepared.slice(0, matchIndex);
    // Require a preceding delimiter (-, /, ,, () so ordinary words aren't matched.
    if (/[-/,(]\s*$/.test(prefix + delimitedAlpha[0].slice(0, 2))) {
      return normalizeSizeValue(delimitedAlpha[1]);
    }
  }

  return { size: null, sizeSystem: null };
}

/** Compare two normalized sizes symmetrically. */
export function compareNormalizedSize(
  a: { size: string | null; sizeSystem: string | null },
  b: { size: string | null; sizeSystem: string | null },
): VariantRelation {
  if (!a.size || !b.size) return "unknown";
  // Consumable sizes (`16 oz` vs `1 lb`) compare by normalized quantity, not spelling.
  if (isNetQuantityText(a.size) && isNetQuantityText(b.size)) {
    return compareNetQuantities(
      extractNetQuantities([a.size]),
      extractNetQuantities([b.size]),
    );
  }
  if (a.size === b.size) {
    // Same value: if both specify different non-alpha numeric systems (e.g. US 8 vs UK 8), they disagree.
    if (
      a.sizeSystem &&
      b.sizeSystem &&
      a.sizeSystem !== b.sizeSystem &&
      a.sizeSystem !== "alpha" &&
      b.sizeSystem !== "alpha"
    ) {
      return "different";
    }
    return "same";
  }

  // Different systems (e.g. US 9 vs EU 42) could represent the same physical size; treat as unknown rather than false conflict.
  if (
    a.sizeSystem &&
    b.sizeSystem &&
    a.sizeSystem !== b.sizeSystem &&
    !ALPHA_SIZE_VALUES.has(a.size) &&
    !ALPHA_SIZE_VALUES.has(b.size)
  ) {
    return "unknown";
  }

  return "different";
}

function normalizeFullName(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function extractModelCodeTokens(value: string): Set<string> {
  const tokens = new Set<string>();
  for (const part of value.split(/[^\p{L}\p{N}-]+/gu)) {
    if (!part) continue;
    const collapsed = part.toLowerCase().replace(/[^a-z0-9]+/g, "");
    if (
      collapsed.length >= 3 &&
      /\d/.test(collapsed) &&
      /[a-z]/.test(collapsed) &&
      // `12oz` / `24pk` are package quantities, not style or model codes.
      !isNetQuantityText(part)
    ) {
      tokens.add(collapsed);
    }
  }
  return tokens;
}

function normalizeExternalId(value: string): string {
  return value.trim().toLowerCase();
}

/** Extract a normalized, order-independent ProductIdentity profile from either a photo group, purchase line, or catalog Product. */
function normalizeProductIdentity(
  input: ProductIdentityInput,
): NormalizedProductIdentity {
  const brandName = input.brandName?.trim() || null;
  const sellerVendorName = input.sellerVendorName?.trim() || null;
  const effectiveBrandForText = brandName ?? sellerVendorName;
  const brandTokens = brandName
    ? productIdentityWords(brandName)
    : new Set<string>();

  const names = [input.name, ...(input.aliases ?? [])]
    .map((entry) => entry.trim())
    .filter(Boolean);
  const normalizedNames = new Set(names.map(normalizeFullName).filter(Boolean));
  const combinedTitleText = [input.name, ...(input.aliases ?? []), input.model]
    .filter(Boolean)
    .join(" ");
  const titleTokens = productIdentityWords(combinedTitleText);

  const explicitModel = comparableModel(input.model);
  const modelTokens = extractModelCodeTokens(combinedTitleText);
  if (explicitModel) modelTokens.add(explicitModel);

  // Structured color takes precedence; fall back to title/aliases, then explicit OCR color labels.
  let colorResult = normalizeColorValue(input.color);
  let colorSource: "structured" | "text" | null = colorResult.color
    ? "structured"
    : null;
  if (!colorResult.color) {
    colorResult = extractColorFromText(
      [input.name, ...(input.aliases ?? [])].join(" "),
      effectiveBrandForText,
    );
    if (colorResult.color) colorSource = "text";
  }
  if (!colorResult.color && input.evidenceTexts?.length) {
    for (const evidence of input.evidenceTexts) {
      const labeled = evidence.match(
        /\b(?:color|colour|colorway)\s*[:#-]?\s*([a-z]+(?:\s*[/&-]\s*[a-z]+)?)/i,
      );
      if (labeled?.[1]) {
        const parsed = normalizeColorValue(labeled[1]);
        if (parsed.color) {
          colorResult = parsed;
          colorSource = "text";
          break;
        }
      }
    }
  }

  // Structured size takes precedence; fall back to title/aliases, then explicit OCR size labels.
  let sizeResult = normalizeSizeValue(input.size, input.sizeSystem);
  let sizeSource: "structured" | "text" | null = sizeResult.size
    ? "structured"
    : null;
  if (!sizeResult.size) {
    sizeResult = extractSizeFromText(
      [input.name, ...(input.aliases ?? [])].join(" "),
    );
    if (sizeResult.size) sizeSource = "text";
  }
  if (!sizeResult.size && input.evidenceTexts?.length) {
    for (const evidence of input.evidenceTexts) {
      const parsed = extractSizeFromText(evidence);
      if (parsed.size) {
        sizeResult = parsed;
        sizeSource = "text";
        break;
      }
    }
  }

  const fit = input.fit?.trim().toLowerCase() || null;
  const structuredSizeIsQuantity = isNetQuantityText(input.size);
  const hasApparelSignals =
    fit !== null ||
    normalizeSizeSystem(input.sizeSystem) !== null ||
    (sizeSource === "structured" && !structuredSizeIsQuantity);
  const netQuantities = extractNetQuantities([
    ...names,
    structuredSizeIsQuantity ? input.size : null,
  ]);
  const variantQualifiers = extractVariantQualifiers(
    names.map((name) =>
      stripBrandFromText(stripBrandFromText(name, brandName), sellerVendorName),
    ),
  );
  const variantExclusionTokens = new Set<string>([
    ...colorResult.tokens,
    ...(sizeResult.size ? productIdentityWords(sizeResult.size) : []),
    ...(fit ? productIdentityWords(fit) : []),
  ]);

  const distinctiveTokens = new Set(
    [...titleTokens].filter(
      (word) =>
        !brandTokens.has(word) &&
        !PRODUCT_NON_IDENTITY_QUALIFIERS.has(word) &&
        !variantExclusionTokens.has(word),
    ),
  );

  const externalIds = new Set(
    (input.externalIds ?? [])
      .map(normalizeExternalId)
      .filter((entry) => entry.length > 0),
  );

  return {
    brandId: input.brandId ?? null,
    brandName,
    brandTokens,
    sellerVendorId: input.sellerVendorId ?? null,
    sellerVendorName,
    categoryId: input.categoryId ?? null,
    normalizedName: normalizeFullName(input.name),
    normalizedNames,
    titleTokens,
    distinctiveTokens,
    modelTokens,
    explicitModel,
    color: colorResult.color,
    colorTokens: colorResult.tokens,
    colorSource,
    size: sizeResult.size,
    sizeSystem: sizeResult.sizeSystem,
    sizeSource,
    fit,
    hasApparelSignals,
    netQuantities,
    variantQualifiers,
    externalIds,
  };
}

function brandMentionedInProfile(
  brandName: string | null,
  profile: NormalizedProductIdentity,
): boolean {
  if (!brandName) return false;
  const normalizedBrand = normalizeFullName(brandName);
  if (normalizedBrand.length < 3) return false;
  if (
    profile.brandName &&
    normalizeFullName(profile.brandName) === normalizedBrand
  ) {
    return true;
  }
  const tokens = normalizedBrand.split(" ").filter((word) => word.length >= 2);
  if (tokens.length === 0) return false;
  const paddedNames = [...profile.normalizedNames].map((n) => ` ${n} `);
  return paddedNames.some((padded) => padded.includes(` ${normalizedBrand} `));
}

function profileContainsModel(
  explicitModel: string | null,
  other: NormalizedProductIdentity,
): boolean {
  if (!explicitModel) return false;
  if (other.explicitModel && other.explicitModel === explicitModel) return true;
  if (other.modelTokens.has(explicitModel)) return true;
  for (const name of other.normalizedNames) {
    const collapsedTokens = name
      .split(/\s+/)
      .map((token) => token.replace(/[^a-z0-9]+/g, ""));
    for (let i = 0; i < collapsedTokens.length; i++) {
      const current = collapsedTokens[i] ?? "";
      const next = collapsedTokens[i + 1] ?? "";
      if (current === explicitModel || current + next === explicitModel) {
        return true;
      }
    }
  }
  return false;
}

function computeEffectiveDistinctive(
  profile: NormalizedProductIdentity,
  sharedBrandTokens: ReadonlySet<string>,
  sharedVariantTokens: ReadonlySet<string>,
): Set<string> {
  return new Set(
    [...profile.distinctiveTokens].filter(
      (token) =>
        !sharedBrandTokens.has(token) && !sharedVariantTokens.has(token),
    ),
  );
}

function evaluateBrandRelation(
  a: NormalizedProductIdentity,
  b: NormalizedProductIdentity,
) {
  const brandConflict =
    a.brandId !== null && b.brandId !== null && a.brandId !== b.brandId;
  const brandMatch =
    !brandConflict &&
    ((a.brandId !== null && b.brandId !== null && a.brandId === b.brandId) ||
      (a.sellerVendorId !== null &&
        b.brandId !== null &&
        a.sellerVendorId === b.brandId) ||
      (b.sellerVendorId !== null &&
        a.brandId !== null &&
        b.sellerVendorId === a.brandId));
  const brandMentionMatch =
    !brandConflict &&
    !brandMatch &&
    (brandMentionedInProfile(a.brandName, b) ||
      brandMentionedInProfile(b.brandName, a) ||
      brandMentionedInProfile(a.sellerVendorName, b) ||
      brandMentionedInProfile(b.sellerVendorName, a));
  return {
    brandConflict,
    brandMatch,
    brandMentionMatch,
    hasBrandAlignment: brandMatch || brandMentionMatch,
  };
}

function evaluateVariantRelation(
  a: NormalizedProductIdentity,
  b: NormalizedProductIdentity,
  external: ProductVariantComparison | null | undefined,
  exactIdentifierMatch: boolean,
) {
  const deterministicColor = compareNormalizedColor(
    { color: a.color, tokens: a.colorTokens },
    { color: b.color, tokens: b.colorTokens },
  );
  const deterministicSize = compareNormalizedSize(
    { size: a.size, sizeSystem: a.sizeSystem },
    { size: b.size, sizeSystem: b.sizeSystem },
  );
  const colorRelation: VariantRelation =
    deterministicColor !== "unknown"
      ? deterministicColor
      : (external?.color.relation ?? "unknown");
  const sizeRelation: VariantRelation =
    deterministicSize !== "unknown"
      ? deterministicSize
      : (external?.size.relation ?? "unknown");
  const quantityRelation = compareNetQuantities(
    a.netQuantities,
    b.netQuantities,
  );
  // Flavor vocabulary overlaps apparel colorways (`lavender`, `mint`), so the
  // qualifier guard only speaks for consumable-like pairs.
  const flavorRelation: VariantRelation =
    a.hasApparelSignals || b.hasApparelSignals
      ? "unknown"
      : compareVariantQualifiers(a.variantQualifiers, b.variantQualifiers);
  // Title-derived quantity/flavor readings yield to a shared exact identifier
  // (GTIN/ASIN already encode pack size and flavor); every other signal —
  // title similarity, model tokens, visual similarity — is blocked.
  const textVariantConflict =
    !exactIdentifierMatch &&
    (quantityRelation === "different" || flavorRelation === "different");
  return {
    colorRelation,
    sizeRelation,
    quantityRelation,
    flavorRelation,
    hasVariantConflict:
      colorRelation === "different" ||
      sizeRelation === "different" ||
      textVariantConflict,
  };
}

type ConvergenceSignals = {
  exactIdentifierMatch: boolean;
  exactNameMatch: boolean;
  brandMatch: boolean;
  brandMentionMatch: boolean;
  brandConflict: boolean;
  hasBrandAlignment: boolean;
  categoryMatch: boolean;
  categoryCompatible: boolean;
  categoryConflict: boolean;
  exactModelMatch: boolean;
  sharedDistinctiveCount: number;
  distinctiveJaccard: number;
  colorRelation: VariantRelation;
  hasSharedColorToken: boolean;
  sizeRelation: VariantRelation;
  quantityRelation: VariantRelation;
  flavorRelation: VariantRelation;
  hasVariantConflict: boolean;
  visualSimilarity: number | null;
  highVisualMatch: boolean;
  corroboratedVisualMatch: boolean;
  reviewVisualMatch: boolean;
};

function scoreConvergenceSignals(signals: ConvergenceSignals): number {
  const brandPoints = signals.brandMatch
    ? 55
    : signals.brandMentionMatch
      ? 35
      : signals.brandConflict
        ? -120
        : 0;
  const categoryPoints = signals.categoryMatch
    ? 25
    : signals.categoryConflict
      ? -60
      : 0;
  const variantPoints =
    (signals.colorRelation === "same" ? 20 : 0) +
    (signals.sizeRelation === "same" ? 20 : 0) -
    (signals.colorRelation === "different" ? 140 : 0) -
    (signals.sizeRelation === "different" ? 140 : 0) -
    (signals.quantityRelation === "different" ? 140 : 0) -
    (signals.flavorRelation === "different" ? 140 : 0);
  const visualPoints =
    signals.visualSimilarity !== null && signals.visualSimilarity > 0
      ? signals.visualSimilarity * 65
      : 0;
  return Math.round(
    (signals.exactIdentifierMatch ? 220 : 0) +
      (signals.exactNameMatch ? 95 : 0) +
      brandPoints +
      categoryPoints +
      (signals.exactModelMatch ? 50 : 0) +
      signals.sharedDistinctiveCount * 24 +
      signals.distinctiveJaccard * 60 +
      variantPoints +
      visualPoints,
  );
}

function classifyConvergenceTier(signals: ConvergenceSignals): ConvergenceTier {
  if (signals.hasVariantConflict) return "distinct_variant";
  if (signals.brandConflict) return "none";

  const strongTitleMatch =
    signals.sharedDistinctiveCount >= 2 &&
    signals.distinctiveJaccard >= CONVERGENCE_TITLE_AUTO_JACCARD;
  const strongModelMatch =
    signals.exactModelMatch &&
    (signals.distinctiveJaccard >= CONVERGENCE_TITLE_AUTO_JACCARD ||
      signals.colorRelation === "same" ||
      signals.sizeRelation === "same");

  if (
    signals.categoryCompatible &&
    (signals.exactIdentifierMatch ||
      (signals.hasBrandAlignment &&
        (signals.exactNameMatch ||
          strongTitleMatch ||
          strongModelMatch ||
          signals.highVisualMatch ||
          signals.corroboratedVisualMatch)))
  ) {
    return "auto_merge";
  }

  const brandReviewMatch =
    signals.hasBrandAlignment &&
    signals.categoryCompatible &&
    (signals.exactModelMatch ||
      (signals.sharedDistinctiveCount >= 1 &&
        signals.distinctiveJaccard >= CONVERGENCE_TITLE_REVIEW_JACCARD) ||
      signals.sharedDistinctiveCount >= 2 ||
      (signals.categoryMatch && signals.sharedDistinctiveCount >= 1) ||
      signals.reviewVisualMatch);
  const crossBrandReviewMatch =
    signals.categoryCompatible &&
    ((signals.sharedDistinctiveCount >= 2 &&
      signals.distinctiveJaccard >= 0.5) ||
      signals.reviewVisualMatch);

  if (signals.exactNameMatch || brandReviewMatch || crossBrandReviewMatch) {
    return "review_queue";
  }
  return "none";
}

function buildConvergenceReasons(
  signals: ConvergenceSignals,
  a: NormalizedProductIdentity,
  b: NormalizedProductIdentity,
): string[] {
  const reasons: string[] = [];
  if (signals.exactIdentifierMatch)
    reasons.push("exact external identifier match");
  if (signals.exactNameMatch) reasons.push("exact normalized name/alias match");
  if (signals.brandMatch) reasons.push("matching brandId");
  else if (signals.brandMentionMatch) reasons.push("brand name matches title");
  if (signals.categoryMatch) reasons.push("matching categoryId");
  else if (signals.categoryConflict) reasons.push("conflicting categoryId");
  if (signals.exactModelMatch) reasons.push("matching model/style token");
  if (signals.sharedDistinctiveCount > 0) {
    reasons.push(
      `shared title tokens (${signals.sharedDistinctiveCount}, jaccard ${Math.round(signals.distinctiveJaccard * 100)}%)`,
    );
  }
  if (signals.colorRelation === "same") reasons.push("matching color");
  if (signals.sizeRelation === "same") reasons.push("matching size");
  if (signals.colorRelation === "different")
    reasons.push(`color conflict (${a.color ?? "?"} vs ${b.color ?? "?"})`);
  if (signals.sizeRelation === "different")
    reasons.push(`size conflict (${a.size ?? "?"} vs ${b.size ?? "?"})`);
  if (signals.quantityRelation === "different")
    reasons.push("net quantity / pack size conflict");
  if (signals.flavorRelation === "different") {
    reasons.push(
      `flavor/variant conflict (${[...a.variantQualifiers].sort().join(", ")} vs ${[...b.variantQualifiers].sort().join(", ")})`,
    );
  }
  if (signals.visualSimilarity !== null && signals.reviewVisualMatch) {
    reasons.push(
      `visual similarity ${Math.round(signals.visualSimilarity * 100)}%`,
    );
  }
  return reasons;
}

/**
 * Symmetrically evaluate convergence between any two Product identities
 * (photo group <-> catalog Product, purchase line <-> catalog Product,
 * or existing photo-first Product <-> purchase-second Product).
 */
export function evaluateProductIdentityConvergence(
  firstInput: ProductIdentityInput,
  secondInput: ProductIdentityInput,
  options: {
    exactIdentifierMatch?: boolean;
    exactNameMatch?: boolean;
    visualSimilarity?: number | null;
    externalVariantComparison?: ProductVariantComparison | null;
  } = {},
): ProductConvergenceEvaluation {
  const a = normalizeProductIdentity(firstInput);
  const b = normalizeProductIdentity(secondInput);

  const exactIdentifierMatch =
    Boolean(options.exactIdentifierMatch) ||
    [...a.externalIds].some((id) => b.externalIds.has(id));
  const exactNameMatch =
    Boolean(options.exactNameMatch) ||
    [...a.normalizedNames].some((name) => b.normalizedNames.has(name));

  const { brandConflict, brandMatch, brandMentionMatch, hasBrandAlignment } =
    evaluateBrandRelation(a, b);
  const categoryMatch =
    a.categoryId !== null &&
    b.categoryId !== null &&
    a.categoryId === b.categoryId;
  const categoryConflict =
    a.categoryId !== null &&
    b.categoryId !== null &&
    a.categoryId !== b.categoryId;
  const categoryCompatible = !categoryConflict;

  const {
    colorRelation,
    sizeRelation,
    quantityRelation,
    flavorRelation,
    hasVariantConflict,
  } = evaluateVariantRelation(
    a,
    b,
    options.externalVariantComparison,
    exactIdentifierMatch,
  );

  const sharedBrandTokens = brandConflict
    ? new Set<string>()
    : new Set([...a.brandTokens, ...b.brandTokens]);
  const sharedVariantTokens = new Set<string>([
    ...a.colorTokens,
    ...b.colorTokens,
  ]);
  const aDistinctive = computeEffectiveDistinctive(
    a,
    sharedBrandTokens,
    sharedVariantTokens,
  );
  const bDistinctive = computeEffectiveDistinctive(
    b,
    sharedBrandTokens,
    sharedVariantTokens,
  );
  const sharedTitleTokens = [...a.titleTokens]
    .filter((token) => b.titleTokens.has(token))
    .sort();
  const sharedDistinctiveTokens = [...aDistinctive]
    .filter((token) => bDistinctive.has(token))
    .sort();
  const distinctiveUnionSize = new Set([...aDistinctive, ...bDistinctive]).size;
  const distinctiveMinSize = Math.min(aDistinctive.size, bDistinctive.size);
  const distinctiveJaccard =
    distinctiveUnionSize > 0
      ? sharedDistinctiveTokens.length / distinctiveUnionSize
      : 0;
  const distinctiveOverlapMin =
    distinctiveMinSize > 0
      ? sharedDistinctiveTokens.length / distinctiveMinSize
      : 0;

  const exactModelMatch =
    profileContainsModel(a.explicitModel, b) ||
    profileContainsModel(b.explicitModel, a) ||
    [...a.modelTokens].some((token) => b.modelTokens.has(token));

  const visualSimilarity =
    options.visualSimilarity !== undefined &&
    options.visualSimilarity !== null &&
    Number.isFinite(options.visualSimilarity)
      ? options.visualSimilarity
      : null;

  const hasSharedColorToken = [...a.colorTokens].some((token) =>
    b.colorTokens.has(token),
  );

  const signals: ConvergenceSignals = {
    exactIdentifierMatch,
    exactNameMatch,
    brandMatch,
    brandMentionMatch,
    brandConflict,
    hasBrandAlignment,
    categoryMatch,
    categoryCompatible,
    categoryConflict,
    exactModelMatch,
    sharedDistinctiveCount: sharedDistinctiveTokens.length,
    distinctiveJaccard,
    colorRelation,
    hasSharedColorToken,
    sizeRelation,
    quantityRelation,
    flavorRelation,
    hasVariantConflict,
    visualSimilarity,
    highVisualMatch:
      visualSimilarity !== null &&
      visualSimilarity >= CONVERGENCE_VISUAL_AUTO_THRESHOLD,
    corroboratedVisualMatch:
      brandMatch &&
      categoryMatch &&
      (colorRelation === "same" || hasSharedColorToken) &&
      visualSimilarity !== null &&
      visualSimilarity >= CONVERGENCE_VISUAL_CORROBORATED_AUTO_THRESHOLD,
    reviewVisualMatch:
      visualSimilarity !== null &&
      visualSimilarity >= CONVERGENCE_VISUAL_REVIEW_THRESHOLD,
  };

  return {
    tier: classifyConvergenceTier(signals),
    score: scoreConvergenceSignals(signals),
    exactIdentifierMatch,
    exactNameMatch,
    brandMatch,
    brandMentionMatch,
    brandConflict,
    categoryMatch,
    categoryCompatible,
    categoryConflict,
    exactModelMatch,
    sharedTitleTokens,
    sharedDistinctiveTokens,
    distinctiveJaccard,
    distinctiveOverlapMin,
    colorRelation,
    sizeRelation,
    quantityRelation,
    flavorRelation,
    hasVariantConflict,
    visualSimilarity,
    reasons: buildConvergenceReasons(signals, a, b),
  };
}

type EvaluatedConvergenceCandidate<T extends ProductIdentityInput> = {
  candidate: T;
  evaluation: ProductConvergenceEvaluation;
};

export type ConvergenceCandidateDecision<T extends ProductIdentityInput> =
  | {
      decision: "auto_bind";
      target: EvaluatedConvergenceCandidate<T>;
      candidates: EvaluatedConvergenceCandidate<T>[];
    }
  | {
      decision: "review_queue";
      target: null;
      candidates: EvaluatedConvergenceCandidate<T>[];
      reason: string;
    }
  | {
      decision: "new";
      target: null;
      candidates: EvaluatedConvergenceCandidate<T>[];
    };

const AUTO_BIND_TIE_MARGIN = 15;

/**
 * Resolve an incoming Product (from photo import or purchase import) against
 * a set of catalog candidates symmetrically:
 * - auto_bind: exactly one high-confidence `auto_merge` winner with no close ambiguous rival
 * - review_queue: any plausible `review_queue` candidate or multiple tying `auto_merge` candidates (never silently mint `new`)
 * - new: no plausible non-conflicting candidates exist
 */
export function decideProductConvergence<T extends ProductIdentityInput>(
  incoming: ProductIdentityInput,
  candidates: readonly {
    candidate: T;
    exactIdentifierMatch?: boolean;
    exactNameMatch?: boolean;
    visualSimilarity?: number | null;
    externalVariantComparison?: ProductVariantComparison | null;
  }[],
): ConvergenceCandidateDecision<T> {
  const evaluated = candidates
    .map((entry) => ({
      candidate: entry.candidate,
      evaluation: evaluateProductIdentityConvergence(
        incoming,
        entry.candidate,
        {
          exactIdentifierMatch: entry.exactIdentifierMatch,
          exactNameMatch: entry.exactNameMatch,
          visualSimilarity: entry.visualSimilarity,
          externalVariantComparison: entry.externalVariantComparison,
        },
      ),
    }))
    .filter(({ evaluation }) => evaluation.tier !== "none")
    .sort(
      (left, right) =>
        right.evaluation.score - left.evaluation.score ||
        (left.candidate.shortcode ?? left.candidate.id ?? "").localeCompare(
          right.candidate.shortcode ?? right.candidate.id ?? "",
        ),
    );

  const autoCandidates = evaluated.filter(
    ({ evaluation }) => evaluation.tier === "auto_merge",
  );
  const reviewCandidates = evaluated.filter(
    ({ evaluation }) => evaluation.tier === "review_queue",
  );

  if (autoCandidates.length === 1) {
    const winner = autoCandidates[0]!;
    const closeReviewRival = reviewCandidates.find(
      (rival) =>
        !winner.evaluation.exactIdentifierMatch &&
        winner.evaluation.score - rival.evaluation.score < AUTO_BIND_TIE_MARGIN,
    );
    if (!closeReviewRival) {
      return {
        decision: "auto_bind",
        target: winner,
        candidates: evaluated,
      };
    }
    return {
      decision: "review_queue",
      target: null,
      candidates: evaluated,
      reason:
        "Top candidate closely ties with another plausible catalog Product; review before binding.",
    };
  }

  if (autoCandidates.length > 1) {
    return {
      decision: "review_queue",
      target: null,
      candidates: evaluated,
      reason:
        "Multiple high-confidence catalog candidates match without a variant conflict; review before binding.",
    };
  }

  if (reviewCandidates.length > 0) {
    return {
      decision: "review_queue",
      target: null,
      candidates: evaluated,
      reason: CONVERGENCE_REVIEW_MATCH_REASON,
    };
  }

  return {
    decision: "new",
    target: null,
    candidates: evaluated,
  };
}

export type CatalogConvergenceProduct = ProductIdentityInput & {
  id: ProductId;
  shortcode: string;
  hasOwnPhoto: boolean;
  hasPhotoImport: boolean;
  hasPurchase: boolean;
  hasInventory: boolean;
};

type DuplicatePairProductSummary = {
  id: ProductId;
  shortcode: string;
  name: string;
  brandId: string | null;
  brandName: string | null;
  categoryId: string | null;
  model: string | null;
  size: string | null;
  sizeSystem: string | null;
  color: string | null;
  fit: string | null;
  hasOwnPhoto: boolean;
  hasPhotoImport: boolean;
  hasPurchase: boolean;
  hasInventory: boolean;
};

type ProductDuplicatePair = {
  tier: "auto_merge" | "review_queue";
  score: number;
  reasons: string[];
  photoProduct: DuplicatePairProductSummary;
  purchaseProduct: DuplicatePairProductSummary;
  evaluation: ProductConvergenceEvaluation;
};

export type FindPhotoPurchaseDuplicatePairsOptions = {
  brandId?: string;
  categoryId?: string;
  /** Default true: only pair a photo-side Product with a purchase-side Product. */
  requireCrossProvenance?: boolean;
  /** Optional precomputed visual similarities keyed by sorted `${idA}:${idB}`. */
  visualSimilarities?: ReadonlyMap<string, number>;
  /** Maximum catalog Products to load from the database (default 5000). */
  limit?: number;
};

export type FindPhotoPurchaseDuplicatePairsResult = {
  autoMerge: ProductDuplicatePair[];
  reviewQueue: ProductDuplicatePair[];
  scannedProductCount: number;
};

const MAX_TOKEN_BUCKET_SIZE = 100;

function toPairSummary(
  item: CatalogConvergenceProduct,
): DuplicatePairProductSummary {
  return {
    id: item.id,
    shortcode: item.shortcode,
    name: item.name,
    brandId: item.brandId ?? null,
    brandName: item.brandName ?? null,
    categoryId: item.categoryId ?? null,
    model: item.model ?? null,
    size: item.size ?? null,
    sizeSystem: item.sizeSystem ?? null,
    color: item.color ?? null,
    fit: item.fit ?? null,
    hasOwnPhoto: item.hasOwnPhoto,
    hasPhotoImport: item.hasPhotoImport,
    hasPurchase: item.hasPurchase,
    hasInventory: item.hasInventory,
  };
}

function pairLookupKey(idA: string, idB: string): string {
  return idA < idB ? `${idA}:${idB}` : `${idB}:${idA}`;
}

function orientPhotoPurchasePair(
  first: CatalogConvergenceProduct,
  second: CatalogConvergenceProduct,
  requireCrossProvenance: boolean,
): {
  photoProduct: CatalogConvergenceProduct;
  purchaseProduct: CatalogConvergenceProduct;
} | null {
  const firstPhoto = first.hasOwnPhoto || first.hasPhotoImport;
  const secondPhoto = second.hasOwnPhoto || second.hasPhotoImport;
  const firstPhotoOnly = firstPhoto && !first.hasPurchase;
  const secondPhotoOnly = secondPhoto && !second.hasPurchase;
  const firstPurchaseOnly = first.hasPurchase && !firstPhoto;
  const secondPurchaseOnly = second.hasPurchase && !secondPhoto;

  if (requireCrossProvenance) {
    if (firstPhotoOnly && second.hasPurchase) {
      return { photoProduct: first, purchaseProduct: second };
    }
    if (secondPhotoOnly && first.hasPurchase) {
      return { photoProduct: second, purchaseProduct: first };
    }
    if (firstPhoto && secondPurchaseOnly) {
      return { photoProduct: first, purchaseProduct: second };
    }
    if (secondPhoto && firstPurchaseOnly) {
      return { photoProduct: second, purchaseProduct: first };
    }
    return null;
  }

  if (firstPhoto && !secondPhoto) {
    return { photoProduct: first, purchaseProduct: second };
  }
  if (secondPhoto && !firstPhoto) {
    return { photoProduct: second, purchaseProduct: first };
  }
  return first.shortcode <= second.shortcode
    ? { photoProduct: first, purchaseProduct: second }
    : { photoProduct: second, purchaseProduct: first };
}

/**
 * Pure catalog duplicate pair detector used by `findPhotoPurchaseDuplicatePairs`.
 * Buckets candidates by brandId, normalized brandName, externalIds, model, and
 * selective distinctive tokens to stay fast on large catalogs while finding
 * cross-provenance splits (including purchase products with null brandId).
 */
export function findDuplicatePairsFromCatalog(
  products: readonly CatalogConvergenceProduct[],
  options: Omit<FindPhotoPurchaseDuplicatePairsOptions, "limit"> = {},
): FindPhotoPurchaseDuplicatePairsResult {
  const requireCrossProvenance = options.requireCrossProvenance ?? true;
  const filtered = products.filter(
    (item) =>
      (!options.brandId || item.brandId === options.brandId) &&
      (!options.categoryId || item.categoryId === options.categoryId),
  );

  const normalized = filtered.map((item) => ({
    item,
    profile: normalizeProductIdentity(item),
  }));

  const buckets = new Map<string, number[]>();
  const tokenBuckets = new Map<string, number[]>();
  const addBucket = (map: Map<string, number[]>, key: string, idx: number) => {
    const list = map.get(key);
    if (list) list.push(idx);
    else map.set(key, [idx]);
  };

  normalized.forEach(({ item, profile }, idx) => {
    if (item.brandId) addBucket(buckets, `brand:${item.brandId}`, idx);
    if (profile.brandName) {
      addBucket(
        buckets,
        `brandName:${normalizeFullName(profile.brandName)}`,
        idx,
      );
    }
    if (profile.explicitModel) {
      addBucket(buckets, `model:${profile.explicitModel}`, idx);
    }
    for (const externalId of profile.externalIds) {
      addBucket(buckets, `ext:${externalId}`, idx);
    }
    for (const token of profile.distinctiveTokens) {
      addBucket(tokenBuckets, `tok:${token}`, idx);
    }
  });

  const seenPairs = new Set<string>();
  const rawPairs: ProductDuplicatePair[] = [];

  const considerBucket = (indices: readonly number[]) => {
    for (let i = 0; i < indices.length; i++) {
      for (let j = i + 1; j < indices.length; j++) {
        const left = normalized[indices[i]!]!.item;
        const right = normalized[indices[j]!]!.item;
        const key = pairLookupKey(left.id, right.id);
        if (seenPairs.has(key)) continue;
        seenPairs.add(key);

        const oriented = orientPhotoPurchasePair(
          left,
          right,
          requireCrossProvenance,
        );
        if (!oriented) continue;

        const visualSimilarity =
          options.visualSimilarities?.get(key) ?? undefined;
        const evaluation = evaluateProductIdentityConvergence(
          oriented.photoProduct,
          oriented.purchaseProduct,
          { visualSimilarity },
        );
        if (
          evaluation.tier !== "auto_merge" &&
          evaluation.tier !== "review_queue"
        ) {
          continue;
        }
        rawPairs.push({
          tier: evaluation.tier,
          score: evaluation.score,
          reasons: evaluation.reasons,
          photoProduct: toPairSummary(oriented.photoProduct),
          purchaseProduct: toPairSummary(oriented.purchaseProduct),
          evaluation,
        });
      }
    }
  };

  for (const indices of buckets.values()) {
    if (indices.length >= 2) considerBucket(indices);
  }
  for (const indices of tokenBuckets.values()) {
    if (indices.length >= 2 && indices.length <= MAX_TOKEN_BUCKET_SIZE) {
      considerBucket(indices);
    }
  }

  // Safety invariant: if one Product participates in multiple auto_merge pairs,
  // demote all of its auto_merge pairs to reviewQueue so autoMerge is strictly 1-to-1.
  const autoMergeCounts = new Map<string, number>();
  for (const pair of rawPairs) {
    if (pair.tier !== "auto_merge") continue;
    autoMergeCounts.set(
      pair.photoProduct.id,
      (autoMergeCounts.get(pair.photoProduct.id) ?? 0) + 1,
    );
    autoMergeCounts.set(
      pair.purchaseProduct.id,
      (autoMergeCounts.get(pair.purchaseProduct.id) ?? 0) + 1,
    );
  }

  const autoMerge: ProductDuplicatePair[] = [];
  const reviewQueue: ProductDuplicatePair[] = [];
  for (const pair of rawPairs) {
    if (
      pair.tier === "auto_merge" &&
      (autoMergeCounts.get(pair.photoProduct.id) ?? 0) === 1 &&
      (autoMergeCounts.get(pair.purchaseProduct.id) ?? 0) === 1
    ) {
      autoMerge.push(pair);
    } else if (pair.tier === "auto_merge") {
      reviewQueue.push({
        ...pair,
        tier: "review_queue",
        reasons: [
          ...pair.reasons,
          "multiple high-confidence candidates match this Product; review before merging",
        ],
      });
    } else {
      reviewQueue.push(pair);
    }
  }

  const byScoreDesc = (a: ProductDuplicatePair, b: ProductDuplicatePair) =>
    b.score - a.score ||
    a.photoProduct.shortcode.localeCompare(b.photoProduct.shortcode) ||
    a.purchaseProduct.shortcode.localeCompare(b.purchaseProduct.shortcode);

  autoMerge.sort(byScoreDesc);
  reviewQueue.sort(byScoreDesc);

  return {
    autoMerge,
    reviewQueue,
    scannedProductCount: filtered.length,
  };
}

const OWN_IMAGE_SOURCE = imageSourceEvidence.shape.value.enum.own;

const hasOwnPhotoSql = (productIdRef: SQLWrapper) => sql<boolean>`EXISTS (
  SELECT 1 FROM "EntityAttachment" dup_ea
  JOIN "Image" dup_i ON dup_i."id" = dup_ea."imageId" AND ${sql.raw(liveAliasSqlText("dup_i"))}
  WHERE dup_ea."entityId" = ${productIdRef}
    AND ${sql.raw(liveAliasSqlText("dup_ea"))} AND dup_i."source" = ${OWN_IMAGE_SOURCE}
)`;

const hasPhotoImportSql = (productIdRef: SQLWrapper) => sql<boolean>`EXISTS (
  SELECT 1 FROM "EntityAttachment" dup_ea
  JOIN "Image" dup_i ON dup_i."id" = dup_ea."imageId" AND ${sql.raw(liveAliasSqlText("dup_i"))}
  JOIN "PhotoRunImage" dup_t ON dup_t."imageId" = dup_i."id"
  JOIN "Run" dup_r ON dup_r."id" = dup_t."runId"
  WHERE dup_ea."entityId" = ${productIdRef}
    AND ${sql.raw(liveAliasSqlText("dup_ea"))} AND ${sql.raw(liveAliasSqlText("dup_r"))}
    AND dup_r."purpose" = 'photo_inventory'
)`;

const hasPurchaseSql = (productIdRef: SQLWrapper) => sql<boolean>`(EXISTS (
  SELECT 1 FROM "EntityLink" dup_pp
  JOIN "Purchase" dup_p ON dup_p."id" = dup_pp."fromEntityId" AND ${sql.raw(liveAliasSqlText("dup_p"))}
  WHERE dup_pp."toEntityId" = ${productIdRef} AND ${sql.raw(liveAliasSqlText("dup_pp"))} AND dup_pp."kind" = 'purchaseProduct'
) OR EXISTS (
  SELECT 1 FROM "Expense" dup_e
  JOIN "Purchase" dup_p ON dup_p."id" = dup_e."purchaseId" AND ${sql.raw(liveAliasSqlText("dup_p"))}
  WHERE dup_e."productId" = ${productIdRef} AND ${sql.raw(liveAliasSqlText("dup_e"))}
))`;

const hasInventorySql = (productIdRef: SQLWrapper) => sql<boolean>`EXISTS (
  SELECT 1 FROM "InventoryEntry" dup_inv
  WHERE dup_inv."productId" = ${productIdRef} AND ${sql.raw(liveAliasSqlText("dup_inv"))}
)`;

/**
 * Identify already-split existing photo-first <-> purchase-second catalog pairs
 * classified as `autoMerge` vs `reviewQueue` using symmetric ProductIdentity convergence.
 */
export async function findPhotoPurchaseDuplicatePairs(
  db: Database,
  options: FindPhotoPurchaseDuplicatePairsOptions = {},
): Promise<FindPhotoPurchaseDuplicatePairsResult> {
  const limit = Math.max(1, Math.min(options.limit ?? 15_000, 20_000));
  const conditions = [notDeleted(product)];
  if (options.brandId) {
    conditions.push(
      eq(product.brandId, parseEntityId("vendor", options.brandId)),
    );
  }
  if (options.categoryId) {
    conditions.push(
      eq(
        product.categoryId,
        parseEntityId("productCategory", options.categoryId),
      ),
    );
  }

  const rows = await getDb(db)
    .select({
      id: product.id,
      shortcode: product.shortcode,
      name: product.name,
      aliases: product.aliases,
      brandId: product.brandId,
      brandName: vendor.name,
      categoryId: product.categoryId,
      model: product.model,
      size: product.size,
      sizeSystem: product.sizeSystem,
      color: product.color,
      fit: product.fit,
      materialComposition: product.materialComposition,
      hasOwnPhoto: hasOwnPhotoSql(product.id),
      hasPhotoImport: hasPhotoImportSql(product.id),
      hasPurchase: hasPurchaseSql(product.id),
      hasInventory: hasInventorySql(product.id),
    })
    .from(product)
    .leftJoin(vendor, and(eq(vendor.id, product.brandId), notDeleted(vendor)))
    .where(and(...conditions))
    .orderBy(asc(product.id))
    .limit(limit);

  if (rows.length === 0) {
    return { autoMerge: [], reviewQueue: [], scannedProductCount: 0 };
  }

  const productIds = rows.map((row) => row.id);
  const externalIdRows = await getDb(db)
    .select({
      entityId: entityExternalId.entityId,
      source: entityExternalId.source,
      kind: entityExternalId.kind,
      externalId: entityExternalId.externalId,
    })
    .from(entityExternalId)
    .where(
      and(
        eq(entityExternalId.entityKind, "product"),
        inArray(entityExternalId.entityId, productIds),
        notDeleted(entityExternalId),
      ),
    );

  const externalIdsByProduct = new Map<string, string[]>();
  for (const row of externalIdRows) {
    const token = `${row.source.toLowerCase()}:${row.kind}:${row.externalId.trim().toLowerCase()}`;
    const list = externalIdsByProduct.get(row.entityId);
    if (list) list.push(token);
    else externalIdsByProduct.set(row.entityId, [token]);
  }

  const catalogProducts: CatalogConvergenceProduct[] = rows.map((row) => ({
    id: row.id,
    shortcode: row.shortcode,
    name: row.name,
    aliases: row.aliases ?? [],
    brandId: row.brandId,
    brandName: row.brandName,
    categoryId: row.categoryId,
    model: row.model,
    size: row.size,
    sizeSystem: row.sizeSystem,
    color: row.color,
    fit: row.fit,
    materialComposition: row.materialComposition,
    externalIds: externalIdsByProduct.get(row.id) ?? [],
    hasOwnPhoto: row.hasOwnPhoto,
    hasPhotoImport: row.hasPhotoImport,
    hasPurchase: row.hasPurchase,
    hasInventory: row.hasInventory,
  }));

  return findDuplicatePairsFromCatalog(catalogProducts, options);
}

type EmbeddedPhotoPurchaseCandidate = {
  photoProductId: ProductId;
  purchaseProductId: ProductId;
  photoImageIds: string[];
  purchaseImageIds: string[];
};

/**
 * Load same-brand cross-provenance photo-only <-> purchase-only Product pairs
 * whose attached Images already have stored visual embeddings (`photoEmbeddedAt`),
 * so `convergePhotoPurchaseDuplicatesPage` can score exact visual cosine similarity
 * via Vectorize `getByIds` without scanning unrelated products.
 */
export async function loadEmbeddedSameBrandPhotoPurchaseCandidates(
  db: Database,
): Promise<EmbeddedPhotoPurchaseCandidate[]> {
  const result = await getDb(db).execute<{
    photoProductId: string;
    purchaseProductId: string;
    photoImageIds: string[];
    purchaseImageIds: string[];
  }>(sql`
    WITH photo_only AS (
      SELECT
        p.id,
        p."brandId",
        (
          SELECT array_agg(i.id::text ORDER BY i.id)
          FROM "EntityAttachment" ea
          JOIN "Image" i ON i.id = ea."imageId" AND ${sql.raw(liveAliasSqlText("i"))}
          WHERE ea."entityId" = p.id
            AND ${sql.raw(liveAliasSqlText("ea"))}
            AND i."photoEmbeddedAt" IS NOT NULL
        ) AS "imageIds"
      FROM "Product" p
      WHERE ${sql.raw(liveAliasSqlText("p"))}
        AND p."brandId" IS NOT NULL
        AND ${hasOwnPhotoSql(sql`p.id`)}
        AND NOT ${hasPurchaseSql(sql`p.id`)}
    ),
    purchase_only AS (
      SELECT
        p.id,
        p."brandId",
        (
          SELECT array_agg(i.id::text ORDER BY i.id)
          FROM "EntityAttachment" ea
          JOIN "Image" i ON i.id = ea."imageId" AND ${sql.raw(liveAliasSqlText("i"))}
          WHERE ea."entityId" = p.id
            AND ${sql.raw(liveAliasSqlText("ea"))}
            AND i."photoEmbeddedAt" IS NOT NULL
        ) AS "imageIds"
      FROM "Product" p
      WHERE ${sql.raw(liveAliasSqlText("p"))}
        AND p."brandId" IS NOT NULL
        AND ${hasPurchaseSql(sql`p.id`)}
        AND NOT ${hasOwnPhotoSql(sql`p.id`)}
    )
    SELECT
      po.id::text AS "photoProductId",
      pu.id::text AS "purchaseProductId",
      po."imageIds" AS "photoImageIds",
      pu."imageIds" AS "purchaseImageIds"
    FROM photo_only po
    JOIN purchase_only pu ON pu."brandId" = po."brandId"
    WHERE po."imageIds" IS NOT NULL
      AND pu."imageIds" IS NOT NULL
    ORDER BY po.id ASC, pu.id ASC
    LIMIT 2000
  `);
  return result.rows.map((row) => ({
    photoProductId: parseEntityId("product", row.photoProductId),
    purchaseProductId: parseEntityId("product", row.purchaseProductId),
    photoImageIds: row.photoImageIds ?? [],
    purchaseImageIds: row.purchaseImageIds ?? [],
  }));
}
