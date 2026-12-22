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

/** Whether two names have at least one such word in common. */
export function sharesTitleWord(title: string, name: string): boolean {
  const words = new Set(titleWords(name));
  return titleWords(title).some((word) => words.has(word));
}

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
