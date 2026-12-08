/**
 * Cubby-owned recipe-text normalization shared by the browser cookbook worker,
 * the client, and the server import/resolve paths. Ingredient-line parsing and
 * cleanup belong to the Rust parser (`wasm.normalize_ingredient_line`).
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
// Ingredient alias guard
// ---------------------------------------------------------------------------

/**
 * Pipe-delimited table metadata that must never become an Ingredient name or
 * alias. The Rust parser strips these columns from lines it reads; this guards
 * the DB boundary against any other writer (LLM repair, arbitrary callers).
 */
export const isPipeTableMetadata = (value: string): boolean =>
  value.includes("|") ||
  /\bbaker['’`]?s?\s*(?:%|percent(?:age)?)/iu.test(value);

// ---------------------------------------------------------------------------
// Cookbook extraction tree
// ---------------------------------------------------------------------------

/**
 * Re-case ALL-CAPS recipe names across an extracted book tree. Ingredient
 * lines need no cleanup here: `cookbook-wasm` already drops table header rows
 * and splits glued fractions, and the parser strips baker's-% columns.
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
          ? { ...item, name: normalizeRecipeName(item.name) }
          : item,
      ),
    })),
  },
});
