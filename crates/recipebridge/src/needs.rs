//! Sub-recipe expansion for ingredient needs.
//!
//! A sub-recipe reference is not an ingredient — it's a *transform* that
//! produces more needs for other ingredients. So this module does only the
//! recursion: (planned lines + recipe closure) → flat, scaled per-ingredient
//! needs, plus a record of every sub-recipe that could NOT be expanded.
//! Reconciling those needs against inventory stays entirely in
//! [`crate::availability`], which never learns what a recipe is.
//!
//! The recursion mirrors the costing engine's `sub_recipe_pairs` discipline —
//! path-scoped cycle guard, taint-aware memo, and a hard guard on a
//! non-positive yield — because those were each paid for by a real bug there.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

use ingredient::unit::Measure;
use ingredient::{DensityQualifier, IngredientUsage, classify_usage, yield_ratio};
use serde::{Deserialize, Serialize};
#[cfg(feature = "wasm")]
use tsify_next::Tsify;
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

use crate::WAmount;
use crate::costing::{ComponentSource, WRowKind, plan_for};
use crate::decisions::{
    PrimaryLine, WDecisionSource, WLineOption, WRecipeDecisions, WSubRecipeDecisionMode,
    has_scoped_decisions, join_path, option_amounts_or_primary, resolve_line,
};
use crate::quantity::{canonical_w_amount, effective_w_amounts_for_quantity, resolve_quantity};
use ingredient::Quantity;

/// One flattened section-ingredient row. Sections carry no meaning here, so the
/// caller flattens them away.
#[derive(Serialize, Deserialize, Default)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WNeedsRow {
    #[serde(default)]
    pub id: String,
    pub kind: WRowKind,
    /// Ingredient id or sub-recipe id, per `kind`.
    pub target_id: String,
    pub name: String,
    /// Written amounts in source order. Empty for an amount-less line
    /// ("salt, to taste").
    #[serde(default)]
    pub amounts: Vec<WAmount>,
    /// Optional structured v2 quantity (`equivalents`, additive `terms`,
    /// `per_unit` container sizes). When present and measured, overrides
    /// `amounts` via `effective_measures()`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "Quantity | null"))]
    pub quantity: Option<Quantity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "string | null"))]
    pub modifier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "string | null"))]
    pub raw_line: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "string | null"))]
    pub section_name: Option<String>,
    /// Optional ingredient lines do not trigger required shortfalls.
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub optional: bool,
    /// Optional persisted v2 usage role (e.g. `seasoning`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "IngredientUsage | null"))]
    pub usage: Option<IngredientUsage>,
    /// Optional volume-to-weight density qualifier.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "DensityQualifier | null"))]
    pub density_qualifier: Option<DensityQualifier>,
    /// Ordered alternative options (`options[0]` is Option 1; Option 0 is the primary row).
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub options: Vec<WLineOption>,
}

/// One recipe in the closure — a planned root, or a transitively reached sub.
#[derive(Serialize, Deserialize, Default)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WNeedsRecipe {
    pub id: String,
    pub name: String,
    /// Primary yield for this recipe as a sub-recipe (optional when referenced
    /// in `"batch"` / `"recipe"` units).
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "WAmount | null"))]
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
    pub rows: Vec<WNeedsRow>,
}

/// One planned line: make `recipe_id` at `scale`. `line_index` is opaque and
/// echoed onto every need the line produces, so the caller can attribute a
/// need back to its meal without this module knowing what a meal is.
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WNeedsLine {
    pub recipe_id: String,
    pub scale: f64,
    pub line_index: u32,
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "WRecipeDecisions"))]
    pub decisions: WRecipeDecisions,
}

#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
pub struct WNeedsInput {
    pub lines: Vec<WNeedsLine>,
    /// Every root in `lines`, plus every transitively reachable sub-recipe.
    pub recipes: Vec<WNeedsRecipe>,
}

/// One hop of the sub-recipe chain a need was reached through, outermost first.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WNeedsVia {
    pub recipe_id: String,
    pub name: String,
}

/// One alternate ingredient option on an expanded need, carrying its own
/// scaled amount when quantified (`"3 garlic bulbs or 180g fresh root ginger"`).
#[derive(Serialize, Deserialize, Clone, Debug)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WExpandedNeedOption {
    pub option_index: u32,
    pub ingredient_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "WAmount | null"))]
    pub amount: Option<WAmount>,
}

/// One ingredient need, already scaled by `line.scale × Π(yield fractions)`.
/// Selects the mass-first canonical amount (matching `costing/graphs.rs` and
/// `ingredient::unit::canonical_amount`) while preserving its authored unit
/// spelling.
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WExpandedNeed {
    pub ingredient_id: String,
    pub name: String,
    /// `None` when the line names an ingredient but no amount ("to taste").
    /// Reported rather than dropped, so the caller can still surface the row.
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "WAmount | null"))]
    pub amount: Option<WAmount>,
    pub line_index: u32,
    pub line_path: String,
    pub active_option_index: u32,
    /// Exact product chosen for this line. Only its stock and package can meet
    /// the need, so a pinned need carries no `alternate_options`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub product_id: Option<String>,
    /// Empty for a row written directly on the planned recipe.
    pub via: Vec<WNeedsVia>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub optional: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub usage: Option<IngredientUsage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub density_qualifier: Option<DensityQualifier>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub alternate_options: Vec<WExpandedNeedOption>,
}

/// One selectable option rendered on a [`WDecisionNode`] (Option 0 + Options 1..N,
/// plus an optional synthetic store-bought option for `Recipe.default_substitute_ingredient_id`).
#[derive(Serialize, Deserialize, Clone, Debug)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WDecisionNodeOption {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "number | null"))]
    pub option_index: Option<u32>,
    pub kind: WRowKind,
    pub target_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "WAmount | null"))]
    pub amount: Option<WAmount>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "string | null"))]
    pub modifier: Option<String>,
    /// True when this option represents the target sub-recipe's
    /// `Recipe.default_substitute_ingredient_id` (authored or synthetic).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub is_recipe_default: bool,
}

/// One interactive decision point discovered during recipe expansion (rows with
/// options, optional lines, sub-recipe references, or active overrides).
#[derive(Serialize, Deserialize, Clone, Debug)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WDecisionNode {
    pub line_index: u32,
    pub line_path: String,
    pub line_id: String,
    pub via: Vec<WNeedsVia>,
    pub name: String,
    pub optional: bool,
    pub excluded: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "string | null"))]
    pub sub_recipe_id: Option<String>,
    pub sub_recipe_mode: WSubRecipeDecisionMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "number | null"))]
    pub active_option_index: Option<u32>,
    pub decision_source: WDecisionSource,
    pub options: Vec<WDecisionNodeOption>,
}

/// Why a sub-recipe's needs are absent. Values match the zod
/// `subRecipeBlockReason` literals.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
#[serde(rename_all = "camelCase")]
pub enum WNeedsBlockReason {
    /// The reference re-enters a recipe already on the current path.
    Cycle,
    /// The sub-recipe declares no yield, or a non-positive / non-finite one.
    MissingYield,
    /// The sub-recipe id isn't in the provided closure (deleted mid-flight).
    UnknownRecipe,
    /// No conversion path from the written amount to the yield's unit — "200 g"
    /// of a batch that yields "8 servings".
    Unscalable,
    /// The parent line references the sub-recipe with no amount at all.
    NoAmount,
}

/// A sub-recipe reference whose ingredients are NOT in `needs`. This is the
/// disclosure record: an omission the caller is obliged to surface, never a
/// silent zero.
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WBlockedSubRecipe {
    pub recipe_id: String,
    pub name: String,
    pub line_index: u32,
    pub reason: WNeedsBlockReason,
    /// The parent's written amount, for display ("2 cup of Pizza dough").
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "WAmount | null"))]
    pub amount: Option<WAmount>,
    pub via: Vec<WNeedsVia>,
}

#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WNeedsResult {
    pub needs: Vec<WExpandedNeed>,
    pub blocked: Vec<WBlockedSubRecipe>,
    #[serde(default)]
    pub decision_nodes: Vec<WDecisionNode>,
}

/// One sub-recipe reference: the sub's declared yield, and the parent's written
/// amounts for the row referencing it.
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
pub struct WYieldFractionInput {
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "WAmount | null"))]
    pub recipe_yield: Option<WAmount>,
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub recipe_yield_equivalents: Vec<WAmount>,
    #[serde(default)]
    pub amounts: Vec<WAmount>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "Quantity | null"))]
    pub quantity: Option<Quantity>,
}

/// Exactly one of `fraction` / `reason` is present. `fraction` is batches of the
/// sub-recipe; `reason` is the same verdict the shopping list discloses, so the
/// two surfaces can never disagree about what is knowable.
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WYieldFraction {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub fraction: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub reason: Option<WNeedsBlockReason>,
}

/// Whether a declared yield can denominate anything at all. See the saturation
/// note in [`yield_ratio_measure`] for why a zero is a hazard and not just a no-op.
fn usable_yield(recipe_yield: &WAmount) -> bool {
    recipe_yield.value.is_finite() && recipe_yield.value > 0.0
}

/// How many batches of `recipe_yield` the written `amounts` represent.
///
/// Putting the yield on one side of a synthetic graph edge and "1 batch" on the
/// other makes the edge the per-batch rate, so the unit engine does all the
/// work: `1.5 kg` normalizes to `1500 g` and answers a parent written in `g`,
/// `8 cup` answers one written in `quart`, and `8 servings` answers
/// `2 servings` through `Unit::Other` singularization. A parent whose unit
/// can't reach the yield's — including one written in a unit the table doesn't
/// know at all — returns `None`. A disclosed omission beats a guessed
/// conversion: the whole point here is to stop the shopping list being
/// confidently wrong.
///
/// This is the single implementation of yield scaling. The tree UI reaches it
/// through the [`recipe_yield_fraction`] export rather than approximating it.
/// Resolve effective `WAmount`s for a row or yield-fraction input: structured
/// v2 `quantity` (summing additive terms, multiplying `count * per_unit`, and
/// folding compatible quantified `plus_extra`) when measured, else flat `amounts`.
fn resolve_row_amounts(quantity: Option<&Quantity>, amounts: &[WAmount]) -> Vec<WAmount> {
    effective_w_amounts_for_quantity(quantity, amounts)
}

#[cfg(test)]
pub(crate) fn yield_fraction(recipe_yield: &WAmount, amounts: &[WAmount]) -> Option<f64> {
    yield_ratio_measure(recipe_yield, amounts).map(|fraction| fraction.value())
}

/// The validated batch conversion shared with meal food calculation. Returning
/// the measure preserves range bounds; each caller owns its disclosure policy.
pub(crate) fn yield_ratio_measure(recipe_yield: &WAmount, amounts: &[WAmount]) -> Option<Measure> {
    yield_ratio_measure_multi(std::slice::from_ref(recipe_yield), amounts)
}

/// Multi-equivalent yield ratio: connects every usable yield equivalent (plus
/// `"1 batch"` / `"1 recipe"` via `Unit::Batch`) via upstream `ingredient::yield_ratio`.
pub(crate) fn yield_ratio_measure_multi(
    yields: &[WAmount],
    amounts: &[WAmount],
) -> Option<Measure> {
    let yield_measures: Vec<Measure> = yields.iter().map(WAmount::to_measure).collect();
    let amount_measures: Vec<Measure> = amounts.iter().map(WAmount::to_measure).collect();
    yield_ratio(&yield_measures, &amount_measures)
}

pub fn yield_verdict(
    recipe_yield: Option<&WAmount>,
    amounts: &[WAmount],
) -> Result<f64, WNeedsBlockReason> {
    yield_verdict_multi(recipe_yield, &[], amounts)
}

/// Multi-equivalent + `Unit::Batch` verdict ladder, on the low bound.
pub fn yield_verdict_multi(
    recipe_yield: Option<&WAmount>,
    equivalents: &[WAmount],
    amounts: &[WAmount],
) -> Result<f64, WNeedsBlockReason> {
    yield_verdict_range(recipe_yield, equivalents, amounts).map(|batches| batches.value())
}

/// The verdict ladder with both bounds: one cup of a sauce that yields 2–4 cups
/// is a quarter to a half of a batch.
fn yield_verdict_range(
    recipe_yield: Option<&WAmount>,
    equivalents: &[WAmount],
    amounts: &[WAmount],
) -> Result<Measure, WNeedsBlockReason> {
    if amounts.is_empty() {
        return Err(WNeedsBlockReason::NoAmount);
    }
    let all_yields: Vec<WAmount> = recipe_yield
        .into_iter()
        .chain(equivalents.iter())
        .filter(|y| usable_yield(y))
        .cloned()
        .collect();
    if all_yields.is_empty() {
        // "1 batch" / "0.5 recipe" is self-denominating even without a declared yield.
        if let Some(batch) = yield_ratio_measure_multi(&[], amounts) {
            return Ok(batch);
        }
        return Err(WNeedsBlockReason::MissingYield);
    }
    yield_ratio_measure_multi(&all_yields, amounts).ok_or(WNeedsBlockReason::Unscalable)
}

#[derive(Clone)]
struct PartialNeed {
    ingredient_id: String,
    name: String,
    amount: Option<WAmount>,
    line_path: String,
    active_option_index: u32,
    product_id: Option<String>,
    via: Vec<WNeedsVia>,
    optional: bool,
    usage: Option<IngredientUsage>,
    density_qualifier: Option<DensityQualifier>,
    alternate_options: Vec<WExpandedNeedOption>,
}

#[derive(Clone)]
struct PartialBlock {
    recipe_id: String,
    name: String,
    reason: WNeedsBlockReason,
    amount: Option<WAmount>,
    via: Vec<WNeedsVia>,
}

#[derive(Clone)]
struct PartialDecisionNode {
    line_path: String,
    line_id: String,
    via: Vec<WNeedsVia>,
    name: String,
    optional: bool,
    excluded: bool,
    sub_recipe_id: Option<String>,
    sub_recipe_mode: WSubRecipeDecisionMode,
    active_option_index: Option<u32>,
    decision_source: WDecisionSource,
    options: Vec<WDecisionNodeOption>,
}

/// One batch (factor 1.0) of a recipe, fully expanded. `via` chains and
/// `line_path`s are ALWAYS relative to this recipe; a use site prepends its own
/// hop and row id.
#[derive(Clone, Default)]
struct BatchExpansion {
    needs: Vec<PartialNeed>,
    blocked: Vec<PartialBlock>,
    decision_nodes: Vec<PartialDecisionNode>,
}

/// Scale by a batch fraction that may itself be a range: the low bound takes
/// the low fraction and the high bound the high one.
fn scale_by_batches(amount: &WAmount, batches: &Measure) -> WAmount {
    let low = amount.scale(batches.value());
    let Some(most) = batches.upper_value() else {
        return low;
    };
    let high = amount.scale(most);
    let upper = high.upper_value.unwrap_or(high.value);
    WAmount {
        upper_value: (upper > low.value).then_some(upper),
        ..low
    }
}

fn scale_expanded_options(
    options: Vec<WExpandedNeedOption>,
    scale: impl Fn(&WAmount) -> WAmount,
) -> Vec<WExpandedNeedOption> {
    options
        .into_iter()
        .map(|opt| WExpandedNeedOption {
            amount: opt.amount.as_ref().map(&scale),
            ..opt
        })
        .collect()
}

fn scale_decision_options(
    options: Vec<WDecisionNodeOption>,
    scale: impl Fn(&WAmount) -> WAmount,
) -> Vec<WDecisionNodeOption> {
    options
        .into_iter()
        .map(|opt| WDecisionNodeOption {
            amount: opt.amount.as_ref().map(&scale),
            ..opt
        })
        .collect()
}

fn prepend(hop: &WNeedsVia, rest: Vec<WNeedsVia>) -> Vec<WNeedsVia> {
    let mut via = Vec::with_capacity(rest.len() + 1);
    via.push(hop.clone());
    via.extend(rest);
    via
}

struct Expander<'a> {
    recipes: HashMap<&'a str, &'a WNeedsRecipe>,
    /// One-batch expansions by recipe id. A cycle-tainted subtree is NEVER
    /// cached: its value depends on where in the recursion it was reached, not
    /// on the recipe id alone.
    batches: RefCell<HashMap<String, BatchExpansion>>,
}

impl<'a> Expander<'a> {
    fn new(input: &'a WNeedsInput) -> Self {
        Self {
            recipes: input.recipes.iter().map(|r| (r.id.as_str(), r)).collect(),
            batches: RefCell::new(HashMap::new()),
        }
    }

    fn recipe(&self, id: &str) -> Option<&'a WNeedsRecipe> {
        self.recipes.get(id).copied()
    }

    /// Memoized one-batch expansion, entering `recipe` on the visited path.
    ///
    /// Always returns `via` chains and `line_path`s relative to `recipe`. When
    /// decisions exist scoped under `path_prefix`, the memo is bypassed (both
    /// read and write) so sibling occurrences with different overrides never
    /// poison each other or contaminate the clean default cache.
    fn batch_for(
        &self,
        recipe: &WNeedsRecipe,
        visited: &mut HashSet<String>,
        taint: &mut bool,
        path_prefix: &str,
        decisions: &WRecipeDecisions,
    ) -> BatchExpansion {
        let scoped = has_scoped_decisions(decisions, path_prefix);
        if !scoped && let Some(hit) = self.batches.borrow().get(&recipe.id).cloned() {
            return hit;
        }
        let inserted = visited.insert(recipe.id.clone());
        let mut visited = std::mem::DropGuard::new(visited, |v| {
            if inserted {
                v.remove(&recipe.id);
            }
        });
        let mut sub_taint = false;
        let expansion = if scoped {
            self.expand_batch(recipe, &mut visited, &mut sub_taint, path_prefix, decisions)
        } else {
            let empty = WRecipeDecisions::new();
            self.expand_batch(recipe, &mut visited, &mut sub_taint, "", &empty)
        };
        if sub_taint {
            *taint = true;
        } else if !scoped {
            self.batches
                .borrow_mut()
                .insert(recipe.id.clone(), expansion.clone());
        }
        expansion
    }

    fn expand_batch(
        &self,
        recipe: &WNeedsRecipe,
        visited: &mut HashSet<String>,
        taint: &mut bool,
        path_prefix: &str,
        decisions: &WRecipeDecisions,
    ) -> BatchExpansion {
        let mut out = BatchExpansion::default();

        for row in &recipe.rows {
            let full_path = join_path(path_prefix, &row.id);
            let default_sub = (row.kind == WRowKind::Recipe)
                .then(|| self.recipe(&row.target_id))
                .flatten()
                .and_then(|sub| {
                    sub.default_substitute_ingredient_id
                        .as_deref()
                        .map(|id| (id, sub.default_substitute_ingredient_name.as_deref()))
                });
            let primary = PrimaryLine {
                kind: row.kind,
                target_id: &row.target_id,
                name: &row.name,
                amounts: &row.amounts,
                quantity: row.quantity.as_ref(),
                modifier: row.modifier.as_deref(),
                density_qualifier: row.density_qualifier,
                retained_fraction: None,
                optional: row.optional,
                options: &row.options,
            };
            let resolved = resolve_line(&primary, &full_path, decisions, default_sub);
            let explicitly_included =
                decisions.get(&full_path).and_then(|d| d.excluded) == Some(false);
            let effective_optional = row.optional && !explicitly_included;
            let primary_amounts = resolve_row_amounts(row.quantity.as_ref(), &row.amounts);
            let resolved_qty = resolve_quantity(resolved.quantity.as_ref(), &resolved.amounts);
            let resolved_amounts: Vec<WAmount> =
                resolved_qty.primary.iter().map(WAmount::from).collect();
            let resolved_extra_amounts: Vec<WAmount> =
                resolved_qty.extra.iter().map(WAmount::from).collect();

            let should_emit_node = !row.options.is_empty()
                || row.optional
                || row.kind == WRowKind::Recipe
                || resolved.kind == WRowKind::Recipe
                || decisions.contains_key(&full_path)
                || resolved.decision_source != WDecisionSource::Primary;

            if should_emit_node {
                let default_sub_clean = default_sub.and_then(|(id, name)| {
                    let clean_id = id.trim();
                    (!clean_id.is_empty()).then_some((
                        clean_id,
                        name.map(str::trim).filter(|value| !value.is_empty()),
                    ))
                });
                let mut node_options = Vec::with_capacity(row.options.len() + 2);
                node_options.push(WDecisionNodeOption {
                    option_index: Some(0),
                    kind: row.kind,
                    target_id: row.target_id.clone(),
                    name: row.name.clone(),
                    amount: canonical_w_amount(&primary_amounts),
                    modifier: row.modifier.clone(),
                    is_recipe_default: false,
                });
                let mut matched_default_option = false;
                for (i, opt) in row.options.iter().enumerate() {
                    let (raw_amts, raw_qty) =
                        option_amounts_or_primary(opt, row.quantity.as_ref(), &row.amounts);
                    let opt_amts = resolve_row_amounts(raw_qty.as_ref(), &raw_amts);
                    let is_recipe_default = default_sub_clean.is_some_and(|(sub_id, _)| {
                        opt.kind == WRowKind::Ingredient && opt.target_id == sub_id
                    });
                    if is_recipe_default {
                        matched_default_option = true;
                    }
                    node_options.push(WDecisionNodeOption {
                        option_index: Some(u32::try_from(i + 1).unwrap_or(u32::MAX)),
                        kind: opt.kind,
                        target_id: opt.target_id.clone(),
                        name: opt.name.clone(),
                        amount: canonical_w_amount(&opt_amts),
                        modifier: opt.modifier.clone().or_else(|| row.modifier.clone()),
                        is_recipe_default,
                    });
                }
                if row.kind == WRowKind::Recipe
                    && let Some((sub_id, sub_name)) = default_sub_clean
                    && !matched_default_option
                {
                    node_options.push(WDecisionNodeOption {
                        option_index: None,
                        kind: WRowKind::Ingredient,
                        target_id: sub_id.to_string(),
                        name: sub_name.unwrap_or(&row.name).to_string(),
                        amount: canonical_w_amount(&primary_amounts),
                        modifier: row.modifier.clone(),
                        is_recipe_default: true,
                    });
                }
                let sub_recipe_id = if resolved.kind == WRowKind::Recipe {
                    Some(resolved.target_id.clone())
                } else if row.kind == WRowKind::Recipe {
                    Some(row.target_id.clone())
                } else {
                    None
                };
                out.decision_nodes.push(PartialDecisionNode {
                    line_path: row.id.clone(),
                    line_id: row.id.clone(),
                    via: Vec::new(),
                    name: resolved.name.clone(),
                    optional: row.optional,
                    excluded: resolved.excluded,
                    sub_recipe_id,
                    sub_recipe_mode: resolved.sub_recipe_mode,
                    active_option_index: resolved.active_option_index,
                    decision_source: resolved.decision_source,
                    options: node_options,
                });
            }

            if resolved.excluded {
                continue;
            }

            match resolved.kind {
                WRowKind::Ingredient => {
                    let kept_primary_ingredient =
                        row.kind == WRowKind::Ingredient && resolved.active_option_index == Some(0);
                    let effective_usage = match row.usage {
                        Some(u) if kept_primary_ingredient && u != IngredientUsage::Normal => u,
                        _ => classify_usage(
                            &resolved.name,
                            resolved.modifier.as_deref(),
                            row.raw_line.as_deref(),
                            row.section_name.as_deref(),
                        ),
                    };
                    // Unmeasured seasonings ("salt to taste", `usage = Seasoning`
                    // with no amount) must not poison salt groups with a
                    // missing-amount entry.
                    if resolved_amounts.is_empty() && effective_usage == IngredientUsage::Seasoning
                    {
                        continue;
                    }
                    // Unmeasured garnish / pan-grease lines reuse the costing
                    // consumption model's flat gram estimate (e.g. 5 g garnish,
                    // 10 g pan grease) instead of poisoning measured groups with
                    // `missingAmount`.
                    let need_amount = if resolved_amounts.is_empty() {
                        match plan_for(effective_usage, false).cost {
                            ComponentSource::FlatGrams { grams } => Some(WAmount {
                                value: grams,
                                unit: "g".to_string(),
                                upper_value: None,
                            }),
                            _ => None,
                        }
                    } else {
                        canonical_w_amount(&resolved_amounts)
                    };
                    // An exact product choice is the cook's answer, so the line's
                    // other options are no longer candidates.
                    let pinned = resolved.product_id.is_some();
                    let mut alternate_options = Vec::new();
                    if !pinned
                        && row.kind == WRowKind::Ingredient
                        && resolved.active_option_index != Some(0)
                    {
                        alternate_options.push(WExpandedNeedOption {
                            option_index: 0,
                            ingredient_id: row.target_id.clone(),
                            name: row.name.clone(),
                            amount: canonical_w_amount(&primary_amounts),
                        });
                    }
                    for (i, opt) in row.options.iter().enumerate() {
                        let opt_idx = u32::try_from(i + 1).unwrap_or(u32::MAX);
                        if !pinned
                            && opt.kind == WRowKind::Ingredient
                            && resolved.active_option_index != Some(opt_idx)
                        {
                            let (raw_amts, raw_qty) =
                                option_amounts_or_primary(opt, row.quantity.as_ref(), &row.amounts);
                            let opt_amts = resolve_row_amounts(raw_qty.as_ref(), &raw_amts);
                            alternate_options.push(WExpandedNeedOption {
                                option_index: opt_idx,
                                ingredient_id: opt.target_id.clone(),
                                name: opt.name.clone(),
                                amount: canonical_w_amount(&opt_amts),
                            });
                        }
                    }
                    out.needs.push(PartialNeed {
                        ingredient_id: resolved.target_id.clone(),
                        name: resolved.name.clone(),
                        amount: need_amount,
                        line_path: row.id.clone(),
                        active_option_index: resolved.active_option_index.unwrap_or(0),
                        product_id: resolved.product_id.clone(),
                        via: Vec::new(),
                        optional: effective_optional,
                        usage: Some(effective_usage),
                        density_qualifier: resolved.density_qualifier,
                        alternate_options: alternate_options.clone(),
                    });
                    // Cross-dimension quantified `plus_extra` (e.g. `"200 g flour, plus 2 tbsp"`):
                    // emit an additional contribution so availability converts both through the
                    // ingredient's density graph and sums them without double-counting.
                    for extra_amt in &resolved_extra_amounts {
                        out.needs.push(PartialNeed {
                            ingredient_id: resolved.target_id.clone(),
                            name: resolved.name.clone(),
                            amount: Some(extra_amt.clone()),
                            line_path: row.id.clone(),
                            active_option_index: resolved.active_option_index.unwrap_or(0),
                            product_id: resolved.product_id.clone(),
                            via: Vec::new(),
                            optional: effective_optional,
                            usage: Some(effective_usage),
                            density_qualifier: resolved.density_qualifier,
                            alternate_options: alternate_options.clone(),
                        });
                    }
                }
                WRowKind::Recipe => {
                    if resolved.sub_recipe_mode == WSubRecipeDecisionMode::OnHand {
                        continue;
                    }
                    let blocked = |reason| PartialBlock {
                        recipe_id: resolved.target_id.clone(),
                        name: resolved.name.clone(),
                        reason,
                        amount: resolved_amounts.first().cloned(),
                        via: Vec::new(),
                    };

                    if visited.contains(&resolved.target_id) {
                        *taint = true;
                        out.blocked.push(blocked(WNeedsBlockReason::Cycle));
                        continue;
                    }
                    let Some(sub) = self.recipe(&resolved.target_id) else {
                        out.blocked.push(blocked(WNeedsBlockReason::UnknownRecipe));
                        continue;
                    };
                    let batches = match yield_verdict_range(
                        sub.recipe_yield.as_ref(),
                        &sub.recipe_yield_equivalents,
                        &resolved_amounts,
                    ) {
                        Ok(batches) => batches,
                        Err(reason) => {
                            out.blocked.push(blocked(reason));
                            continue;
                        }
                    };

                    let expansion = self.batch_for(sub, visited, taint, &full_path, decisions);
                    let hop = WNeedsVia {
                        recipe_id: sub.id.clone(),
                        name: sub.name.clone(),
                    };
                    for need in expansion.needs {
                        out.needs.push(PartialNeed {
                            ingredient_id: need.ingredient_id,
                            name: need.name,
                            amount: need.amount.map(|a| scale_by_batches(&a, &batches)),
                            line_path: join_path(&row.id, &need.line_path),
                            active_option_index: need.active_option_index,
                            product_id: need.product_id,
                            via: prepend(&hop, need.via),
                            optional: effective_optional || need.optional,
                            usage: need.usage,
                            density_qualifier: need.density_qualifier,
                            alternate_options: scale_expanded_options(
                                need.alternate_options,
                                |a| scale_by_batches(a, &batches),
                            ),
                        });
                    }
                    for block in expansion.blocked {
                        out.blocked.push(PartialBlock {
                            via: prepend(&hop, block.via),
                            ..block
                        });
                    }
                    for node in expansion.decision_nodes {
                        out.decision_nodes.push(PartialDecisionNode {
                            line_path: join_path(&row.id, &node.line_path),
                            via: prepend(&hop, node.via),
                            options: scale_decision_options(node.options, |a| {
                                scale_by_batches(a, &batches)
                            }),
                            ..node
                        });
                    }
                }
            }
        }

        out
    }
}

/// Expand every planned line into flat, scaled ingredient needs.
///
/// Errors only on malformed input (a line naming a recipe absent from the
/// closure — a caller contract violation). Everything that can go wrong with
/// the *data* is in-band in `blocked`, because a shopping list that 500s is
/// worse than one that says which sub-recipe it couldn't break down.
pub fn expand_recipe_needs_impl(input: &WNeedsInput) -> Result<WNeedsResult, String> {
    let expander = Expander::new(input);
    let mut needs = Vec::new();
    let mut blocked = Vec::new();
    let mut decision_nodes = Vec::new();

    for line in &input.lines {
        let recipe = expander
            .recipe(&line.recipe_id)
            .ok_or_else(|| format!("unknown root recipe id: {}", line.recipe_id))?;
        // A non-finite or non-positive scale would poison every need on the
        // line; zod validates it upstream, but the wasm boundary is public.
        if !(line.scale.is_finite() && line.scale > 0.0) {
            continue;
        }

        let mut taint = false;
        let mut visited = HashSet::new();
        let expansion = expander.batch_for(recipe, &mut visited, &mut taint, "", &line.decisions);

        for need in expansion.needs {
            needs.push(WExpandedNeed {
                ingredient_id: need.ingredient_id,
                name: need.name,
                amount: need.amount.map(|a| a.scale(line.scale)),
                line_index: line.line_index,
                line_path: need.line_path,
                active_option_index: need.active_option_index,
                product_id: need.product_id,
                via: need.via,
                optional: need.optional,
                usage: need.usage,
                density_qualifier: need.density_qualifier,
                alternate_options: scale_expanded_options(need.alternate_options, |a| {
                    a.scale(line.scale)
                }),
            });
        }
        for block in expansion.blocked {
            blocked.push(WBlockedSubRecipe {
                recipe_id: block.recipe_id,
                name: block.name,
                line_index: line.line_index,
                reason: block.reason,
                amount: block.amount,
                via: block.via,
            });
        }
        for node in expansion.decision_nodes {
            decision_nodes.push(WDecisionNode {
                line_index: line.line_index,
                line_path: node.line_path,
                line_id: node.line_id,
                via: node.via,
                name: node.name,
                optional: node.optional,
                excluded: node.excluded,
                sub_recipe_id: node.sub_recipe_id,
                sub_recipe_mode: node.sub_recipe_mode,
                active_option_index: node.active_option_index,
                decision_source: node.decision_source,
                options: scale_decision_options(node.options, |a| a.scale(line.scale)),
            });
        }
    }

    Ok(WNeedsResult {
        needs,
        blocked,
        decision_nodes,
    })
}

#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn expand_recipe_needs(input: WNeedsInput) -> Result<WNeedsResult, String> {
    expand_recipe_needs_impl(&input)
}

/// How many batches of a sub-recipe a parent's written amounts represent.
///
/// The tree UI's counterpart to [`expand_recipe_needs`]: same math, same
/// decline reasons, one row at a time. The caller decides what a decline means
/// — the shopping list omits the sub-recipe and discloses it, while the prep
/// sheet falls back to the costing engine's own batch weight and flags the row.
/// That fallback can't live here: its denominator is a costing total, and this
/// module deliberately knows nothing about costing.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn recipe_yield_fraction(input: WYieldFractionInput) -> WYieldFraction {
    let resolved = resolve_row_amounts(input.quantity.as_ref(), &input.amounts);
    match yield_verdict_multi(
        input.recipe_yield.as_ref(),
        &input.recipe_yield_equivalents,
        &resolved,
    ) {
        Ok(fraction) => WYieldFraction {
            fraction: Some(fraction),
            reason: None,
        },
        Err(reason) => WYieldFraction {
            fraction: None,
            reason: Some(reason),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn amount(unit: &str, value: f64) -> WAmount {
        WAmount {
            unit: unit.to_string(),
            value,
            upper_value: None,
        }
    }

    #[test]
    fn resolves_a_fraction_against_a_matching_unit() {
        let f = yield_fraction(&amount("cup", 4.0), &[amount("cup", 2.0)]);
        assert_eq!(f, Some(0.5));
    }

    #[test]
    fn resolves_a_mass_yield_across_units() {
        // 1.5 kg normalizes to 1500 g, so a parent written in g reaches it.
        let f = yield_fraction(&amount("kg", 1.5), &[amount("g", 300.0)]);
        assert!(f.is_some_and(|v| (v - 0.2).abs() < 1e-6), "got {f:?}");
    }

    #[test]
    fn resolves_a_volume_yield_across_units() {
        // 1 quart = 4 cup, so half of an 8-cup batch.
        let f = yield_fraction(&amount("cup", 8.0), &[amount("quart", 1.0)]);
        assert!(f.is_some_and(|v| (v - 0.5).abs() < 1e-6), "got {f:?}");
    }

    #[test]
    fn resolves_pint_to_two_cups() {
        let f = yield_fraction(&amount("cup", 4.0), &[amount("pint", 1.0)]);
        assert!(f.is_some_and(|v| (v - 0.5).abs() < 1e-6), "got {f:?}");
    }

    #[test]
    fn treats_an_unrecognized_unit_as_unscalable() {
        // "ladle" isn't in the unit table, so it parses as Unit::Other and has
        // no edge to cup.
        assert_eq!(
            yield_fraction(&amount("cup", 4.0), &[amount("ladle", 1.0)]),
            None
        );
    }

    #[test]
    fn resolves_a_count_yield_through_singularization() {
        let f = yield_fraction(&amount("servings", 8.0), &[amount("serving", 2.0)]);
        assert!(f.is_some_and(|v| (v - 0.25).abs() < 1e-6), "got {f:?}");
    }

    #[test]
    fn keeps_a_fractional_batch() {
        let f = yield_fraction(&amount("cup", 3.0), &[amount("cup", 1.0)]);
        assert!(f.is_some_and(|v| (v - 1.0 / 3.0).abs() < 1e-4), "got {f:?}");
    }

    #[test]
    fn refuses_a_non_convertible_parent_amount() {
        // Nothing relates grams to servings without a density for the batch.
        assert_eq!(
            yield_fraction(&amount("servings", 8.0), &[amount("g", 200.0)]),
            None
        );
    }

    #[test]
    fn refuses_a_zero_yield_rather_than_saturating() {
        // The regression that matters: a 1/0 edge saturates instead of going
        // infinite, so without the guard this returns a finite ~9.2e16.
        assert_eq!(
            yield_fraction(&amount("cup", 0.0), &[amount("cup", 2.0)]),
            None
        );
    }

    #[test]
    fn refuses_a_non_finite_yield() {
        assert_eq!(
            yield_fraction(&amount("cup", f64::NAN), &[amount("cup", 2.0)]),
            None
        );
        assert_eq!(
            yield_fraction(&amount("cup", f64::INFINITY), &[amount("cup", 2.0)]),
            None
        );
    }

    // `yield_verdict` is the ladder `expand_batch` and the wasm export share.
    // Its reason ordering is load-bearing: it decides which fix a disclosure
    // asks the user for.

    #[test]
    fn verdict_reports_a_missing_amount_before_a_missing_yield() {
        // Both are wrong, but "this line has no amount" is the nearer fix.
        assert_eq!(yield_verdict(None, &[]), Err(WNeedsBlockReason::NoAmount));
        assert_eq!(
            yield_verdict(Some(&amount("cup", 4.0)), &[]),
            Err(WNeedsBlockReason::NoAmount)
        );
    }

    #[test]
    fn verdict_treats_an_unusable_yield_as_missing() {
        for bad in [0.0, -4.0, f64::NAN, f64::INFINITY] {
            assert_eq!(
                yield_verdict(Some(&amount("cup", bad)), &[amount("cup", 2.0)]),
                Err(WNeedsBlockReason::MissingYield),
                "yield value {bad}",
            );
        }
        assert_eq!(
            yield_verdict(None, &[amount("cup", 2.0)]),
            Err(WNeedsBlockReason::MissingYield)
        );
    }

    #[test]
    fn verdict_reports_unrelatable_units_as_unscalable() {
        assert_eq!(
            yield_verdict(Some(&amount("servings", 8.0)), &[amount("g", 200.0)]),
            Err(WNeedsBlockReason::Unscalable)
        );
    }

    #[test]
    fn verdict_agrees_with_yield_fraction_on_the_happy_path() {
        // Guards the shim: the export must not develop its own opinion.
        let recipe_yield = amount("cup", 4.0);
        let amounts = [amount("cup", 2.0)];
        assert_eq!(
            yield_verdict(Some(&recipe_yield), &amounts).ok(),
            yield_fraction(&recipe_yield, &amounts),
        );
    }

    #[test]
    fn export_returns_exactly_one_of_fraction_or_reason() {
        let ok = recipe_yield_fraction(WYieldFractionInput {
            recipe_yield: Some(amount("cup", 4.0)),
            recipe_yield_equivalents: vec![],
            amounts: vec![amount("cup", 1.0)],
            quantity: None,
        });
        assert!(ok.fraction.is_some_and(|f| (f - 0.25).abs() < 1e-9));
        assert!(ok.reason.is_none());

        let declined = recipe_yield_fraction(WYieldFractionInput {
            recipe_yield: None,
            recipe_yield_equivalents: vec![],
            amounts: vec![amount("cup", 1.0)],
            quantity: None,
        });
        assert!(declined.fraction.is_none());
        assert_eq!(declined.reason, Some(WNeedsBlockReason::MissingYield));
    }

    #[test]
    fn typed_quantity_container_size_and_batch_and_equivalents_in_needs() {
        let parsed_cans = crate::parse_ingredient("2 (14.5 oz) cans diced tomatoes");
        let input: WNeedsInput = serde_json::from_value(serde_json::json!({
            "lines": [{"recipe_id": "parent", "scale": 1.0, "line_index": 0}],
            "recipes": [
                {
                    "id": "sub",
                    "name": "Sauce",
                    "recipe_yield": {"value": 2, "unit": "cup"},
                    "recipe_yield_equivalents": [{"value": 480, "unit": "g"}],
                    "rows": [
                        {
                            "kind": "ingredient",
                            "target_id": "tomato",
                            "name": "diced tomatoes",
                            "quantity": parsed_cans.quantity
                        },
                        {
                            "kind": "ingredient",
                            "target_id": "salt",
                            "name": "salt",
                            "amounts": [],
                            "usage": "seasoning"
                        }
                    ]
                },
                {
                    "id": "parent",
                    "name": "Dinner",
                    "rows": [
                        {
                            "kind": "recipe",
                            "target_id": "sub",
                            "name": "Sauce",
                            "amounts": [{"value": 1, "unit": "batch"}]
                        },
                        {
                            "id": "r-buttermilk",
                            "kind": "ingredient",
                            "target_id": "buttermilk",
                            "name": "buttermilk",
                            "amounts": [{"value": 1, "unit": "cup"}],
                            "optional": true,
                            "options": [
                                {
                                    "kind": "ingredient",
                                    "target_id": "yogurt",
                                    "name": "plain yogurt"
                                }
                            ]
                        }
                    ]
                }
            ]
        }))
        .unwrap();

        let res = expand_recipe_needs_impl(&input).expect("expands");
        assert!(res.blocked.is_empty());
        // Unmeasured seasoning is suppressed and optional buttermilk is excluded by default.
        assert_eq!(res.needs.len(), 1);
        let tomato = res
            .needs
            .iter()
            .find(|n| n.ingredient_id == "tomato")
            .expect("tomato need");
        let tomato_amt = tomato.amount.as_ref().expect("tomato amount");
        assert_eq!(tomato_amt.unit, "oz");
        assert!((tomato_amt.value - 29.0).abs() < 1e-6);

        // Optional buttermilk still appears in decision_nodes as excluded by default.
        let buttermilk_node = res
            .decision_nodes
            .iter()
            .find(|n| n.line_id == "r-buttermilk")
            .expect("buttermilk decision node");
        assert!(buttermilk_node.optional);
        assert!(buttermilk_node.excluded);

        // Explicitly opting in (`excluded: false`) includes buttermilk as a required need.
        let mut opted_in_input = input;
        opted_in_input.lines[0].decisions = serde_json::from_value(serde_json::json!({
            "r-buttermilk": { "excluded": false }
        }))
        .unwrap();
        let opted_in_res = expand_recipe_needs_impl(&opted_in_input).expect("expands opted-in");
        assert_eq!(opted_in_res.needs.len(), 2);
        let buttermilk = opted_in_res
            .needs
            .iter()
            .find(|n| n.ingredient_id == "buttermilk")
            .expect("buttermilk need");
        assert!(!buttermilk.optional);
        assert_eq!(buttermilk.alternate_options.len(), 1);
        assert_eq!(buttermilk.alternate_options[0].ingredient_id, "yogurt");
        assert_eq!(buttermilk.alternate_options[0].option_index, 1);

        // Multi-equivalent yield also scales via weight equivalent (240 g of 480 g = 0.5).
        let eq_frac = yield_verdict_multi(
            Some(&amount("cup", 2.0)),
            &[amount("g", 480.0)],
            &[amount("g", 240.0)],
        );
        assert_eq!(eq_frac, Ok(0.5));

        // "0.5 recipe" scales even when sub-recipe has no declared yield.
        assert_eq!(
            yield_verdict_multi(None, &[], &[amount("recipe", 0.5)]),
            Ok(0.5)
        );
    }
}
