import { normalizeGtin } from "@cubby/schemas/external-id";
import type { ProductId } from "@cubby/schemas/identifiers";
import type { ProductLabelNutrition } from "@cubby/schemas/nutrition";
import {
  TIER1_NUTRIENTS,
  isNutrientKey,
  type FoodSummary,
  type FoodSummaryCompact,
} from "@cubby/schemas/usda-food";

import { loadAllGtins } from "~/domains/product/server/repo/gtin";
import { loadStoredNutritionProducts } from "~/domains/product/server/repo/nutrition-facts";
import { getProductUsdaSuggestionSource } from "~/domains/product/server/repo/usda-suggestion-source";
import { isUnknownBrandName } from "~/lib/brand-name-utils";
import { productServingGrams } from "~/lib/meal-food-nutrition";
import { unitMappingsFromFood, usdaServing } from "~/lib/unit-mapping-utils";
import type { USDAClient } from "~/server/clients/usda";
import type { Database } from "~/server/db";
export type FoodLookup = Pick<USDAClient, "findFoodsBatch" | "listFoods">;

// Require an exact fresh produce name after removing packaging words.
// Preparations, flavors and varieties must never disappear during matching.
const produce = new Map(
  Object.entries({
    lime: "Limes, raw",
    lemon: "Lemons, raw",
    blackberry: "Blackberries, raw",
    blueberry: "Blueberries, raw",
    raspberry: "Raspberries, raw",
    strawberry: "Strawberries, raw",
    banana: "Bananas, raw",
    avocado: "Avocados, raw, all commercial varieties",
    carrot: "Carrots, raw",
    broccoli: "Broccoli, raw",
    spinach: "Spinach, raw",
    onion: "Onions, raw",
    "yellow onion": "Onions, raw",
    garlic: "Garlic, raw",
    potato: "Potatoes, flesh and skin, raw",
    celery: "Celery, raw",
    cauliflower: "Cauliflower, raw",
  }),
);
function referenceName(name: string, ingredient: string) {
  const clean = (s: string) =>
    s
      .toLowerCase()
      .replace(/\b\d+(?:\.\d+)?\s*(?:lbs?|oz|kg|g|ct|each)\b/gu, " ")
      .replace(
        /\b(?:fresh|raw|organic|organics|produce|prepacked|bagged|bag|each|whole|loose)\b/gu,
        " ",
      )
      .replace(/[ ,–-]+/gu, " ")
      .trim()
      .replace(/ies$/u, "y")
      .replace(/potatoes$/u, "potato")
      .replace(/s$/u, "");
  const key = clean(ingredient);
  const product = clean(name);
  if (product !== key) return;
  return produce.get(key);
}
export function servingText(food: FoodSummaryCompact) {
  const serving = usdaServing(unitMappingsFromFood(food));
  if (!serving) return null;
  return [
    food.brandedFoodInfo?.serving.household_serving_fulltext,
    serving.value + " " + (serving.unit === "ml" ? "mL" : "g"),
    serving.source === "USDA NLEA serving" ? "USDA reference (NLEA)" : null,
  ]
    .filter(Boolean)
    .join(" · ");
}
export function matchesFood(
  food: FoodSummaryCompact,
  gtins: string[],
  name: string,
  ingredient: string,
) {
  if (food.brandedFoodInfo) {
    const code = normalizeGtin(food.brandedFoodInfo.gtin_upc);
    return code != null && gtins.includes(code);
  }
  return (
    (food.foodInfo.data_type === "sr_legacy_food" ||
      food.foodInfo.data_type === "foundation_food") &&
    food.foodInfo.description === referenceName(name, ingredient)
  );
}
export const BRANDED_REVIEW_PREFIX =
  "USDA branded match · verify package label";

function variantText(value: string) {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function matchesBrandedVariant(
  food: FoodSummaryCompact,
  name: string,
  brand: string | null,
) {
  const details = food.brandedFoodInfo;
  if (!details || !brand || food.foodInfo.data_type !== "branded_food")
    return false;
  const key = variantText(brand);
  const sourceBrand = details.brand_name?.trim() || details.brand_owner;
  if (!key || !sourceBrand || variantText(sourceBrand) !== key) return false;
  const withoutBrand = (value: string) => {
    const variant = variantText(value);
    return variant.startsWith(key + " ")
      ? variant.slice(key.length + 1)
      : variant;
  };
  const variant = withoutBrand(name);
  return (
    variant !== "" &&
    variant !== key &&
    variant === withoutBrand(food.foodInfo.description)
  );
}

/** Compare the measured label with the same gram serving in USDA. */
export function matchesBrandedLabel(
  food: FoodSummaryCompact,
  label: ProductLabelNutrition,
) {
  const serving = food.brandedFoodInfo?.serving;
  if (
    serving?.serving_size_unit?.trim().toLowerCase() !== "g" ||
    serving.serving_size !== label.servingGrams ||
    !(
      label.nutrients.kcal &&
      [
        label.nutrients.protein,
        label.nutrients.fat,
        label.nutrients.carbs,
      ].some((value) => value != null && value > 0)
    )
  )
    return false;
  return Object.entries(label.nutrients).every(([key, amount]) => {
    if (!isNutrientKey(key)) return false;
    const per100 =
      food.nutritionInfo.nutrientsPer100[TIER1_NUTRIENTS[key].code];
    if (per100 == null || !Number.isFinite(per100) || per100 < 0) return false;
    // Allow 1% conversion precision for a printed per-serving value.
    return (
      Math.abs((per100 * label.servingGrams) / 100 - amount) <= amount * 0.01
    );
  });
}

/** The caller supplies the ordinary Product suggestion operation. */
export type SuggestForProduct = (productId: string) => Promise<{
  candidates: Array<{ food: FoodSummaryCompact }>;
}>;

export async function reviewBrandedFood(
  db: Database,
  row: { rowId: ProductId; productId: string },
  suggestForProduct: SuggestForProduct,
  label?: ProductLabelNutrition,
) {
  const identity = await getProductUsdaSuggestionSource(db, row.rowId);
  if (
    !identity ||
    isUnknownBrandName(identity.brandName) ||
    identity.gtins.length
  )
    return null;
  const result = await suggestForProduct(row.productId);
  const plausible = result.candidates
    .map(({ food }) => food)
    .filter((food) =>
      matchesBrandedVariant(food, identity.name, identity.brandName),
    );
  if (!plausible.length) return null;
  const matched = label
    ? plausible.filter((food) => matchesBrandedLabel(food, label))
    : [];
  if (matched.length !== 1)
    return {
      conflict: plausible.map((food) => food.fdc_id).sort((a, b) => a - b),
    };
  const food = matched[0]!;
  return {
    fdcId: food.fdc_id,
    servingFromLink: servingText(food),
    source: [
      BRANDED_REVIEW_PREFIX,
      food.foodInfo.description,
      label?.source,
      servingText(food),
    ]
      .filter(Boolean)
      .join(" · "),
  };
}

type Candidate = {
  rowId: ProductId;
  name: string;
  ingredientName: string;
  fdc: number | null;
  hasLabelNutrition: boolean;
};
export async function discoverFoods(
  db: Database,
  rows: Candidate[],
  usda: FoodLookup,
  options?: { foundation: boolean },
) {
  const found = new Map<
    ProductId,
    {
      fdcId?: number;
      servingGrams?: number;
      servingFromLink?: string | null;
      source: string;
    }
  >();
  if (!rows.length) return found;
  const ids = rows.map((r) => r.rowId);
  const [foods, gtins] = await Promise.all([
    loadStoredNutritionProducts(db, { productIds: ids }),
    loadAllGtins(db, ids),
  ]);
  const byId = new Map(foods.map((f) => [f.rowId, f]));
  const missing = rows.filter(
    (r) => !r.fdc && !byId.get(r.rowId)?.food && !r.hasLabelNutrition,
  );
  const codes = [
    ...new Set(missing.flatMap((r) => gtins.get(r.rowId) ?? [])),
  ].slice(0, 100);
  const exact = new Map<string, FoodSummary>();
  if (codes.length) {
    const results = await usda.findFoodsBatch(
      codes.map((gtin_upc) => ({ kind: "upc", gtin_upc })),
    );
    for (const food of results) {
      const key =
        food?.brandedFoodInfo && normalizeGtin(food.brandedFoodInfo.gtin_upc);
      if (key && food) exact.set(key, food);
    }
  }
  const raw = new Map<string, FoodSummaryCompact>();
  const names = [
    ...new Set(
      missing
        .map((r) => referenceName(r.name, r.ingredientName))
        .filter((x): x is string => !!x),
    ),
  ];
  for (const description of names) {
    const page = await usda.listFoods(
      description.split(",")[0],
      "sr_legacy_food",
      { orderBy: "relevance", direction: "asc" },
      { pageIndex: 0, pageSize: 100 },
    );
    const matches = page.data.filter(
      (f) => f.foodInfo.description === description,
    );
    if (matches.length === 1 && matches[0]) raw.set(description, matches[0]);
    if (options?.foundation && matches.length === 0) {
      const foundation = await usda.listFoods(
        description.split(",")[0],
        "foundation_food",
        { orderBy: "relevance", direction: "asc" },
        { pageIndex: 0, pageSize: 100 },
      );
      const references = foundation.data.filter(
        (food) => food.foodInfo.description === description,
      );
      if (references.length === 1 && references[0])
        raw.set(description, references[0]);
    }
  }
  for (const r of rows) {
    const product = byId.get(r.rowId);
    if (!product || product.labelNutrition) continue;
    const titleServings = [
      ...r.name.matchAll(
        /\b(?:serving size|1 serving)\s*[:=(]?\s*(\d+(?:\.\d+)?)\s*(?:g|grams?)\b(?!\s*(?:of\s+)?(?:protein|fat|carbs?|sugar|fiber))/giu,
      ),
    ];
    const serving =
      titleServings.length === 1 ? Number(titleServings[0]?.[1]) : 0;
    const hasServing =
      productServingGrams(product) ||
      product.unitMappings.some((m) =>
        [m.a, m.b].some((a) => /^servings?$/iu.test(a.unit)),
      );
    if (product.food) {
      // USDA servings are live conversions, never copy them into manual mappings.
      if (
        serving > 0 &&
        Number.isFinite(serving) &&
        !hasServing &&
        !servingText(product.food)
      )
        found.set(r.rowId, {
          servingGrams: serving,
          source: "Serving size in product title: " + r.name,
        });
      continue;
    }
    if (r.fdc) continue;
    const aliases = gtins.get(r.rowId) ?? [];
    const hits = aliases.flatMap((k) => exact.get(k) ?? []);
    if (
      new Set(hits.map((h) => h.fdc_id)).size > 1 ||
      aliases.some((k) => !codes.includes(k))
    )
      continue;
    const food =
      hits[0] ?? raw.get(referenceName(r.name, r.ingredientName) ?? "");
    if (!food || !Object.keys(food.nutritionInfo.nutrientsPer100).length) {
      if (serving > 0 && Number.isFinite(serving) && !hasServing)
        found.set(r.rowId, {
          servingGrams: serving,
          source: "Serving size in product title: " + r.name,
        });
      continue;
    }
    const basis = servingText(food);
    const proposedGrams = !hasServing && !basis && serving;
    found.set(r.rowId, {
      fdcId: food.fdc_id,
      servingFromLink: basis,
      ...(proposedGrams && Number.isFinite(proposedGrams)
        ? { servingGrams: proposedGrams }
        : {}),
      source: [
        hits.length
          ? "USDA barcode match"
          : food.foodInfo.data_type === "foundation_food"
            ? "USDA Foundation reference · confirm raw form"
            : "USDA generic reference · confirm raw form",
        food.foodInfo.description,
        food.brandedFoodInfo?.brand_name,
        basis
          ? "1 serving = " + basis
          : proposedGrams
            ? "Serving size in product title: " + r.name
            : null,
      ]
        .filter(Boolean)
        .join(" · "),
    });
  }
  return found;
}
