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
import { declaredSize } from "~/domains/product/server/repo/separate-package";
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
    if (key === "count" && !COUNTS.test(value)) continue;
    const from = (["name", "size", "color"] as const).find((column) =>
      statesWords(product[column], value),
    );
    if (from) facts[key] = { value, from };
  }
  return facts;
}

/** A count is a number of things: "Tool Only" and "XC Kit" are not one. */
const COUNTS =
  /\d|\b(?:single|pair|half|dozen|two|three|four|five|six|eight|ten|twelve)\b/iu;

/** Notation aside, what one stated value says: "16 oz" is "16 Ounce". */
function statedValue(value: string): string {
  const { quantities } = declaredSize({
    name: value,
    size: null,
    aliases: null,
  });
  return quantities.size
    ? JSON.stringify([...quantities].sort(([a], [b]) => a.localeCompare(b)))
    : plain(value)
        .replace(/[”"″]/gu, " in")
        .replace(/[^\p{L}\p{N}/]+/gu, " ")
        .trim();
}

/**
 * Whether these Products state at least two different versions. Ones that all
 * state the same, or nothing, are duplicates or look-alikes, not versions.
 */
export const statesVersions = (members: readonly ProductGroupFacts[]) =>
  new Set(
    members.map((facts) =>
      JSON.stringify(
        productGroupFactKey.options.map((key) => {
          const fact = facts[key];
          return fact ? statedValue(fact.value) : null;
        }),
      ),
    ),
  ).size > 1;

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
    const { quantities, weights, counts } = declaredSize({
      name: member.name,
      size: member.size,
      aliases: null,
    });
    if (count) {
      const [only, ...others] = [...quantities].filter(([key]) => isCount(key));
      const [pieces, ...more] = only?.[1] ?? [];
      if (
        only &&
        pieces &&
        ![...others, ...more].length &&
        counts.every((n) => n === pieces)
      )
        add(
          `${only[0]}:${amount ? plain(amount.value) : ""}`,
          "each",
          member,
          pieces,
        );
      continue;
    }
    // A pack whose count is not one of its facts leaves each-or-total open.
    if (!amount || counts.length) continue;
    const only = (dimension: string) => {
      const values = weights.filter(([key]) => key === dimension);
      return values.length === 1 ? values[0]![1] : null;
    };
    const mass = only("mass");
    const volume = only("volume");
    if (mass) add("mass", "oz", member, mass / GRAMS_PER_OUNCE);
    if (volume) add("volume", "fl oz", member, volume / ML_PER_FLUID_OUNCE);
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
