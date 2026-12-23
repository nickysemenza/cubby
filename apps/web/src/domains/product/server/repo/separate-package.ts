/**
 * Whether an incoming line names a clearly different package from a Product of
 * the same Brand, so Cubby may create it without asking. Proof and merge
 * decisions use the plain comparisons in `product-identity-variant-guards`;
 * this check is stricter, because a wrong "different" here silently creates a
 * duplicate and a wrong "not sure" only asks.
 */

import {
  compareNetQuantities,
  compareVariantQualifiers,
  extractNetQuantities,
  extractVariantQualifiers,
  type NetQuantities,
} from "./product-identity-variant-guards";
import {
  flavorQualifiersOf,
  hasApparelSignals,
  type ProvenIdentityFields,
} from "./proven-identity";

/** An item's own words: its title and any separate package fields. */
export type PackageFields = { name: string } & Pick<
  ProvenIdentityFields,
  "aliases" | "size" | "sizeSystem" | "fit"
>;

/** Lowercase words only, as the resemblance query compares titles and Brands. */
export const normalizeTitle = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, " ")
    .trim();

/** The commit guard only reads Products whose Brand the title names. */
export const titleNamesBrand = (title: string, brandName: string | null) => {
  const brand = normalizeTitle(brandName ?? "");
  return brand !== "" && ` ${normalizeTitle(title)} `.includes(` ${brand} `);
};

/** Smaller weight and volume differences are label changes and rounding. */
const CLEAR_WEIGHT_RATIO = 1.25;
/** `730519 CT` is a part number, not a count. */
const LARGEST_COUNT = 9999;
/** Past this many counts, pack math explains almost anything. */
const MOST_COUNTS = 6;

/** Pack math the net-quantity parser leaves out: `Packs of 12`, `24 Total`, `6-2 oz`, `6/12 oz`. */
const PACK_MATH_COUNTS = [
  /\b(?:packs|boxes|cases|sets|bags|cartons|bundles)\s+of\s+(\d+)\b/gi,
  /(?<![a-z\d.])(\d+)\s+total\b/gi,
  /(?<![a-z\d.])(\d+)\s*[-x×/]\s*(?=[\d.]+\s*-?\s*(?:fl|oz|ounces?|lbs?|pounds?|k?g|grams?|ml|l|liters?|gal|gallons?|qts?|pts?|ct|count|pk|packs?)\b)/gi,
];
/** `1-1/2 gal` and `1/2 gal`, which the parser reads as 2 gal. */
const FRACTION =
  /(?<![\d./])(?:(\d+)[\s-]+)?(1\/[2348]|2\/3|3\/[48]|5\/8|7\/8)(?!\d)/g;
/** `11g of protein` is a nutrition claim, not the package's weight. */
const NUTRITION_CLAIM =
  /\d+(?:\.\d+)?\s*-?\s*m?g(?:rams?)?\s+(?:of\s+)?(?:[a-z]+\s+)?(?:protein|fiber|sugars?|carbs?|fat|sodium|caffeine|collagen)\b/gi;

const packageText = (text: string) =>
  text
    .replace(FRACTION, (_match, whole: string | undefined, part: string) => {
      const [top, bottom] = part.split("/").map(Number);
      return String(Number(whole ?? 0) + top! / bottom!);
    })
    .replace(NUTRITION_CLAIM, " ");

type DeclaredSize = {
  quantities: NetQuantities;
  weights: [dimension: string, value: number][];
  /** Every count, whatever it counts. A count of one says nothing. */
  counts: number[];
};

function declaredSize(fields: PackageFields): DeclaredSize {
  const texts = [fields.name, ...(fields.aliases ?? []), fields.size].flatMap(
    (text) => (text ? [packageText(text)] : []),
  );
  const quantities = extractNetQuantities(texts);
  const weights: DeclaredSize["weights"] = [];
  const counts = new Set<number>();
  for (const [dimension, values] of quantities)
    for (const value of values)
      if (dimension.startsWith("count:")) counts.add(value);
      else weights.push([dimension, value]);
  for (const text of texts)
    for (const pattern of PACK_MATH_COUNTS)
      for (const match of text.matchAll(pattern)) counts.add(Number(match[1]));
  return {
    quantities,
    weights,
    counts: [...counts].filter((n) => n > 1 && n <= LARGEST_COUNT),
  };
}

/** Products of every subset of `values`, the empty one (1) included. */
const subsetProducts = (values: readonly number[]) => {
  const products = [1];
  for (const value of values)
    products.push(...products.map((product) => product * value));
  return products;
};

/** Whether no total, pack or unit reading of one side's counts is the other's. */
function countsClearlyDiffer(
  left: readonly number[],
  right: readonly number[],
): boolean {
  if (!left.length || !right.length) return false;
  if (
    left.every((n) => right.includes(n)) ||
    right.every((n) => left.includes(n))
  )
    return false;
  const readings = (counts: readonly number[]) => {
    const largest = Math.max(...counts);
    return subsetProducts(counts.filter((n) => n !== largest)).flatMap(
      (packs) => [largest * packs, largest / packs],
    );
  };
  const other = new Set(readings(right));
  return !readings(left).some((n) => other.has(n));
}

const weightsAgree = (
  left: DeclaredSize["weights"],
  right: DeclaredSize["weights"],
) =>
  left.some(([dimension, a]) =>
    right.some(
      ([other, b]) =>
        dimension === other &&
        Math.max(a, b) / Math.min(a, b) < CLEAR_WEIGHT_RATIO,
    ),
  );

/** Each stated weight read as one unit's, one pack's or the whole package's. */
const weightReadings = ({ weights, counts }: DeclaredSize) =>
  weights.flatMap(([dimension, value]) =>
    subsetProducts(counts).flatMap((packs): DeclaredSize["weights"] => [
      [dimension, value * packs],
      [dimension, value / packs],
    ]),
  );

function sizeClearlyDiffers(line: PackageFields, candidate: PackageFields) {
  const left = declaredSize(line);
  const right = declaredSize(candidate);
  if (
    compareNetQuantities(left.quantities, right.quantities) !== "different" ||
    Math.max(left.counts.length, right.counts.length) > MOST_COUNTS
  )
    return false;
  const comparable = left.weights.some(([dimension]) =>
    right.weights.some(([other]) => dimension === other),
  );
  // Equal stated weights leave the counts to decide (32 or 64 bags of one size).
  if (!comparable || weightsAgree(left.weights, right.weights))
    return countsClearlyDiffer(left.counts, right.counts);
  return !weightsAgree(weightReadings(left), weightReadings(right));
}

/**
 * Different flavors, ignoring the Brand's own words on both sides: a line
 * rarely has a brand field, and titles drop or respell the Brand
 * ("Pine-Acme", "Pine Acme").
 */
function flavorDiffers(
  line: PackageFields,
  candidate: PackageFields,
  brandName: string,
) {
  // Flavor words are also apparel colors (`lavender`, `mint`).
  if (hasApparelSignals(line) || hasApparelSignals(candidate)) return false;
  const brandWords = extractVariantQualifiers([brandName]);
  const flavorsOf = (fields: PackageFields) =>
    new Set(
      [...flavorQualifiersOf({ ...fields, brandName })].filter(
        (word) => !brandWords.has(word),
      ),
    );
  return (
    compareVariantQualifiers(flavorsOf(line), flavorsOf(candidate)) ===
    "different"
  );
}

/**
 * The one answer both an import's preview and its commit use, for a candidate
 * whose Brand the line's title names (`titleNamesBrand`).
 */
export function isSeparatePackage(
  line: PackageFields,
  candidate: PackageFields & { brandName: string | null },
): boolean {
  return (
    sizeClearlyDiffers(line, candidate) ||
    flavorDiffers(line, candidate, candidate.brandName ?? "")
  );
}
