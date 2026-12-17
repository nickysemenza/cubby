import type { WUnitMapping } from "@cubby/recipebridge";
import type { ProductShortcode } from "@cubby/schemas/identifiers";
import type { ProductLabelNutrition } from "@cubby/schemas/nutrition";
import {
  buildNutrients,
  TIER1_NUTRIENTS,
  TIER1_NUTRIENT_KEYS,
  type FoodSummary,
  type FoodSummaryCompact,
  getNutrientKey,
  getNutrientUnitString,
  isNutrientKey,
  isTier1Nutrient,
  type NutrientKey,
  type NutrientsPer100,
} from "@cubby/schemas/usda-food";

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

/** Compare only like bases. A link alone does not verify a formulation. */
export function productEvidence(
  label: ProductLabelNutrition | null,
  food:
    | (Pick<FoodSummaryCompact, "fdc_id" | "foodInfo" | "nutritionInfo"> &
        Partial<Pick<FoodSummary, "brandedFoodInfo">>)
    | null,
) {
  const basis = wasm.serving_basis_unit(
    food?.brandedFoodInfo?.serving?.serving_size_unit ?? undefined,
  );
  const reported = Object.fromEntries(
    Object.entries(food?.nutritionInfo?.nutrientsPer100 ?? {}).filter(
      ([, amount]) =>
        Number.isFinite(amount) &&
        amount >= 0 &&
        !(
          amount === 0 &&
          (food?.brandedFoodInfo || food?.foodInfo.data_type === "branded_food")
        ),
    ),
  );
  const supplements: NutrientKey[] = [];
  const differences: { key: NutrientKey; label: number; usda: number }[] = [];
  if (!label)
    return {
      nutrients: reported,
      supplements,
      differences,
      inferred: new Array<NutrientKey>(),
      basis: basis === "ml" ? ("ml" as const) : ("g" as const),
    };
  const nutrients = labelNutrientsPer100(label);
  const inferred = new Set(
    label.inferenceEvidence
      ? label.inferredZeroNutrients?.filter(
          (key) => label.nutrients[key] === undefined,
        )
      : [],
  );
  if (basis === "g" && food) {
    for (const key of TIER1_NUTRIENT_KEYS) {
      const { code } = TIER1_NUTRIENTS[key];
      const amount = reported[code];
      if (amount === undefined) continue;
      if (label.nutrients[key] != null) {
        inferred.delete(key);
        const printed = nutrients[code];
        if (printed !== undefined && Math.abs(printed - amount) > 1e-8)
          differences.push({ key, label: printed, usda: amount });
      } else if (label.formulation?.verifiedFdcId === food.fdc_id) {
        nutrients[code] = amount;
        supplements.push(key);
        inferred.delete(key);
      }
    }
  }
  return {
    nutrients,
    supplements,
    differences,
    inferred: [...inferred],
    basis: "g" as const,
  };
}

export function genericReferenceId(food: FoodSummary | null) {
  return food &&
    !food.brandedFoodInfo &&
    (food.foodInfo.data_type === "sr_legacy_food" ||
      food.foodInfo.data_type === "foundation_food")
    ? food.fdc_id
    : undefined;
}

/** Package size is irrelevant only after verification of the same recipe.
 * With no manufacturer reference, require the full normalized label signature
 * as well as an explicitly identified variant and ingredient list. */
export function formulationId(
  label: ProductLabelNutrition | null,
  food: FoodSummary | null,
) {
  // Only an explicit link to the very same USDA reference is shared.
  // A similar name, another preparation or a package label is independent.
  if (!label && genericReferenceId(food) != null)
    return JSON.stringify(["reference", food?.fdc_id]);
  const proof = label?.formulation;
  if (proof?.manufacturerReference)
    return JSON.stringify(["manufacturer", proof.manufacturerReference]);
  const branded = food?.brandedFoodInfo;
  const variant = label
    ? proof?.variant
    : branded?.brand_owner && branded.brand_name
      ? JSON.stringify([
          branded.brand_owner,
          branded.brand_name,
          food?.foodInfo.description,
        ])
      : null;
  const ingredients = label ? proof?.ingredients : branded?.ingredients;
  if (!variant || !ingredients?.trim()) return undefined;
  const { nutrients, basis, inferred } = productEvidence(label, food);
  const values = TIER1_NUTRIENT_KEYS.map((key) => {
    const amount = nutrients[TIER1_NUTRIENTS[key].code];
    return inferred.includes(key) ? null : (amount?.toFixed(6) ?? null);
  });
  if (values.filter((v) => v !== null).length < 4) return undefined;
  const normalize = (s: string) => s.toLowerCase().trim().replace(/\s+/g, " ");
  return JSON.stringify([
    normalize(variant),
    normalize(ingredients),
    basis,
    values,
  ]);
}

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
 * label > fdc_id (USDA) > none — the primary source is the package label. A verified match may
 * contribute individual missing nutrients.
 */
export const productNutritionSource = (p: {
  labelNutrition: ProductLabelNutrition | null;
  food: FoodSummary | null;
}): "label" | "usda" | "none" => {
  if (p.labelNutrition != null) return "label";
  if (p.food != null) return "usda";
  return "none";
};
