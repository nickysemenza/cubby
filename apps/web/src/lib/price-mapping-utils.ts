import type { Amount } from "@cubby/schemas/codec";
import type { UnitMapping } from "@cubby/schemas/unitmapping";
import { round2 } from "@cubby/schemas/values/money";

import { convertAmountsToPrice } from "~/lib/recipe-costing";
import {
  getProductDisplays,
  type ProductMappingInput,
} from "~/lib/unit-mapping-utils";
import { unitKindOrNull } from "~/lib/wasm";

export const isMoneyUnit = (unit: string): boolean =>
  unitKindOrNull(unit.trim()) === "money";

/**
 * True when either side of a unit mapping uses a money unit (`$`, `dollar`,
 * `cent`, etc.).
 *
 * Product unit mappings are physical conversions only; per-each, by-weight, and
 * by-volume prices belong in saved Price records (or Expenses). See
 * {@link addedMoneyMappings} for what a write refuses.
 */
export const isMoneyMapping = (mapping: {
  a: Pick<Amount, "unit">;
  b: Pick<Amount, "unit">;
}): boolean => isMoneyUnit(mapping.a.unit) || isMoneyUnit(mapping.b.unit);

type MappingPair = Pick<UnitMapping, "a" | "b" | "source"> & { id?: string };

const sameAmount = (left: Amount, right: Amount): boolean =>
  left.value === right.value && left.unit === right.unit;

/**
 * Indexes of the money mappings a write would add or change. Updates send the
 * whole set, and a restored or merged product can still hold an old money row,
 * so an untouched one passes or no other conversion could be edited. `source`
 * counts as a change: a label-nutrition source stops the row from pricing.
 */
export const addedMoneyMappings = (
  next: readonly MappingPair[],
  stored: readonly MappingPair[],
): number[] =>
  next.flatMap((mapping, index) =>
    isMoneyMapping(mapping) &&
    !stored.some(
      (row) =>
        row.id !== undefined &&
        row.id === mapping.id &&
        row.source === mapping.source &&
        sameAmount(row.a, mapping.a) &&
        sameAmount(row.b, mapping.b),
    )
      ? [index]
      : [],
  );

/**
 * Cents-rounded money, or `null` for a value the `real` valuation column must
 * never receive. `Infinity`/`NaN` are reachable from a real graph — a product
 * priced at $0 synthesizes `1 each = $0`, whose reverse edge is `1/0` — and
 * Postgres would happily store the resulting `Infinity`, poisoning every sum
 * that reads the column.
 */
const toStorableMoney = (value: number): number | null =>
  Number.isFinite(value) ? round2(value) : null;

/**
 * Value one inventory entry by routing its amount to money through the
 * product's unit-mapping graph.
 *
 * Price is deliberately NOT a parameter: `product_unit_mappings` synthesizes
 * `1 each = $price` into every product's mapping set, so the price is already
 * an edge. Multiplying `amount.value` by a per-each price instead — as this
 * used to — reads `{value: 500, unit: "g"}` on a $12 product as $6,000, and
 * four rolls off an $8 four-pack as $32.
 *
 * `null` means "no path from this unit to money", which subsumes the old
 * "product has no price" case. There is deliberately no naive-multiplication
 * fallback or a copy of the matcher’s unit rules in TypeScript.
 */
export const computeInventoryValuation = (
  amount: Amount,
  mappings: readonly UnitMapping[],
): number | null => computeInventoryValuations([amount], mappings)[0] ?? null;

/**
 * {@link computeInventoryValuation} for a batch sharing one mapping graph —
 * every live entry of a product whose price just moved, say. One WASM call
 * builds the conversion graph once; output is positional, and a whole-call
 * failure values nothing rather than throwing mid-write.
 */
export const computeInventoryValuations = (
  amounts: readonly Amount[],
  mappings: readonly UnitMapping[],
): (number | null)[] => {
  if (amounts.length === 0) return [];
  const results = convertAmountsToPrice(amounts, mappings);
  if (results.isErr()) return amounts.map(() => null);
  return results.value.map((m) => (m.ok ? toStorableMoney(m.value) : null));
};

/**
 * Candidate bases for a comparable unit price, in preference order.
 *
 * The kind is NOT probed first. Every basis is offered to the graph in one call
 * and whichever resolves wins — the graph's actual capability is the honest
 * test, and a category guess would get a 32 oz bag of onions wrong: it is
 * bought by the `each` and still wants `$/oz`. Weight leads for exactly that
 * reason, `each` trails as the fallback for something genuinely countable.
 */
const PER_UNIT_BASES = ["oz", "fl oz", "each"] as const;
const GRAM_BASIS = "g";

export type PerUnitPrices = {
  /** The most natural basis this product's graph can actually reach. */
  natural: { unit: string; price: number } | null;
  /**
   * Price per gram, whenever the graph reaches mass. Direct for a weight
   * product; for a volume one it resolves only through a density edge — and its
   * absence is itself the signal that recording a density is worth doing.
   */
  perGram: number | null;
};

/**
 * The comparable unit price — what `$2.73 for 32 oz` is actually worth per
 * ounce, so an organic bag and a conventional one can be read side by side.
 *
 * Price is not a parameter for the same reason it isn't in
 * {@link computeInventoryValuation}: `1 each = $price` is already synthesized
 * into the graph, so asking for "1 oz in money" is the whole computation.
 *
 * Values are returned RAW, deliberately unrounded. `toStorableMoney`'s 2-decimal
 * truncation is right for a valuation column and wrong here — onions at
 * $0.0031/g would truncate to $0.00 and read as free. Rounding is the display
 * layer's job, at a precision it picks per magnitude.
 */
export const computePerUnitPrices = (
  mappings: readonly UnitMapping[],
): PerUnitPrices => {
  if (mappings.length === 0) return { natural: null, perGram: null };
  const probes: Amount[] = [
    ...PER_UNIT_BASES.map((unit) => ({ value: 1, unit })),
    { value: 1, unit: GRAM_BASIS },
  ];
  const results = convertAmountsToPrice(probes, mappings);
  if (results.isErr()) return { natural: null, perGram: null };

  // Non-finite is reachable from a real graph — a $0 product synthesizes
  // `1 each = $0`, whose reverse edge is 1/0 — so it must read as "no price",
  // never as a rendered Infinity.
  const priceAt = (index: number): number | null => {
    const measure = results.value[index];
    if (!measure?.ok || !Number.isFinite(measure.value)) return null;
    return measure.value;
  };

  let natural: PerUnitPrices["natural"] = null;
  for (const [index, unit] of PER_UNIT_BASES.entries()) {
    const price = priceAt(index);
    if (price !== null) {
      natural = { unit, price };
      break;
    }
  }
  return { natural, perGram: priceAt(PER_UNIT_BASES.length) };
};

const NATURAL_UNIT_RANK: Record<string, number> = {
  oz: 0,
  "fl oz": 1,
  each: 2,
};

/**
 * Comparable unit price for a multi-product ingredient, quoting each product
 * in isolation via `product_display_batch` so two products' prices and
 * conversions are never pooled.
 */
export const ingredientUnitPrices = (
  products: readonly ProductMappingInput[],
): PerUnitPrices => {
  if (products.length === 0) return { natural: null, perGram: null };
  const displays = getProductDisplays(products);
  const priced = displays
    .map((d) => d.unitPrice)
    .filter((u) => u.natural !== null || u.perGram !== null);
  if (priced.length === 0) return { natural: null, perGram: null };
  const withPerGram = priced.filter(
    (u): u is PerUnitPrices & { perGram: number } => u.perGram !== null,
  );
  if (withPerGram.length > 0) {
    return withPerGram.reduce((best, cur) =>
      cur.perGram < best.perGram ? cur : best,
    );
  }
  const withNatural = priced.filter(
    (u): u is PerUnitPrices & { natural: { unit: string; price: number } } =>
      u.natural !== null,
  );
  if (withNatural.length === 0) return { natural: null, perGram: null };
  return withNatural.reduce((best, cur) => {
    const rankBest = NATURAL_UNIT_RANK[best.natural.unit] ?? 99;
    const rankCur = NATURAL_UNIT_RANK[cur.natural.unit] ?? 99;
    if (rankCur !== rankBest) return rankCur < rankBest ? cur : best;
    return cur.natural.price < best.natural.price ? cur : best;
  });
};
