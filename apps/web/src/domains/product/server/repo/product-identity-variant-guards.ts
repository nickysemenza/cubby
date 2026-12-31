/**
 * Text-derived variant guards for Product identity convergence: declared net
 * quantity (mass, volume, pack count) and flavor/scent/variant qualifiers.
 * Two titles can share nearly every word yet name different consumables
 * (`4.5 lb` vs `15 lb`, `Original` vs `Blueberry`); these guards report a
 * `different` relation only when both sides explicitly declare a value and
 * neither side's declarations are covered by the other's.
 */

type VariantRelation = "same" | "different" | "unknown";

/** Canonical quantity dimensions: grams, milliliters, or a unit count keyed by its noun. */
type QuantityDimension = "mass" | "volume" | `count:${string}`;

export type NetQuantities = ReadonlyMap<QuantityDimension, readonly number[]>;

/** Relative difference tolerated between continuous quantities (label rounding). */
const CONTINUOUS_QUANTITY_TOLERANCE = 0.05;

const GRAMS_PER_OUNCE = 28.349_523_125;
const ML_PER_FLUID_OUNCE = 29.573_529_562_5;

const INTEGER = String.raw`(?:\d{1,3}(?:,\d{3})+|\d+)`;
const UNICODE_FRACTIONS: Readonly<Record<string, number>> = {
  "¼": 0.25,
  "½": 0.5,
  "¾": 0.75,
  "⅓": 1 / 3,
  "⅔": 2 / 3,
  "⅛": 0.125,
  "⅜": 0.375,
  "⅝": 0.625,
  "⅞": 0.875,
};
const FRACTION_GLYPH = `[${Object.keys(UNICODE_FRACTIONS).join("")}]`;
const NUMBER = String.raw`((?:\d+\s+)?\d+[/⁄]\d+|(?:\d+\s*)?${FRACTION_GLYPH}|${INTEGER}(?:\.\d+)?|\.\d+)`;
/** Quantities must start at a number boundary so model codes like `B12` do not parse. */
const NUMBER_START = String.raw`(?<![a-z\d.]|\d[,/⁄])`;
/** Units end at a word boundary that also excludes digits (`W32 L30` is not 32 liters). */
const UNIT_END = String.raw`(?![a-z\d])`;

type ContinuousUnit = {
  pattern: string;
  dimension: "mass" | "volume";
  factor: number;
  /** Bare `oz` is printed for both net weight and fluid volume. */
  ambiguousOunce?: boolean;
};

// Ordered longest-first so `fl oz` wins over `oz` and `kg`/`mg` over `g`.
const CONTINUOUS_UNITS: readonly ContinuousUnit[] = [
  {
    pattern: String.raw`fl\.?\s*oz|fluid\s+ounces?`,
    dimension: "volume",
    factor: ML_PER_FLUID_OUNCE,
  },
  {
    pattern: String.raw`oz|ounces?`,
    dimension: "mass",
    factor: GRAMS_PER_OUNCE,
    ambiguousOunce: true,
  },
  { pattern: String.raw`lbs?|pounds?`, dimension: "mass", factor: 453.592_37 },
  { pattern: String.raw`kgs?|kilograms?`, dimension: "mass", factor: 1000 },
  { pattern: String.raw`mg|milligrams?`, dimension: "mass", factor: 0.001 },
  { pattern: String.raw`mcg|micrograms?`, dimension: "mass", factor: 1e-6 },
  { pattern: String.raw`g|grams?`, dimension: "mass", factor: 1 },
  {
    pattern: String.raw`ml|milliliters?|millilitres?`,
    dimension: "volume",
    factor: 1,
  },
  {
    pattern: String.raw`l|liters?|litres?|ltr`,
    dimension: "volume",
    factor: 1000,
  },
  {
    pattern: String.raw`qts?|quarts?`,
    dimension: "volume",
    factor: 946.352_946,
  },
  {
    pattern: String.raw`gal|gals|gallons?`,
    dimension: "volume",
    factor: 3785.411_784,
  },
  {
    pattern: String.raw`pts?|pints?`,
    dimension: "volume",
    factor: 473.176_473,
  },
];

const CONTINUOUS_UNIT_PATTERN = CONTINUOUS_UNITS.map(
  (unit) => `(?:${unit.pattern})`,
).join("|");

/** Generic pack-count nouns compare with each other. */
const PACK_COUNT_NOUNS = String.raw`ct|cnt|count|pk|packs?|pcs?|pieces?`;

/** Container nouns are compared only against the same noun (`6 rolls` vs `120 sheets` never conflict). */
const CONTAINER_COUNT_NOUNS: Readonly<Record<string, string>> = {
  can: "can",
  cans: "can",
  bottle: "bottle",
  bottles: "bottle",
  bar: "bar",
  bars: "bar",
  bag: "bag",
  bags: "bag",
  box: "box",
  boxes: "box",
  pod: "pod",
  pods: "pod",
  capsule: "capsule",
  capsules: "capsule",
  tablet: "tablet",
  tablets: "tablet",
  softgel: "softgel",
  softgels: "softgel",
  gummy: "gummy",
  gummies: "gummy",
  roll: "roll",
  rolls: "roll",
  sheet: "sheet",
  sheets: "sheet",
  wipe: "wipe",
  wipes: "wipe",
  pouch: "pouch",
  pouches: "pouch",
  packet: "packet",
  packets: "packet",
  stick: "stick",
  sticks: "stick",
  jar: "jar",
  jars: "jar",
  tube: "tube",
  tubes: "tube",
  pair: "pair",
  pairs: "pair",
  serving: "serving",
  servings: "serving",
};

const CONTAINER_NOUN_PATTERN = Object.keys(CONTAINER_COUNT_NOUNS)
  .sort((left, right) => right.length - left.length)
  .join("|");

const MULTIPACK_RE = new RegExp(
  String.raw`${NUMBER_START}(${INTEGER})\s*[x×]\s*${NUMBER}\s*-?\s*(${CONTINUOUS_UNIT_PATTERN})${UNIT_END}`,
  "gi",
);
const TRAILING_MULTIPACK_RE = new RegExp(
  String.raw`${NUMBER_START}${NUMBER}\s*-?\s*(${CONTINUOUS_UNIT_PATTERN})${UNIT_END}\s*[x×]\s*(${INTEGER})(?![\d.])(?!\s*-?\s*(?:${CONTINUOUS_UNIT_PATTERN})${UNIT_END})`,
  "gi",
);
const PACK_OF_RE = new RegExp(
  String.raw`\b(?:pack|box|case|set|bag|carton|bundle)\s+of\s+(${INTEGER})${UNIT_END}`,
  "gi",
);
const CONTINUOUS_RE = new RegExp(
  String.raw`${NUMBER_START}${NUMBER}\s*-?\s*(${CONTINUOUS_UNIT_PATTERN})${UNIT_END}`,
  "gi",
);
const PACK_COUNT_RE = new RegExp(
  String.raw`${NUMBER_START}(${INTEGER})\s*-?\s*(?:${PACK_COUNT_NOUNS})${UNIT_END}`,
  "gi",
);
const CONTAINER_COUNT_RE = new RegExp(
  String.raw`${NUMBER_START}(${INTEGER})\s*-?\s*(${CONTAINER_NOUN_PATTERN})${UNIT_END}`,
  "gi",
);

function parseQuantityAmount(amount: string): number {
  const ascii = /^(?:(\d+)\s+)?(\d+)[/⁄](\d+)$/.exec(amount);
  if (ascii) return Number(ascii[1] ?? 0) + Number(ascii[2]) / Number(ascii[3]);
  const glyph = UNICODE_FRACTIONS[amount.at(-1) ?? ""];
  if (glyph !== undefined) return Number(amount.slice(0, -1)) + glyph;
  return Number(amount.replaceAll(",", ""));
}

function resolveContinuousUnit(rawUnit: string): ContinuousUnit | null {
  const normalized = rawUnit.trim().toLowerCase();
  return (
    CONTINUOUS_UNITS.find((unit) =>
      new RegExp(`^(?:${unit.pattern})$`).test(normalized),
    ) ?? null
  );
}

const LENGTH_UNIT =
  /^(?:[cm]?m|(?:centi|milli)?met(?:er|re)s?|in|inch(?:es)?|ft|foot|feet|yds?|yards?)$/u;
/** Whether a unit is a weight, a volume or a length, and no count of things. */
export function isMeasureUnit(unit: string): boolean {
  const name = unit.trim().toLowerCase().replace(/\.$/u, "");
  return LENGTH_UNIT.test(name) || resolveContinuousUnit(name) !== null;
}

class QuantityCollector {
  readonly values = new Map<QuantityDimension, number[]>();
  /** Continuous readings from an explicit unit, excluding bare "oz". */
  readonly explicit = new Map<"mass" | "volume", number[]>();
  private readonly bareOunces: number[] = [];

  private addTo<D extends QuantityDimension>(
    target: Map<D, number[]>,
    dimension: D,
    value: number,
  ) {
    if (!Number.isFinite(value) || value <= 0) return;
    const list = target.get(dimension);
    if (!list) {
      target.set(dimension, [value]);
      return;
    }
    if (!list.some((existing) => quantitiesMatch(dimension, existing, value))) {
      list.push(value);
    }
  }

  add(dimension: QuantityDimension, value: number) {
    this.addTo(this.values, dimension, value);
  }

  addContinuous(amount: string, rawUnit: string) {
    const unit = resolveContinuousUnit(rawUnit);
    if (!unit) return;
    const quantity = parseQuantityAmount(amount);
    if (!Number.isFinite(quantity) || quantity <= 0) return;
    if (unit.ambiguousOunce) {
      this.bareOunces.push(quantity);
      return;
    }
    const scaled = quantity * unit.factor;
    this.add(unit.dimension, scaled);
    this.addTo(this.explicit, unit.dimension, scaled);
  }

  /**
   * Resolve bare "oz" readings after all texts are scanned: if an explicit
   * measurement in one dimension matches the bare ounce's value in that
   * dimension, the bare ounce belongs to that dimension and emits no reading
   * in the other.
   */
  finalize() {
    const explicitMasses = this.explicit.get("mass") ?? [];
    const explicitVolumes = this.explicit.get("volume") ?? [];
    for (const ounces of this.bareOunces) {
      const massGrams = ounces * GRAMS_PER_OUNCE;
      const volumeMl = ounces * ML_PER_FLUID_OUNCE;
      const matchesMass = explicitMasses.some((value) =>
        quantitiesMatch("mass", value, massGrams),
      );
      const matchesVolume = explicitVolumes.some((value) =>
        quantitiesMatch("volume", value, volumeMl),
      );
      if (matchesMass && !matchesVolume) {
        this.add("mass", massGrams);
      } else if (matchesVolume && !matchesMass) {
        this.add("volume", volumeMl);
      } else {
        this.add("mass", massGrams);
        this.add("volume", volumeMl);
      }
    }
  }
}

/** Remove each match so later, looser patterns cannot re-read the same span. */
function consume(
  text: string,
  pattern: RegExp,
  onMatch: (...captures: (string | undefined)[]) => void,
): string {
  return text.replace(pattern, (...args) => {
    onMatch(...(args.slice(0, -2) as (string | undefined)[]));
    return " ";
  });
}

function consumeNetQuantities(
  raw: string,
  collector?: QuantityCollector,
): string {
  let text = consume(raw, MULTIPACK_RE, (_all, count, amount, unit) => {
    collector?.add("count:pack", parseQuantityAmount(count ?? ""));
    collector?.addContinuous(amount ?? "", unit ?? "");
  });
  text = consume(text, TRAILING_MULTIPACK_RE, (_all, amount, unit, count) => {
    collector?.addContinuous(amount ?? "", unit ?? "");
    collector?.add("count:pack", parseQuantityAmount(count ?? ""));
  });
  text = consume(text, PACK_OF_RE, (_all, count) => {
    collector?.add("count:pack", parseQuantityAmount(count ?? ""));
  });
  text = consume(text, CONTINUOUS_RE, (_all, amount, unit) => {
    collector?.addContinuous(amount ?? "", unit ?? "");
  });
  text = consume(text, PACK_COUNT_RE, (_all, count) => {
    collector?.add("count:pack", parseQuantityAmount(count ?? ""));
  });
  return consume(text, CONTAINER_COUNT_RE, (_all, count, rawNoun) => {
    const noun = CONTAINER_COUNT_NOUNS[rawNoun?.toLowerCase() ?? ""];
    if (noun) collector?.add(`count:${noun}`, parseQuantityAmount(count ?? ""));
  });
}

/** Remove complete quantity declarations before tokenizing a title for model evidence. */
export function stripNetQuantityText(text: string): string {
  return consumeNetQuantities(text);
}

export type ExtractedNetQuantities = {
  quantities: NetQuantities;
  /** Mass (g) and volume (ml) readings from explicit units, excluding bare "oz". */
  explicit: ReadonlyMap<"mass" | "volume", number[]>;
};

/**
 * Extract declared net quantities along with which mass/volume readings came
 * from explicit units (as opposed to an ambiguous bare "oz").
 */
export function extractNetQuantitiesWithSources(
  texts: readonly (string | null | undefined)[],
): ExtractedNetQuantities {
  const collector = new QuantityCollector();
  for (const raw of texts) {
    if (raw?.trim()) consumeNetQuantities(raw, collector);
  }
  collector.finalize();
  return { quantities: collector.values, explicit: collector.explicit };
}

/**
 * Extract declared net quantities (mass in grams, volume in milliliters,
 * counts by noun) from Product titles and a structured size value. A bare
 * `oz` contributes both a mass and a fluid-volume reading.
 */
export function extractNetQuantities(
  texts: readonly (string | null | undefined)[],
): NetQuantities {
  return extractNetQuantitiesWithSources(texts).quantities;
}

/** True when a structured size value is a net quantity (`15 lb`, `12 ct`) rather than an apparel size. */
export function isNetQuantityText(value: string | null | undefined): boolean {
  return extractNetQuantities([value]).size > 0;
}

function quantitiesMatch(
  dimension: QuantityDimension,
  left: number,
  right: number,
): boolean {
  if (dimension.startsWith("count:")) return left === right;
  return (
    Math.abs(left - right) / Math.max(left, right) <=
    CONTINUOUS_QUANTITY_TOLERANCE
  );
}

/** Set relation shared by quantity dimensions and qualifier sets: subsets stay `unknown`. */
function compareDeclaredSets<T>(
  left: readonly T[],
  right: readonly T[],
  matches: (a: T, b: T) => boolean,
): VariantRelation {
  if (left.length === 0 || right.length === 0) return "unknown";
  const leftCovered = left.every((a) => right.some((b) => matches(a, b)));
  const rightCovered = right.every((b) => left.some((a) => matches(a, b)));
  if (leftCovered && rightCovered) return "same";
  if (leftCovered || rightCovered) return "unknown";
  return "different";
}

/**
 * Compare two net-quantity profiles. Any shared dimension whose declared
 * values disagree (beyond rounding tolerance for mass/volume) is `different`.
 */
export function compareNetQuantities(
  left: NetQuantities,
  right: NetQuantities,
): VariantRelation {
  let sawSame = false;
  for (const [dimension, leftValues] of left) {
    const rightValues = right.get(dimension);
    if (!rightValues) continue;
    const relation = compareDeclaredSets(leftValues, rightValues, (a, b) =>
      quantitiesMatch(dimension, a, b),
    );
    if (relation === "different") return "different";
    if (relation === "same") sawSame = true;
  }
  return sawSame ? "same" : "unknown";
}

/** Multi-word qualifiers collapsed to one canonical token before word matching. */
const QUALIFIER_PHRASES: readonly (readonly [RegExp, string])[] = [
  [/\b(?:fragrance|scent|perfume|dye)[\s-]*free\b/g, " unscented "],
  [/\bfree\s*(?:and|&|\+)\s*clear\b/g, " unscented "],
  [/\bno\s+salt(?:\s+added)?\b|\bsalt[\s-]*free\b/g, " unsalted "],
  [/\blightly\s+salted\b/g, " lightlysalted "],
  [/\bsalted\s+caramel\b/g, " saltedcaramel "],
  [/\bsea\s+salt\b/g, " seasalt "],
  [/\b(?:low|reduced)\s+sodium\b/g, " lowsodium "],
  [
    /\b(?:sugar[\s-]*free|no\s+sugar(?:\s+added)?|zero\s+sugar)\b/g,
    " sugarfree ",
  ],
  [/\b(?:caffeine[\s-]*free|decaffeinated)\b/g, " decaf "],
  [/\bgluten[\s-]*free\b/g, " glutenfree "],
  [/\bpeanut\s+butter\b/g, " peanutbutter "],
  [/\bcookies?\s*(?:and|&|n|'n')\s*cream\b/g, " cookiesandcream "],
  [/\bbirthday\s+cake\b/g, " birthdaycake "],
  [
    /\b(light|medium|dark|french|italian|espresso|blonde)\s+roast\b/g,
    " $1roast ",
  ],
];

/**
 * Flavor, scent, and formulation qualifiers that distinguish otherwise
 * identical consumables. Generic sizes, colors, and marketing words stay out:
 * these words name what is inside the package.
 */
const VARIANT_QUALIFIER_WORDS = new Set([
  // Formulation baselines and opposites
  "original",
  "regular",
  "unflavored",
  "plain",
  "salted",
  "unsalted",
  "lightlysalted",
  "seasalt",
  "lowsodium",
  "sweetened",
  "unsweetened",
  "sugarfree",
  "diet",
  "decaf",
  "caffeinated",
  "glutenfree",
  "scented",
  "unscented",
  "spicy",
  "mild",
  "creamy",
  "crunchy",
  "chunky",
  "lightroast",
  "mediumroast",
  "darkroast",
  "frenchroast",
  "italianroast",
  "espressoroast",
  "blonderoast",
  // Fruit
  "apple",
  "banana",
  "blueberry",
  "strawberry",
  "raspberry",
  "blackberry",
  "cherry",
  "cranberry",
  "grape",
  "lemon",
  "lime",
  "mango",
  "peach",
  "pineapple",
  "watermelon",
  "coconut",
  "pomegranate",
  "citrus",
  "berry",
  // Sweet and savory flavors
  "vanilla",
  "chocolate",
  "caramel",
  "saltedcaramel",
  "cinnamon",
  "honey",
  "maple",
  "mint",
  "peppermint",
  "spearmint",
  "peanutbutter",
  "almond",
  "hazelnut",
  "pecan",
  "pistachio",
  "mocha",
  "espresso",
  "cookiesandcream",
  "birthdaycake",
  "matcha",
  "ginger",
  "garlic",
  "onion",
  "barbecue",
  "bbq",
  "cheddar",
  "jalapeno",
  "chipotle",
  "sriracha",
  "teriyaki",
  "ranch",
  // Proteins (pet food, broth, jerky)
  "chicken",
  "beef",
  "salmon",
  "tuna",
  "turkey",
  "lamb",
  "duck",
  "pork",
  "venison",
  "bison",
  "whitefish",
  "shrimp",
  // Scents
  "lavender",
  "eucalyptus",
  "sandalwood",
  "jasmine",
  "rose",
  "linen",
  "cedar",
  "pine",
]);

/** Extract flavor/scent/variant qualifier tokens from Product titles (brand words removed by the caller). */
export function extractVariantQualifiers(
  texts: readonly (string | null | undefined)[],
): Set<string> {
  const found = new Set<string>();
  for (const raw of texts) {
    if (!raw?.trim()) continue;
    let text = raw
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "");
    for (const [pattern, replacement] of QUALIFIER_PHRASES) {
      text = text.replace(pattern, replacement);
    }
    for (const word of text.split(/[^a-z]+/)) {
      if (VARIANT_QUALIFIER_WORDS.has(word)) found.add(word);
    }
  }
  return found;
}

/**
 * Compare declared qualifier sets: equal is `same`, a subset (one title is
 * simply more verbose) is `unknown`, and qualifiers present on each side but
 * absent on the other (`original` vs `blueberry`) are `different`.
 */
export function compareVariantQualifiers(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): VariantRelation {
  return compareDeclaredSets([...left], [...right], (a, b) => a === b);
}
