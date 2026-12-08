/**
 * Pure recipe-text normalization shared by the browser cookbook worker, the
 * client, and the server import/parse/resolve paths. No server or framework
 * dependencies: everything here is plain string work.
 */
import type { Extraction } from "@cubby/recipebridge/cookbook";

const collapseWhitespace = (value: string): string =>
  value.trim().replace(/\s+/gu, " ");

// ---------------------------------------------------------------------------
// Recipe names
// ---------------------------------------------------------------------------

/** Connector words kept lowercase inside a title-cased phrase. */
const SMALL_WORDS = new Set([
  "a",
  "an",
  "and",
  "as",
  "at",
  "but",
  "by",
  "for",
  "from",
  "in",
  "into",
  "nor",
  "of",
  "off",
  "on",
  "onto",
  "or",
  "out",
  "over",
  "per",
  "the",
  "to",
  "up",
  "via",
  "with",
  "à",
  "au",
  "aux",
  "de",
  "des",
  "du",
  "en",
  "et",
  "la",
  "le",
  "les",
  "con",
  "y",
  "e",
  "di",
  "da",
  "al",
  "alla",
]);

/** Upper-case tokens kept verbatim when an ALL-CAPS title is re-cased. */
const ACRONYMS = new Set([
  "BBQ",
  "BLT",
  "PB",
  "DIY",
  "IPA",
  "NYC",
  "LA",
  "UK",
  "US",
  "USA",
  "XO",
  "MSG",
  "EVOO",
  "GF",
  "DF",
  "II",
  "III",
  "IV",
  "VI",
  "VII",
  "VIII",
  "IX",
  "XI",
  "XII",
]);

const WORD_RE = /[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}\p{N}]+)*/gu;
/** Separators that open a phrase wherever they appear between two words. */
const PHRASE_BREAK_RE = /[:—–/]/u;
/** Separators that open a phrase only when they touch the next word. */
const PHRASE_OPENER_RE = /[([“"‘]$/u;

const capitalize = (word: string): string =>
  word.slice(0, 1) + word.slice(1).toLowerCase();

type WordContext = {
  readonly phraseStart: boolean;
  readonly last: boolean;
  readonly next: string;
};

const recaseWord = (word: string, ctx: WordContext): string => {
  const apostrophe = word.search(/['’]/u);
  if (apostrophe > 0) {
    const head = word.slice(0, apostrophe);
    const mark = word.slice(apostrophe, apostrophe + 1);
    const tail = word.slice(apostrophe + 1);
    const headLower = head.toLowerCase();
    // French elision (`d’Amandes`, `l’Orange`): article lowercase mid-phrase.
    if ((headLower === "d" || headLower === "l") && tail.length > 1) {
      return `${ctx.phraseStart ? head : headLower}${mark}${capitalize(tail)}`;
    }
    // Irish patronymic (`O’Brien`).
    if (headLower === "o" && tail.length > 1) {
      return `${head}${mark}${capitalize(tail)}`;
    }
    // Possessive / contraction (`René’s`, `S’mores`).
    return `${capitalize(head)}${mark}${tail.toLowerCase()}`;
  }

  const lower = word.toLowerCase();
  // `LA` is both an acronym and the French article; only a hyphenated or
  // stand-alone `LA` reads as the city.
  if (word === "LA") {
    if (ctx.next.startsWith("-") || (ctx.phraseStart && ctx.last)) return word;
  } else if (ACRONYMS.has(word)) {
    return word;
  }
  if (!ctx.phraseStart && !ctx.last && SMALL_WORDS.has(lower)) return lower;
  return capitalize(word);
};

const titleCaseAllCaps = (title: string): string => {
  const matches = [...title.matchAll(WORD_RE)];
  let out = "";
  let cursor = 0;
  matches.forEach((match, index) => {
    const start = match.index;
    const word = match[0];
    const separator = title.slice(cursor, start);
    const nextStart = matches[index + 1]?.index ?? title.length;
    const next = title.slice(start + word.length, nextStart);
    const phraseStart =
      index === 0 ||
      PHRASE_BREAK_RE.test(separator) ||
      PHRASE_OPENER_RE.test(separator);
    out +=
      separator +
      recaseWord(word, {
        phraseStart,
        last: index === matches.length - 1,
        next,
      });
    cursor = start + word.length;
  });
  return out + title.slice(cursor);
};

/**
 * Canonical recipe display name. Trims and collapses whitespace runs so EPUB
 * and PDF line wraps never mint duplicates, and re-cases ALL-CAPS cookbook
 * headings (`SABLÉ COOKIES` → `Sablé Cookies`). Any title containing a
 * lowercase letter is kept as written.
 *
 * Invariant: `normalizeRecipeName(s).toLowerCase() === normalizeTitle(s)`, so
 * the JS key and {@link normalizeTitle}'s SQL twin stay identical.
 */
export const normalizeRecipeName = (title: string): string => {
  const collapsed = collapseWhitespace(title);
  if (!collapsed) return "";
  if (!/\p{Lu}/u.test(collapsed) || /\p{Ll}/u.test(collapsed)) {
    return collapsed;
  }
  const recased = titleCaseAllCaps(collapsed);
  // Locale-sensitive case maps (final sigma, dotted I) can break the
  // lowercase invariant; keep the heading verbatim rather than drift the key.
  return recased.toLowerCase() === collapsed.toLowerCase()
    ? recased
    : collapsed;
};

/** Case/whitespace-insensitive recipe-title key. */
export const normalizeTitle = (title: string): string =>
  collapseWhitespace(title).toLowerCase();

// ---------------------------------------------------------------------------
// Baker's-percentage tables
// ---------------------------------------------------------------------------

const TABLE_HEADER_LABELS = new Set([
  "baker's %",
  "bakers %",
  "baker's percentage",
  "bakers percentage",
  "percentage",
  "%",
  "weight",
  "weights",
  "volume",
  "measure",
  "measures",
  "ingredient",
  "ingredients",
  "flour",
  "flours",
  "additions",
  "addition",
  "quantity",
  "qty",
  "amount",
  "amounts",
  "total",
  "totals",
  "notes",
  "note",
  "ratio",
  "hydration",
  "grams",
  "g",
  "ounces",
  "oz",
  "metric",
  "us",
  "imperial",
]);

const normalizeHeaderCell = (cell: string): string =>
  cell
    .toLowerCase()
    .replace(/[’‘`]/gu, "'")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/\s*\((?:g|%)\)$/u, "")
    .trim();

/**
 * A pipe-delimited table header row (`FLOUR | BAKER’S % | WEIGHT`) that EPUB
 * extraction emits as if it were an ingredient line.
 */
export const isCookbookTableHeaderLine = (rawLine: string): boolean => {
  if (!rawLine.includes("|")) return false;
  const cells = rawLine
    .split("|")
    .map((cell) => cell.trim())
    .filter(Boolean);
  if (cells.length < 2) return false;
  return cells.every(
    (cell) =>
      !/\d/u.test(cell) && TABLE_HEADER_LABELS.has(normalizeHeaderCell(cell)),
  );
};

const BAKERS_LABEL = "baker['’`]?s?\\s*(?:%|percent(?:age)?)";
const PERCENT_VALUE = String.raw`\d+(?:[.,]\d+)?\s*%`;
const TRAILING_PERCENT_COLUMN_RE = new RegExp(
  String.raw`\s*\|\s*(?:${BAKERS_LABEL}\s*:?\s*(?:${PERCENT_VALUE})?|${PERCENT_VALUE})\s*$`,
  "iu",
);

/**
 * Strip trailing pipe-delimited baker's-percentage columns:
 * `WATER (850 g) | BAKER’S %: 85%` → `WATER (850 g)`. A `%` outside a pipe
 * column (`2% milk`, `(70%)`) is ingredient text and stays.
 */
export const stripBakersPercentColumns = (rawLine: string): string => {
  let line = rawLine;
  for (;;) {
    const next = line.replace(TRAILING_PERCENT_COLUMN_RE, "");
    if (next === line) break;
    line = next;
  }
  if (line === rawLine) return rawLine;
  const stripped = line.trim();
  return stripped.length > 0 ? stripped : rawLine;
};

/**
 * Pipe-delimited table metadata that must never become an Ingredient name or
 * alias.
 */
export const isPipeTableMetadata = (value: string): boolean =>
  value.includes("|") ||
  /\bbaker['’`]?s?\s*(?:%|percent(?:age)?)/iu.test(value);

// ---------------------------------------------------------------------------
// EPUB-glued mixed fractions
// ---------------------------------------------------------------------------

const GLUED_FRACTION_RE =
  /(?<![\d.,])([1-9])(1\/2|1\/3|2\/3|1\/4|3\/4|1\/8|3\/8|5\/8|7\/8)(?![\d/])/gu;

const KITCHEN_UNIT = [
  "cups?",
  "c",
  "tbsps?",
  "tbs",
  "tablespoons?",
  "tsps?",
  "teaspoons?",
  "t",
  "fl\\.?\\s*oz",
  "oz",
  "ounces?",
  "lbs?",
  "pounds?",
  "pints?",
  "pts?",
  "quarts?",
  "qts?",
  "gallons?",
  "gals?",
  "ml",
  "l",
  "liters?",
  "litres?",
  "g",
  "grams?",
  "kg",
  "sticks?",
  "inch(?:es)?",
  "in",
  "cm",
  "cans?",
  "cloves?",
  "slices?",
  "bunch(?:es)?",
  "sprigs?",
  "stalks?",
  "heads?",
  "loaf",
  "loaves",
  "sheets?",
  "pieces?",
  "packages?",
  "pkgs?",
  "bags?",
  "jars?",
  "bottles?",
  "pinch(?:es)?",
  "dash(?:es)?",
  "small",
  "medium",
  "large",
].join("|");

const FOLLOWED_BY_UNIT_RE = new RegExp(
  String.raw`^(?:\s+|-)(?:${KITCHEN_UNIT})(?![\p{L}\p{N}])`,
  "iu",
);
const AFTER_EQUIVALENT_SLASH_RE = /(?:^|[^\p{L}])(?:g|kg|ml|l|oz|lbs?)\/$/iu;
const AT_QUANTITY_START_RE =
  /(?:^\s*(?:[-•*·–—]\s*|\(\s*)?|(?:^|\s)(?:plus|and|to|or)\s+|[-–—]\s*)$/iu;

/**
 * Re-split EPUB-glued mixed fractions (`11/2 cups` → `1 1/2 cups`). Only a
 * reduced kitchen fraction glued to one whole digit qualifies, and only when a
 * unit follows, a metric equivalent slash precedes, or it opens a quantity;
 * ratios (`90/10`, `16/20`, `50/50`) and dates stay untouched.
 */
export const unglueEpubMixedFractions = (rawLine: string): string =>
  rawLine.replace(
    GLUED_FRACTION_RE,
    (match, whole: string, fraction: string, offset: number) => {
      const before = rawLine.slice(0, offset);
      const after = rawLine.slice(offset + match.length);
      const corroborated =
        FOLLOWED_BY_UNIT_RE.test(after) ||
        AFTER_EQUIVALENT_SLASH_RE.test(before) ||
        AT_QUANTITY_START_RE.test(before);
      return corroborated ? `${whole} ${fraction}` : match;
    },
  );

/** Clean one ingredient line's source text before it is parsed or stored. */
export const normalizeIngredientLine = (rawLine: string): string =>
  collapseWhitespace(
    unglueEpubMixedFractions(stripBakersPercentColumns(rawLine)),
  );

// ---------------------------------------------------------------------------
// Cookbook extraction tree
// ---------------------------------------------------------------------------

/**
 * Normalize every recipe item of an extracted book tree: re-case ALL-CAPS
 * names, drop baker's-% table header rows, and clean each ingredient line's
 * `raw`. The structured `parsed` snapshot is left as extracted; the server
 * re-parses any line whose `parsed.raw` no longer matches.
 */
export const normalizeCookbookExtraction = (
  extraction: Extraction,
): Extraction => ({
  ...extraction,
  cookbook: {
    ...extraction.cookbook,
    chapters: extraction.cookbook.chapters.map((chapter) => ({
      ...chapter,
      items: chapter.items.map((item) =>
        item.kind === "recipe"
          ? {
              ...item,
              name: normalizeRecipeName(item.name),
              sections: item.sections.map((section) => ({
                ...section,
                ingredients: section.ingredients
                  .filter((line) => !isCookbookTableHeaderLine(line.raw))
                  .map((line) => ({
                    ...line,
                    raw: normalizeIngredientLine(line.raw),
                  })),
              })),
            }
          : item,
      ),
    })),
  },
});
