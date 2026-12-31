/** Maximum length for a Product's stored size label across Web, Apple, and imports. */
export const SIZE_LABEL_MAX = 120;

/** One-tap leading scale chips offered by size editors on Web and Apple (ADR 0040). */
export const SIZE_SCALE_CHIPS = [
  "US",
  "US W",
  "US M",
  "EU",
  "IT",
  "UK",
] as const;
export type SizeScaleChip = (typeof SIZE_SCALE_CHIPS)[number];

/** Prefix for exact-label InventoryShelf size facet values so free text can never collide with `@unknown`/`@all`. */
const SIZE_FACET_VALUE_PREFIX = "size:";

const CLASSIFICATION_SYSTEMS = new Set(["alpha", "letter", "numeric", "waist"]);

const CANONICAL_SYSTEM_LABEL: Readonly<Record<string, string>> = {
  us: "US",
  usa: "US",
  "us w": "US W",
  "us women": "US W",
  "us womens": "US W",
  "us m": "US M",
  "us men": "US M",
  "us mens": "US M",
  eu: "EU",
  eur: "EU",
  it: "IT",
  ita: "IT",
  uk: "UK",
  fr: "FR",
  fra: "FR",
  au: "AU",
  aus: "AU",
  de: "DE",
  jp: "JP",
  jpn: "JP",
  cm: "CM",
};

const SCALE_ALIAS_GROUP: Readonly<Record<string, string>> = {
  us: "(?:us|usa)",
  eu: "(?:eu|eur)",
  it: "(?:it|ita)",
  fr: "(?:fr|fra)",
  au: "(?:au|aus)",
  jp: "(?:jp|jpn)",
};

function escapeRegExp(value: string): string {
  return value.replace(/[.^$*+?()[\]{}|\\]/gu, "\\$&");
}

function scalePatternFor(canonicalSystem: string): string {
  const lower = canonicalSystem.toLowerCase();
  return SCALE_ALIAS_GROUP[lower] ?? escapeRegExp(lower);
}

const LEADING_SCALE_RE =
  /^(us\s+[wm](?=\s+\S|\s*[:#-])|usa|us|eur|eu|ita|it|uk|fra|fr|aus|au|de|jpn|jp|cm)(?=\s|$|[:#-])/i;

function canonicalScalePrefix(raw: string): string {
  const collapsed = raw.trim().replace(/\s+/gu, " ");
  const key = collapsed.toLowerCase();
  return CANONICAL_SYSTEM_LABEL[key] ?? collapsed;
}

/**
 * Fold legacy `(size, sizeSystem)` pairs into one canonical size label.
 * Matches `20261231042730_retire_product_size_system/migration.sql` exactly so
 * migration, historical undo snapshot projection, and retained import readers
 * agree on every edge case.
 */
export function combineLegacySize(
  rawSize: string | null | undefined,
  rawSizeSystem: string | null | undefined,
): string | null {
  const size = rawSize?.trim() ?? "";
  const sysRaw = rawSizeSystem?.trim() ?? "";
  if (!sysRaw) return size || null;
  if (CLASSIFICATION_SYSTEMS.has(sysRaw.toLowerCase())) {
    return size || null;
  }
  const system = canonicalScalePrefix(sysRaw);
  if (!size) return system;

  const pattern = scalePatternFor(system);
  const leadingRe = new RegExp(`^${pattern}(?:\\s|$|[:#-])`, "i");
  const trailingRe = new RegExp(`\\s+${pattern}$`, "i");
  const normalizedSize = size.replace(/\s+/gu, " ");
  if (leadingRe.test(normalizedSize) || trailingRe.test(normalizedSize)) {
    return size;
  }
  return `${system} ${size}`;
}

/**
 * Match a leading scale chip on an editable size string.
 * Disambiguates clothing `US M` (scale `US`, size `M`) from shoe `US M 9.5`
 * (scale `US M`, size `9.5`) and from an empty-field prefix `"US M "` (trailing
 * space right after tapping the `US M` chip).
 */
function matchEditableLeadingScale(
  raw: string,
): { canonical: string; rest: string } | null {
  const leadingTrimmed = raw.trimStart();
  const trimmed = leadingTrimmed.trimEnd();
  if (!trimmed) return null;

  // Bare two-word chip with trailing space (just tapped on empty field) or `US W` alone.
  const bareTwoWord = leadingTrimmed.match(/^(us\s+m\s+|us\s+w\s*)$/iu);
  if (bareTwoWord) {
    return {
      canonical: canonicalScalePrefix(trimmed),
      rest: "",
    };
  }

  const match = trimmed.match(LEADING_SCALE_RE);
  if (!match) return null;
  const canonical = canonicalScalePrefix(match[1]!);
  const rest = trimmed.slice(match[0].length).replace(/^[:#\s-]+/u, "");
  return { canonical, rest };
}

/** Which quick-scale chip currently prefixes `value`, if any. */
export function activeSizeScaleChip(
  value: string | null | undefined,
): SizeScaleChip | null {
  if (!value) return null;
  const matched = matchEditableLeadingScale(value);
  if (!matched) return null;
  return SIZE_SCALE_CHIPS.find((chip) => chip === matched.canonical) ?? null;
}

/**
 * Apply or toggle a leading scale chip on an editable size string without
 * discarding widths, fractions, clothing size `M`, or secondary parts.
 */
export function applySizeScaleChip(
  current: string,
  scale: SizeScaleChip,
): string {
  const matched = matchEditableLeadingScale(current);
  if (matched) {
    if (matched.canonical === scale) {
      return matched.rest;
    }
    return matched.rest ? `${scale} ${matched.rest}` : `${scale} `;
  }
  const trimmed = current.trim();
  return trimmed ? `${scale} ${trimmed}` : `${scale} `;
}

/** Conservative exact-label key (collapses outer/inner whitespace and case only; never converts scales). */
export function normalizeSizeFacetKey(
  value: string | null | undefined,
): string | null {
  const collapsed = value?.trim().replace(/\s+/gu, " ") ?? "";
  return collapsed ? collapsed.toLowerCase() : null;
}

/** Encode an exact size label for InventoryShelf facet wire values without sentinel collisions. */
export function encodeSizeFacetValue(
  value: string | null | undefined,
): string | null {
  const key = normalizeSizeFacetKey(value);
  return key ? `${SIZE_FACET_VALUE_PREFIX}${key}` : null;
}

/** Decode an encoded size facet filter value, returning null for sentinels like `@unknown`. */
export function decodeSizeFacetValue(value: string): string | null {
  if (!value.startsWith(SIZE_FACET_VALUE_PREFIX)) return null;
  const key = normalizeSizeFacetKey(
    value.slice(SIZE_FACET_VALUE_PREFIX.length),
  );
  return key;
}

const ALPHA_RANK: Readonly<Record<string, number>> = {
  xxxs: 1,
  "3xs": 1,
  xxs: 2,
  "2xs": 2,
  "extra extra small": 2,
  xs: 3,
  "x-small": 3,
  "extra small": 3,
  pxs: 3.1,
  s: 4,
  sm: 4,
  small: 4,
  ps: 4.1,
  "s/p": 4.1,
  m: 5,
  med: 5,
  medium: 5,
  pm: 5.1,
  l: 6,
  lg: 6,
  large: 6,
  pl: 6.1,
  xl: 7,
  "x-large": 7,
  "extra large": 7,
  pxl: 7.1,
  xxl: 8,
  "2xl": 8,
  "xx-large": 8,
  "extra extra large": 8,
  xxxl: 9,
  "3xl": 9,
  "xxx-large": 9,
  "4xl": 10,
  os: 20,
  osfa: 20,
  "one size": 20,
  onesize: 20,
  "free size": 20,
  f: 20,
};

const SCALE_ORDER: Readonly<Record<string, number>> = {
  alpha: 1,
  numeric: 2,
  us: 3,
  "us w": 4,
  "us m": 5,
  eu: 6,
  it: 7,
  uk: 8,
  fr: 9,
  au: 10,
  de: 11,
  jp: 12,
  cm: 13,
  m: 14,
  w: 15,
  waist: 16,
  bra: 17,
};

export type SizeSortKey = {
  readonly group: string;
  readonly groupOrder: number;
  readonly primary: number;
  readonly secondary: number;
};

function expandShoeFractions(raw: string): string {
  return raw
    .replaceAll("½", ".5")
    .replaceAll("¼", ".25")
    .replaceAll("¾", ".75")
    .replace(/(\d+)\s+1\/2\b/gu, "$1.5")
    .replace(/(\d+)\s+1\/4\b/gu, "$1.25")
    .replace(/(\d+)\s+3\/4\b/gu, "$1.75");
}

/**
 * True when text looks like a shoe/clothing size token that would otherwise be
 * misread as a physical length or fraction (e.g. `7.5 M` as metres, `EU 38/39` as 38÷39).
 */
export function isApparelShoeSizeText(raw: string | null | undefined): boolean {
  const cleaned = expandShoeFractions(
    (raw ?? "")
      .trim()
      .replace(/^(?:size|sz)\s*[:#-]?\s*/iu, "")
      .replace(/\s+/gu, " "),
  );
  if (!cleaned) return false;
  // Shoe width suffix: e.g. "7.5 M", "9.5 D", "8 Wide", "10 EE".
  // Keep lowercase metric lengths like "2 m" / "1.5 m" free for physical length parsers:
  // a bare `<num> m` only counts as shoe width M when `M` is uppercase or scale-prefixed.
  if (
    /^(?:us\s+[wm]|us|uk)\s+(?:[1-9]|1[0-9]|20)(?:\.[05])?\s*(?:[mdbw]|2e|4e|e{1,3}|wide|narrow|regular)$/iu.test(
      cleaned,
    ) ||
    /^(?:[1-9]|1[0-9]|20)(?:\.[05])?\s*(?:M|[dbwDBW]|2[eE]|4[eE]|[eE]{1,3}|[wW]ide|[nN]arrow|[rR]egular)$/u.test(
      cleaned,
    )
  ) {
    return true;
  }
  // Scaled shoe/clothing size or range: "EU 38/39", "IT 38", "38 IT", "UK 6", "US 7.5", "FR 34", "M 9.5 / W 10.5"
  if (
    /^(?:us\s+[wm]|usa|us|eur|eu|ita|it|uk|fra|fr|aus|au|de|jpn|jp)\s*[:#-]?\s*\d{1,2}(?:\.\d+)?(?:\s*\/\s*\d{1,2}(?:\.\d+)?)?/iu.test(
      cleaned,
    ) ||
    /^\d{1,2}(?:\.\d+)?\s+(?:usa|us|eur|eu|ita|it|uk|fra|fr|aus|au|de|jpn|jp)$/iu.test(
      cleaned,
    ) ||
    /^[mw]\s*\d{1,2}(?:\.\d+)?(?:\s*\/\s*[mw]\s*\d{1,2}(?:\.\d+)?)?$/iu.test(
      cleaned,
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Parse a deterministic sort key for an apparel/shoe size label without
 * converting across systems. Returns null for non-apparel or free-form values.
 */
export function parseSizeSortKey(
  raw: string | null | undefined,
): SizeSortKey | null {
  const expanded = expandShoeFractions((raw ?? "").trim());
  const firstPart = expanded.split(/\s*\/\s*/u)[0]?.trim() ?? "";
  if (!firstPart) return null;
  const cleaned = firstPart
    .replace(/^(?:size|sz)\s*[:#-]?\s*/iu, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) return null;

  // Alpha (including S/P, XS/S first half, One Size)
  const lower = cleaned.toLowerCase();
  const alphaDirect = ALPHA_RANK[lower];
  if (alphaDirect !== undefined) {
    return {
      group: "alpha",
      groupOrder: SCALE_ORDER.alpha!,
      primary: alphaDirect,
      secondary: 0,
    };
  }

  // Bra (e.g. 34D, 32DD)
  const bra = cleaned.match(/^(\d{2})\s*([a-g]{1,3})$/iu);
  if (bra) {
    const band = Number(bra[1]);
    const cupStr = bra[2]!.toUpperCase();
    const cup =
      (cupStr.charCodeAt(0) - 64) * 10 +
      (cupStr.length > 1 ? cupStr.length : 0);
    return {
      group: "bra",
      groupOrder: SCALE_ORDER.bra!,
      primary: band,
      secondary: cup,
    };
  }

  // Waist x length (32x30, 31 X 30, W32 L30, L30-W34, 30R, W33)
  const wl =
    cleaned.match(/^w?(\d{2})\s*[x×/\s-]\s*l?(\d{2})$/iu) ??
    cleaned.match(/^l(\d{2})\s*[x×/\s-]\s*w(\d{2})$/iu);
  if (wl) {
    const isLengthFirst = /^l\d/iu.test(cleaned);
    const waist = Number(isLengthFirst ? wl[2] : wl[1]);
    const inseam = Number(isLengthFirst ? wl[1] : wl[2]);
    return {
      group: "waist",
      groupOrder: SCALE_ORDER.waist!,
      primary: waist,
      secondary: inseam,
    };
  }
  const waistSingle = cleaned.match(/^w(\d{2})$/iu);
  if (waistSingle) {
    const inches = Number(waistSingle[1]);
    if (inches >= 24 && inches <= 48) {
      return {
        group: "waist",
        groupOrder: SCALE_ORDER.waist!,
        primary: inches,
        secondary: 0,
      };
    }
  }
  const waistRise = cleaned.match(/^(\d{2})\s*([srlt])$/iu);
  if (waistRise) {
    const riseOrder = { s: 1, r: 2, l: 3, t: 4 }[
      waistRise[2]!.toLowerCase() as "s" | "r" | "l" | "t"
    ];
    return {
      group: "waist",
      groupOrder: SCALE_ORDER.waist!,
      primary: Number(waistRise[1]),
      secondary: riseOrder,
    };
  }

  // Leading scale + number (US 7.5, US W 7.5 M, EU 38, IT 37.5, UK 6, FR 34, AU 6)
  const prefixed = cleaned.match(
    /^(us\s+[wm]|usa|us|eur|eu|ita|it|uk|fra|fr|aus|au|de|jpn|jp|cm)\s*[:#-]?\s*(\d{1,3}(?:\.\d+)?)(?:\s*(?:[mdbw]|2e|4e|e{1,3}|wide|narrow|regular))?$/iu,
  );
  if (prefixed) {
    const scale = canonicalScalePrefix(prefixed[1]!).toLowerCase();
    return {
      group: scale,
      groupOrder: SCALE_ORDER[scale] ?? 50,
      primary: Number(prefixed[2]),
      secondary: 0,
    };
  }

  // Trailing scale (38 IT, 34 FR, 48 IT)
  const suffixed = cleaned.match(
    /^(\d{1,3}(?:\.\d+)?)\s+(usa|us|eur|eu|ita|it|uk|fra|fr|aus|au|de|jpn|jp)$/iu,
  );
  if (suffixed) {
    const scale = canonicalScalePrefix(suffixed[2]!).toLowerCase();
    return {
      group: scale,
      groupOrder: SCALE_ORDER[scale] ?? 50,
      primary: Number(suffixed[1]),
      secondary: 0,
    };
  }

  // Men's / Women's compact shoe prefix (M8, M9.5, M 9.5, W 10.5)
  const mw = cleaned.match(/^([mw])\s*(\d{1,2}(?:\.\d+)?)$/iu);
  if (mw) {
    const scale = mw[1]!.toLowerCase();
    return {
      group: scale,
      groupOrder: SCALE_ORDER[scale] ?? 50,
      primary: Number(mw[2]),
      secondary: 0,
    };
  }

  // Plain numeric (optionally with shoe width M/D/B/W/EE/Wide/Narrow/Regular)
  const numeric = cleaned.match(
    /^(\d{1,3}(?:\.\d+)?)(?:\s*(?:[mdbw]|2e|4e|e{1,3}|wide|narrow|regular))?$/iu,
  );
  if (numeric) {
    return {
      group: "numeric",
      groupOrder: SCALE_ORDER.numeric!,
      primary: Number(numeric[1]),
      secondary: 0,
    };
  }

  return null;
}

/** Deterministic comparator for exact-label size lists (facets, filters, Product Versions). */
export function compareSizeLabels(a: string, b: string): number {
  const ka = parseSizeSortKey(a);
  const kb = parseSizeSortKey(b);
  if (ka && kb) {
    if (ka.groupOrder !== kb.groupOrder) return ka.groupOrder - kb.groupOrder;
    if (ka.primary !== kb.primary) return ka.primary - kb.primary;
    if (ka.secondary !== kb.secondary) return ka.secondary - kb.secondary;
  } else if (ka) {
    return -1;
  } else if (kb) {
    return 1;
  }
  return a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
}
