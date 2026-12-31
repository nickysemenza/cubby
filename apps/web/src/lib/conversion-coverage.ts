import type { IngredientApplicabilityKey } from "@cubby/schemas/codec";
import { baseKind } from "@cubby/schemas/problems";
import type { UnitMapping } from "@cubby/schemas/unitmapping";

import { isMoneyMapping } from "~/lib/price-mapping-utils";
import {
  getAllUnitMappingsFromProduct,
  type ProductQuoteInput,
  quoteProducts,
} from "~/lib/unit-mapping-utils";
import { wasm } from "~/lib/wasm";

/**
 * Conversion coverage — how "complete" a product's unit graph is, across the
 * four base measurement kinds (weight, volume, money, calories).
 *
 * Source of truth is the real unit-graph: each of the 6 base-kind pairs is
 * probed with `safeConvertAmount` (the same engine the costing rollup uses), so
 * the result reflects actual convertibility — chained graph paths included — not
 * a structural guess. The detail view renders the per-pair grid; compact (table)
 * cells render the kind icons, lit when a kind participates in any working
 * conversion. Both read from this one result, so they never disagree.
 *
 * (Probes are directional, matching the original capabilities grid: density
 * bridges are one-directional, so e.g. weight→volume and volume→weight aren't
 * the same test.)
 */

// Single-sourced from the `baseKind` Zod enum so the problem schemas' coverage
// type and this costing module share one definition of the four kinds.
export const BASE_KINDS = baseKind.options;
export type BaseKind = (typeof BASE_KINDS)[number];

/**
 * Kind set for USDA foods. A USDA record has no price by definition, so money
 * can never participate — grading it against the full 4-kind universe would peg
 * every food below "complete". Restricting to weight/volume/calories lets a
 * fully-convertible USDA food read as "complete".
 */
export const USDA_KINDS = ["weight", "volume", "calories"] as const;

/**
 * The kind universe an ingredient is graded against: all four base kinds minus
 * the ones the user marked "not applicable" (`ingredient.naKinds`). The single
 * place that opt-out is interpreted — pass the result as the `kinds` arg to
 * {@link conversionCoverage} (so an N/A kind can't peg the tier below complete)
 * AND surface it as `coverage.applicable` so the UI can render N/A as "—" rather
 * than a missing gap. Never reaches the conversion engine, so it can't corrupt
 * costing; a forgotten call site just falls back to grading all four kinds.
 */
export function gradedKinds(
  naKinds?: readonly IngredientApplicabilityKey[] | null,
): BaseKind[] {
  if (!naKinds || naKinds.length === 0) return [...BASE_KINDS];
  const na = new Set(naKinds);
  return BASE_KINDS.filter((k) => !na.has(k));
}

export type CoverageTier = "complete" | "good" | "partial" | "none";

interface CoveragePair {
  from: BaseKind;
  to: BaseKind;
  success: boolean;
}

export interface ConversionCoverage {
  /** Base kinds that participate in at least one working conversion (lit icons). */
  covered: Set<BaseKind>;
  /** |covered| ∈ {0,2,3,4} (a lone kind has no pair, so never 1). */
  kindsCovered: number;
  /** The 6 base-kind pairs, for the detail grid. */
  pairs: CoveragePair[];
  tier: CoverageTier;
  /** Disconnected components from the same graph build. */
  islands: readonly (readonly string[])[];
}

const isBaseKind = (value: string): value is BaseKind =>
  BASE_KINDS.some((kind) => kind === value);

const coverageFromPairs = (
  pairs: CoveragePair[],
  kinds: readonly BaseKind[],
  islands: readonly (readonly string[])[],
): ConversionCoverage => {
  // A kind is "covered" (lit) if it's an endpoint of any working conversion —
  // i.e. the icons are exactly a summary of the green cells in the grid.
  const covered = new Set<BaseKind>();
  for (const pair of pairs) {
    if (pair.success) {
      covered.add(pair.from);
      covered.add(pair.to);
    }
  }

  // Tiers are relative to the size of the requested universe so the thresholds
  // hold for both 4-kind (products: 4→complete, 3→good, 2→partial) and 3-kind
  // (USDA: 3→complete, 2→good).
  const total = kinds.length;
  const kindsCovered = covered.size;
  const tier: CoverageTier =
    kindsCovered >= total
      ? "complete"
      : kindsCovered >= total - 1
        ? "good"
        : kindsCovered >= 2
          ? "partial"
          : "none";

  return { covered, kindsCovered, pairs, tier, islands };
};

/**
 * Connected components over physical mappings only. Money edges (the
 * synthesized `1 each = $price` edge or legacy stored money rows) are excluded
 * so a money group is never reported as an island or offered as a bridge side.
 */
export function physicalUnitMappingIslands(
  mappings: ReadonlyArray<
    Pick<UnitMapping, "a" | "b"> & { source?: string | null }
  >,
): string[][] {
  const physical = mappings.filter((mapping) => !isMoneyMapping(mapping));
  if (physical.length === 0) return [];
  return wasm.detect_unit_mapping_islands(physical);
}

export function conversionCoverage(
  mappings: UnitMapping[],
  kinds: readonly BaseKind[] = BASE_KINDS,
): ConversionCoverage {
  // Build the MeasureGraph ONCE in Rust for all base-kind probes and island
  // detection instead of 6–7 separate crossings.
  const diagnostics = wasm.unit_graph_diagnostics(mappings, [...kinds]);
  const pairs: CoveragePair[] = diagnostics.pairs.flatMap((p) =>
    isBaseKind(p.from) && isBaseKind(p.to)
      ? [{ from: p.from, to: p.to, success: p.success }]
      : [],
  );
  const islands = mappings.some(isMoneyMapping)
    ? physicalUnitMappingIslands(mappings)
    : diagnostics.islands;

  return coverageFromPairs(pairs, kinds, islands);
}

const canConvertToCalories = (
  unit: "g" | "ml",
  mappings: UnitMapping[],
): boolean => {
  try {
    const result = wasm.conv_amount_to_kind(mappings, "calories", {
      value: 1,
      unit,
    });
    return Number.isFinite(result.value);
  } catch {
    return false;
  }
};

/**
 * Conversion coverage for a single product, with `quoteProducts` authoritative
 * for every physical↔money pair in both directions (never letting raw mapping
 * graph bridges contradict the quote engine, and never inserting measured
 * prices into mappings).
 */
export function productConversionCoverage(
  product: ProductQuoteInput,
  kinds: readonly BaseKind[] = BASE_KINDS,
  effectiveMappings?: UnitMapping[],
): ConversionCoverage {
  const mappings = effectiveMappings ?? getAllUnitMappingsFromProduct(product);
  const base = conversionCoverage(mappings, kinds);
  if (!kinds.includes("money")) {
    return base;
  }
  const [perGram, perMl, perKcal] =
    quoteProducts([
      {
        product,
        amounts: [
          { value: 1, unit: "g" },
          { value: 1, unit: "ml" },
          { value: 1, unit: "kcal" },
        ],
      },
    ])[0] ?? [];
  const weightToMoney = perGram != null;
  const volumeToMoney = perMl != null;
  const caloriesToMoney = perKcal != null;

  // Money-in requires a strictly positive lower rate (free / possibly-free items
  // have no single amount that $X buys), while money-out still works at $0.
  const moneyToWeight = perGram != null && perGram.price.value > 0;
  const moneyToVolume = perMl != null && perMl.price.value > 0;
  const directMoneyToCalories = perKcal != null && perKcal.price.value > 0;

  const hasPair = (from: BaseKind, to: BaseKind) =>
    base.pairs.some((p) => p.from === from && p.to === to && p.success);
  const weightToCalories =
    hasPair("weight", "calories") ||
    (moneyToWeight &&
      !kinds.includes("weight") &&
      canConvertToCalories("g", mappings));
  const volumeToCalories =
    hasPair("volume", "calories") ||
    (moneyToVolume &&
      !kinds.includes("volume") &&
      canConvertToCalories("ml", mappings));
  const moneyToCalories =
    directMoneyToCalories ||
    (moneyToWeight && weightToCalories) ||
    (moneyToVolume && volumeToCalories);

  const moneyOutSuccess = (from: BaseKind): boolean => {
    if (from === "weight") return weightToMoney;
    if (from === "volume") return volumeToMoney;
    if (from === "calories") return caloriesToMoney;
    return false;
  };
  const moneyInSuccess = (to: BaseKind): boolean => {
    if (to === "weight") return moneyToWeight;
    if (to === "volume") return moneyToVolume;
    if (to === "calories") return moneyToCalories;
    return false;
  };

  const pairs = base.pairs.map((pair) => {
    if (pair.to === "money") {
      return { ...pair, success: moneyOutSuccess(pair.from) };
    }
    if (pair.from === "money") {
      return { ...pair, success: moneyInSuccess(pair.to) };
    }
    return pair;
  });

  return coverageFromPairs(pairs, kinds, base.islands);
}

/**
 * Conversion coverage across an ingredient's products without ever pooling two
 * products' prices: each product's pairs are evaluated in its own graph and
 * unioned by pair capability.
 */
export function ingredientConversionCoverage(
  products: readonly ProductQuoteInput[],
  kinds: readonly BaseKind[] = BASE_KINDS,
  mappingsByProduct?: readonly (UnitMapping[] | undefined)[],
): ConversionCoverage {
  if (products.length === 0) return conversionCoverage([], kinds);
  if (products.length === 1) {
    return productConversionCoverage(
      products[0]!,
      kinds,
      mappingsByProduct?.[0],
    );
  }
  const perProduct = products.map((product, index) =>
    productConversionCoverage(product, kinds, mappingsByProduct?.[index]),
  );
  const first = perProduct[0]!;
  const pairs = first.pairs.map((pair, index) => ({
    ...pair,
    success: perProduct.some((cov) => cov.pairs[index]?.success === true),
  }));
  return coverageFromPairs(pairs, kinds, []);
}
