import type { Amount } from "@cubby/schemas/codec";
import { manualUnitMapping } from "@cubby/schemas/unitmapping";

import { safeConvertAmount } from "~/lib/recipe-costing";
import { unitKindOrNull } from "~/lib/wasm";

/**
 * Pure signals behind the food-mapping quality checks. Each reads a Product's
 * stored `ProductUnitMapping` rows (never the synthesized price, USDA or label
 * edges) because the stored rows are what a member typed and what silently
 * corrupts costing or nutrition when wrong.
 */
export type StoredMapping = { a: Amount; b: Amount };

const WHOLE_UNITS = new Set(["whole", "wholes"]);
const EACH_UNITS = new Set(["each", "eaches", "ea"]);
const normalized = (unit: string) => unit.trim().toLowerCase();
const isWholeUnit = (unit: string) => WHOLE_UNITS.has(normalized(unit));
const isEachUnit = (unit: string) => EACH_UNITS.has(normalized(unit));
const isCountUnit = (unit: string) => isWholeUnit(unit) || isEachUnit(unit);

/** A `whole` this heavy is a package, not one leaf, clove or pod. */
const WHOLE_PACKAGE_MIN_GRAMS = 10;

// Category path names (own name plus ancestors, lowercased) that mark a
// genuinely countable fresh item, where `1 whole = 150 g` (an onion) is right.
const FRESH_COUNTABLE_CATEGORY =
  /\b(produce|fresh|fruits?|vegetables?|veggies?|meat|poultry|seafood|fish|eggs?)\b/u;
// Shelf-stable aisles whose goods arrive in a jar, bag, box or bottle.
const PACKAGED_CATEGORY =
  /\b(spices?|seasonings?|pantry|baking|condiments?|sauces?|snacks?|canned|beverages?|drinks?|frozen|cereals?|grains?|pasta|oils?|vinegars?|sweets?|candy|supplements?|dried)\b/u;

const kindOf = (unit: string) => unitKindOrNull(unit);

/** Grams one `whole` weighs through this single mapping, or null. */
const gramsPerWhole = (mapping: StoredMapping): number | null => {
  const result = safeConvertAmount(
    { value: 1, unit: "whole" },
    [manualUnitMapping(mapping.a, mapping.b)],
    "weight",
  );
  return result.isOk() && Number.isFinite(result.value.value)
    ? result.value.value
    : null;
};

/** The non-`whole` side of a `whole` mapping, when exactly one side is `whole`. */
const wholeCounterpart = (mapping: StoredMapping): Amount | null => {
  if (isWholeUnit(mapping.a.unit) && !isWholeUnit(mapping.b.unit))
    return mapping.b;
  if (isWholeUnit(mapping.b.unit) && !isWholeUnit(mapping.a.unit))
    return mapping.a;
  return null;
};

/**
 * A `whole` mapping that weighs a package: the other side is a volume, or a
 * mass of at least {@link WHOLE_PACKAGE_MIN_GRAMS} per whole.
 */
const isHeavyWholeMapping = (mapping: StoredMapping): boolean => {
  const counterpart = wholeCounterpart(mapping);
  if (!counterpart) return false;
  const kind = kindOf(counterpart.unit);
  if (kind === "volume") return true;
  if (kind !== "weight") return false;
  const grams = gramsPerWhole(mapping);
  return grams !== null && grams >= WHOLE_PACKAGE_MIN_GRAMS;
};

export type WholeMappingProduct = {
  mappings: readonly StoredMapping[];
  /** Lowercased category name and its ancestors' names, or null. */
  categoryPath: string | null;
  branded: boolean;
  hasLabelNutrition: boolean;
};

export type WholeMappingVerdict = "none" | "fresh" | "package";

/**
 * `whole` is one shared count unit across every Product of an Ingredient, so a
 * spice jar mapped `1 whole = 28 g` turns a recipe's "2 bay leaves" into two
 * jars. Fresh countable produce legitimately maps a whole (`1 whole = 150 g`
 * onion); only a heavy `whole` on a product that reads as packaged is flagged.
 *
 * Packaged means: not in a fresh-countable category, and at least one of a
 * shelf-stable category, a brand, a nutrition label, or a separate count
 * mapping (`each`) that already names the package.
 */
export const wholeMappingVerdict = (
  product: WholeMappingProduct,
): WholeMappingVerdict => {
  const heavy = product.mappings.some(isHeavyWholeMapping);
  if (!heavy) {
    return product.mappings.some(
      (mapping) => wholeCounterpart(mapping) !== null,
    )
      ? "fresh"
      : "none";
  }
  const path = product.categoryPath ?? "";
  if (FRESH_COUNTABLE_CATEGORY.test(path)) return "fresh";
  const hasEachMapping = product.mappings.some(
    (mapping) =>
      (isEachUnit(mapping.a.unit) && !isCountUnit(mapping.b.unit)) ||
      (isEachUnit(mapping.b.unit) && !isCountUnit(mapping.a.unit)),
  );
  const packaged =
    PACKAGED_CATEGORY.test(path) ||
    product.branded ||
    product.hasLabelNutrition ||
    hasEachMapping;
  return packaged ? "package" : "fresh";
};

/** A stored mapping with an energy unit (`kcal`, `cal`, `calories`) on either side. */
export const isEnergyMapping = (mapping: StoredMapping): boolean =>
  kindOf(mapping.a.unit) === "calories" ||
  kindOf(mapping.b.unit) === "calories";

export type SiblingUnitPrice = {
  productId: string;
  basis: "g" | "ml";
  /** Dollars per gram or per milliliter. */
  price: number;
};

/** A spread wider than this across sibling Products is almost always a mislink. */
const SIBLING_PRICE_SPREAD_LIMIT = 5;

export type SiblingPriceVerdict = "insufficient" | "consistent" | "outlier";

/**
 * Sibling Products of one Ingredient compared on a shared basis ($/g, or $/ml
 * for liquids with no density). Fewer than two comparable prices on every
 * basis is insufficient evidence.
 */
export const siblingPriceVerdict = (
  prices: readonly SiblingUnitPrice[],
): SiblingPriceVerdict => {
  let comparable = false;
  for (const basis of ["g", "ml"] as const) {
    const values = prices
      .filter((entry) => entry.basis === basis && entry.price > 0)
      .map((entry) => entry.price);
    if (values.length < 2) continue;
    comparable = true;
    if (Math.max(...values) / Math.min(...values) > SIBLING_PRICE_SPREAD_LIMIT)
      return "outlier";
  }
  return comparable ? "consistent" : "insufficient";
};

const ML_PER_FL_OZ = 29.5735;

/**
 * The comparable unit price for one Product from its display quote: per gram
 * whenever the graph reaches mass, else per milliliter from a fluid-ounce quote.
 */
export const comparableUnitPrice = (
  productId: string,
  quote: {
    natural: { unit: string; price: number } | null;
    perGram: number | null;
  },
): SiblingUnitPrice | null => {
  if (quote.perGram !== null && quote.perGram > 0)
    return { productId, basis: "g", price: quote.perGram };
  if (quote.natural?.unit === "fl oz" && quote.natural.price > 0)
    return {
      productId,
      basis: "ml",
      price: quote.natural.price / ML_PER_FL_OZ,
    };
  return null;
};
