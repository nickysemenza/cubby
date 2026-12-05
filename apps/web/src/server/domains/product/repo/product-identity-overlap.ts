/**
 * The relevance gate shared by Product candidate lookups: a candidate counts
 * only with an exact identifier, or by sharing distinctive identity words
 * beyond the brand and generic packaging/size/color qualifiers — one when the
 * brand matches, two otherwise.
 */

const NON_IDENTITY_WORDS = new Set([
  // Connectors
  "the",
  "and",
  "for",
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
  "size",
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
  "unconfirmed",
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
export function productIdentityWords(value: string): Set<string> {
  const spaced = value.replace(/([a-z])([A-Z])/g, "$1 $2");
  return new Set(
    spaced
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length > 2 && !/^[0-9]+$/.test(word))
      .filter((word) => !NON_IDENTITY_WORDS.has(word)),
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
  const brandWords = wanted.brandName
    ? productIdentityWords(wanted.brandName)
    : new Set<string>();
  const shared = [...productIdentityWords(wanted.name)].filter((word) =>
    words.has(word),
  );
  const sharedIdentity = shared.filter((word) => !brandWords.has(word));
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
      (!brandConflict && sharedIdentity.length >= (brandMatch ? 1 : 2)),
  };
}
