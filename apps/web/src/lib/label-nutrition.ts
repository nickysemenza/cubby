import type { WUnitMapping } from "@cubby/recipebridge";
import type { ProductShortcode } from "@cubby/schemas/identifiers";
import type { ProductLabelNutrition } from "@cubby/schemas/nutrition";
import {
  buildNutrients,
  type FoodSummary,
  getNutrientKey,
  getNutrientUnitString,
  isNutrientKey,
  isTier1Nutrient,
  type NutrientKey,
  type NutrientsPer100,
} from "@cubby/usda";

import { wasm } from "~/lib/wasm";

// A per-product label-nutrition override synthesizes the same shape of edges
// USDA nutrition does (recipebridge's `nutrition_mappings`: `100 g = X <unit>`)
// via Rust `label_nutrition_mappings`. Precedence is label > fdc_id (USDA) >
// none, enforced by `productWasmInputs` in `unit-mapping-utils.ts`.

/**
 * Scale a label's per-serving amounts to per-100 g, keyed by USDA nutrient
 * code — the same shape `nutrients_per_100`/`NutrientsPer100` already use.
 */
export const labelNutrientsPer100 = (
  label: ProductLabelNutrition,
): NutrientsPer100 => {
  const scaled: Partial<Record<NutrientKey, number>> = {};
  for (const [key, value] of Object.entries(label.nutrients)) {
    if (value != null && isNutrientKey(key)) {
      scaled[key] = (value / label.servingGrams) * 100;
    }
  }
  if (label.inferenceEvidence) {
    for (const key of label.inferredZeroNutrients ?? []) {
      if (label.nutrients[key] === undefined) scaled[key] = 0;
    }
  }
  return buildNutrients(scaled);
};

/**
 * One `100 g = X <unit>` edge per labelled nutrient, provenance-tagged to this
 * product — synthesized by Rust `recipebridge::label_nutrition_mappings` so
 * scaling and non-finite/negative guards match `nutrition_mappings` verbatim.
 */
export const labelNutritionMappings = (
  productId: ProductShortcode,
  label: ProductLabelNutrition,
): WUnitMapping[] => {
  const nutrients: Array<{
    unit: string;
    value: number;
    inferred_zero?: boolean;
  }> = [];
  const rawNutrients: Partial<Record<NutrientKey, number>> = {};
  for (const [key, value] of Object.entries(label.nutrients)) {
    if (value != null && isNutrientKey(key)) {
      rawNutrients[key] = value;
    }
  }
  const inferredKeys = new Set<NutrientKey>();
  if (label.inferenceEvidence) {
    for (const key of label.inferredZeroNutrients ?? []) {
      if (label.nutrients[key] === undefined) {
        rawNutrients[key] = 0;
        inferredKeys.add(key);
      }
    }
  }
  // Iterate through `buildNutrients` so mapping order and tier-1 filtering
  // match `labelNutrientsPer100` verbatim.
  for (const [fdcCode, value] of Object.entries(buildNutrients(rawNutrients))) {
    if (!isTier1Nutrient(fdcCode)) continue;
    const key = getNutrientKey(fdcCode);
    const inferred = inferredKeys.has(key);
    nutrients.push({
      unit: getNutrientUnitString(key),
      value,
      ...(inferred ? { inferred_zero: true } : {}),
    });
  }
  // SAFETY: `label_nutrition_mappings` emits `Vec<WUnitMapping>` via wasm-bindgen
  // whose runtime shape is `WUnitMapping[]` (`readonly` in the generated d.ts).
  return wasm.label_nutrition_mappings(productId, {
    serving_grams: label.servingGrams,
    nutrients,
  }) as WUnitMapping[];
};

/**
 * Which source a product's nutrition contribution comes from. Precedence:
 * label > fdc_id (USDA) > none — a label supersedes USDA outright rather than
 * combining with it (see `productWasmInputs`), so this is a strict priority
 * order, not a union.
 */
export const productNutritionSource = (p: {
  labelNutrition: ProductLabelNutrition | null;
  food: FoodSummary | null;
}): "label" | "usda" | "none" => {
  if (p.labelNutrition != null) return "label";
  if (p.food != null) return "usda";
  return "none";
};
