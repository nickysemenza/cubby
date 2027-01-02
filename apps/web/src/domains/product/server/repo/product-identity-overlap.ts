/**
 * The relevance gate shared by Product candidate lookups: a candidate counts
 * only with an exact identifier, or by sharing distinctive identity words
 * beyond the brand and generic packaging/size/color qualifiers — one when the
 * brand matches, two otherwise.
 */

const STOPWORDS = new Set(["the", "and", "for", "size", "unconfirmed"]);

export const PRODUCT_NON_IDENTITY_QUALIFIERS = new Set([
  // Connectors
  "with",
  "from",
  "into",
  "onto",
  "per",
  "via",
  "non",
  // Generic packaging and quantity nouns
  "pack",
  "packs",
  "piece",
  "pieces",
  "set",
  "sets",
  "kit",
  "kits",
  "pair",
  "pairs",
  "count",
  "box",
  "bag",
  "jar",
  "bottle",
  "can",
  "tube",
  "roll",
  "sheet",
  "sheets",
  "bundle",
  "combo",
  "case",
  "cans",
  "bottles",
  "bars",
  "bags",
  "boxes",
  "jars",
  "pcs",
  "single",
  "double",
  "triple",
  "multi",
  "mixed",
  "assorted",
  "variety",
  "refill",
  "replacement",
  // Generic sizes and units
  "sizes",
  "small",
  "medium",
  "large",
  "mini",
  "micro",
  "compact",
  "tall",
  "short",
  "wide",
  "narrow",
  "long",
  "inch",
  "inches",
  "foot",
  "feet",
  "ounce",
  "ounces",
  "pound",
  "pounds",
  "lbs",
  "fluid",
  "gal",
  "gallons",
  "quarts",
  "pints",
  "gram",
  "grams",
  "liter",
  "liters",
  "gallon",
  "quart",
  "pint",
  // Generic colors and finishes
  "black",
  "white",
  "gray",
  "grey",
  "blue",
  "red",
  "green",
  "yellow",
  "orange",
  "purple",
  "pink",
  "brown",
  "beige",
  "tan",
  "navy",
  "cream",
  "ivory",
  "clear",
  "transparent",
  "silver",
  "gold",
  "bronze",
  "chrome",
  "matte",
  "glossy",
  "natural",
  "dark",
  "light",
  "warm",
  "cool",
  "bright",
  // Generic marketing qualifiers
  "new",
  "original",
  "classic",
  "standard",
  "regular",
  "extra",
  "ultra",
  "super",
  "plus",
  "pro",
  "lite",
  "max",
  "style",
  "color",
  "colour",
  "type",
  "edition",
  "version",
  "model",
  "item",
  "product",
  "grade",
  "heavy",
  "duty",
  "low",
  "high",
  "soft",
  "hard",
  "pure",
  "organic",
  "fresh",
]);

/** Splits compact vendor titles like `ForgeWearMenPocketShirtBlackSmall`. */
export function splitCamelCase(value: string): string {
  return value
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
}

export function productIdentityWords(value: string): Set<string> {
  const spaced = splitCamelCase(value);
  return new Set(
    spaced
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length > 2 && !/^[0-9]+$/.test(word))
      .filter((word) => !STOPWORDS.has(word)),
  );
}

/** Distinctive identity words excluding brand tokens and generic qualifiers. */
export function productDistinctiveWords(
  value: string,
  brandName?: string | null,
): Set<string> {
  const brandWords = brandName
    ? productIdentityWords(brandName)
    : new Set<string>();
  return new Set(
    [...productIdentityWords(value)].filter(
      (word) =>
        !brandWords.has(word) && !PRODUCT_NON_IDENTITY_QUALIFIERS.has(word),
    ),
  );
}

export function productIdentityOverlap(
  wanted: { name: string; brandName: string | null; brandId?: string | null },
  candidate: {
    name: string;
    brandName?: string | null;
    brandId?: string | null;
    model?: string | null;
    aliases?: readonly string[];
    exactIdentifier?: boolean;
  },
) {
  const words = productIdentityWords(
    [candidate.name, candidate.model, ...(candidate.aliases ?? [])]
      .filter(Boolean)
      .join(" "),
  );
  const wantedWords = productIdentityWords(wanted.name);
  const brandWords = wanted.brandName
    ? productIdentityWords(wanted.brandName)
    : new Set<string>();
  const shared = [...wantedWords].filter((word) => words.has(word));
  const sharedIdentity = shared.filter(
    (word) =>
      !brandWords.has(word) && !PRODUCT_NON_IDENTITY_QUALIFIERS.has(word),
  );
  const normalizedWanted = wanted.name.trim().toLowerCase();
  const exactName =
    normalizedWanted.length > 0 &&
    [candidate.name, ...(candidate.aliases ?? [])].some(
      (entry) => entry.trim().toLowerCase() === normalizedWanted,
    );
  // Display-name equality retrieves candidates but cannot establish identity.
  const brandMatch =
    wanted.brandId != null && candidate.brandId === wanted.brandId;
  const brandConflict =
    wanted.brandId != null &&
    candidate.brandId != null &&
    candidate.brandId !== wanted.brandId;
  return {
    shared,
    sharedIdentity,
    brandMatch,
    relevant:
      !!candidate.exactIdentifier ||
      (!brandConflict &&
        (exactName || sharedIdentity.length >= (brandMatch ? 1 : 2))),
  };
}
