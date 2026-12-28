import { extractNetQuantities } from "~/domains/product/server/repo/product-identity-variant-guards";

const TITLE_STOP_WORDS = new Set([
  "an",
  "as",
  "at",
  "by",
  "of",
  "on",
  "or",
  "to",
  "the",
  "and",
  "for",
  "with",
  "from",
  "pack",
  "item",
  "order",
  "purchase",
  "qty",
]);

const TITLE_UNIT_TOKENS = new Set([
  "oz",
  "fl",
  "ml",
  "lb",
  "lbs",
  "kg",
  "mg",
  "qt",
  "pt",
  "ct",
  "pk",
  "pc",
  "pcs",
  "ea",
  "in",
  "ft",
  "cm",
  "mm",
  "gb",
  "tb",
  "mb",
  "count",
  "size",
  "xxs",
  "xs",
  "xl",
  "xxl",
  "xxxl",
]);

// Fold internal apostrophes between letters ("Men's" -> "mens") so possessives
// tolerate benign apostrophe punctuation without leaking a standalone "s" token
// that could match size "S".
const INTERNAL_APOSTROPHE_RE = /(?<=[\p{L}\p{M}])['\u2019](?=\p{L})/gu;

// Keep a separator between digits inside the token, including in a model
// number. A leading decimal separator must start at a word boundary.
// Preserve the spelling: guessing whether a comma means thousands or a
// decimal could conflate distinct measurements.
const TITLE_TOKEN_RE =
  /(?:[\p{L}\p{N}]|(?<![\p{L}\p{M}\p{N}.,])\.(?=\p{Nd}))(?:[\p{L}\p{M}\p{N}]|(?<=\p{Nd})[.,/](?=\p{Nd}))*/gu;

export function extractTitleEvidenceTokens(text: string): string[] {
  const normalized = text
    .normalize("NFC")
    .toLowerCase()
    .replace(INTERNAL_APOSTROPHE_RE, "");
  return normalized.match(TITLE_TOKEN_RE) ?? [];
}

export function titleEvidenceTokenSet(text: string): Set<string> {
  return new Set(extractTitleEvidenceTokens(text));
}

/**
 * Automatic Product evidence requires every substantive title token (words,
 * colors, sizes, numbers, decimals, and units) to be corroborated by the
 * observed token set, while allowing benign punctuation/case and stop words
 * and rejecting generic-only or unit/size-only titles.
 */
export function tokenSetCorroboratesTitle(
  tokenSet: ReadonlySet<string>,
  title: string,
): boolean {
  let hasAnchor = false;
  for (const token of extractTitleEvidenceTokens(title)) {
    if (TITLE_STOP_WORDS.has(token)) continue;
    if (!tokenSet.has(token)) return false;
    const word = token.replace(/^[\p{N}.,/]+/u, "");
    if (
      !TITLE_UNIT_TOKENS.has(word) &&
      !TITLE_STOP_WORDS.has(word) &&
      /\p{L}.*\p{L}/u.test(word)
    ) {
      hasAnchor = true;
    }
  }
  return hasAnchor;
}

const PACKAGING_OR_UNIT =
  /^(?:pack(?:age|et)?|piece|bundle|box|carton|case|bag|pouch|bottle|can|jar|tube|roll|pair|set|dozen|(?:milli|centi|kilo|mega|giga|tera)?(?:liter|litre|meter|metre|gram|byte|watt)|ounce|fluid|pound|gallon|quart|pint|inch|feet|foot|yard|small|medium|large)$/u;

/** The words of a title that say what it is: no size, unit, packaging or
 * number. */
const titleWords = (title: string) =>
  extractTitleEvidenceTokens(title.normalize("NFD").replace(/\p{M}/gu, ""))
    .map((token) =>
      token
        .replace(/^[\p{N}.,/]+/u, "")
        .replace(/(?<=x|[cs]h|ss)es$|(?<!s)s$/u, ""),
    )
    .filter(
      (word) =>
        /\p{L}{2}/u.test(word) &&
        !TITLE_STOP_WORDS.has(word) &&
        !TITLE_UNIT_TOKENS.has(word) &&
        !PACKAGING_OR_UNIT.test(word),
    );

/** Whether a name ends in dots, as one that was cut short does. */
export const isCut = (name: string) => /(?:\.{2}|\u2026)\s*$/u.test(name);

/** Whether a name is whole and says what the thing is, in more than one such
 * word, unlike "Shirt" or "Online order". */
export const isFullName = (name: string) =>
  !isCut(name) && new Set(titleWords(name)).size > 1;

/** Whether two names have at least one such word in common. */
export function sharesTitleWord(title: string, name: string): boolean {
  const words = new Set(titleWords(name));
  return titleWords(title).some((word) => words.has(word));
}

/** Whether a name has the first such word of the title. */
export function hasFirstWord(title: string, name: string): boolean {
  const [first] = titleWords(title);
  return !first || titleWords(name).includes(first);
}

const NUMBER_OR_SIZE =
  /((?:(?!x)\p{L}+)?\d+(?:[.,/]\d+)*\+?)(?=[\s-]*((?!x\b(?!\s*\d))\p{L}*))|(?<![\p{L}\p{N}'’]|\d\s)(?:(?:(?:x|extra)[\s-]*)*(?:small|large|[sl])|medium|m)(?![\p{L}\p{N}'’])/gu;

/** Each letter size, and each number with what it counts or measures. Any other
 * word after a number is one of the title's own. */
const amounts = (text: string) => {
  const found = text
    .toLowerCase()
    .replace(/\b(?:pack|box|case|set|bag|carton)\s+of\s+(\d+)/gu, "$1 pack")
    .replace(/\bfl(?:uid|\.)?\s*(?=o)/gu, "")
    .replace(/\b([2-5])x(?=-?(?:large|small|[sl])\b)/gu, (_, times) =>
      "x".repeat(Number(times)),
    );
  return [...found.matchAll(NUMBER_OR_SIZE)].map(
    ([size, number, word = ""]) => {
      if (!number)
        return size
          .replace(/extra/gu, "x")
          .replace(/[\s-]|(?<=s)mall|(?<=l)arge|(?<=m)edium/gu, "");
      const [known] = extractNetQuantities([`${number} ${word}`]);
      if (known) return `${known[0]} ${known[1][0]?.toPrecision(3)}`;
      const isOther = TITLE_STOP_WORDS.has(word) || titleWords(word).length;
      const unit = word.replace(/^inch(?:es)?$/u, "in").replace(/s$/u, "");
      return isOther ? number : `${number} ${unit}`.trim();
    },
  );
};

/** Whether an item and a record each have a letter size, or a number, that the
 * other lacks. One that only says less is no difference. Beside its title an
 * item has just what a size label names, numbers with a unit, and a letter size
 * without other words. */
export function amountsDiffer(title: string, said: string[], record: string) {
  const beside = said.flatMap((part) =>
    amounts(part).filter(
      (it) =>
        /^\W*size\b/iu.test(part) ||
        (/\d/u.test(it) ? it.includes(" ") : !titleWords(part).length),
    ),
  );
  const [its, known] = [[...amounts(title), ...beside], amounts(record)];
  return [/\d/u, /^\D+$/u].some((kind) => {
    const adds = (all: string[], to: string[]) =>
      all.some((it) => kind.test(it) && !to.includes(it));
    return adds(its, known) && adds(known, its);
  });
}

/** Whether a title can be of the Product with this name and the same code. It
 * has every number and size of the name, and most of its words. It may lack one
 * only if it has no other word that could stand for it. */
export function titleHasProduct(title: string, name: string): boolean {
  const said = titleWords(title);
  const words = [...new Set(titleWords(name))];
  const missing = words.filter((word) => !said.includes(word));
  const printed = amounts(title);
  return (
    missing.length * 2 < words.length &&
    (!missing.length || said.every((word) => words.includes(word))) &&
    amounts(name).every((amount) => printed.includes(amount))
  );
}

/** Whether a title is of the Product with this name when nothing else says so.
 * It also has no word the name lacks: "Oat Rings Honey" is no "Oat Rings". */
export const namesAgree = (title: string, name: string) => {
  const words = new Set(titleWords(name));
  return (
    titleHasProduct(title, name) &&
    titleWords(title).every((word) => words.has(word))
  );
};

// A base name can occur verbatim inside an accessory or bundle name.
// Extra descriptive terms on either side require review.
export function matchesProductTitles(
  observed: ReadonlySet<string>,
  titles: readonly string[],
): boolean {
  return titles.every((title) => {
    if (!tokenSetCorroboratesTitle(observed, title)) return false;
    const expected = titleEvidenceTokenSet(title);
    for (const token of observed) {
      if (!TITLE_STOP_WORDS.has(token) && !expected.has(token)) return false;
    }
    return true;
  });
}
