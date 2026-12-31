/**
 * Proven Product identity: the only evidence allowed to bind an incoming
 * photo group or order line to an existing Product, or to merge two Products,
 * without a member. It is deterministic and zero-LLM — never title Jaccard,
 * never visual similarity — and admits exactly three bases:
 *
 * 1. `gtin` — a shared check-digit-valid GTIN-14.
 * 2. `exact_variant_id` — a shared ASIN, a shared `(source, manufacturer_part,
 *    id)`, or a shared `(source, retailer_sku, id)` corroborated by an equal
 *    normalized name/alias.
 * 3. `brand_model_color_size` — the same non-null Brand, normalized model,
 *    normalized color, and normalized size on both sides.
 *
 * Any brand, category, color, size, net-quantity or flavor conflict blocks
 * proof (quantity/flavor title readings yield to a shared GTIN/ASIN).
 */
import {
  GTIN_KIND,
  normalizeGtin,
  type ProductIdentityProvenBasis,
} from "@cubby/schemas/external-id";
import {
  parseEntityId,
  type ProductId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import {
  type ProductRatingProfileKey,
  ratingProfileFor,
  variantAttributeKeys,
} from "@cubby/schemas/product-rating-profiles";
import { brandNameKey } from "@cubby/schemas/vendor";
import { and, eq, inArray, isNotNull, or, sql, type SQL } from "drizzle-orm";

import { amazonAsin } from "~/domains/product/server/repo/amazon-asin";
import { modelStyleTokens } from "~/domains/purchase-money/server/repo/manufacturer-identity";
import { vendorNamedSql } from "~/domains/vendor/server/repo/vendor-name-match";
import type { Database } from "~/server/db";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { entityExternalId, product, vendor } from "~/server/db/schema";

import {
  compareNetQuantities,
  compareVariantQualifiers,
  extractNetQuantities,
  extractVariantQualifiers,
  isNetQuantityText,
  stripNetQuantityText,
} from "./product-identity-variant-guards";

export type VariantRelation = "same" | "different" | "unknown";

// ---------------------------------------------------------------------------
// Color & size normalization (shared with `product-identity-convergence`)
// ---------------------------------------------------------------------------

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
  usw: "us_w",
  uswomen: "us_w",
  uswomens: "us_w",
  usm: "us_m",
  usmen: "us_m",
  usmens: "us_m",
  eu: "eu",
  eur: "eu",
  it: "it",
  ita: "it",
  fr: "fr",
  fra: "fr",
  au: "au",
  aus: "au",
  de: "de",
  uk: "uk",
  jp: "jp",
  jpn: "jp",
  cm: "cm",
  alpha: "alpha",
  letter: "alpha",
  numeric: "numeric",
  waist: "waist",
};

const WIDTH_MODIFIER_MAP: Readonly<Record<string, string | null>> = {
  m: null,
  d: null,
  regular: null,
  w: "wide",
  wide: "wide",
  "2e": "ee",
  ee: "ee",
  "4e": "4e",
  eeee: "4e",
  "x-wide": "4e",
  "x wide": "4e",
  xwide: "4e",
  "extra wide": "4e",
  n: "narrow",
  narrow: "narrow",
  b: "b",
  c: "c",
  e: "e",
};

function canonicalWidthModifier(raw: string | undefined): string | null {
  if (!raw) return null;
  const key = raw.trim().toLowerCase().replace(/\s+/g, " ");
  return WIDTH_MODIFIER_MAP[key] ?? null;
}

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

/** Remove a brand phrase (whole-word bounded) so its color/flavor words are not read as variant facts. */
export function stripBrandFromText(
  text: string,
  brandName?: string | null,
): string {
  const trimmed = brandName?.trim();
  if (!trimmed || trimmed.length < 2) return text;
  return text
    .replace(
      new RegExp(`(?<![a-z0-9])${escapeRegExp(trimmed)}(?![a-z0-9])`, "gi"),
      " ",
    )
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Exact normalized color string preserving shade modifiers ("light blue" !=
 * "dark blue") and compound order ("black/white" != "white/black"), while
 * unifying spelling variants ("grey" -> "gray", "off-white" -> "offwhite").
 * Used for deterministic `proven` equality; loose color comparison stays for
 * candidate ranking and conflict detection.
 */
export function normalizeExactColor(
  raw: string | null | undefined,
): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const lowered = splitCamelCase(trimmed)
    .toLowerCase()
    .replace(/\boff[\s-]+white\b/g, "offwhite")
    .replace(/\bcolour\b/g, "color")
    .replace(/\bgrey\b/g, "gray");
  // Preserve compound separator ("/") while collapsing spaces/hyphens inside each part.
  const parts = lowered
    .split(/\s*[/&]\s*/)
    .map((part) =>
      part
        .split(/[^a-z0-9]+/)
        .filter((word) => word.length > 0 && word !== "color")
        .join(" "),
    )
    .filter(Boolean);
  return parts.length > 0 ? parts.join("/") : null;
}

function explicitColorModifiers(exact: string): Set<string> {
  return new Set(
    exact.split(/[\s/]+/).filter((word) => COLOR_MODIFIERS.has(word)),
  );
}

function normalizeFit(raw: string | null | undefined): string | null {
  const cleaned = raw
    ?.trim()
    .toLowerCase()
    .replace(/\bfit\b/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  return cleaned || null;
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

export function normalizeSizeSystem(
  raw: string | null | undefined,
): string | null {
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

  const cleaned = trimmed
    .toLowerCase()
    .replace(/^(?:size|sz)\s*[:#-]?\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return { size: null, sizeSystem: systemHint };
  if (isNetQuantityText(cleaned)) {
    return { size: cleaned, sizeSystem: systemHint };
  }
  const apparelSize = normalizeFractionText(cleaned);

  // Waist x length (e.g. "W32 L30", "32x30", "32 / 30"). Avoid misreading EU
  // dual shoe sizes like "38/39" as waist x inseam.
  const waistLength = apparelSize.match(/^w?(\d{2})\s*([x×/\s])\s*l?(\d{2})$/);
  if (
    waistLength?.[1] &&
    waistLength[2] &&
    waistLength[3] &&
    (waistLength[2] !== "/" ||
      (Number(waistLength[1]) >= 24 &&
        Number(waistLength[1]) <= 48 &&
        Number(waistLength[3]) >= 26 &&
        Number(waistLength[3]) <= 38))
  ) {
    return {
      size: `${waistLength[1]}x${waistLength[3]}`,
      sizeSystem: systemHint ?? "waist",
    };
  }

  // System-prefixed numeric size (e.g. "US 9.5", "US W 8", "IT 38", "UK 8 Wide")
  const prefixed = apparelSize.match(
    /^(us\s+(?:w(?:omen'?s?)?|m(?:en'?s?)?)|usa|us|eu|eur|it|ita|fr|fra|au|aus|de|uk|jp|jpn|cm)\s*[:#-]?\s*(\d{1,3}(?:\.\d+)?)(?:\s*(extra\s+wide|x[-\s]?wide|wide|narrow|regular|2e|4e|eeee|ee|[mdbwnc]|e))?$/,
  );
  if (prefixed?.[1] && prefixed[2]) {
    const parsedSystem = normalizeSizeSystem(prefixed[1]);
    const width = canonicalWidthModifier(prefixed[3]);
    const num = String(Number(prefixed[2]));
    return {
      size: width ? `${num} ${width}` : num,
      sizeSystem: systemHint ?? parsedSystem,
    };
  }

  // System-prefixed alpha size (e.g. "US XS", "UK S", "EU M")
  const prefixedAlpha = apparelSize.match(
    /^(us\s+(?:w(?:omen'?s?)?|m(?:en'?s?)?)|usa|us|eu|eur|it|ita|fr|fra|au|aus|de|uk|jp|jpn)\s*[:#-]?\s*([a-z0-9 -]+)$/,
  );
  if (prefixedAlpha?.[1] && prefixedAlpha[2]) {
    const alpha = ALPHA_SIZE_MAP[prefixedAlpha[2].trim()];
    if (alpha) {
      return {
        size: alpha,
        sizeSystem: systemHint ?? normalizeSizeSystem(prefixedAlpha[1]),
      };
    }
  }

  // Alpha size (e.g. "M", "Large", "XL", "One Size")
  const alphaDirect = ALPHA_SIZE_MAP[apparelSize];
  if (alphaDirect) {
    return { size: alphaDirect, sizeSystem: systemHint ?? "alpha" };
  }

  // Plain numeric size with optional shoe width (e.g. "9", "9.5", "9M", "9 Wide", "42")
  const numeric = apparelSize.match(
    /^(\d{1,3}(?:\.\d+)?)(?:\s*(extra\s+wide|x[-\s]?wide|wide|narrow|regular|2e|4e|eeee|ee|[mdbwnc]|e))?$/,
  );
  if (numeric?.[1]) {
    const width = canonicalWidthModifier(numeric[2]);
    const num = String(Number(numeric[1]));
    return {
      size: width ? `${num} ${width}` : num,
      sizeSystem: systemHint,
    };
  }

  return {
    size: apparelSize.replace(/\s*\/\s*/g, "/").replace(/[^a-z0-9.x/]+/g, ""),
    sizeSystem: systemHint,
  };
}

const EXTRACTED_WIDTH =
  "(?:extra\\s+wide|x[-\\s]?wide|wide|narrow|regular|2e|4e|eeee|ee|[mdbwnc]|e)";
const EXTRACTED_SCALE =
  "(?:us\\s+(?:w(?:omen'?s?)?|m(?:en'?s?)?)|usa|us|eu|eur|it|ita|fr|fra|au|aus|de|uk|jp|jpn)";
const SIZE_END_GUARD = "(?![\\w/-]|\\.\\d)";
const NO_UNCONSUMED_MODIFIER =
  "(?!\\s*(?:\\/|\\b(?:extra\\s+wide|x[-\\s]?wide|wide|narrow|regular|2e|4e|eeee|ee)\\b))";
const LABELED_SIZE_RE = new RegExp(
  `\\b(?:size|sz)\\s*[:#-]?\\s*(${EXTRACTED_SCALE}\\s*[:#-]?\\s*\\d{1,2}(?:\\.\\d+)?(?:\\s*\\/\\s*\\d{1,2}(?:\\.\\d+)?)?(?:\\s*${EXTRACTED_WIDTH})?|\\d{2}\\s*[x×/]\\s*\\d{2}|\\d{1,2}(?:\\.\\d+)?(?:\\s*\\/\\s*\\d{1,2}(?:\\.\\d+)?)?(?:\\s*${EXTRACTED_WIDTH})?|extra\\s+extra\\s+(?:small|large)|extra\\s+(?:small|large)|one\\s+size|x-?small|x-?large|xx-?large|xxs|2xs|xs|small|medium|large|sm|med|lg|xxl|2xl|3xl|xxxl|xl|s|m|l|os)${SIZE_END_GUARD}${NO_UNCONSUMED_MODIFIER}`,
  "i",
);
const SYSTEM_PREFIXED_SIZE_RE = new RegExp(
  `\\b(${EXTRACTED_SCALE})\\s*[:#-]?\\s*(\\d{1,2}(?:\\.\\d+)?(?:\\s*\\/\\s*\\d{1,2}(?:\\.\\d+)?)?)(?:\\s*(${EXTRACTED_WIDTH}))?${SIZE_END_GUARD}${NO_UNCONSUMED_MODIFIER}`,
  "i",
);

/** Extract a normalized size from unstructured title/OCR text. */
export function extractSizeFromText(text: string): {
  size: string | null;
  sizeSystem: string | null;
} {
  const prepared = normalizeFractionText(
    splitCamelCase(text).replace(/\b\d+(?:\.\d+)?\s*%/g, " "),
  );

  // 1. Explicit labeled size ("Size 9", "Size: M", "Sz XL", "Size 32x30", "Size IT 38/39", "Size US W 8 4E")
  const labeled = prepared.match(LABELED_SIZE_RE);
  if (labeled?.[1]) {
    return normalizeSizeValue(labeled[1]);
  }

  // 2. System-prefixed numeric size ("US 9.5", "US W 8 4E", "IT 38/39", "EU 42", "UK 8")
  const systemPrefixed = prepared.match(SYSTEM_PREFIXED_SIZE_RE);
  if (systemPrefixed?.[1] && systemPrefixed[2]) {
    const suffix = systemPrefixed[3] ? ` ${systemPrefixed[3]}` : "";
    return normalizeSizeValue(
      `${systemPrefixed[1]} ${systemPrefixed[2]}${suffix}`,
    );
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
    /[-/,(]\s*([sml])(?:\s*\)|\s*[-/,]\s*|\s+(?:black|white|gray|grey|charcoal|navy|blue|red|green|olive|slate|brown|tan|beige|cream|ivory|khaki|pink|purple|yellow|orange)\b|\s*$)/i,
  );
  if (delimitedAlpha?.[1]) return normalizeSizeValue(delimitedAlpha[1]);

  return { size: null, sizeSystem: null };
}

/** Compare two normalized sizes symmetrically. */
export function compareNormalizedSize(
  a: { size: string | null; sizeSystem: string | null },
  b: { size: string | null; sizeSystem: string | null },
): VariantRelation {
  if (!a.size || !b.size) return "unknown";
  // Consumable sizes (`16 oz` vs `1 lb`) compare by normalized quantity, not spelling.
  const aQuantities = extractNetQuantities([a.size]);
  if (aQuantities.size > 0) {
    const bQuantities = extractNetQuantities([b.size]);
    if (bQuantities.size > 0) {
      return compareNetQuantities(aQuantities, bQuantities);
    }
  }
  if (a.size === b.size) {
    // Same value: if both specify different non-alpha numeric systems (e.g. US 8 vs UK 8, US M 8 vs US W 8), they disagree.
    // An unqualified `us` vs gender-qualified `us_m`/`us_w` is ambiguous (neither proven equal nor proven conflicting).
    if (
      a.sizeSystem &&
      b.sizeSystem &&
      a.sizeSystem !== b.sizeSystem &&
      a.sizeSystem !== "alpha" &&
      b.sizeSystem !== "alpha"
    ) {
      const pair = [a.sizeSystem, b.sizeSystem].sort().join(":");
      if (pair === "us:us_m" || pair === "us:us_w") {
        return "unknown";
      }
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

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

const MIN_PROVEN_MODEL_LENGTH = 2;

const collapseAlphanumeric = (value: string) =>
  value
    .normalize("NFKC")
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]+/gu, "");

/**
 * Canonical comparison key for an explicit structured model/style value:
 * lowercase alphanumerics (`RIDGE-AR` → `ridgear`, `A-1234` → `a1234`).
 * Null for blank values or fewer than two alphanumeric characters.
 */
export function normalizeProvenModel(
  raw: string | null | undefined,
): string | null {
  const key = collapseAlphanumeric(raw ?? "");
  return key.length >= MIN_PROVEN_MODEL_LENGTH ? key : null;
}

const WAIST_INSEAM_TOKEN = /^(?:w?\d{2}x\d{2}|[wl]\d{2})$/u;
const ALPHA_SIZE_TOKEN = /^[2-6]x[sl]$/u;
const SYSTEM_SIZE_TOKEN = /^(?:us|eu|uk|jp|sz|size)\d{1,3}$/u;
const PACK_TOKEN = /^\d+(?:pack|pk|ct|count|pc|pcs)$/u;
const YEAR_TOKEN = /^\d{4}$/u;
const MIN_YEAR = 1990;
const MAX_YEAR = 2035;

function isTitleModelNoise(token: string): boolean {
  const collapsed = collapseAlphanumeric(token);
  if (isNetQuantityText(token) || PACK_TOKEN.test(collapsed)) return true;
  if (WAIST_INSEAM_TOKEN.test(collapsed)) return true;
  if (ALPHA_SIZE_TOKEN.test(collapsed) || SYSTEM_SIZE_TOKEN.test(collapsed)) {
    return true;
  }
  if (YEAR_TOKEN.test(collapsed)) {
    const year = Number(collapsed);
    if (year >= MIN_YEAR && year <= MAX_YEAR) return true;
  }
  // A printed barcode is an identifier, not a model.
  return /^\d+$/u.test(collapsed) && normalizeGtin(collapsed) !== null;
}

/**
 * Fallback model for an unstructured order-line title: the one model/style
 * token (a digit and 3+ alphanumerics) left after dropping net quantities,
 * pack counts, waist/inseam and alpha sizes, years and barcodes. Null when
 * zero or several distinct tokens remain — two candidates are a guess.
 */
export function extractUnambiguousTitleModel(title: string): string | null {
  const prepared = stripNetQuantityText(
    title.replace(/\d+(?:\.\d+)?\s*%/gu, " "),
  );
  const byKey = new Map<string, string>();
  for (const token of modelStyleTokens(prepared)) {
    const trimmed = token.replace(/^-+|-+$/gu, "");
    if (!trimmed || isTitleModelNoise(trimmed)) continue;
    const key = normalizeProvenModel(trimmed);
    if (key && !byKey.has(key)) byKey.set(key, trimmed);
  }
  if (byKey.size !== 1) return null;
  const [only] = byKey.values();
  return only ?? null;
}

// ---------------------------------------------------------------------------
// Order-line structured identity
// ---------------------------------------------------------------------------

/** An identifier scoped to its issuing namespace (`ExternalSource.slug`). */
type SourcedIdentifier = { source: string; externalId: string };

/** Verified external identifiers, typed by kind. */
export type VerifiedProductIdentifiers = {
  /** Canonical, check-digit-valid GTIN-14s. */
  gtins?: readonly string[];
  /** Uppercase 10-character ASINs. */
  asins?: readonly string[];
  /** `(source, manufacturer_part, externalId)` triples. */
  manufacturerParts?: readonly SourcedIdentifier[];
  /** `(source, retailer_sku, externalId)` triples; proof needs name corroboration. */
  issuerSkus?: readonly SourcedIdentifier[];
};

export type OrderLineIdentityInput = {
  title: string;
  brand?: string | null;
  model?: string | null;
  color?: string | null;
  size?: string | null;
  sizeSystem?: string | null;
  sku?: string | null;
  productUrl?: string | null;
  /** Identifiers the source states explicitly, typed by kind. */
  externalIds?: readonly {
    source: string;
    kind: string;
    externalId: string;
  }[];
};

/** The order's seller Vendor: a brand only when the title names it. */
export type SellerVendorRef = {
  id: VendorId;
  name: string;
  aliases?: readonly string[] | null;
  /** The seller's `ExternalSource.slug` for its own retailer SKUs. */
  issuerSource?: string | null;
};

export type OrderLineStructuredFields = {
  /** The line's printed brand, unresolved. */
  explicitBrand: string | null;
  /** The seller's name or an alias appears as a whole phrase in the title. */
  sellerNamedInTitle: boolean;
  /** Explicit brand, else the seller's name when the title names it. */
  brandName: string | null;
  model: string | null;
  color: string | null;
  size: string | null;
  sizeSystem: string | null;
  gtins: string[];
  asins: string[];
  manufacturerParts: SourcedIdentifier[];
  issuerSkus: SourcedIdentifier[];
};

export type OrderLineStructuredIdentity = OrderLineStructuredFields & {
  /** A uniquely resolved live Vendor; never guessed. */
  brandId: VendorId | null;
};

const MIN_BRAND_PHRASE_LENGTH = 3;
const ASIN_PATTERN = /^[A-Z0-9]{10}$/u;

/** Whether any of `names` appears in `text` as a whole normalized phrase. */
function namesBrandPhrase(
  text: string,
  names: readonly (string | null | undefined)[],
): boolean {
  const haystack = ` ${brandNameKey(text)} `;
  return names.some((name) => {
    const key = name ? brandNameKey(name) : "";
    return (
      key.length >= MIN_BRAND_PHRASE_LENGTH && haystack.includes(` ${key} `)
    );
  });
}

const sellerNames = (seller: Pick<SellerVendorRef, "name" | "aliases">) => [
  seller.name,
  ...(seller.aliases ?? []),
];

function normalizeAsin(value: string): string | null {
  const upper = value.trim().toUpperCase();
  return ASIN_PATTERN.test(upper) ? upper : null;
}

function urlAsin(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return amazonAsin(url);
  } catch {
    return null;
  }
}

const sourcedKey = (id: SourcedIdentifier) =>
  `${id.source}\u0000${id.externalId.toUpperCase()}`;

function pushSourced(
  into: Map<string, SourcedIdentifier>,
  source: string | null | undefined,
  externalId: string | null | undefined,
) {
  const cleanSource = source?.trim().toLowerCase();
  const cleanId = externalId?.trim();
  if (!cleanSource || !cleanId) return;
  const entry = { source: cleanSource, externalId: cleanId };
  into.set(sourcedKey(entry), entry);
}

/**
 * Deterministic structured identity of one order line, without database
 * access: explicit fields win; the title only fills model (when exactly one
 * model token remains), color and size. The seller is a brand only when the
 * title names it, so a multi-brand retailer never stamps its own name.
 */
export function extractOrderLineStructuredFields(
  line: OrderLineIdentityInput,
  seller?: Pick<SellerVendorRef, "name" | "aliases" | "issuerSource"> | null,
): OrderLineStructuredFields {
  const explicitBrand = line.brand?.trim() || null;
  const sellerNamedInTitle =
    seller != null && namesBrandPhrase(line.title, sellerNames(seller));
  const brandName =
    explicitBrand ?? (sellerNamedInTitle && seller ? seller.name : null);
  const brandForText = brandName ?? seller?.name ?? null;

  const titleWithoutBrand = stripBrandFromText(
    stripBrandFromText(line.title, brandName),
    seller?.name,
  );
  const model =
    line.model?.trim() || extractUnambiguousTitleModel(titleWithoutBrand);
  const color =
    line.color?.trim() ||
    extractColorFromText(line.title, brandForText).color ||
    null;
  const explicitSize = line.size?.trim() || null;
  const titleSize = explicitSize ? null : extractSizeFromText(line.title);
  const size = explicitSize ?? titleSize?.size ?? null;
  const sizeSystem = explicitSize
    ? line.sizeSystem?.trim() || null
    : (titleSize?.sizeSystem ?? null);

  const gtins = new Set<string>();
  const asins = new Set<string>();
  const manufacturerParts = new Map<string, SourcedIdentifier>();
  const issuerSkus = new Map<string, SourcedIdentifier>();
  for (const id of line.externalIds ?? []) {
    if (id.kind === GTIN_KIND) {
      const gtin = normalizeGtin(id.externalId.trim());
      if (gtin) gtins.add(gtin);
    } else if (id.kind === "asin") {
      const asin = normalizeAsin(id.externalId);
      if (asin) asins.add(asin);
    } else if (id.kind === "manufacturer_part") {
      pushSourced(manufacturerParts, id.source, id.externalId);
    } else if (id.kind === "retailer_sku") {
      pushSourced(issuerSkus, id.source, id.externalId);
    }
  }
  const sku = line.sku?.trim() || null;
  const skuGtin = sku ? normalizeGtin(sku) : null;
  if (skuGtin) gtins.add(skuGtin);
  const asin = urlAsin(line.productUrl);
  if (asin) asins.add(asin);
  if (sku && !skuGtin) {
    pushSourced(issuerSkus, seller?.issuerSource, sku);
  }

  return {
    explicitBrand,
    sellerNamedInTitle,
    brandName,
    model,
    color,
    size,
    sizeSystem,
    gtins: [...gtins],
    asins: [...asins],
    manufacturerParts: [...manufacturerParts.values()],
    issuerSkus: [...issuerSkus.values()],
  };
}

/**
 * {@link extractOrderLineStructuredFields} plus Brand resolution: an explicit
 * brand binds only when it names exactly one live Vendor (by name or alias);
 * without one, the seller binds only when the title names it.
 */
export async function extractOrderLineStructuredIdentity(
  db: Database,
  line: OrderLineIdentityInput,
  sellerVendor?: SellerVendorRef | null,
): Promise<OrderLineStructuredIdentity> {
  const fields = extractOrderLineStructuredFields(line, sellerVendor);
  let brandId: VendorId | null = null;
  let brandName = fields.brandName;
  if (fields.explicitBrand) {
    const rows = await getDb(db)
      .select({ id: vendor.id, name: vendor.name })
      .from(vendor)
      .where(and(notDeleted(vendor), vendorNamedSql(fields.explicitBrand)))
      .limit(2);
    const [only] = rows;
    if (rows.length === 1 && only) {
      brandId = only.id;
      brandName = only.name;
    }
  } else if (fields.sellerNamedInTitle && sellerVendor) {
    brandId = sellerVendor.id;
    brandName = sellerVendor.name;
  }

  return {
    ...fields,
    brandName,
    brandId,
  };
}

// ---------------------------------------------------------------------------
// Proven match evaluation (pure)
// ---------------------------------------------------------------------------

export type ProvenIdentityFields = VerifiedProductIdentifiers & {
  name?: string | null;
  aliases?: readonly string[] | null;
  brandId?: string | null;
  /** Used only to keep brand words out of title-derived color/flavor. */
  brandName?: string | null;
  categoryId?: string | null;
  model?: string | null;
  color?: string | null;
  size?: string | null;
  sizeSystem?: string | null;
  fit?: string | null;
  /** Stated on a stored Product. Omit for evidence that doesn't carry them. */
  attributes?: Readonly<Record<string, string>> | null;
  /** The stored Product's effective profile, which names its variant attributes. */
  ratingProfile?: ProductRatingProfileKey | null;
};

/** Stored columns a proof needs to tell apart variants that share a barcode. */
export const productVariantColumns = {
  attributes: product.attributes,
  ratingProfile: effectiveFieldSql<ProductRatingProfileKey | null>(
    "productCategory",
    "ratingProfile",
    { id: sql`"Product"."categoryId"` },
  ),
};

const VARIANT_UNSTATED = "unstated variant";

/**
 * Whether a stored Product is one variant (say, a vintage) of something `evidence`
 * names without saying which. Its barcode or SKU may be printed on them all.
 */
export function leavesVariantUnstated(
  evidence: Pick<ProvenIdentityFields, "name" | "aliases" | "attributes">,
  stored: Pick<ProvenIdentityFields, "attributes" | "ratingProfile">,
): boolean {
  if (evidence.attributes || !stored.attributes) return false;
  const words = (text: string) =>
    ` ${text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim()} `;
  const named = identityNames(evidence).map(words);
  return variantAttributeKeys(ratingProfileFor(stored.ratingProfile)).some(
    (key) => {
      const value = stored.attributes?.[key];
      return (
        value !== undefined && !named.some((n) => n.includes(words(value)))
      );
    },
  );
}

export type ProvenIdentityMatch = {
  proven: boolean;
  /** Non-null only when `proven`. */
  basis: ProductIdentityProvenBasis | null;
  /** Kind-prefixed identifier (or `model / color / size`) that proved it. */
  matchedIdentifier: string | null;
  /** A hard brand, category, model, color, size, quantity or flavor conflict. */
  variantConflict: boolean;
  /** Proven but for {@link leavesVariantUnstated}: ask which variant it is. */
  variantUnstated: boolean;
  /** Human-readable conflict labels, without entity identifiers. */
  conflicts: string[];
};

const identityNames = (fields: ProvenIdentityFields): string[] =>
  [fields.name, ...(fields.aliases ?? [])]
    .map((entry) => entry?.trim() ?? "")
    .filter((entry) => entry.length > 0);

const nameKeys = (fields: ProvenIdentityFields) =>
  new Set(identityNames(fields).map(brandNameKey).filter(Boolean));

function identityColor(fields: ProvenIdentityFields) {
  const structured = normalizeColorValue(fields.color);
  if (structured.color) return structured;
  return extractColorFromText(
    identityNames(fields).join(" "),
    fields.brandName,
  );
}

function identitySize(fields: ProvenIdentityFields) {
  const structured = normalizeSizeValue(fields.size, fields.sizeSystem);
  if (structured.size) return structured;
  return extractSizeFromText(identityNames(fields).join(" "));
}

const hasApparelSignals = (fields: ProvenIdentityFields) =>
  Boolean(fields.fit?.trim()) ||
  normalizeSizeSystem(fields.sizeSystem) !== null ||
  (Boolean(fields.size?.trim()) && !isNetQuantityText(fields.size));

const netQuantitiesOf = (fields: ProvenIdentityFields) =>
  extractNetQuantities([
    ...identityNames(fields),
    isNetQuantityText(fields.size) ? fields.size : null,
  ]);

const flavorQualifiersOf = (fields: ProvenIdentityFields) =>
  extractVariantQualifiers(
    identityNames(fields).map((name) =>
      stripBrandFromText(name, fields.brandName),
    ),
  );

const canonicalGtins = (values: readonly string[] | undefined) =>
  new Set((values ?? []).flatMap((value) => normalizeGtin(value.trim()) ?? []));
const canonicalAsins = (values: readonly string[] | undefined) =>
  new Set((values ?? []).flatMap((value) => normalizeAsin(value) ?? []));
const canonicalSourced = (values: readonly SourcedIdentifier[] | undefined) => {
  const out = new Map<string, SourcedIdentifier>();
  for (const value of values ?? []) {
    pushSourced(out, value.source, value.externalId);
  }
  return out;
};

/** Bucket candidate pairs with the same normalization as the proof check. */
export function* verifiedIdentifierBucketKeys(
  identifiers: VerifiedProductIdentifiers | undefined,
) {
  for (const gtin of canonicalGtins(identifiers?.gtins)) yield `gtin:${gtin}`;
  for (const asin of canonicalAsins(identifiers?.asins)) yield `asin:${asin}`;
  for (const part of canonicalSourced(identifiers?.manufacturerParts).keys())
    yield `manufacturer_part:${part}`;
  for (const sku of canonicalSourced(identifiers?.issuerSkus).keys())
    yield `retailer_sku:${sku}`;
}

const firstShared = <T>(
  left: Iterable<T>,
  right: { has(value: T): boolean },
) => {
  for (const value of left) if (right.has(value)) return value;
  return null;
};

function sharedIdentifier(
  a: ProvenIdentityFields,
  b: ProvenIdentityFields,
  sharedGtin: string | null,
): {
  basis: Exclude<ProductIdentityProvenBasis, "brand_model_color_size">;
  matchedIdentifier: string;
  barcode: boolean;
} | null {
  if (sharedGtin) {
    return {
      basis: "gtin",
      matchedIdentifier: `${GTIN_KIND}:${sharedGtin}`,
      barcode: true,
    };
  }
  const asin = firstShared(canonicalAsins(a.asins), canonicalAsins(b.asins));
  if (asin) {
    return {
      basis: "exact_variant_id",
      matchedIdentifier: `asin:${asin}`,
      barcode: true,
    };
  }
  const aParts = canonicalSourced(a.manufacturerParts);
  const bParts = canonicalSourced(b.manufacturerParts);
  const part = firstShared(aParts.keys(), bParts);
  if (part) {
    const entry = aParts.get(part)!;
    return {
      basis: "exact_variant_id",
      matchedIdentifier: `manufacturer_part:${entry.source}:${entry.externalId}`,
      barcode: false,
    };
  }
  const aSkus = canonicalSourced(a.issuerSkus);
  const bSkus = canonicalSourced(b.issuerSkus);
  const sku = firstShared(aSkus.keys(), bSkus);
  // An issuer SKU is reused across a retailer's catalog over time, so it
  // proves identity only when the names agree too.
  if (sku && firstShared(nameKeys(a), nameKeys(b))) {
    const entry = aSkus.get(sku)!;
    return {
      basis: "exact_variant_id",
      matchedIdentifier: `retailer_sku:${entry.source}:${entry.externalId}`,
      barcode: false,
    };
  }
  return null;
}

function structuredMatch(
  a: ProvenIdentityFields,
  b: ProvenIdentityFields,
): string | null {
  if (!a.brandId || !b.brandId || a.brandId !== b.brandId) return null;
  const model = normalizeProvenModel(a.model);
  if (!model || model !== normalizeProvenModel(b.model)) return null;
  const aColor = normalizeExactColor(a.color);
  const bColor = normalizeExactColor(b.color);
  if (!aColor || aColor !== bColor) {
    return null;
  }
  const aSize = normalizeSizeValue(a.size, a.sizeSystem);
  const bSize = normalizeSizeValue(b.size, b.sizeSystem);
  if (!aSize.size || compareNormalizedSize(aSize, bSize) !== "same") {
    return null;
  }
  return `${a.model?.trim()} / ${a.color?.trim()} / ${a.size?.trim()}`;
}

function explicitShadeOrCompoundColorConflict(
  aRaw: string | null | undefined,
  bRaw: string | null | undefined,
): boolean {
  const aExact = normalizeExactColor(aRaw);
  const bExact = normalizeExactColor(bRaw);
  if (!aExact || !bExact || aExact === bExact) return false;
  // Reversed or different explicit compound colorways ("black/white" vs "white/black").
  if (aExact.includes("/") && bExact.includes("/")) {
    return true;
  }
  // Both explicitly specify shade modifiers that disagree ("light blue" vs "dark blue").
  const aMods = explicitColorModifiers(aExact);
  const bMods = explicitColorModifiers(bExact);
  if (aMods.size > 0 && bMods.size > 0) {
    const sameMods =
      aMods.size === bMods.size && [...aMods].every((mod) => bMods.has(mod));
    if (!sameMods) return true;
  }
  return false;
}

function identityConflicts(
  a: ProvenIdentityFields,
  b: ProvenIdentityFields,
  barcodeMatch: boolean,
  gtinConflict: boolean,
): string[] {
  const conflicts: string[] = [];
  if (gtinConflict) {
    conflicts.push("GTIN");
  }
  if (a.brandId && b.brandId && a.brandId !== b.brandId) {
    conflicts.push("brand");
  }
  if (a.categoryId && b.categoryId && a.categoryId !== b.categoryId) {
    conflicts.push("category");
  }
  const aModel = normalizeProvenModel(a.model);
  const bModel = normalizeProvenModel(b.model);
  if (aModel && bModel && aModel !== bModel) conflicts.push("model");
  const aFit = normalizeFit(a.fit);
  const bFit = normalizeFit(b.fit);
  if (aFit && bFit && aFit !== bFit) conflicts.push("fit");
  // Variants can share a barcode, and an unstated value may be either one.
  if (leavesVariantUnstated(a, b) || leavesVariantUnstated(b, a))
    conflicts.push(VARIANT_UNSTATED);
  const [aStated, bStated] = [a.attributes, b.attributes];
  if (aStated && bStated) {
    const differs = (key: string) =>
      aStated[key]?.trim().toLowerCase() !== bStated[key]?.trim().toLowerCase();
    if (Object.keys({ ...aStated, ...bStated }).some(differs))
      conflicts.push("attributes");
  }

  // Barcodes and ASINs already encode variant identity, pack size, and flavor;
  // never let noisy title-scraped words ("Black Beans", "Small Parts") veto them.
  const aColor = barcodeMatch ? normalizeColorValue(a.color) : identityColor(a);
  const bColor = barcodeMatch ? normalizeColorValue(b.color) : identityColor(b);
  if (
    compareNormalizedColor(aColor, bColor) === "different" ||
    explicitShadeOrCompoundColorConflict(a.color, b.color)
  ) {
    conflicts.push("color");
  }
  const aSize = barcodeMatch
    ? normalizeSizeValue(a.size, a.sizeSystem)
    : identitySize(a);
  const bSize = barcodeMatch
    ? normalizeSizeValue(b.size, b.sizeSystem)
    : identitySize(b);
  if (compareNormalizedSize(aSize, bSize) === "different") {
    conflicts.push("size");
  }
  if (!barcodeMatch) {
    if (
      compareNetQuantities(netQuantitiesOf(a), netQuantitiesOf(b)) ===
      "different"
    ) {
      conflicts.push("net quantity");
    }
    if (
      !hasApparelSignals(a) &&
      !hasApparelSignals(b) &&
      compareVariantQualifiers(flavorQualifiersOf(a), flavorQualifiersOf(b)) ===
        "different"
    ) {
      conflicts.push("flavor");
    }
  }
  return conflicts;
}

/**
 * Whether two identities are deterministically the same Product. Never
 * consults an LLM, title similarity, or visual similarity. Symmetric.
 */
export function evaluateProvenIdentityMatch(
  incoming: ProvenIdentityFields,
  candidate: ProvenIdentityFields,
): ProvenIdentityMatch {
  const aGtins = canonicalGtins(incoming.gtins);
  const bGtins = canonicalGtins(candidate.gtins);
  const sharedGtin = firstShared(aGtins, bGtins);
  const gtinConflict =
    aGtins.size > 0 && bGtins.size > 0 && sharedGtin === null;
  const identifier = sharedIdentifier(incoming, candidate, sharedGtin);
  const conflicts = identityConflicts(
    incoming,
    candidate,
    identifier?.barcode ?? false,
    gtinConflict,
  );
  const variantConflict = conflicts.length > 0;
  if (variantConflict) {
    return {
      proven: false,
      basis: null,
      matchedIdentifier: null,
      variantConflict,
      variantUnstated:
        conflicts.every((conflict) => conflict === VARIANT_UNSTATED) &&
        (identifier !== null || structuredMatch(incoming, candidate) !== null),
      conflicts,
    };
  }
  if (identifier) {
    return {
      proven: true,
      basis: identifier.basis,
      matchedIdentifier: identifier.matchedIdentifier,
      variantConflict,
      variantUnstated: false,
      conflicts,
    };
  }
  const structured = structuredMatch(incoming, candidate);
  return structured
    ? {
        proven: true,
        basis: "brand_model_color_size",
        matchedIdentifier: structured.slice(0, 200),
        variantConflict,
        variantUnstated: false,
        conflicts,
      }
    : {
        proven: false,
        basis: null,
        matchedIdentifier: null,
        variantConflict,
        variantUnstated: false,
        conflicts,
      };
}

/**
 * A grouping key for basis 3: equal keys are candidates for a
 * `brand_model_color_size` proof (confirm with
 * {@link evaluateProvenIdentityMatch}). Null unless all four are present.
 */
export function provenStructuredKey(
  input: Pick<
    ProvenIdentityFields,
    "brandId" | "model" | "color" | "size" | "sizeSystem"
  >,
): string | null {
  const model = normalizeProvenModel(input.model);
  const color = normalizeExactColor(input.color);
  const size = normalizeSizeValue(input.size, input.sizeSystem);
  if (!input.brandId || !model || !color || !size.size) return null;
  return [input.brandId, model, color, size.size].join("|");
}

// ---------------------------------------------------------------------------
// Catalog lookup
// ---------------------------------------------------------------------------

export type ProvenProductQuery = ProvenIdentityFields & {
  excludeProductIds?: readonly string[];
};

export type ProvenProductMatch = {
  productId: ProductId;
  shortcode: string;
  name: string;
  basis: ProductIdentityProvenBasis;
  matchedIdentifier: string | null;
};

export type ProvenProductLookup = {
  status: "unique" | "ambiguous" | "none";
  /** Non-null when one Product is proven and there is no unstated variant. */
  winner: ProvenProductMatch | null;
  matches: ProvenProductMatch[];
};

const PROVEN_IDENTIFIER_KINDS = [
  GTIN_KIND,
  "asin",
  "manufacturer_part",
  "retailer_sku",
] as const;

const PROVEN_IDENTIFIER_KIND_SET: ReadonlySet<string> = new Set(
  PROVEN_IDENTIFIER_KINDS,
);

/** Sort proven matches by basis strength for display. */
const BASIS_PRECEDENCE: readonly ProductIdentityProvenBasis[] = [
  "gtin",
  "exact_variant_id",
  "brand_model_color_size",
];

const productIdentityColumns = {
  id: product.id,
  shortcode: product.shortcode,
  name: product.name,
  aliases: product.aliases,
  brandId: product.brandId,
  brandName: vendor.name,
  categoryId: product.categoryId,
  model: product.model,
  color: product.color,
  size: product.size,
  fit: product.fit,
  ...productVariantColumns,
};

function identifierLookupConditions(query: ProvenProductQuery): SQL[] {
  const conditions: SQL[] = [];
  const gtins = [...canonicalGtins(query.gtins)];
  if (gtins.length > 0) {
    conditions.push(
      and(
        eq(entityExternalId.kind, GTIN_KIND),
        inArray(entityExternalId.externalId, gtins),
      )!,
    );
  }
  const asins = [...canonicalAsins(query.asins)];
  if (asins.length > 0) {
    conditions.push(
      and(
        eq(entityExternalId.kind, "asin"),
        inArray(sql`upper(${entityExternalId.externalId})`, asins),
      )!,
    );
  }
  const sourced = (
    kind: "manufacturer_part" | "retailer_sku",
    values: readonly SourcedIdentifier[] | undefined,
  ) => {
    for (const value of canonicalSourced(values).values()) {
      conditions.push(
        and(
          eq(entityExternalId.kind, kind),
          eq(entityExternalId.source, value.source),
          sql`upper(${entityExternalId.externalId}) = ${value.externalId.toUpperCase()}`,
        )!,
      );
    }
  };
  sourced("manufacturer_part", query.manufacturerParts);
  sourced("retailer_sku", query.issuerSkus);
  return conditions;
}

/**
 * Every live Product proven to be `query`, over the whole household catalog
 * (no truncation): exact identifier rows first, then same-Brand Products
 * with a recorded model, color and size. `winner` is set only when exactly
 * one Product is proven across all bases and the query names the variant.
 * Competing proof or an unstated variant makes the verdict ambiguous.
 */
export async function findProvenProducts(
  db: Database,
  query: ProvenProductQuery,
): Promise<ProvenProductLookup> {
  const client = getDb(db);
  const excluded = new Set(query.excludeProductIds ?? []);
  const candidateIds = new Set<string>();

  const idConditions = identifierLookupConditions(query);
  if (idConditions.length > 0) {
    const rows = await client
      .select({ entityId: entityExternalId.entityId })
      .from(entityExternalId)
      .where(
        and(
          eq(entityExternalId.entityKind, "product"),
          notDeleted(entityExternalId),
          or(...idConditions),
        ),
      );
    for (const row of rows) candidateIds.add(row.entityId);
  }

  type CandidateRow = Awaited<
    ReturnType<typeof selectProductIdentityRows>
  >[number];
  const candidates = new Map<string, CandidateRow>();
  if (candidateIds.size > 0) {
    for (const row of await selectProductIdentityRows(
      client,
      inArray(
        product.id,
        [...candidateIds].map((id) => parseEntityId("product", id)),
      ),
    )) {
      candidates.set(row.id, row);
    }
  }

  if (query.brandId && provenStructuredKey(query)) {
    for (const row of await selectProductIdentityRows(
      client,
      and(
        eq(product.brandId, parseEntityId("vendor", query.brandId)),
        isNotNull(product.model),
        isNotNull(product.color),
        isNotNull(product.size),
      )!,
    )) {
      candidates.set(row.id, row);
    }
  }

  for (const id of excluded) candidates.delete(id);
  if (candidates.size === 0) {
    return { status: "none", winner: null, matches: [] };
  }

  const identifiers = await loadVerifiedIdentifiers(
    client,
    [...candidates.values()].map((row) => row.id),
  );

  const matches: ProvenProductMatch[] = [];
  let variantUnstated = false;
  for (const row of candidates.values()) {
    const evaluation = evaluateProvenIdentityMatch(query, {
      ...row,
      ...identifiers.get(row.id),
    });
    variantUnstated ||= evaluation.variantUnstated;
    if (!evaluation.proven || !evaluation.basis) continue;
    matches.push({
      productId: row.id,
      shortcode: row.shortcode,
      name: row.name,
      basis: evaluation.basis,
      matchedIdentifier: evaluation.matchedIdentifier,
    });
  }
  matches.sort(
    (left, right) =>
      BASIS_PRECEDENCE.indexOf(left.basis) -
        BASIS_PRECEDENCE.indexOf(right.basis) ||
      left.shortcode.localeCompare(right.shortcode),
  );

  // One domain uniqueness rule: any competing proven Product at any basis
  // makes the verdict ambiguous instead of silently picking one winner.
  if (matches.length === 1 && !variantUnstated) {
    return { status: "unique", winner: matches[0]!, matches };
  }
  if (matches.length > 0 || variantUnstated) {
    return { status: "ambiguous", winner: null, matches };
  }
  return { status: "none", winner: null, matches: [] };
}

/** Of these Products, the ones that are a variant `evidence` never names. */
export async function findUnstatedVariants(
  db: Database,
  evidence: Pick<ProvenIdentityFields, "name" | "aliases" | "attributes">,
  productIds: readonly ProductId[],
): Promise<Set<ProductId>> {
  if (productIds.length === 0) return new Set();
  const rows = await getDb(db)
    .select({ id: product.id, ...productVariantColumns })
    .from(product)
    .where(inArray(product.id, [...productIds]));
  return new Set(
    rows.flatMap((row) =>
      leavesVariantUnstated(evidence, row) ? [row.id] : [],
    ),
  );
}

type DbClient = ReturnType<typeof getDb>;

async function selectProductIdentityRows(client: DbClient, where: SQL) {
  return client
    .select(productIdentityColumns)
    .from(product)
    .leftJoin(vendor, and(eq(vendor.id, product.brandId), notDeleted(vendor)))
    .where(and(notDeleted(product), where));
}

/** Group raw `EntityExternalId` rows into verified identifier sets by Product id. */
export function groupVerifiedIdentifiers(
  rows: readonly {
    entityId: string;
    source: string;
    kind: string;
    externalId: string;
  }[],
): Map<string, Required<VerifiedProductIdentifiers>> {
  const out = new Map<
    string,
    {
      gtins: string[];
      asins: string[];
      manufacturerParts: SourcedIdentifier[];
      issuerSkus: SourcedIdentifier[];
    }
  >();
  for (const row of rows) {
    if (!PROVEN_IDENTIFIER_KIND_SET.has(row.kind)) continue;
    let entry = out.get(row.entityId);
    if (!entry) {
      entry = { gtins: [], asins: [], manufacturerParts: [], issuerSkus: [] };
      out.set(row.entityId, entry);
    }
    if (row.kind === GTIN_KIND) entry.gtins.push(row.externalId);
    else if (row.kind === "asin") entry.asins.push(row.externalId);
    else if (row.kind === "manufacturer_part") {
      entry.manufacturerParts.push({
        source: row.source,
        externalId: row.externalId,
      });
    } else {
      entry.issuerSkus.push({ source: row.source, externalId: row.externalId });
    }
  }
  return out;
}

/** Verified identifiers of live Products, keyed by Product id. */
export async function loadVerifiedIdentifiers(
  client: DbClient,
  productIds: readonly ProductId[],
): Promise<Map<string, Required<VerifiedProductIdentifiers>>> {
  if (productIds.length === 0) return new Map();
  const rows = await client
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
        inArray(entityExternalId.entityId, [...productIds]),
        inArray(entityExternalId.kind, [...PROVEN_IDENTIFIER_KINDS]),
        notDeleted(entityExternalId),
      ),
    );
  return groupVerifiedIdentifiers(rows);
}
