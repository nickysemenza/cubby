/**
 * What a Product states about its own amount, count, size, color and flavor.
 * Pure: a value is kept only as words the Product itself carries.
 */
import {
  productGroupFactKey,
  type ProductGroupFactKey,
  type ProductGroupFacts,
} from "@cubby/schemas/product-group";

import { extractNetQuantities } from "~/domains/product/server/repo/product-identity-variant-guards";
import { formatPerUnitPrice } from "~/lib/unit-price-format";

type FactColumns = { name: string; size: string | null; color: string | null };

const plain = (text: string) =>
  text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();

/** Whole words only: "red" is not stated by "shredded", nor "6" by "16". */
function statesWords(text: string | null, words: string): boolean {
  const needle = plain(words);
  if (!text || !needle) return false;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
  return new RegExp(
    String.raw`(?<![\p{L}\p{N}]|\d[.,/])${escaped}(?![\p{L}\p{N}]|[.,/]\d)`,
    "u",
  ).test(plain(text));
}

const isCount = (dimension: string) => dimension.startsWith("count:");

/** A size column holds a net amount, a pack count or an item size. */
function sizeColumnKey(size: string): ProductGroupFactKey {
  const dimensions = [...extractNetQuantities([size]).keys()];
  if (!dimensions.length) return "size";
  return dimensions.every(isCount) ? "count" : "amount";
}

/**
 * The Product's own columns first, then each proposed value whose words the
 * Product really states. Everything else is dropped.
 */
export function verifiedFacts(
  product: FactColumns,
  proposed: Partial<Record<ProductGroupFactKey, string | null>> = {},
): ProductGroupFacts {
  const facts: ProductGroupFacts = {};
  const size = product.size?.trim();
  const color = product.color?.trim();
  if (size) facts[sizeColumnKey(size)] = { value: size, from: "size" };
  if (color) facts.color = { value: color, from: "color" };
  for (const key of productGroupFactKey.options) {
    const value = proposed[key]?.trim();
    if (!value || facts[key]) continue;
    const from = (["name", "size", "color"] as const).find((column) =>
      statesWords(product[column], value),
    );
    if (from) facts[key] = { value, from };
  }
  return facts;
}

type PricedMember = FactColumns & {
  id: string;
  facts: ProductGroupFacts;
  price: number | null;
};
type UnitPrice = {
  price: number;
  unit: "oz" | "fl oz" | "each";
  label: string;
};

const GRAMS_PER_OUNCE = 28.349_523_125;
const ML_PER_FLUID_OUNCE = 29.573_529_562_5;

/**
 * One basis for the whole group, or no unit prices at all. A Product with both
 * an amount and a count does not say whether the amount is each or in total,
 * so it is priced by count only, against the same noun and stated amount.
 * Quantities come from the Product's whole text, not the fact alone: "1 oz"
 * out of "12 x 1 oz" does not price the pack as one ounce.
 */
export function comparableUnitPrices(
  members: readonly PricedMember[],
): Map<string, UnitPrice> {
  type Quantity = { id: string; price: number; quantity: number };
  const bases = new Map<
    string,
    { unit: UnitPrice["unit"]; rows: Quantity[] }
  >();
  const add = (
    key: string,
    unit: UnitPrice["unit"],
    member: PricedMember,
    quantity: number,
  ) => {
    if (member.price === null) return;
    const basis = bases.get(key) ?? { unit, rows: [] };
    basis.rows.push({ id: member.id, price: member.price, quantity });
    bases.set(key, basis);
  };
  for (const member of members) {
    if (!member.price || member.price <= 0) continue;
    const { amount, count } = member.facts;
    const stated = extractNetQuantities([member.name, member.size]);
    const counts = [...stated].filter(([key]) => isCount(key));
    if (count) {
      const [only] = counts;
      if (only && counts.length === 1 && only[1].length === 1)
        add(
          `${only[0]}:${amount ? plain(amount.value) : ""}`,
          "each",
          member,
          only[1][0]!,
        );
      continue;
    }
    // A pack whose count is not one of its facts leaves each-or-total open.
    if (!amount || counts.some(([, values]) => values.some((n) => n !== 1)))
      continue;
    const mass = stated.get("mass");
    const volume = stated.get("volume");
    if (mass?.length === 1)
      add("mass", "oz", member, mass[0]! / GRAMS_PER_OUNCE);
    if (volume?.length === 1)
      add("volume", "fl oz", member, volume[0]! / ML_PER_FLUID_OUNCE);
  }
  // Mass is inserted before volume for a bare "oz", so a tie reads as weight.
  let best: { unit: UnitPrice["unit"]; rows: Quantity[] } | null = null;
  for (const basis of bases.values())
    if (basis.rows.length > (best?.rows.length ?? 1)) best = basis;
  if (!best) return new Map();
  const { unit, rows } = best;
  return new Map(
    rows.map(({ id, price, quantity }) => {
      const each = price / quantity;
      return [
        id,
        { price: each, unit, label: formatPerUnitPrice({ price: each, unit }) },
      ];
    }),
  );
}
