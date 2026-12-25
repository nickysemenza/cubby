//! Boundary types for the recipe-costing engine.
//!
//! Output rows serialize to the shape the zod `rowDiagnostic` contract expects
//! (packages/schemas/src/recipe.ts) — camelCase renames are per-field, inputs
//! stay snake_case per crate convention. The TS wrapper normalizes the
//! undefined/null distinction (serde-wasm-bindgen emits `undefined` for None).

use serde::{Deserialize, Serialize};
#[cfg(feature = "wasm")]
use tsify_next::Tsify;

use super::consumption::PlanTrio;
use ingredient::DensityQualifier;
use ingredient::usage::IngredientUsage;

use crate::{
    WAmount, WConversionStep, WLineOption, WNamedEstimate, WNutritionTotals, WProductInput,
    WRecipeDecisions,
};

/// Row kind (the zod `kind: "ingredient" | "recipe"`).
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug, Default)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
#[serde(rename_all = "lowercase")]
pub enum WRowKind {
    #[default]
    Ingredient,
    Recipe,
}

/// One flattened section-ingredient row, as costing and needs expansion consume it.
#[derive(Serialize, Deserialize, Default)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WRecipeRow {
    /// The section-ingredient row id (diagnostics key).
    pub id: String,
    pub kind: WRowKind,
    /// Ingredient id or sub-recipe id, per `kind`.
    pub target_id: String,
    /// TS-resolved display name (the old `getIngredientName` output) — feeds
    /// the classifier and the missing-data labels.
    pub name: String,
    /// The row's written amounts, in source order. The engine resolves each
    /// costing measure from these, PREFERRING an amount already of that measure's
    /// kind — so a stated weight ("8½ oz") drives grams directly (via the unit
    /// engine's mass identity) instead of a volume that needs a density mapping.
    /// Empty when the line carries no amount ("to taste").
    #[serde(default)]
    pub amounts: Vec<WAmount>,
    /// Optional structured v2 quantity (`equivalents`, additive `terms`,
    /// `per_unit` container sizes). When present and measured, overrides
    /// `amounts` via `effective_measures()`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "Quantity | null"))]
    pub quantity: Option<ingredient::Quantity>,
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(type = "string | null"))]
    pub modifier: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(type = "string | null"))]
    pub raw_line: Option<String>,
    /// The enclosing section's name — some usage classifications are
    /// section-level ("For the marinade", "Brine"), not line-level.
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(type = "string | null"))]
    pub section_name: Option<String>,
    /// Whether this ingredient line is optional.
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub optional: bool,
    /// Optional persisted v2 usage role; falls back to `classify_usage` when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "IngredientUsage | null"))]
    pub usage: Option<IngredientUsage>,
    /// Optional persisted parsed form (e.g. "cooked", "raw", "canned").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "string | null"))]
    pub form: Option<String>,
    /// Optional volume-to-weight density qualifier (chopped, sifted, packed, ...).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "DensityQualifier | null"))]
    pub density_qualifier: Option<DensityQualifier>,
    /// Optional explicit edible/retained fraction override in `(0, 1]`.
    /// Keeps purchased cost at 100% while scaling eaten weight and nutrients.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "number | null"))]
    pub retained_fraction: Option<f64>,
    /// Ordered alternative options (`options[0]` is Option 1; Option 0 is the primary row).
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub options: Vec<WLineOption>,
}

/// One recipe in a costing or needs closure (a root or a transitively-reached sub).
#[derive(Serialize, Deserialize, Default)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WRecipe {
    pub id: String,
    /// Names the hops of a need's `via` chain; costing never reads it.
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub name: String,
    /// Primary structured yield — required for this recipe to be costable as a
    /// sub-recipe of another (unless referenced by `"batch"`/`"recipe"`).
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(type = "WAmount | null"))]
    pub recipe_yield: Option<WAmount>,
    /// Additional yield equivalents from a v2 `RecipeYield` (e.g. `2 cup`, `480 g`).
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub recipe_yield_equivalents: Vec<WAmount>,
    /// Optional household default store-bought substitute when this recipe is used as a sub-recipe.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "string | null"))]
    pub default_substitute_ingredient_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "string | null"))]
    pub default_substitute_ingredient_name: Option<String>,
    pub rows: Vec<WRecipeRow>,
}

impl WRecipe {
    /// Household default store-bought substitute as `(id, name)`.
    pub(crate) fn default_substitute(&self) -> Option<(&str, Option<&str>)> {
        let id = self.default_substitute_ingredient_id.as_deref()?;
        Some((id, self.default_substitute_ingredient_name.as_deref()))
    }
}

/// How a derived ingredient resolves nutrition relative to its source ingredient.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
#[serde(rename_all = "snake_case")]
pub enum WDerivedNutritionMode {
    /// Scale source ingredient nutrients by `1 / yield_factor` (water-only hydration/evaporation).
    Conserved,
    /// Use this derived ingredient's own linked food for nutrients while keeping source cost.
    Override,
}

/// Single-hop derivation from a raw/dry source ingredient via mass `yield_factor` (`cooked_g / raw_g`).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WDerivedFrom {
    pub source_ingredient_id: String,
    pub yield_factor: f64,
    pub nutrition_mode: WDerivedNutritionMode,
}

/// An ingredient with its linked products (each serialized ONCE per call,
/// however many rows reference it).
#[derive(Serialize, Deserialize, Default)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WCostingIngredient {
    pub id: String,
    pub products: Vec<WProductInput>,
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub nutrient_opt_out_codes: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "WDerivedFrom | null"))]
    pub derived_from: Option<WDerivedFrom>,
}

/// One nutrient conversion target. TS stays the source of truth for the tier-1
/// list; `unit` is the target string ("g protein") — `"kcal"` is special-cased
/// to `MeasureKind::Calories` (Unit::KCal ≠ Unit::Other("kcal") in the graph).
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WNutrientTarget {
    /// USDA nutrient code ("203", "208", …) — keys the output entries.
    pub code: String,
    pub unit: String,
}

/// Everything one `cost_recipes` call needs: the recipe closure, the deduped
/// ingredient map, the nutrient targets, and the explain flag.
#[derive(Serialize, Deserialize, Default)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
pub struct WCostingInput {
    /// Recipes to produce results for (each must appear in `recipes`).
    pub root_ids: Vec<String>,
    /// The full closure: roots plus every transitively-reachable sub-recipe.
    pub recipes: Vec<WRecipe>,
    pub ingredients: Vec<WCostingIngredient>,
    /// All tier-1 targets including kcal, in TIER1_NUTRIENTS order (the order
    /// drives nutrient output + sub-recipe yield-mapping construction).
    pub nutrient_targets: Vec<WNutrientTarget>,
    /// Attach unit-graph conversion paths to root rows (the explain surfaces).
    pub explain: bool,
    /// Per-root cook/plan decisions, parallel to `root_ids`. Missing entries default to empty.
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "WRecipeDecisions[]"))]
    pub root_decisions: Vec<WRecipeDecisions>,
}

/// One resolved measure: the zod `measureDiagnostic` union,
/// `{ok:true,value,unit} | {ok:false,error}`.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WMeasureOk {
    #[cfg_attr(feature = "wasm", tsify(type = "true"))]
    pub ok: bool,
    pub value: f64,
    pub unit: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub upper_value: Option<f64>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WMeasureErr {
    #[cfg_attr(feature = "wasm", tsify(type = "false"))]
    pub ok: bool,
    pub error: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
#[serde(untagged)]
pub enum WMeasureResult {
    Ok(WMeasureOk),
    Err(WMeasureErr),
}

impl WMeasureResult {
    pub fn err(error: impl Into<String>) -> Self {
        Self::Err(WMeasureErr {
            ok: false,
            error: error.into(),
        })
    }
}

/// One converted nutrient (`code` is the USDA nutrient code from the target).
/// `upper_value` is the range upper bound when the amount was a range (e.g.
/// "2–3 cups") or a ranged sub-recipe rolled up; absent for point amounts.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WNutrientAmount {
    pub code: String,
    pub value: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub upper_value: Option<f64>,
}

/// Coverage for one requested nutrient target. `covered` counts root recipe
/// rows that can fully provide this exact target; it deliberately does not
/// reuse the broader `missing_by_type.nutrients`, since a row can resolve (say)
/// sodium while still lacking kcal or protein.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WNutrientCoverage {
    /// USDA nutrient code from `WCostingInput.nutrient_targets`.
    pub code: String,
    pub covered: u32,
}

/// All of a row's resolved nutrients, or the error every code shares. The TS
/// wrapper derives the zod `nutrientDiagnostic` summary ({kcal, nutrientCount})
/// from the entries.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WNutrientsOk {
    #[cfg_attr(feature = "wasm", tsify(type = "true"))]
    pub ok: bool,
    pub entries: Vec<WNutrientAmount>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WNutrientsErr {
    #[cfg_attr(feature = "wasm", tsify(type = "false"))]
    pub ok: bool,
    pub error: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
#[serde(untagged)]
pub enum WNutrientsResult {
    Ok(WNutrientsOk),
    Err(WNutrientsErr),
}

impl WNutrientsResult {
    pub fn err(error: impl Into<String>) -> Self {
        Self::Err(WNutrientsErr {
            ok: false,
            error: error.into(),
        })
    }
}

/// Unit-graph routes per measure (explain mode only; None = no path).
#[derive(Serialize, Deserialize, Debug)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WRowPaths {
    #[cfg_attr(feature = "wasm", tsify(type = "WConversionStep[] | null"))]
    pub money: Option<Vec<WConversionStep>>,
    #[cfg_attr(feature = "wasm", tsify(type = "WConversionStep[] | null"))]
    pub weight: Option<Vec<WConversionStep>>,
    #[cfg_attr(feature = "wasm", tsify(type = "WConversionStep[] | null"))]
    pub calories: Option<Vec<WConversionStep>>,
}

/// Machine-readable costing warning codes surfaced in diagnostics/explain.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
#[serde(rename_all = "snake_case")]
pub enum WRowWarningCode {
    RawCookedMismatch,
    SubrecipeWeightYieldMissing,
    SubrecipeYieldUnitMismatch,
    SubrecipeRawWeightFallback,
    DrainedWeightMismatch,
    SaltDensityMismatch,
    SuspiciousUnitConversion,
    ImprobableEnergyDensity,
}

/// Non-fatal per-row diagnostic warning (e.g. cooked line linked to raw USDA food).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WRowWarning {
    pub code: WRowWarningCode,
    pub message: String,
}

/// Per-row totals completeness. A measure can carry a numeric value and still be
/// incomplete when it comes from a sub-recipe whose own totals are partial.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WRowMissing {
    pub price: bool,
    pub weight: bool,
    pub nutrients: bool,
}

/// Per-row costing trace + resolved measures, in input order. The diagnostic
/// fields serialize to the zod `rowDiagnostic` shape; `own_gram`/`estimated`
/// are the extra per-row data the table view consumes (display trio = the
/// resolved trio; baker % uses the pre-estimate own gram).
#[derive(Serialize, Deserialize, Debug)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WRowResult {
    pub id: String,
    pub name: String,
    #[serde(rename = "sectionName")]
    #[cfg_attr(feature = "wasm", tsify(type = "string | null"))]
    pub section_name: Option<String>,
    pub kind: WRowKind,
    pub usage: IngredientUsage,
    pub measured: bool,
    pub plan: PlanTrio,
    /// Basis weight (g) deferred rows estimated from; None for pass-1 rows.
    #[serde(rename = "basisGrams")]
    #[cfg_attr(feature = "wasm", tsify(type = "number | null"))]
    pub basis_grams: Option<f64>,
    pub price: WMeasureResult,
    pub gram: WMeasureResult,
    pub nutrients: WNutrientsResult,
    /// One canonical estimate for every requested nutrient target.
    pub nutrition: Vec<WNamedEstimate>,
    /// Completeness flags for totals coverage. This is stricter than the
    /// measure result: a sub-recipe can resolve to a numeric partial total while
    /// still being missing price/weight/nutrients internally.
    pub missing: WRowMissing,
    /// The row's own-amount gram weight, pre-estimate — baker's percentage
    /// parity with the old `createIngredientData` trio. None when the row has
    /// no own amount or no weight path.
    #[cfg_attr(feature = "wasm", tsify(type = "number | null"))]
    pub own_gram: Option<f64>,
    /// True when any measure was adjusted away from the written amount
    /// (the "est."/"absorbed" markers).
    pub estimated: bool,
    /// Whether the engine classified this row as a flour (the baker's-%
    /// base) — computed from the row name, not caller-provided.
    pub is_flour: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub paths: Option<WRowPaths>,
    /// True when the line was excluded via cook/plan decision.
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub excluded: bool,
    /// Active option index (`0` = primary, `1..` = `options[idx-1]`, `None` = ad-hoc/default sub).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub active_option_index: Option<u32>,
    /// Effective resolved target id (ingredient or sub-recipe) after decision/default resolution.
    #[serde(default)]
    pub effective_target_id: String,
    /// Non-fatal diagnostic warnings for this row (omitted when empty).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub warnings: Vec<WRowWarning>,
}

/// Baker's percentage per row: own grams ÷ total flour grams × 100. None when
/// the row has no gram weight or no flour was detected.
#[derive(Serialize, Deserialize, Debug)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WBakerPct {
    pub row_id: String,
    #[cfg_attr(feature = "wasm", tsify(type = "number | null"))]
    pub pct: Option<f64>,
}

/// Names of rows whose measure couldn't resolve, per measure (display names,
/// in resolution order — pass-1 rows then pass-2 rows).
#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WMissingByType {
    pub price: Vec<String>,
    pub weight: Vec<String>,
    pub nutrients: Vec<String>,
}

/// One recipe's full costing result.
#[derive(Serialize, Deserialize, Debug)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WRecipeCosting {
    pub recipe_id: String,
    pub price: f64,
    /// Upper bound of the total cost when any contributing row was ranged;
    /// absent when the recipe has no ranged amounts (so it renders as one number).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub price_upper: Option<f64>,
    pub weight: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub weight_upper: Option<f64>,
    /// Summed nutrients, first-appearance order.
    pub nutrients: Vec<WNutrientAmount>,
    /// Per-target row coverage. Includes every requested target, including a
    /// zero when no row can provide it, so callers never have to infer missing
    /// coverage from an absent nutrient total.
    pub nutrient_coverage: Vec<WNutrientCoverage>,
    pub total_ingredients: u32,
    /// Canonical cost and per-target nutrition estimates.
    pub estimates: WNutritionTotals,
    pub missing_by_type: WMissingByType,
    /// Per-row trace + resolved measures, in input order.
    pub rows: Vec<WRowResult>,
    pub baker_percentages: Vec<WBakerPct>,
}

/// The `cost_recipes` result: one entry per `root_ids` element, in order.
#[derive(Serialize, Deserialize, Debug)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WCostingResult {
    pub recipes: Vec<WRecipeCosting>,
}
