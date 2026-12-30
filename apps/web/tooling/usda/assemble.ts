import { BARCODE_RE } from "@cubby/schemas/values/upc";
import { TIER1_CODES } from "@cubby/schemas/usda-food";
import type { FoodPortion } from "@cubby/schemas/usda-food";
import { z } from "zod";

const DATA_TYPE_ALIASES = new Map([
  // USDA ships the market acquisition data type misspelled.
  ["market_acquistion", "market_acquisition"],
]);

export const normalizeDataType = (dataType: string): string =>
  DATA_TYPE_ALIASES.get(dataType) ?? dataType;

/**
 * FDC writes publication_date as ISO `YYYY-MM-DD` except for a few rows in
 * `M/D/YYYY`; both become ISO so revisions order by date, not by string.
 */
export function isoPublicationDate(
  value: string,
  fdcId: number,
): string | null {
  if (value === "") return null;
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u.exec(value);
  const [, month = "", day = "", year = ""] = us ?? [];
  const iso = us
    ? `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`
    : value;
  if (/^\d{4}-\d{2}-\d{2}$/u.test(iso)) {
    const date = new Date(`${iso}T00:00:00Z`);
    if (
      Number.isFinite(date.getTime()) &&
      date.toISOString().slice(0, 10) === iso
    ) {
      return iso;
    }
  }
  throw new Error(`fdc_id ${fdcId}: unreadable publication_date "${value}"`);
}

/**
 * The published gtin_upc as `brandedFoodInfo.gtin_upc`: FDC strips leading
 * zeros from some UPC-As, so 1-11 digits pad back to 12. A value that still is
 * not barcode-shaped (hyphenated, 15+ digits) has no representable barcode.
 */
export function publishedGtinUpc(value: string): string | null {
  const padded = /^\d{1,11}$/u.test(value) ? value.padStart(12, "0") : value;
  return BARCODE_RE.test(padded) ? padded : null;
}

export const stagedFood = z.object({
  fdc_id: z.number().int(),
  data_type: z.string(),
  description: z.string(),
  gtin_upc: z.string().nullable(),
  brand_owner: z.string().nullable(),
  brand_name: z.string().nullable(),
  branded_food_category: z.string().nullable(),
  ingredients: z.string().nullable(),
  serving_size: z.number().nullable(),
  serving_size_unit: z.string().nullable(),
  household_serving_fulltext: z.string().nullable(),
  ndb_number: z.number().int().nullable(),
});
export type StagedFood = z.infer<typeof stagedFood>;

export const stagedNutrient = z.object({
  amount: z.number(),
  name: z.string(),
  unit: z.string(),
  nutrient_nbr: z.string().nullable(),
});
export type StagedNutrient = z.infer<typeof stagedNutrient>;

const TIER1 = new Set(TIER1_CODES);

/**
 * Foundation foods report energy, carbohydrate and fat under newer methods
 * (Atwater energy, carbohydrate by summation, NLEA total fat) and often omit
 * the classic SR Legacy codes. Each Tier 1 code falls back to these, in order,
 * only when the food carries no value for the classic code.
 */
const TIER1_FALLBACKS: Readonly<Record<string, readonly string[]>> = {
  "208": ["958", "957"],
  "205": ["205.2"],
  "204": ["298"],
};

function tier1Per100(nutrients: readonly StagedNutrient[]) {
  const byCode = new Map<string, number>();
  for (const nutrient of nutrients) {
    if (nutrient.nutrient_nbr)
      byCode.set(nutrient.nutrient_nbr, nutrient.amount);
  }
  const per100: Record<string, number> = {};
  for (const [code, amount] of byCode) {
    if (TIER1.has(code)) per100[code] = amount;
  }
  for (const [code, fallbacks] of Object.entries(TIER1_FALLBACKS)) {
    if (code in per100) continue;
    const fallback = fallbacks.find((candidate) => byCode.has(candidate));
    const amount = fallback === undefined ? undefined : byCode.get(fallback);
    if (amount !== undefined) per100[code] = amount;
  }
  return per100;
}

/**
 * The `FoodSummary` the old D1 importer and edge bundles produced, before
 * schema validation (units and data types are checked by the shard line).
 */
export function assembleFood(
  food: StagedFood,
  nutrients: readonly StagedNutrient[],
  portions: readonly FoodPortion[],
) {
  return {
    fdc_id: food.fdc_id,
    foodInfo: { data_type: food.data_type, description: food.description },
    brandedFoodInfo: food.gtin_upc
      ? {
          brand_owner: food.brand_owner,
          brand_name: food.brand_name,
          branded_food_category: food.branded_food_category,
          gtin_upc: food.gtin_upc,
          ingredients: food.ingredients,
          serving: {
            serving_size: food.serving_size,
            serving_size_unit: food.serving_size_unit,
            household_serving_fulltext: food.household_serving_fulltext,
          },
        }
      : null,
    legacyFoodInfo: food.ndb_number ? { ndb_number: food.ndb_number } : null,
    nutritionInfo: {
      nutrientSummary: nutrients.map(({ amount, name, unit }) => ({
        amount,
        name,
        unit,
      })),
      nutrientsPer100: tier1Per100(nutrients),
    },
    portionInfoRaw: portions,
  };
}
