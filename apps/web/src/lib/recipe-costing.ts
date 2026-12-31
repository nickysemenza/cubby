import type {
  AmountKind,
  IngredientUsage,
  WAmount,
  WCostingInput,
  WLineOption,
  WMeasureResult,
  WNutrientsResult,
  WProductInput,
  WRecipe,
  WRecipeCosting,
  WRecipeRow,
  WRowResult,
} from "@cubby/recipebridge";
import type { Amount } from "@cubby/schemas/codec";
import type { ProductShortcode } from "@cubby/schemas/identifiers";
import type { IngredientWithFoodLeanOut } from "@cubby/schemas/ingredient";
import {
  type NutritionEstimate,
  type NutritionTotals,
} from "@cubby/schemas/nutrition";
import type {
  ProductAveragePrice,
  ProductMeasuredPrice,
} from "@cubby/schemas/product-fields";
import type { RawProductWithMappingsAndFood } from "@cubby/schemas/product-raw-read";
import type {
  RecipeLineOptionOut,
  RecipeSectionLineRead as SectionIngredientOut,
} from "@cubby/schemas/recipe";
import type {
  RawRecipeGraph,
  RawRecipeSection,
} from "@cubby/schemas/recipe-raw-read";
import type {
  RecipeDecisions,
  RowDiagnosticOut,
} from "@cubby/schemas/recipe-shared";
import type { UnitMapping } from "@cubby/schemas/unitmapping";
import {
  getNutrientUnitString,
  type NutrientsPer100,
  TIER1_NUTRIENT_KEYS,
  TIER1_NUTRIENTS,
} from "@cubby/schemas/usda-food";
import { err, ok } from "neverthrow";

import { formulationId, productNutritionSource } from "~/lib/label-nutrition";
import {
  fromNamedEstimates,
  fromWTotals,
  nutrientOptOutCodes,
} from "~/lib/nutrition-estimates";
import { toWRecipeDecisions } from "~/lib/recipe-decisions";
import type { Result } from "~/lib/result-types";
import { productWasmInputs } from "~/lib/unit-mapping-utils";
import { wasm } from "~/lib/wasm";

/** Only calculation inputs cross into WASM; presentation metadata stays in its read envelope. */
export type RecipeCostingIngredient = Pick<
  IngredientWithFoodLeanOut,
  "id" | "name" | "naKinds"
> &
  Partial<
    Pick<
      IngredientWithFoodLeanOut,
      "derivedFromIngredientId" | "yieldFactor" | "nutritionMode"
    >
  > & {
    product: (Pick<
      RawProductWithMappingsAndFood,
      | "id"
      | "price"
      | "unitMappings"
      | "food"
      | "labelNutrition"
      | "fdc_id"
      | "primaryGtin"
    > & {
      name?: string;
      packageForm?: string | null;
      measuredPrices: readonly ProductMeasuredPrice[];
      averagePrices?: readonly ProductAveragePrice[] | null;
      pricing?: Pick<
        RawProductWithMappingsAndFood["pricing"],
        "effectivePrice"
      >;
    })[];
  };

// The costing engine (two-pass totals, consumption model, sub-recipe yield
// scaling, baker %, diagnostics) lives in Rust — recipebridge's costing module
// — behind the single `cost_recipes` export. This module assembles the input
// closure, makes one WASM call per batch, and reshapes the result into the
// shapes the app already consumes. The exported conversion helpers below
// (safeConvertAmount, convertAmountToPrice) are unrelated single-amount
// utilities that keep their non-costing callers.

/** The role a row plays, as classified by ingredient-parser. */
export type { IngredientUsage };

/**
 * A section ingredient carrying its enclosing section's name — the costing
 * input shape. The section name matters because some usage classifications are
 * section-level ("For the marinade", "Brine"), not line-level. Build rows with
 * `flattenSections` so every costing entry point agrees.
 */
export type CostingRow = SectionIngredientOut & { sectionName: string | null };
export type RecipeCostingInput = Pick<RawRecipeGraph, "id" | "yield"> &
  Partial<
    Pick<
      RawRecipeGraph,
      "defaultSubstituteIngredientId" | "defaultSubstituteIngredientName"
    >
  > & {
    sections: (Pick<RawRecipeSection, "name"> & {
      ingredients: SectionIngredientOut[];
    })[];
  };

/** Flatten a recipe's sections into costing rows, attaching each section name. */
const flattenSections = (
  sections: readonly {
    name: string | null;
    ingredients: SectionIngredientOut[];
  }[],
): CostingRow[] =>
  sections.flatMap((s) =>
    s.ingredients.map((i) => ({ ...i, sectionName: s.name })),
  );

/**
 * Generic function to safely convert amounts using wasm
 */
export const safeConvertAmount = (
  amount: Amount | WAmount,
  mappings: UnitMapping[],
  kind: AmountKind,
): Result<WAmount> => {
  try {
    const result = wasm.conv_amount_to_kind(
      mappings,
      kind,
      "upper_value" in amount ? amount : toWAmount(amount),
    );
    return ok(result);
  } catch (e) {
    return err(`Error converting to ${kind}: ${String(e)}`);
  }
};

/**
 * Converts an amount to a price measure
 */
export const convertAmountToPrice = (
  amount: Amount,
  mappings: UnitMapping[],
): Result<WAmount> => {
  return safeConvertAmount(amount, mappings, "money");
};

/**
 * Batch sibling of {@link convertAmountToPrice}: N amounts against ONE
 * conversion graph, built once inside WASM instead of per amount.
 *
 * Per-amount failures come back in-band as `WMeasureResult` errors so a single
 * unconvertible row can't blank out the rest of the batch; the outer `Result`
 * is only for whole-call failure, which the Rust `Result<_, String>` surfaces
 * as a *throw* on the JS side (same convention `safeConvertAmount` wraps).
 *
 * Like the single-amount path, this normalizes persisted ranges with
 * {@link toWAmount} before sending them to WASM.
 */
export const convertAmountsToPrice = (
  amounts: readonly Amount[],
  mappings: readonly UnitMapping[],
): Result<WMeasureResult[]> => {
  try {
    return ok(
      wasm.conv_amounts_to_kind([...mappings], "money", amounts.map(toWAmount)),
    );
  } catch (e) {
    return err(`Error converting to money: ${String(e)}`);
  }
};

/** Price, weight, and nutrient results for one ingredient (or sub-recipe). */
type IngredientPriceInfo = {
  price: Result<WAmount>;
  gram: Result<WAmount>;
  nutrient: Result<NutrientsPer100>;
};

export type IngredientDataItem = CostingRow & {
  priceInfo: IngredientPriceInfo | undefined;
  /** Measured input before the cooking plan applies any retention fraction. */
  preparationWeight?: { lower: number; upper?: number };
  /** Strict row-level totals coverage; can be missing even with numeric partials. */
  totalsMissing: {
    price: boolean;
    weight: boolean;
    nutrients: boolean;
  };
  /** Canonical estimate for every tier-1 nutrient on this row. */
  nutrition: NutritionEstimate;
  /** True when excluded via cook/plan decision. */
  excluded?: boolean;
  /** Resolved option index (`0` = primary, `1..` = option, `null` = ad-hoc/default sub). */
  activeOptionIndex?: number | null;
  /** Effective resolved target id (ingredient or sub-recipe) after decision/default resolution. */
  effectiveTargetId?: string;
};

/**
 * The diagnostic shapes are declared once as the zod wire contract in
 * `@cubby/schemas/recipe-shared` and inferred here, so the contract and the source
 * can't silently diverge (the structural compat between the WASM types the
 * reshaper feeds in — PlanTrio, WConversionStep, IngredientUsage — and these
 * is compiler-enforced at `toRowDiagnostic`).
 */

/**
 * Per-row costing trace: which usage the classifier assigned, which consumption
 * rule fired per measure (the ComponentSource), the basis it drew from, and how
 * each measure resolved — including the exact error string when it didn't.
 * This is the data the per-cell "—" swallows; the debug card and the
 * explain endpoint/MCP tool surface it. JSON-serializable by construction.
 */
type RowDiagnostic = RowDiagnosticOut;

export type CalculateTotalsResult = {
  price: number;
  /** Upper bound of the totals when the recipe has ranged amounts; else absent. */
  priceUpper?: number;
  nutrients: NutrientsPer100;
  /** Parallel upper-bound record, only the ranged nutrient codes present. */
  nutrientsUpper?: NutrientsPer100;
  /**
   * Count of fully covered recipe rows for every requested nutrient code.
   * The WASM projection always supplies this; optional keeps older focused
   * callers and historical test fixtures source-compatible.
   */
  nutrientCoverage?: Record<string, number>;
  weight: number;
  weightUpper?: number;
  totalIngredients: number;
  missingByType: {
    price: string[];
    weight: string[];
    nutrients: string[];
  };
  /** Per-row trace, in input order. Cheap: records what was already computed. */
  diagnostics: RowDiagnostic[];
  /** Canonical completeness-aware totals for durable nutrition consumers. */
  estimates: NutritionTotals;
};

/** One recipe's complete costing: totals plus everything the per-row views need. */
export type RecipeCosting = {
  totals: CalculateTotalsResult;
  /** Rows with their resolved (consumption-model-applied) measures attached. */
  rows: IngredientDataItem[];
  /** Row id → usage, for rows whose measures were adjusted ("est." markers). */
  estimatedRows: Map<string, IngredientUsage>;
  /** Row id → baker's percentage (own grams ÷ flour grams), null when n/a. */
  bakerPct: Map<string, number | null>;
  /** Row id → whether the engine classified it as a flour (baker's-% base). */
  isFlourRows: Map<string, boolean>;
};

/**
 * All tier-1 targets including kcal, in TIER1_NUTRIENTS order. TS stays the
 * source of truth for the list; the engine special-cases `unit === "kcal"` to the Calories kind.
 */
export const nutrientTargets = (): WCostingInput["nutrient_targets"] =>
  TIER1_NUTRIENT_KEYS.map((key) => ({
    code: TIER1_NUTRIENTS[key].code,
    unit: getNutrientUnitString(key),
  }));

/**
 * The persisted `Amount` (camelCase `upperValue`) → the engine's `WAmount`
 * (snake `upper_value`). Mapping here is what lets a ranged amount ("2–3 cups")
 * actually reach the engine — a straight passthrough would drop the bound.
 */
export const toWAmount = (a: Amount): WAmount => {
  const amount: WAmount = { value: a.value, unit: a.unit };
  if (a.upperValue != null) amount.upper_value = a.upperValue;
  return amount;
};

/** The inverse of {@link toWAmount}, for amounts the engine hands back. */
export const fromWAmount = (a: WAmount): Amount => {
  const amount: Amount = { value: a.value, unit: a.unit };
  if (a.upper_value != null) amount.upperValue = a.upper_value;
  return amount;
};

export const toWLineOption = (opt: RecipeLineOptionOut): WLineOption => ({
  kind: opt.type,
  target_id: opt.type === "ingredient" ? opt.ingredient.id : opt.recipe.id,
  name: opt.type === "ingredient" ? opt.ingredient.name : opt.recipe.name,
  amounts: opt.amounts.map(toWAmount),
  ...(opt.quantity ? { quantity: opt.quantity } : {}),
  ...(opt.modifier != null ? { modifier: opt.modifier } : {}),
});

const toWRow = (
  row: CostingRow,
  getIngredientName: (i: SectionIngredientOut) => string,
): WRecipeRow => {
  const options = (row.options ?? []).map(toWLineOption);
  return {
    id: row.id,
    kind: row.type,
    target_id: row.type === "ingredient" ? row.ingredient.id : row.recipe.id,
    name: getIngredientName(row),
    amounts: row.amounts.map(toWAmount),
    ...(row.quantity ? { quantity: row.quantity } : {}),
    modifier: row.modifier ?? null,
    raw_line: row.rawLine ?? null,
    section_name: row.sectionName,
    optional: row.optional ?? false,
    ...(row.usage ? { usage: row.usage } : {}),
    ...(row.form != null ? { form: row.form } : {}),
    ...(row.densityQualifier
      ? { density_qualifier: row.densityQualifier }
      : {}),
    ...(row.retainedFraction != null
      ? { retained_fraction: row.retainedFraction }
      : {}),
    ...(options.length > 0 ? { options } : {}),
  };
};

/**
 * Build a `WRecipe` carrying v2 structured `quantity`, `optional`,
 * `usage`, `density_qualifier`, ordered `options`, `recipe_yield_equivalents`,
 * and `default_substitute_ingredient_id`.
 */
export const recipeWasmInput = (
  recipe: RecipeCostingInput,
  getIngredientName: (ingredient: SectionIngredientOut) => string,
): WRecipe => ({
  id: recipe.id,
  recipe_yield: recipe.yield ? toWAmount(recipe.yield) : null,
  ...(recipe.yield?.equivalents && recipe.yield.equivalents.length > 0
    ? { recipe_yield_equivalents: recipe.yield.equivalents.map(toWAmount) }
    : {}),
  ...(recipe.defaultSubstituteIngredientId
    ? {
        default_substitute_ingredient_id: recipe.defaultSubstituteIngredientId,
      }
    : {}),
  ...(recipe.defaultSubstituteIngredientName
    ? {
        default_substitute_ingredient_name:
          recipe.defaultSubstituteIngredientName,
      }
    : {}),
  rows: flattenSections(recipe.sections).map((row) =>
    toWRow(row, getIngredientName),
  ),
});

export const toWProductInput = (
  p: Pick<
    RawProductWithMappingsAndFood,
    "id" | "price" | "unitMappings" | "food" | "labelNutrition"
  > & {
    name?: string | null;
    packageForm?: string | null;
    measuredPrices: readonly ProductMeasuredPrice[];
    averagePrices?: readonly ProductAveragePrice[] | null;
    pricing?: Pick<RawProductWithMappingsAndFood["pricing"], "effectivePrice">;
  },
): WProductInput => ({
  id: p.id,
  ...(p.name ? { name: p.name } : {}),
  ...(p.packageForm ? { package_form: p.packageForm } : {}),
  // Repository computations carry private pricing; client DTOs supply the selected price.
  price: p.pricing ? p.pricing.effectivePrice : p.price,
  ...productWasmInputs(p),
  formulation_id: formulationId(p.labelNutrition, p.food),
});

const KCAL_CODE = TIER1_NUTRIENTS.kcal.code;

const measureToResult = (m: WMeasureResult): Result<WAmount> =>
  m.ok
    ? ok({ value: m.value, unit: m.unit, upper_value: m.upper_value })
    : err(m.error);

const nutrientsToResult = (n: WNutrientsResult): Result<NutrientsPer100> => {
  if (!n.ok) return err(n.error);
  const record: NutrientsPer100 = {};
  for (const e of n.entries) record[e.code] = e.value;
  return ok(record);
};

/**
 * Union a row's nutrition source across its ingredient's linked products.
 * Returns null for excluded or sub-recipe rows, and `"none"` when the target
 * ingredient or selected product is absent from `ingMap` (stale-data edge case).
 */
const rowNutritionSource = (
  r: WRowResult,
  ingMap: Record<string, RecipeCostingIngredient>,
  productId?: ProductShortcode,
): RowDiagnostic["nutritionSource"] => {
  if (r.excluded || r.kind !== "ingredient") return null;
  const targetId = r.effective_target_id;
  if (!targetId) return "none";
  const ing = ingMap[targetId];
  if (!ing) return "none";
  const selected = productId
    ? ing.product.find((p) => p.id === productId)
    : undefined;
  if (productId && !selected) return "none";
  const nutritionIng =
    ing.derivedFromIngredientId && ing.nutritionMode === "conserved"
      ? (ingMap[ing.derivedFromIngredientId] ?? ing)
      : ing;
  if (selected && nutritionIng === ing) return productNutritionSource(selected);
  const sources = nutritionIng.product.map((p) => productNutritionSource(p));
  const hasLabel = sources.includes("label");
  const hasUsda = sources.includes("usda");
  if (hasLabel && hasUsda) return "mixed";
  if (hasLabel) return "label";
  if (hasUsda) return "usda";
  return "none";
};

/**
 * Reshape an engine row to the zod `rowDiagnostic` wire shape. serde-wasm-
 * bindgen emits `undefined` for Rust `None`, so the nullable contract fields
 * are normalized to explicit null here.
 */
const toRowDiagnostic = (
  r: WRowResult,
  ingMap: Record<string, RecipeCostingIngredient>,
  productId?: ProductShortcode,
): RowDiagnostic => {
  const diagnostic: RowDiagnostic = {
    id: r.id,
    name: r.name,
    sectionName: r.sectionName ?? null,
    kind: r.kind,
    usage: r.usage,
    measured: r.measured,
    plan: r.plan,
    basisGrams: r.basisGrams ?? null,
    price: r.price.ok
      ? { ok: true, value: r.price.value, unit: r.price.unit }
      : { ok: false, error: r.price.error },
    gram: r.gram.ok
      ? { ok: true, value: r.gram.value, unit: r.gram.unit }
      : { ok: false, error: r.gram.error },
    nutrient: r.nutrients.ok
      ? {
          ok: true,
          kcal:
            r.nutrients.entries.find((e) => e.code === KCAL_CODE)?.value ??
            null,
          nutrientCount: r.nutrients.entries.length,
        }
      : { ok: false, error: r.nutrients.error },
    nutritionSource: rowNutritionSource(r, ingMap, productId),
    missing: r.missing,
    ...(r.warnings && r.warnings.length > 0 ? { warnings: r.warnings } : {}),
  };
  if (r.paths) {
    diagnostic.paths = {
      money: r.paths.money ?? null,
      weight: r.paths.weight ?? null,
      calories: r.paths.calories ?? null,
    };
  }
  return diagnostic;
};

const projectRecipeCosting = (
  w: WRecipeCosting,
  rows: CostingRow[],
  ingMap: Record<string, RecipeCostingIngredient>,
  decisions?: RecipeDecisions,
): RecipeCosting => {
  const nutrients: NutrientsPer100 = {};
  const nutrientsUpper: NutrientsPer100 = {};
  const nutrientCoverage: Record<string, number> = {};
  let anyNutrientUpper = false;
  for (const n of w.nutrients) {
    nutrients[n.code] = n.value;
    if (n.upper_value != null) {
      nutrientsUpper[n.code] = n.upper_value;
      anyNutrientUpper = true;
    }
  }
  for (const coverage of w.nutrient_coverage) {
    nutrientCoverage[coverage.code] = coverage.covered;
  }

  const totals: CalculateTotalsResult = {
    price: w.price,
    nutrients,
    nutrientCoverage,
    weight: w.weight,
    totalIngredients: w.total_ingredients,
    missingByType: {
      price: [...w.missing_by_type.price],
      weight: [...w.missing_by_type.weight],
      nutrients: [...w.missing_by_type.nutrients],
    },
    diagnostics: w.rows.map((r) =>
      toRowDiagnostic(r, ingMap, decisions?.[r.id]?.productId),
    ),
    estimates: fromWTotals(w.estimates),
  };
  if (w.price_upper != null) totals.priceUpper = w.price_upper;
  if (anyNutrientUpper) totals.nutrientsUpper = nutrientsUpper;
  if (w.weight_upper != null) totals.weightUpper = w.weight_upper;

  return {
    totals,
    rows: rows.map((row, i) => {
      const r = w.rows[i];
      const gram = r && measureToResult(r.gram);
      const weightPlan = r?.plan.weight;
      const retainedUpper = gram?.isOk() ? gram.value.upper_value : undefined;
      const preparationWeight =
        r?.own_gram == null
          ? undefined
          : {
              lower: r.own_gram,
              ...(retainedUpper == null || !weightPlan
                ? {}
                : weightPlan.kind === "own-fraction"
                  ? { upper: retainedUpper / weightPlan.fraction }
                  : weightPlan.kind === "own-full"
                    ? { upper: retainedUpper }
                    : {}),
            };
      return {
        ...row,
        preparationWeight,
        priceInfo: r &&
          gram && {
            price: measureToResult(r.price),
            gram,
            nutrient: nutrientsToResult(r.nutrients),
          },
        totalsMissing: r?.missing ?? {
          price: true,
          weight: true,
          nutrients: true,
        },
        nutrition: r ? fromNamedEstimates(r.nutrition) : fromNamedEstimates([]),
        excluded: r?.excluded ?? false,
        activeOptionIndex: r?.active_option_index ?? null,
        effectiveTargetId: r?.effective_target_id,
      };
    }),
    estimatedRows: new Map(
      w.rows.filter((r) => r.estimated).map((r) => [r.id, r.usage] as const),
    ),
    bakerPct: new Map(
      w.baker_percentages.map((b) => [b.row_id, b.pct ?? null] as const),
    ),
    isFlourRows: new Map(w.rows.map((r) => [r.id, r.is_flour] as const)),
  };
};

export type ComputeRecipeCostingOpts = {
  explain?: boolean;
  decisions?: RecipeDecisions;
  rootDecisions?: RecipeDecisions[];
};

/**
 * Index-aligned batch recipe costing: returns one `RecipeCosting` per input
 * entry in `recipes` order, allowing duplicate recipe IDs with differing
 * per-root `rootDecisions` in a single WASM call.
 */
export const computeRecipeCostingList = (
  recipes: RecipeCostingInput[],
  ingMap: Record<string, RecipeCostingIngredient>,
  getIngredientName: (ingredient: SectionIngredientOut) => string,
  recipeMap: Record<string, RecipeCostingInput> = {},
  opts: ComputeRecipeCostingOpts = {},
): RecipeCosting[] => {
  // The closure: roots + every fetched sub-recipe, each serialized once.
  const closure = new Map<string, RecipeCostingInput>();
  for (const r of Object.values(recipeMap)) closure.set(r.id, r);
  for (const r of recipes) closure.set(r.id, r);

  const ingNameMap: Record<string, string> = {};
  for (const [id, ing] of Object.entries(ingMap)) {
    ingNameMap[id] = ing.name;
  }

  const rootDecisions = opts.rootDecisions
    ? opts.rootDecisions.map((d) => toWRecipeDecisions(d, ingNameMap))
    : opts.decisions
      ? (() => {
          const wDec = toWRecipeDecisions(opts.decisions, ingNameMap);
          return recipes.map(() => wDec);
        })()
      : undefined;

  const input: WCostingInput = {
    root_ids: recipes.map((r) => r.id),
    recipes: [...closure.values()].map((recipe) =>
      recipeWasmInput(recipe, getIngredientName),
    ),
    ingredients: Object.entries(ingMap).map(([id, ing]) => ({
      id,
      products: ing.product.map(toWProductInput),
      nutrient_opt_out_codes: nutrientOptOutCodes(ing.naKinds ?? []),
      ...(ing.derivedFromIngredientId &&
      ing.yieldFactor != null &&
      ing.nutritionMode
        ? {
            derived_from: {
              source_ingredient_id: ing.derivedFromIngredientId,
              yield_factor: ing.yieldFactor,
              nutrition_mode: ing.nutritionMode,
            },
          }
        : {}),
    })),
    nutrient_targets: nutrientTargets(),
    explain: opts.explain ?? false,
    ...(rootDecisions ? { root_decisions: rootDecisions } : {}),
  };

  const result = wasm.cost_recipes(input);
  return result.recipes.map((w, i) =>
    projectRecipeCosting(
      w,
      flattenSections(recipes[i]?.sections ?? []),
      ingMap,
      opts.rootDecisions ? opts.rootDecisions[i] : opts.decisions,
    ),
  );
};

/**
 * Cost a batch of recipes in ONE WASM call: totals, per-row resolved measures
 * (consumption model applied — the same trio the totals folded), "est." row
 * markers, baker's percentages, and per-row diagnostics. With `opts.explain`,
 * diagnostics include unit-graph conversion paths (the explain endpoint /
 * debug card / MCP tool payload).
 *
 * `recipeMap` is the sub-recipe closure (recipe-as-ingredient targets,
 * transitively); recipes the engine can't find there are flagged missing,
 * mirroring the old behavior.
 */
export const computeRecipeCosting = (
  recipes: RecipeCostingInput[],
  ingMap: Record<string, RecipeCostingIngredient>,
  getIngredientName: (ingredient: SectionIngredientOut) => string,
  recipeMap: Record<string, RecipeCostingInput> = {},
  opts: ComputeRecipeCostingOpts = {},
): Map<string, RecipeCosting> => {
  const list = computeRecipeCostingList(
    recipes,
    ingMap,
    getIngredientName,
    recipeMap,
    opts,
  );
  const out = new Map<string, RecipeCosting>();
  list.forEach((costing, i) => {
    const recipe = recipes[i];
    if (recipe) out.set(recipe.id, costing);
  });
  return out;
};
