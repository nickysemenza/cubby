import { match } from "ts-pattern";

import type { RecipeCostingIngredient } from "~/lib/recipe-costing";
import type { RecipeCosting } from "~/lib/recipe-costing";
import { unitKindOrNull } from "~/lib/wasm";

/**
 * The single highest-leverage fix we suggest for an ingredient whose totals are
 * incomplete.
 *
 * Ordering reflects leverage: linking a product (and a USDA food) unlocks the
 * most at once, so it ranks above adding individual mappings. The two price
 * variants are unit-aware — a per-each price costs a *count* line ("2 zucchini")
 * directly, but can't reach a *weight/volume* line ("1 tsp cumin"), which needs
 * a purchase mapping that bridges weight<->money (e.g. "4 oz = $5.99").
 */
type IngredientTotalsGapKind =
  | "no-product"
  | "link-usda"
  | "set-per-item-price"
  | "add-purchase-mapping"
  | "add-weight-mapping"
  | "add-volume-mapping";

type RecipeTotalsGapKind =
  | IngredientTotalsGapKind
  | "set-subrecipe-amount"
  | "set-subrecipe-yield"
  | "fix-subrecipe-totals";

/** What kind of measurement the recipe line uses, for tailoring price copy. */
type LineKind = "count" | "weight" | "volume";

type MissingTotals = {
  price: boolean;
  weight: boolean;
  nutrients: boolean;
  volume: boolean;
};

export type RecipeTotalsGap =
  | {
      source: "ingredient";
      ingredientId: string;
      ingredientShortcode: string;
      name: string;
      /** Single-product -> deep-link target; null routes to the ingredient hub. */
      productId: string | null;
      productShortcode: string | null;
      /** The recipe line's primary unit (drives the example in the suggestion). */
      lineUnit: string | null;
      lineKind: LineKind;
      /** Which totals measures are incomplete for this ingredient. */
      missing: MissingTotals;
      /** The prioritized fix to suggest. */
      kind: IngredientTotalsGapKind;
    }
  | {
      source: "recipe";
      /** The parent section-ingredient row id. */
      rowId: string;
      /** The sub-recipe being referenced. */
      recipeId: string;
      /** The sub-recipe's public id, for its detail-route deep-link. */
      recipeShortcode: string;
      name: string;
      lineUnit: string | null;
      lineKind: LineKind;
      /** Which totals measures are incomplete for this sub-recipe row. */
      missing: MissingTotals;
      /** The prioritized fix to suggest. */
      kind:
        | "set-subrecipe-amount"
        | "set-subrecipe-yield"
        | "fix-subrecipe-totals";
    };

// Priority rank for sorting — lower sorts first (highest leverage on top).
const KIND_RANK = {
  "no-product": 0,
  "set-subrecipe-amount": 0,
  "set-subrecipe-yield": 0,
  "fix-subrecipe-totals": 1,
  "link-usda": 1,
  "set-per-item-price": 2,
  "add-purchase-mapping": 2,
  "add-weight-mapping": 3,
  // Volume is never a recipe-totals blocker; it only surfaces in the global
  // workbench, so its sort rank is nominal.
  "add-volume-mapping": 4,
} satisfies Record<RecipeTotalsGapKind, number>;

/**
 * Classify a recipe line's unit into the kind that drives the price suggestion.
 * The engine's `amount_kind` has no "count" bucket — discrete units like "each"
 * or "clove" fall through to "other"/length/etc., which we treat as count.
 */
const classifyLine = (unit: string | null): LineKind => {
  if (!unit) return "count";
  const kind = unitKindOrNull(unit);
  if (kind === "weight") return "weight";
  if (kind === "volume") return "volume";
  return "count";
};

type GapLine = Pick<RecipeTotalsGap, "lineUnit" | "lineKind">;

interface GapAccumulator {
  name: string;
  ingredientShortcode: string;
  productId: string | null;
  productShortcode: string | null;
  priceLine?: GapLine;
  weightLine?: GapLine;
  products: RecipeCostingIngredient["product"];
  // `volume` is always false on the recipe path — volume isn't a totals blocker
  // for a specific line; it's a global-workbench-only signal.
  missing: MissingTotals;
}

type CostingRow = RecipeCosting["rows"][number];
type CostingRecipeRow = Extract<CostingRow, { type: "recipe" }>;
type CostingIngredientRow = Exclude<CostingRow, CostingRecipeRow>;

const missingTotalsFor = (row: CostingRow): MissingTotals => ({
  price: row.totalsMissing.price,
  weight: row.totalsMissing.weight,
  nutrients: row.totalsMissing.nutrients,
  volume: false,
});

const recipeGapFor = (
  row: CostingRecipeRow,
  missing: MissingTotals,
): RecipeTotalsGap | null => {
  if (!missing.price && !missing.weight && !missing.nutrients) return null;
  const lineUnit = row.amounts[0]?.unit ?? null;
  const kind =
    row.amounts.length === 0
      ? "set-subrecipe-amount"
      : !row.recipe.yield
        ? "set-subrecipe-yield"
        : "fix-subrecipe-totals";
  return {
    source: "recipe",
    rowId: row.id,
    recipeId: row.recipe.id,
    recipeShortcode: row.recipe.id,
    name: row.recipe.name,
    lineUnit,
    lineKind: classifyLine(lineUnit),
    missing,
    kind,
  };
};

const accumulateIngredientGap = (
  row: CostingIngredientRow,
  missing: MissingTotals,
  ingMap: Record<string, RecipeCostingIngredient>,
  byIngredientId: Map<string, GapAccumulator>,
) => {
  if (row.amounts.length === 0) return;
  if (!missing.price && !missing.weight) return;

  const id = row.ingredient.id;
  const lineUnit = row.amounts[0]?.unit ?? null;
  const line = { lineUnit, lineKind: classifyLine(lineUnit) };
  const existing = byIngredientId.get(id);
  if (existing) {
    // A weight or volume price miss requires a purchase mapping even when a
    // count price miss could be fixed with a per-item price.
    if (
      missing.price &&
      (!existing.priceLine ||
        (existing.priceLine.lineKind === "count" && line.lineKind !== "count"))
    ) {
      existing.priceLine = line;
    }
    if (missing.weight) existing.weightLine ??= line;
    existing.missing.price ||= missing.price;
    existing.missing.weight ||= missing.weight;
    existing.missing.nutrients ||= missing.nutrients;
    return;
  }

  const products = ingMap[id]?.product ?? [];
  byIngredientId.set(id, {
    name: row.ingredient.name,
    ingredientShortcode: row.ingredient.id,
    productId: products.length === 1 ? products[0]!.id : null,
    productShortcode: products.length === 1 ? products[0]!.id : null,
    priceLine: missing.price ? line : undefined,
    weightLine: missing.weight ? line : undefined,
    products,
    missing,
  });
};

const ingredientGapFor = (
  ingredientId: string,
  acc: GapAccumulator,
): RecipeTotalsGap | null => {
  const kind = classifyKind({
    products: acc.products,
    missing: acc.missing,
    lineKind: acc.priceLine?.lineKind ?? "count",
  });
  if (kind === "done" || kind === "add-volume-mapping") return null;
  const line =
    kind === "link-usda" || kind === "add-weight-mapping"
      ? acc.weightLine
      : (acc.priceLine ?? acc.weightLine);
  return {
    source: "ingredient",
    ingredientId,
    ingredientShortcode: acc.ingredientShortcode,
    name: acc.name,
    productId: acc.productId,
    productShortcode: acc.productShortcode,
    lineUnit: line?.lineUnit ?? null,
    lineKind: line?.lineKind ?? "count",
    missing: acc.missing,
    kind,
  };
};

/**
 * The shared classifier inputs — just the signals the fix decision needs, so the
 * per-recipe path (deriveRecipeTotalsGaps) and the global workbench path
 * (classifyIngredientFix) share one body.
 */
interface FixInputs {
  products: RecipeCostingIngredient["product"];
  missing: MissingTotals;
  lineKind: LineKind;
}

const classifyKind = (acc: FixInputs): IngredientTotalsGapKind | "done" => {
  if (acc.products.length === 0) return "no-product";

  // A product is USDA-associated if it carries (or intends to carry) food data:
  // resolved `food`, or an fdc_id/barcode link whose lookup may be transiently
  // missing — or a label nutrition override, which supersedes USDA outright.
  const usdaLinked = acc.products.some(
    (p) =>
      p.food != null ||
      p.fdc_id != null ||
      p.primaryGtin != null ||
      p.labelNutrition != null,
  );
  const hasPrice = acc.products.some((p) => p.price != null);

  // Weight missing with no USDA link -> linking adds portion (+ nutrient)
  // conversions out of the box, the single biggest win.
  if (acc.missing.weight && !usdaLinked) return "link-usda";

  if (acc.missing.price) {
    // A per-each price can't cost a weight/volume line; it needs a purchase
    // mapping that bridges weight<->money. Same when a count line already has a
    // price but still can't resolve (unit mismatch) — a bridging mapping helps.
    if (acc.lineKind === "weight" || acc.lineKind === "volume") {
      return "add-purchase-mapping";
    }
    return hasPrice ? "add-purchase-mapping" : "set-per-item-price";
  }

  // Price resolved. Name the actually-missing measure rather than assuming
  // weight: a direct weight mapping when weight is unreachable, else a volume
  // mapping when an applicable volume is missing. Nothing measurable left (only
  // nutrients, or volume that's N/A) -> "done": no user-actionable totals fix.
  if (acc.missing.weight) return "add-weight-mapping";
  if (acc.missing.volume) return "add-volume-mapping";
  return "done";
};

/**
 * Derive the prioritized list of fixes for a recipe's incomplete totals. Walks
 * the engine's per-row results once (the reliable id-bearing signal), dedupes
 * ingredient rows by ingredient, and keeps sub-recipe rows as their own blockers
 * because their fixes live on recipes rather than products/ingredients.
 *
 * Ingredient rows only return price/weight blockers; a nutrient-only miss on an
 * already-linked product isn't user-actionable here. Sub-recipe rows do return
 * nutrient-only misses because the child recipe's own totals popover can explain
 * the underlying ingredient fixes.
 */
export const deriveRecipeTotalsGaps = (
  costing: RecipeCosting,
  ingMap: Record<string, RecipeCostingIngredient>,
): RecipeTotalsGap[] => {
  const byIngredientId = new Map<string, GapAccumulator>();
  const recipeGaps: RecipeTotalsGap[] = [];

  for (const row of costing.rows) {
    const missing = missingTotalsFor(row);

    if (row.type === "recipe") {
      const gap = recipeGapFor(row, missing);
      if (gap) recipeGaps.push(gap);
      continue;
    }

    accumulateIngredientGap(row, missing, ingMap, byIngredientId);
  }

  const gaps: RecipeTotalsGap[] = [...recipeGaps];
  for (const [ingredientId, acc] of byIngredientId) {
    const gap = ingredientGapFor(ingredientId, acc);
    if (gap) gaps.push(gap);
  }

  // Highest-leverage fixes first; ties keep input order (stable name grouping).
  return gaps.sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind]);
};

/** Example package mapping to show, matched to how the recipe line measures. */
const purchaseExample = (lineKind: LineKind): string =>
  lineKind === "volume" ? "1 qt = $4.00" : "4 oz = $5.99";

/**
 * The prioritized suggestion copy for a gap, worded once for the coverage popover, the per-row
 * missing-cost cell and the server's `recipe.costing-coverage` report. `lead` is the specific
 * thing to add; `cta` is the link label. USDA is preferred wherever it applies (it adds portions
 * + nutrition at once); the price variants are unit-aware.
 */
export const suggestionFor = (
  gap: RecipeTotalsGap,
): { lead: string; cta: string } =>
  match(gap)
    .with({ kind: "no-product" }, () => ({
      lead: "No product linked. Link one (with a USDA food) to cost it.",
      cta: "Link product",
    }))
    .with({ kind: "link-usda" }, () => ({
      lead: "Link a USDA food — adds weight & nutrition conversions automatically.",
      cta: "Link USDA",
    }))
    .with({ kind: "set-per-item-price" }, () => ({
      // A count line could be a discrete item (priced per each) or something
      // sold by weight ("1 clove" of a head of garlic) — so offer both rather
      // than assert it's sold individually.
      lead: "Set a per-item price (if sold individually) or add a purchase mapping.",
      cta: "Add price",
    }))
    .with({ kind: "add-purchase-mapping" }, (gap) => ({
      lead: `No price path for this ${gap.lineKind} line. Add a purchase mapping (e.g. ${purchaseExample(gap.lineKind)}).`,
      cta: "Add mapping",
    }))
    .with({ kind: "add-weight-mapping" }, () => ({
      lead: "Add a weight mapping (e.g. 1 cup = 120 g) — or link a USDA food for portions.",
      cta: "Add mapping",
    }))
    .with({ kind: "add-volume-mapping" }, () => ({
      // The per-recipe path never emits this (volume isn't a costing blocker); the
      // arm exists only to keep the match exhaustive over the shared totals kind.
      lead: "Add a volume mapping (e.g. 1 cup = 240 ml) — or link a USDA food for portions.",
      cta: "Add mapping",
    }))
    .with({ kind: "set-subrecipe-amount" }, () => ({
      lead: "Set how much of this sub-recipe is used so it can be scaled into these totals.",
      cta: "Edit recipe",
    }))
    .with({ kind: "set-subrecipe-yield" }, () => ({
      lead: "Set the sub-recipe yield so this recipe can scale its totals.",
      cta: "Set yield",
    }))
    .with({ kind: "fix-subrecipe-totals" }, () => ({
      lead: "This sub-recipe has incomplete totals. Open it to fix the underlying ingredients.",
      cta: "Open recipe",
    }))
    .exhaustive();

/** The measures the engine couldn't resolve, as small chips. */
export const TOTALS_MISSING_MEASURES: {
  key: keyof RecipeTotalsGap["missing"];
  label: string;
}[] = [
  { key: "price", label: "price" },
  { key: "weight", label: "weight" },
  { key: "nutrients", label: "nutrition" },
];
