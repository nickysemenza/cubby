import type {
  AmountKind,
  WAmount,
  WAveragedPrices,
  WAveragePrice,
  WFoodInput,
  WFoodState,
  WMeasuredPrice,
  WPriceQuote,
  WProductInput,
  WUnitMapping,
} from "@cubby/recipebridge";
import type { Amount } from "@cubby/schemas/codec";
import {
  type ProductShortcode,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import type { ProductLabelNutrition } from "@cubby/schemas/nutrition";
import type {
  ProductAveragePrice,
  ProductMeasuredPrice,
} from "@cubby/schemas/product-fields";
import type { UnitMapping } from "@cubby/schemas/unitmapping";
import {
  type FoodSummary,
  type FoodSummaryCompact,
  getNutrientKey,
  getNutrientUnitString,
  isTier1Nutrient,
} from "@cubby/schemas/usda-food";
import type { ReadonlyDeep } from "type-fest";

import { labelNutritionMappings, productEvidence } from "~/lib/label-nutrition";
import { wasm } from "~/lib/wasm";

// Mapping synthesis (portions, the bare-count-guarded serving edge, nutrition
// edges, the "1 each = $price" edge) lives in Rust — recipebridge's
// food_mappings module — so client display, server totals, and the costing
// engine all derive conversion edges from one implementation. This module is
// the thin boundary wrapper: project inputs, recast outputs.

/**
 * Derive unambiguous thermal/preparation state (`raw` vs `cooked`) from a USDA
 * food description's comma-separated clauses via Rust (`usda_food_state`).
 * Returns `null` when absent or ambiguous (e.g. `"prepared from dry"`).
 */
export const usdaFoodState = (description: string): WFoodState | null =>
  wasm.usda_food_state(description) ?? null;

/**
 * Project a `FoodSummary` down to the WASM synthesis input (the
 * mapping-relevant subset). Tier-1 filtering and conversion-target labeling
 * ("g protein", "kcal") happen here so `TIER1_NUTRIENTS` stays TS-owned.
 */
export const toWFoodInput = (food: FoodSummaryCompact): WFoodInput => {
  const nutrients_per_100 = Object.entries(
    food.nutritionInfo?.nutrientsPer100 ?? {},
  ).flatMap(([code, amount]) =>
    amount >= 0 && Number.isFinite(amount) && isTier1Nutrient(code)
      ? [
          {
            unit: getNutrientUnitString(getNutrientKey(code)),
            amount,
          },
        ]
      : [],
  );
  const food_state =
    nutrients_per_100.length > 0
      ? usdaFoodState(food.foodInfo.description)
      : null;
  return {
    fdc_id: food.fdc_id,
    portions: food.portionInfoRaw.map((p) => ({
      amount: p.amount,
      modifier: p.modifier,
      gram_weight: p.gram_weight,
    })),
    serving: food.brandedFoodInfo?.serving ?? null,
    nutrients_per_100,
    ...(food_state ? { food_state } : {}),
    ...(food.foodInfo.data_type ? { data_type: food.foodInfo.data_type } : {}),
  };
};

/**
 * The persisted `Amount` (camelCase `upperValue`) or `WAmount` (snake
 * `upper_value`) → the engine's `WAmount`. Mapping here is what lets a ranged
 * amount ("2–3 cups") reach the engine without dropping its upper bound.
 */
export const toWAmount = (
  amount: Pick<Amount, "value" | "unit" | "upperValue"> & {
    upper_value?: number | null;
  },
): WAmount => {
  const upper = amount.upper_value ?? amount.upperValue;
  return {
    value: amount.value,
    unit: amount.unit,
    ...(upper != null ? { upper_value: upper } : {}),
  };
};

/** Normalize a TS `UnitMapping` (camelCase `upperValue`) or `WUnitMapping` for WASM. */
export const toWUnitMapping = (
  m: Pick<WUnitMapping, "source" | "sourceMetadata"> & {
    a: Parameters<typeof toWAmount>[0];
    b: Parameters<typeof toWAmount>[0];
  },
): WUnitMapping => ({
  a: toWAmount(m.a),
  b: toWAmount(m.b),
  ...(m.source !== undefined ? { source: m.source } : {}),
  ...(m.sourceMetadata !== undefined
    ? { sourceMetadata: m.sourceMetadata }
    : {}),
});

/**
 * Recast a WASM-synthesized mapping to the TS `UnitMapping`: brand the product
 * id, normalize the optional source/metadata to the required shape. Fresh
 * objects — the WASM proxy's cached results are shared/readonly. The metadata
 * fallback is defensive: every edge this boundary emits carries it.
 */
const toUnitMapping = (m: ReadonlyDeep<WUnitMapping>): UnitMapping => ({
  a: {
    value: m.a.value,
    unit: m.a.unit,
    ...(m.a.upper_value != null ? { upperValue: m.a.upper_value } : {}),
  },
  b: {
    value: m.b.value,
    unit: m.b.unit,
    ...(m.b.upper_value != null ? { upperValue: m.b.upper_value } : {}),
  },
  source: m.source ?? null,
  sourceMetadata:
    m.sourceMetadata?.type === "product"
      ? {
          type: "product",
          productId: parseShortcodeFor("product", m.sourceMetadata.productId),
          ...(m.sourceMetadata.inferredZero ? { inferredZero: true } : {}),
          ...(m.sourceMetadata.syntheticPrice ? { syntheticPrice: true } : {}),
        }
      : m.sourceMetadata?.type === "food"
        ? { type: "food", fdcId: m.sourceMetadata.fdcId }
        : { type: "manual" },
});

export const unitMappingsFromFood = (food: FoodSummaryCompact): UnitMapping[] =>
  wasm.unit_mappings_from_food(toWFoodInput(food)).map(toUnitMapping);

/** The engine emits one canonical serving alongside any named household portions. */
export function usdaServing(mappings: UnitMapping[]) {
  const mapping = mappings.find(
    (m) =>
      m.a.unit === "serving" &&
      m.a.value === 1 &&
      (m.b.unit === "g" || m.b.unit === "ml"),
  );
  if (!mapping) return null;
  return {
    value: mapping.b.value,
    unit: mapping.b.unit === "ml" ? ("ml" as const) : ("g" as const),
    source: mapping.source,
  };
}

/**
 * The unit USDA's per-100 nutrient figures are stated in for this food ("g",
 * or "ml" for mL-serving branded foods). Derived from the synthesized
 * mappings so the Rust normalizer (`nutrient_basis_unit` in
 * `food_mappings.rs`) stays the single source of truth.
 */
export const usdaNutrientBasis = (mappings: UnitMapping[]): "g" | "ml" =>
  mappings.find((m) => m.source === "USDA nutrition")?.a.unit === "ml"
    ? "ml"
    : "g";

/**
 * The unit USDA's per-100 nutrient figures are stated in for this food's
 * serving metadata, when only the food (not its synthesized mappings) is
 * available. Mirrors `normalize_serving_size_unit` in `food_mappings.rs`:
 * `MLT`/`MC`/`ml` mean the label's serving is stated in mL, anything else
 * (including no serving at all) defaults to `g`.
 */
export const servingBasisUnit = (
  food: Pick<FoodSummary, "brandedFoodInfo"> | null | undefined,
): "g" | "ml" =>
  wasm.serving_basis_unit(
    food?.brandedFoodInfo?.serving?.serving_size_unit ?? undefined,
  ) === "ml"
    ? "ml"
    : "g";

/** Map public/server measured prices onto the WASM engine's ordered input list. */
const toWMeasuredPrices = (
  measuredPrices: readonly ProductMeasuredPrice[],
): WMeasuredPrice[] =>
  measuredPrices.map((mp) => ({
    amount: { value: mp.amount.value, unit: mp.amount.unit },
    price: mp.price,
  }));

/** Map published average-price groups onto the WASM engine's input list. */
const toWAveragePrices = (
  averagePrices: readonly ProductAveragePrice[],
): WAveragePrice[] =>
  averagePrices.map((group) => ({
    unit: group.unit,
    price: group.price,
    count: group.count,
    estimated: group.estimated,
  }));

/**
 * The shared `{unit_mappings, food, measured_prices, average_prices}` half of a
 * WASM product-mapping input — used by `toWProductInput` (recipe-costing's batch
 * WASM call), `getAllUnitMappingsFromProduct`, `getProductDisplays`,
 * `quoteProducts`, and `spendOnProducts`, so every surface agrees on label
 * precedence and measured/average-price projection.
 *
 * Only verified same-formulation USDA nutrients can fill gaps in a label.
 * Preserve their original source on the mapping and keep serving distinct from each.
 */
export const productWasmInputs = (product: {
  id: ProductShortcode;
  unitMappings: WUnitMapping[];
  food: FoodSummary | null;
  labelNutrition: ProductLabelNutrition | null;
  measuredPrices: readonly ProductMeasuredPrice[];
  averagePrices?: readonly ProductAveragePrice[] | null;
}): WProductInputLike => {
  const measured_prices = toWMeasuredPrices(product.measuredPrices);
  const average_prices =
    product.averagePrices != null
      ? toWAveragePrices(product.averagePrices)
      : undefined;
  const label = product.labelNutrition;
  const food = product.food ? toWFoodInput(product.food) : null;
  if (
    food &&
    (product.food?.brandedFoodInfo ||
      product.food?.foodInfo.data_type === "branded_food")
  ) {
    food.nutrients_per_100 = food.nutrients_per_100.filter(
      (n) => n.amount !== 0,
    );
  }
  const unit_mappings = product.unitMappings.map(toWUnitMapping);
  if (!label)
    return {
      unit_mappings,
      food,
      measured_prices,
      ...(average_prices !== undefined ? { average_prices } : {}),
    };
  const evidence = productEvidence(label, product.food);
  const filled = new Set(evidence.supplements.map(getNutrientUnitString));
  return {
    unit_mappings: [
      ...unit_mappings,
      ...labelNutritionMappings(product.id, {
        ...label,
        inferredZeroNutrients: evidence.inferred,
      }),
      {
        a: { value: 1, unit: "serving" },
        b: { value: label.servingGrams, unit: "g" },
        source: "label serving",
        sourceMetadata: { type: "product", productId: product.id },
      },
    ],
    food: food
      ? {
          ...food,
          nutrients_per_100: food.nutrients_per_100.filter((n) =>
            filled.has(n.unit),
          ),
          food_state: null,
        }
      : null,
    measured_prices,
    ...(average_prices !== undefined ? { average_prices } : {}),
  };
};

/** The subset of `WProductInput` {@link productWasmInputs} projects. */
type WProductInputLike = {
  unit_mappings: WUnitMapping[];
  food: WFoodInput | null;
  measured_prices: WMeasuredPrice[];
  average_prices?: WAveragePrice[];
};

/** Product fields required to cross into recipebridge mapping/display/pricing calls. */
export type ProductMappingInput = {
  // All fields are required (not optional) on purpose: omitting one would
  // silently drop a synthesized edge or measured price — e.g. a missing
  // `price` or `measuredPrices` computes "no cost" with no error. Required
  // params make that a compile error instead.
  id: ProductShortcode;
  // Stored mappings are only forwarded to WASM, which treats `sourceMetadata`
  // as optional — so accept the metadata-less shape (`WUnitMapping`) too. This
  // lets server callers pass raw DB rows (a/b/source) without synthesizing the
  // provenance the synthesis ignores.
  unitMappings: WUnitMapping[];
  food: FoodSummary | null;
  labelNutrition: ProductLabelNutrition | null;
  price: number | null;
  measuredPrices: readonly ProductMeasuredPrice[];
  /** Collapsed average-price groups for consumption/display pricing; omit for valuation or legacy evidence. */
  averagePrices?: readonly ProductAveragePrice[] | null;
};

const toProductWasmInput = (product: ProductMappingInput): WProductInput => ({
  id: product.id,
  price: product.price,
  ...productWasmInputs(product),
});

/**
 * What identifies a loose item sold by the piece, so `1 whole` can cost `1 each`.
 * Recipe costing and quotes share it; {@link getProductDisplays} and
 * {@link getAllUnitMappingsFromProduct} leave it out.
 */
export const packageIdentity = (product: {
  name?: string | null;
  packageForm?: string | null;
}): Pick<WProductInput, "name" | "package_form"> => ({
  ...(product.name ? { name: product.name } : {}),
  ...(product.packageForm ? { package_form: product.packageForm } : {}),
});

/** Required for the same reason as the rest: a missing name loses a price silently. */
export type ProductQuoteInput = ProductMappingInput & {
  name: string | null;
  packageForm: string | null;
};

const toQuoteWasmInput = (product: ProductQuoteInput): WProductInput => ({
  ...toProductWasmInput(product),
  ...packageIdentity(product),
});

/**
 * Price many products in one WASM call, each from its own prices and sizes.
 * One list per request and one entry per amount, both in input order; `null`
 * means the product has no price that converts to that amount.
 */
export const quoteProducts = (
  requests: readonly {
    product: ProductQuoteInput;
    amounts: readonly Amount[];
  }[],
): (WPriceQuote | null)[][] =>
  requests.length === 0
    ? []
    : wasm
        .quote_products(
          requests.map(({ product, amounts }) => ({
            product: toQuoteWasmInput(product),
            amounts: amounts.map(toWAmount),
          })),
        )
        .map((quotes) => quotes.map((quote) => quote ?? null));

export type BoughtAmount = {
  productId: ProductShortcode;
  amount: Amount;
  /** The price of one `amount.unit`. */
  rate: WPriceQuote;
};

/** A kind of amount, or a count of one unit, such as `other:each`. */
export type SpendTarget = AmountKind | `other:${string}`;

/**
 * How much of each kind `money` buys, from the cheapest product that reaches
 * that kind. `null` when none does, or when the cheapest is or may be free.
 */
export const spendOnProducts = (
  products: readonly ProductQuoteInput[],
  money: Amount,
  kinds: readonly SpendTarget[],
): (BoughtAmount | null)[] =>
  wasm
    .spend_on_products(products.map(toQuoteWasmInput), toWAmount(money), [
      ...kinds,
    ])
    .map((bought) =>
      bought
        ? {
            productId: parseShortcodeFor("product", bought.product_id),
            amount: {
              value: bought.amount.value,
              unit: bought.amount.unit,
              ...(bought.amount.upper_value != null
                ? { upperValue: bought.amount.upper_value }
                : {}),
            },
            rate: bought.rate,
          }
        : null,
    );

/**
 * Gets all unit mappings from a product: stored measurement conversions, plus
 * conversions derived from food data (or a label nutrition override, which
 * supersedes it), plus the synthesized per-each price edge. Measured prices
 * are never emitted as mapping edges.
 */
export const getAllUnitMappingsFromProduct = (
  product: ProductMappingInput,
): UnitMapping[] =>
  wasm.product_unit_mappings(toProductWasmInput(product)).map(toUnitMapping);

/**
 * Synthesize unit mappings and comparable per-unit prices for a batch of
 * products in one WASM call, honoring each product's measured prices without
 * pooling prices across products.
 */
export const getProductDisplays = (
  products: readonly ProductMappingInput[],
): {
  unitPriceMappings: UnitMapping[];
  unitPrice: {
    natural: { unit: string; price: number } | null;
    perGram: number | null;
  };
  /** The prices averaged into `unitPrice.natural`; null when it is not an average. */
  averaged: WAveragedPrices | null;
}[] =>
  wasm
    .product_display_batch(products.map(toProductWasmInput))
    .map((display) => ({
      unitPriceMappings: display.mappings.map(toUnitMapping),
      unitPrice: {
        natural: display.natural ?? null,
        perGram: display.per_gram ?? null,
      },
      // Beside `unitPrice`, not in it: that object is a published field.
      averaged: display.averaged ?? null,
    }));

/**
 * Aggregates unit mappings from all products for an entity with multiple products
 * (e.g., an ingredient that has multiple linked products)
 */
export const getIngredientMappings = <
  T extends {
    product: Array<{
      id: ProductShortcode;
      unitMappings: UnitMapping[];
      food: FoodSummary | null;
      labelNutrition: ProductLabelNutrition | null;
      price: number | null;
      measuredPrices: readonly ProductMeasuredPrice[];
      averagePrices?: readonly ProductAveragePrice[] | null;
    }>;
  },
>(
  entity: T,
): UnitMapping[] => {
  return entity.product.flatMap((p) => getAllUnitMappingsFromProduct(p));
};
