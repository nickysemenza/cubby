import { capitalize } from "@cubby/schemas/values/text-case";
import { barcodeDigits } from "@cubby/schemas/values/upc";
import { z } from "zod";

// Re-exported so importers that also need USDA schemas keep one import.
export { upc } from "@cubby/schemas/values/upc";

// NDB (Nutrient Data Bank) number - USDA-specific identifier
export const ndb = z.number().max(99999).min(1000).describe("USDA NDB number");

// FDC ID — FoodData Central's universal food identifier. Every USDA food
// (branded, foundation, sr_legacy, survey) has exactly one positive-integer
// fdc_id, so it's the canonical, type-agnostic key for linking a product to any
// food — unlike `upc` (branded only) or `ndb` (sr_legacy only). Use this schema
// everywhere an fdc_id is validated.
export const fdcId = z
  .number()
  .int()
  .positive()
  .describe("USDA FoodData Central id (universal food primary key)");

// select distinct unit_name from nutrient;
const nutrient_unit_name = z
  .enum([
    "MG_ATE",
    "kJ",
    "MCG_RE",
    "KCAL",
    "SP_GR",
    "PH",
    "UG",
    "MG_GAE",
    "UMOL_TE",
    "G",
    "MG",
    "IU",
  ])
  .meta({ id: "NutrientUnitName" });

// select distinct data_type from usda_food;
export const dataTypeEnum = z.enum([
  "agricultural_acquisition",
  "branded_food",
  "experimental_food",
  "foundation_food",
  "market_acquisition",
  "sample_food",
  "sr_legacy_food",
  "sub_sample_food",
  "survey_fndds_food",
]);
export type DataType = z.infer<typeof dataTypeEnum>;

// Human-friendly labels for the USDA data_type enum. Anything not listed falls
// back to a title-cased version of the raw value.
const DATA_TYPE_LABELS = {
  branded_food: "Branded",
  sr_legacy_food: "SR Legacy",
  foundation_food: "Foundation",
  survey_fndds_food: "Survey",
  experimental_food: "Experimental",
  agricultural_acquisition: "Agricultural",
  market_acquisition: "Market",
  sample_food: "Sample",
  sub_sample_food: "Sub-sample",
} as const satisfies Partial<Record<DataType, string>>;

export function dataTypeLabel(dataType: DataType): string {
  return (
    DATA_TYPE_LABELS[dataType] ?? dataType.split("_").map(capitalize).join(" ")
  );
}

// Preference order for ranking USDA search results, lower = surfaced first.
// This is EMPIRICAL: median nutrient count per food in the FDC dataset is
// SR Legacy ~85 > Survey ~65 > Foundation ~30 > Branded ~14, so richer
// (more-complete) reference foods out-rank sparse branded label data. The five
// sampling/research types carry ~0 nutrients and sort last (and are normally
// hidden by foodsOnly). Drives release search ordering (dataTypePriorityCase).
export const DATA_TYPE_PRIORITY = {
  sr_legacy_food: 0,
  survey_fndds_food: 1,
  foundation_food: 2,
  branded_food: 3,
  agricultural_acquisition: 4,
  market_acquisition: 4,
  sample_food: 4,
  sub_sample_food: 4,
  experimental_food: 4,
} as const satisfies Record<DataType, number>;

export const nutrientSummary = z
  .object({
    amount: z.number(),
    name: z.string(),
    unit: nutrient_unit_name,
  })
  .describe("usda food_nutrient and nutrient tables");
export const foodInfo = z
  .object({
    data_type: dataTypeEnum,
    description: z.string(),
  })
  .describe("usda food table");

// Generic nutrients record - maps nutrient codes (e.g., "203" for protein) to amounts
// Keys are USDA nutrient_nbr values (e.g., "203" for protein, "208" for kcal)
const nutrientsPer100 = z.record(z.string(), z.number());
export { nutrientsPer100 };
export type NutrientsPer100 = z.infer<typeof nutrientsPer100>;
export const brandedServingOut = z.object({
  serving_size: z.number().nullable(),
  serving_size_unit: z.string().nullable(),
  household_serving_fulltext: z.string().nullable(),
});

export const brandedFoodInfo = z.object({
  brand_owner: z.string().nullable(),
  brand_name: z.string().nullable(),
  branded_food_category: z.string().nullable(),
  gtin_upc: barcodeDigits,
  ingredients: z.string().nullable(),
  serving: brandedServingOut,
});

export const nutritionInfo = z.object({
  nutrientSummary: z.array(nutrientSummary),
  nutrientsPer100: nutrientsPer100,
});

export type NutritionInfo = z.infer<typeof nutritionInfo>;

export const foodPortion = z.object({
  amount: z.number(),
  modifier: z.string().nullable(),
  gram_weight: z.number(),
});

export const legacyFoodInfo = z.object({
  ndb_number: ndb,
});

export const foodSummary = z.object({
  fdc_id: fdcId,
  brandedFoodInfo: brandedFoodInfo.nullable(),
  foodInfo,
  legacyFoodInfo: legacyFoodInfo.nullable(),
  nutritionInfo,
  portionInfoRaw: z.array(foodPortion),
});
export type BrandedFoodInfo = z.infer<typeof brandedFoodInfo>;
export type NutrientSummary = z.infer<typeof nutrientSummary>;
export type FoodSummary = z.infer<typeof foodSummary>;

/**
 * `foodSummary` minus `nutritionInfo.nutrientSummary`: search and list rows
 * and MCP entity reads. That field is the full ~115-row USDA nutrient table
 * (every fatty acid, amino acid and tocotrienol); embedded once per row it was
 * most of a 133KB `entity get ingredient`. The compact `nutrientsPer100`
 * beside it carries the same tier-1 nutrients keyed by code, and a single-food
 * read still returns the whole table for the one food a caller settles on.
 */
export const foodSummaryCompact = foodSummary.extend({
  nutritionInfo: nutritionInfo.omit({ nutrientSummary: true }),
});
export type FoodSummaryCompact = z.infer<typeof foodSummaryCompact>;

export function toFoodSummaryCompact(food: FoodSummary): FoodSummaryCompact {
  const { nutrientSummary: _dropped, ...compact } = food.nutritionInfo;
  return { ...food, nutritionInfo: compact };
}
export type FoodPortion = z.infer<typeof foodPortion>;

export const foodLookupParam = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("upc"), gtin_upc: barcodeDigits }),
  z.object({ kind: z.literal("ndb"), ndb_number: ndb }),
  // The explicit, type-agnostic link — reaches Foundation/Survey foods that have
  // neither a UPC nor an NDB number. See `fdcId`.
  z.object({ kind: z.literal("fdc"), fdc_id: fdcId }),
]);

export type FoodLookupParam = z.infer<typeof foodLookupParam>;

/**
 * Tier 1 nutrients - essential nutrients with 95%+ food coverage in USDA database.
 * Keys are human-readable identifiers, codes are USDA nutrient_nbr values.
 */
export const TIER1_NUTRIENTS = {
  protein: { code: "203", unit: "G", displayName: "Protein", group: "macros" },
  fat: { code: "204", unit: "G", displayName: "Total Fat", group: "macros" },
  carbs: {
    code: "205",
    unit: "G",
    displayName: "Carbohydrates",
    group: "macros",
  },
  fiber: { code: "291", unit: "G", displayName: "Fiber", group: "macros" },
  kcal: { code: "208", unit: "KCAL", displayName: "Calories", group: "macros" },

  calcium: {
    code: "301",
    unit: "MG",
    displayName: "Calcium",
    group: "minerals",
  },
  iron: { code: "303", unit: "MG", displayName: "Iron", group: "minerals" },
  magnesium: {
    code: "304",
    unit: "MG",
    displayName: "Magnesium",
    group: "minerals",
  },
  potassium: {
    code: "306",
    unit: "MG",
    displayName: "Potassium",
    group: "minerals",
  },
  sodium: { code: "307", unit: "MG", displayName: "Sodium", group: "minerals" },
  zinc: { code: "309", unit: "MG", displayName: "Zinc", group: "minerals" },
  selenium: {
    code: "317",
    unit: "UG",
    displayName: "Selenium",
    group: "minerals",
  },

  vitamin_a: {
    code: "320",
    unit: "UG",
    displayName: "Vitamin A",
    group: "vitamins",
  },
  vitamin_d: {
    code: "328",
    unit: "UG",
    displayName: "Vitamin D",
    group: "vitamins",
  },
  vitamin_e: {
    code: "323",
    unit: "MG",
    displayName: "Vitamin E",
    group: "vitamins",
  },
  vitamin_k: {
    code: "430",
    unit: "UG",
    displayName: "Vitamin K",
    group: "vitamins",
  },
  vitamin_c: {
    code: "401",
    unit: "MG",
    displayName: "Vitamin C",
    group: "vitamins",
  },
  vitamin_b6: {
    code: "415",
    unit: "MG",
    displayName: "Vitamin B6",
    group: "vitamins",
  },
  vitamin_b12: {
    code: "418",
    unit: "UG",
    displayName: "Vitamin B12",
    group: "vitamins",
  },
  folate: { code: "417", unit: "UG", displayName: "Folate", group: "vitamins" },

  cholesterol: {
    code: "601",
    unit: "MG",
    displayName: "Cholesterol",
    group: "fats",
  },
  saturated_fat: {
    code: "606",
    unit: "G",
    displayName: "Saturated Fat",
    group: "fats",
  },
} as const;

export type NutrientKey = keyof typeof TIER1_NUTRIENTS;

type NutrientInfo = (typeof TIER1_NUTRIENTS)[NutrientKey];
export type NutrientCode = NutrientInfo["code"];

export const TIER1_CODES: readonly string[] = Object.values(
  TIER1_NUTRIENTS,
).map((n) => n.code);

/**
 * The key nutrients shown in summaries, the recipe table, and the unit-mapping
 * macro chips, in display order. A deliberate whitelist — only these appear,
 * even when more nutrient data is present, so those surfaces stay scannable and
 * never drift. Macros first, then the most diet-relevant extra. The single
 * source of truth for that ordered membership (presentation labels stay
 * per-surface; see `NutrientsSummary`).
 */
export const KEY_NUTRIENT_KEYS = [
  "kcal",
  "protein",
  "fat",
  "carbs",
  "fiber",
  "sodium",
] as const satisfies ReadonlyArray<NutrientKey>;

/**
 * The macro nutrients a unit-mapping graph can carry as `nutrient:*` edges — the
 * key nutrients minus `kcal`, which is already the base measurement kind
 * `calories`. Drives the unit-mapping panel's macro-coverage chips, so the chips
 * and the recipe table read from one ordered list.
 */
export const MACRO_KEYS: readonly NutrientKey[] = KEY_NUTRIENT_KEYS.filter(
  (k) => k !== "kcal",
);

const CODE_TO_NUTRIENT: Record<string, NutrientInfo> = Object.fromEntries(
  Object.values(TIER1_NUTRIENTS).map((n) => [n.code, n]),
);

const CODE_TO_KEY: Record<string, string> = Object.fromEntries(
  Object.entries(TIER1_NUTRIENTS).map(([key, n]) => [n.code, key]),
);

export function getNutrientUnit(code: string): string {
  return CODE_TO_NUTRIENT[code]?.unit ?? "G";
}

export function getNutrientKey(code: NutrientCode): NutrientKey;
export function getNutrientKey(code: string): string;
export function getNutrientKey(code: string): string {
  return CODE_TO_KEY[code] ?? code;
}

export function getNutrientDisplayName(code: string): string {
  return CODE_TO_NUTRIENT[code]?.displayName ?? getNutrientKey(code);
}

export function isTier1Nutrient(code: string): code is NutrientCode {
  return code in CODE_TO_NUTRIENT;
}

function getNutrientValue(
  nutrients: NutrientsPer100,
  code: string,
): number | undefined {
  return nutrients[code];
}

export function getNutrientValueByKey(
  nutrients: NutrientsPer100,
  key: NutrientKey,
): number | undefined {
  const code = TIER1_NUTRIENTS[key].code;
  return getNutrientValue(nutrients, code);
}

/**
 * Build a nutrients record from human-readable keys — the inverse of
 * {@link getNutrientValueByKey}. e.g. `{ protein: 7.2, fat: 3.1 }` →
 * `{ "203": 7.2, "204": 3.1 }`. Only absent values are omitted; an explicit zero is measured data.
 */
export function buildNutrients(
  values: Partial<Record<NutrientKey, number | undefined>>,
): NutrientsPer100 {
  const out: NutrientsPer100 = {};
  for (const [key, value] of Object.entries(values)) {
    if (value != null && isNutrientKey(key)) {
      out[TIER1_NUTRIENTS[key].code] = value;
    }
  }
  return out;
}

export const isNutrientKey = (key: string): key is NutrientKey =>
  Object.hasOwn(TIER1_NUTRIENTS, key);

/** Every tier-1 nutrient key, derived from the authoritative catalog. */
export const TIER1_NUTRIENT_KEYS =
  Object.keys(TIER1_NUTRIENTS).filter(isNutrientKey);

/**
 * Get the canonical unit string for a nutrient (e.g., "g protein", "kcal").
 * Used by both mapping creation and conversion targets.
 * Avoids duplication like "kcal kcal" - uses just the unit when they match.
 */
export function getNutrientUnitString(key: NutrientKey): string {
  const info = TIER1_NUTRIENTS[key];
  const unit = info.unit.toLowerCase();
  return unit === key ? unit : `${unit} ${key}`;
}

/** FDA adult Daily Values (21 CFR 101.9(c), 2016 rule), in each nutrient's TIER1 unit
 * (vitamin A µg RAE, folate µg DFE — matching USDA codes 320/417).
 * kcal's 2000 is the label footnote reference amount, not a %DV. Every TIER1
 * nutrient has an official 2016-rule DV, so this is a total `Record` — no
 * `Partial` needed. */
const DAILY_VALUES = {
  protein: 50,
  fat: 78,
  carbs: 275,
  fiber: 28,
  kcal: 2000,
  calcium: 1300,
  iron: 18,
  magnesium: 420,
  potassium: 4700,
  sodium: 2300,
  zinc: 11,
  selenium: 55,
  vitamin_a: 900,
  vitamin_d: 20,
  vitamin_e: 15,
  vitamin_k: 120,
  vitamin_c: 90,
  vitamin_b6: 1.7,
  vitamin_b12: 2.4,
  folate: 400,
  cholesterol: 300,
  saturated_fat: 20,
} as const satisfies Record<NutrientKey, number>;

/**
 * A nutrient amount's percent Daily Value, FDA label style (e.g. 18g fat →
 * 23%). Callers omit %DV for `kcal` themselves — its DV entry is the label's
 * reference-amount footnote, not a percentage.
 */
export const dailyValuePct = (key: NutrientKey, amount: number): number =>
  (amount / DAILY_VALUES[key]) * 100;

export const NUTRIENT_GROUP_LABELS = {
  macros: "Macros & Fiber",
  minerals: "Minerals",
  vitamins: "Vitamins",
  fats: "Fats & Cholesterol",
} as const satisfies Record<NutrientInfo["group"], string>;

export const NUTRIENT_CATALOG = TIER1_NUTRIENT_KEYS.map((key) => {
  const nutrient = TIER1_NUTRIENTS[key];
  return {
    key,
    label: nutrient.displayName,
    unit: nutrient.unit === "UG" ? "µg" : nutrient.unit.toLowerCase(),
    group: nutrient.group,
    dailyValue: key === "kcal" ? null : DAILY_VALUES[key],
  };
});
