import { normalizeGtin } from "@cubby/schemas/external-id";
import type { ProductId } from "@cubby/schemas/identifiers";
import type { FoodSummary, FoodSummaryCompact } from "@cubby/usda";

import { productServingGrams } from "~/lib/meal-food-nutrition";
import type { USDAClient } from "~/server/clients/usda";
import type { Database } from "~/server/db";
import { loadAllGtins } from "~/server/domains/product/repo/gtin";
import { loadStoredNutritionProducts } from "~/server/domains/product/repo/nutrition-facts";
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
  const s = food.brandedFoodInfo?.serving;
  const unit = s?.serving_size_unit?.trim().toLowerCase();
  if (
    !s?.serving_size ||
    s.serving_size <= 0 ||
    !unit ||
    !["g", "grm", "gm", "ml", "mlt", "mc"].includes(unit)
  )
    return null;
  return [
    s.household_serving_fulltext,
    s.serving_size + " " + (unit.startsWith("m") ? "mL" : "g"),
  ]
    .filter(Boolean)
    .join(" · ");
}
function explicitServing(food: FoodSummaryCompact) {
  const sizes = new Set(
    food.portionInfoRaw
      .filter(
        (p) =>
          /^servings?$/iu.test(p.modifier?.trim() ?? "") &&
          p.amount > 0 &&
          p.gram_weight > 0,
      )
      .map((p) => p.gram_weight / p.amount),
  );
  return sizes.size === 1 ? [...sizes][0] : undefined;
}
export function matchesFood(
  food: FoodSummary,
  gtins: string[],
  name: string,
  ingredient: string,
) {
  if (food.brandedFoodInfo) {
    const code = normalizeGtin(food.brandedFoodInfo.gtin_upc);
    return code != null && gtins.includes(code);
  }
  return (
    food.foodInfo.data_type === "sr_legacy_food" &&
    food.foodInfo.description === referenceName(name, ingredient)
  );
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
) {
  const found = new Map<
    ProductId,
    { fdcId?: number; servingGrams?: number; source: string }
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
      const portion = explicitServing(product.food);
      const grams = portion ?? serving;
      if (
        grams &&
        !servingText(product.food) &&
        !hasServing &&
        (!serving || serving === grams)
      )
        found.set(r.rowId, {
          servingGrams: grams,
          source: portion
            ? "USDA FDC " + product.food.fdc_id + " · explicit serving portion"
            : "Serving size in product title: " + r.name,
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
    const portion = explicitServing(food);
    const proposedGrams = !hasServing && !basis && (portion || serving);

    found.set(r.rowId, {
      fdcId: food.fdc_id,
      ...(proposedGrams &&
      Number.isFinite(proposedGrams) &&
      (!serving || serving === proposedGrams)
        ? { servingGrams: proposedGrams }
        : {}),
      source: [
        hits.length
          ? "USDA barcode match"
          : "USDA generic reference · confirm raw form",
        food.foodInfo.description,
        food.brandedFoodInfo?.brand_name,
        basis
          ? "1 serving = " + basis
          : proposedGrams
            ? portion
              ? "USDA serving portion"
              : "Serving size in product title: " + r.name
            : null,
      ]
        .filter(Boolean)
        .join(" · "),
    });
  }
  return found;
}
