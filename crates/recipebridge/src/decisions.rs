//! Shared transitive cook/plan decision resolution for recipe costing and needs.
//!
//! Precedence ladder (identical across costing, needs expansion, and the TS UI helper):
//! 1. `decisions[line_path]` (explicit override: `excluded`, `substitute_ingredient_id`,
//!    `option_index`, `amounts_override`, `sub_recipe_mode`, `product_id`).
//! 2. `Recipe.default_substitute_ingredient_id` when Option 0 is a sub-recipe (matching an
//!    ingredient option on the line when present so option-specific amounts/modifiers win,
//!    else substituting the default ingredient directly).
//! 3. Option 0 (the authored primary row).

use std::collections::BTreeMap;

use ingredient::{DensityQualifier, IngredientUsage, Quantity, classify_usage};
use serde::{Deserialize, Serialize};
#[cfg(feature = "wasm")]
use tsify_next::Tsify;
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

use crate::WAmount;
use crate::costing::{WRecipeRow, WRowKind};
use crate::quantity::{ResolvedQuantity, resolve_quantity};

#[cfg(feature = "wasm")]
#[wasm_bindgen(typescript_custom_section)]
const TS_W_RECIPE_DECISIONS: &str =
    "export type WRecipeDecisions = Record<string, WRecipeLineDecision>;";

/// One ordered alternative on a recipe line (`options[0]` is Option 1; Option 0
/// is the authored primary row).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WLineOption {
    pub kind: WRowKind,
    pub target_id: String,
    pub name: String,
    #[serde(default)]
    pub amounts: Vec<WAmount>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "Quantity | null"))]
    pub quantity: Option<Quantity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "string | null"))]
    pub modifier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "DensityQualifier | null"))]
    pub density_qualifier: Option<DensityQualifier>,
}

/// How a sub-recipe line is handled during planning/shopping: expand child
/// ingredients or treat the sub-recipe as already made / on hand.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
#[serde(rename_all = "snake_case")]
pub enum WSubRecipeDecisionMode {
    #[default]
    Expand,
    OnHand,
}

/// Which precedence layer selected the active choice for a recipe line.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
#[serde(rename_all = "snake_case")]
pub enum WDecisionSource {
    #[default]
    Primary,
    RecipeDefault,
    Decision,
}

/// One per-line cook/plan decision keyed by transitive line path
/// (`"<lineId>"` or `"<parentLineId>/<childLineId>"`).
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WRecipeLineDecision {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub option_index: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub excluded: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub sub_recipe_mode: Option<WSubRecipeDecisionMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub substitute_ingredient_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub substitute_ingredient_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub amounts_override: Option<Vec<WAmount>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub retained_fraction: Option<f64>,
    /// Exact product used on this line for this batch. Costing considers no
    /// other linked product. One not linked directly to the resolved ingredient
    /// leaves the line unresolved, even when a derivation's source links it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub product_id: Option<String>,
}

/// Map of transitive line path keys to cook/plan decisions.
pub type WRecipeDecisions = BTreeMap<String, WRecipeLineDecision>;

/// Join a parent path prefix and a child row id with `"/"`.
pub fn join_path(prefix: &str, row_id: &str) -> String {
    if prefix.is_empty() {
        row_id.to_string()
    } else if row_id.is_empty() {
        prefix.to_string()
    } else {
        format!("{prefix}/{row_id}")
    }
}

/// True when `decisions` contains any entry scoped under `prefix`.
///
/// For the root (`prefix == ""`), returns `!decisions.is_empty()`. For a
/// sub-recipe entered via `prefix` (e.g. `"row-sauce"`), returns true iff any
/// key starts with `"{prefix}/"` (the decision on `prefix` itself has already
/// been applied at the parent row).
pub fn has_scoped_decisions(decisions: &WRecipeDecisions, prefix: &str) -> bool {
    if decisions.is_empty() {
        return false;
    }
    if prefix.is_empty() {
        return true;
    }
    let prefix_len = prefix.len();
    decisions.keys().any(|k| {
        k.len() > prefix_len && k.starts_with(prefix) && k.as_bytes().get(prefix_len) == Some(&b'/')
    })
}

/// Primary row fields shared by costing and needs expansion.
pub struct PrimaryLine<'a> {
    pub kind: WRowKind,
    pub target_id: &'a str,
    pub name: &'a str,
    pub amounts: &'a [WAmount],
    pub quantity: Option<&'a Quantity>,
    pub modifier: Option<&'a str>,
    pub density_qualifier: Option<DensityQualifier>,
    pub retained_fraction: Option<f64>,
    pub optional: bool,
    pub options: &'a [WLineOption],
}

/// A row type carrying every [`PrimaryLine`] field under the same name.
macro_rules! primary_line_from {
    ($($row:ty),+) => {$(
        impl<'a> From<&'a $row> for PrimaryLine<'a> {
            fn from(row: &'a $row) -> Self {
                Self {
                    kind: row.kind,
                    target_id: &row.target_id,
                    name: &row.name,
                    amounts: &row.amounts,
                    quantity: row.quantity.as_ref(),
                    modifier: row.modifier.as_deref(),
                    density_qualifier: row.density_qualifier,
                    retained_fraction: row.retained_fraction,
                    optional: row.optional,
                    options: &row.options,
                }
            }
        }
    )+};
}
primary_line_from!(WRecipeRow, WDecisionLineInput);

/// Resolved effective target, amounts, and decision provenance for one line.
#[derive(Clone, Debug)]
pub struct ResolvedLine {
    pub kind: WRowKind,
    pub target_id: String,
    pub name: String,
    pub amounts: Vec<WAmount>,
    pub quantity: Option<Quantity>,
    pub modifier: Option<String>,
    pub density_qualifier: Option<DensityQualifier>,
    pub retained_fraction: Option<f64>,
    pub excluded: bool,
    pub sub_recipe_mode: WSubRecipeDecisionMode,
    pub active_option_index: Option<u32>,
    pub decision_source: WDecisionSource,
    /// Pinned product for an ingredient line (never set for a sub-recipe).
    pub product_id: Option<String>,
}

impl ResolvedLine {
    /// Structured quantity resolution (equivalents + compatible quantified
    /// `plus_extra`, plus any cross-dimension residual extras).
    pub(crate) fn effective_quantity(&self) -> ResolvedQuantity {
        resolve_quantity(self.quantity.as_ref(), &self.amounts)
    }

    /// Volume-to-weight density qualifier: persisted qualifier first, else scan modifier words.
    pub(crate) fn effective_density_qualifier(&self) -> Option<DensityQualifier> {
        self.density_qualifier.or_else(|| {
            self.modifier.as_deref().and_then(|m| {
                m.split(|c: char| !c.is_alphanumeric())
                    .find_map(DensityQualifier::from_keyword)
            })
        })
    }

    /// Effective ingredient usage: persisted non-`Normal` usage keeps precedence
    /// only when the line stayed on its primary ingredient (option 0); otherwise
    /// classify from the resolved name/modifier plus authored line/section.
    pub(crate) fn effective_ingredient_usage(&self, row: &WRecipeRow) -> IngredientUsage {
        let kept_primary_ingredient = row.kind == WRowKind::Ingredient
            && self.kind == WRowKind::Ingredient
            && self.active_option_index == Some(0);
        match row.usage {
            Some(u) if kept_primary_ingredient && u != IngredientUsage::Normal => u,
            _ => classify_usage(
                &self.name,
                self.modifier.as_deref(),
                row.raw_line.as_deref(),
                row.section_name.as_deref(),
            ),
        }
    }
}

/// Resolve an option's effective amounts/quantity, inheriting the primary row's
/// amounts/quantity when the option carries neither.
pub(crate) fn option_amounts_or_primary(
    opt: &WLineOption,
    primary_quantity: Option<&Quantity>,
    primary_amounts: &[WAmount],
) -> (Vec<WAmount>, Option<Quantity>) {
    let opt_has_qty = opt
        .quantity
        .as_ref()
        .is_some_and(|q| !q.effective_measures().is_empty());
    let opt_has_amounts = !opt.amounts.is_empty();
    if opt_has_qty || opt_has_amounts {
        (opt.amounts.clone(), opt.quantity.clone())
    } else {
        (primary_amounts.to_vec(), primary_quantity.cloned())
    }
}

pub(crate) fn non_empty_str(s: Option<&str>) -> Option<&str> {
    s.map(str::trim).filter(|v| !v.is_empty())
}

fn from_option(
    primary: &PrimaryLine<'_>,
    opt: &WLineOption,
    active_option_index: u32,
    excluded: bool,
    sub_recipe_mode: WSubRecipeDecisionMode,
    decision_source: WDecisionSource,
) -> ResolvedLine {
    let (amounts, quantity) = option_amounts_or_primary(opt, primary.quantity, primary.amounts);
    let modifier = non_empty_str(opt.modifier.as_deref())
        .or_else(|| non_empty_str(primary.modifier))
        .map(str::to_string);
    let density_qualifier = opt.density_qualifier.or(primary.density_qualifier);
    ResolvedLine {
        kind: opt.kind,
        target_id: opt.target_id.clone(),
        name: opt.name.clone(),
        amounts,
        quantity,
        modifier,
        density_qualifier,
        retained_fraction: primary.retained_fraction,
        excluded,
        sub_recipe_mode,
        active_option_index: Some(active_option_index),
        decision_source,
        product_id: None,
    }
}

fn from_primary(
    primary: &PrimaryLine<'_>,
    excluded: bool,
    sub_recipe_mode: WSubRecipeDecisionMode,
    decision_source: WDecisionSource,
) -> ResolvedLine {
    ResolvedLine {
        kind: primary.kind,
        target_id: primary.target_id.to_string(),
        name: primary.name.to_string(),
        amounts: primary.amounts.to_vec(),
        quantity: primary.quantity.cloned(),
        modifier: primary.modifier.map(str::to_string),
        density_qualifier: primary.density_qualifier,
        retained_fraction: primary.retained_fraction,
        excluded,
        sub_recipe_mode,
        active_option_index: Some(0),
        decision_source,
        product_id: None,
    }
}

fn from_substitute(
    primary: &PrimaryLine<'_>,
    sub_id: &str,
    name: &str,
    excluded: bool,
    sub_recipe_mode: WSubRecipeDecisionMode,
    decision_source: WDecisionSource,
) -> ResolvedLine {
    ResolvedLine {
        kind: WRowKind::Ingredient,
        target_id: sub_id.to_string(),
        name: name.to_string(),
        amounts: primary.amounts.to_vec(),
        quantity: primary.quantity.cloned(),
        modifier: primary.modifier.map(str::to_string),
        density_qualifier: primary.density_qualifier,
        retained_fraction: primary.retained_fraction,
        excluded,
        sub_recipe_mode,
        active_option_index: None,
        decision_source,
        product_id: None,
    }
}

/// Resolve a recipe line using the 3-layer precedence ladder:
/// 1. `decisions.get(line_path)`
/// 2. Target recipe's `default_substitute_ingredient_id` (when primary is a sub-recipe)
/// 3. Option 0 (primary row)
pub fn resolve_line(
    primary: &PrimaryLine<'_>,
    line_path: &str,
    decisions: &WRecipeDecisions,
    default_sub: Option<(&str, Option<&str>)>,
) -> ResolvedLine {
    let decision = decisions.get(line_path);
    let explicit_excluded = decision.and_then(|d| d.excluded);
    let excluded = explicit_excluded.unwrap_or(primary.optional);
    let sub_recipe_mode = decision
        .and_then(|d| d.sub_recipe_mode)
        .unwrap_or(WSubRecipeDecisionMode::Expand);

    let mut resolved = if let Some(sub_id) = decision
        .and_then(|d| d.substitute_ingredient_id.as_deref())
        .and_then(|s| non_empty_str(Some(s)))
    {
        let name = decision
            .and_then(|d| non_empty_str(d.substitute_ingredient_name.as_deref()))
            .unwrap_or(primary.name);
        from_substitute(
            primary,
            sub_id,
            name,
            excluded,
            sub_recipe_mode,
            WDecisionSource::Decision,
        )
    } else if let Some(idx) = decision.and_then(|d| d.option_index) {
        if idx == 0 {
            from_primary(
                primary,
                excluded,
                sub_recipe_mode,
                WDecisionSource::Decision,
            )
        } else if let Some(opt) = usize::try_from(idx - 1)
            .ok()
            .and_then(|i| primary.options.get(i))
        {
            from_option(
                primary,
                opt,
                idx,
                excluded,
                sub_recipe_mode,
                WDecisionSource::Decision,
            )
        } else {
            // Out-of-bounds option_index falls back safely to Option 0.
            from_primary(primary, excluded, sub_recipe_mode, WDecisionSource::Primary)
        }
    } else if sub_recipe_mode == WSubRecipeDecisionMode::OnHand && primary.kind == WRowKind::Recipe
    {
        // Explicit `on_hand` keeps the sub-recipe itself rather than falling
        // through to a store-bought `default_substitute_ingredient_id`.
        from_primary(
            primary,
            excluded,
            sub_recipe_mode,
            WDecisionSource::Decision,
        )
    } else if primary.kind == WRowKind::Recipe
        && let Some((sub_id, sub_name)) = default_sub
            .and_then(|(id, name)| non_empty_str(Some(id)).map(|clean_id| (clean_id, name)))
    {
        if let Some((idx, opt)) = primary
            .options
            .iter()
            .enumerate()
            .find(|(_, opt)| opt.kind == WRowKind::Ingredient && opt.target_id == sub_id)
        {
            let option_index = u32::try_from(idx + 1).unwrap_or(u32::MAX);
            from_option(
                primary,
                opt,
                option_index,
                excluded,
                sub_recipe_mode,
                WDecisionSource::RecipeDefault,
            )
        } else {
            let name = non_empty_str(sub_name).unwrap_or(primary.name);
            from_substitute(
                primary,
                sub_id,
                name,
                excluded,
                sub_recipe_mode,
                WDecisionSource::RecipeDefault,
            )
        }
    } else {
        from_primary(primary, excluded, sub_recipe_mode, WDecisionSource::Primary)
    };

    if let Some(amts) = decision
        .and_then(|d| d.amounts_override.as_ref())
        .filter(|a| !a.is_empty())
    {
        resolved.amounts = amts.clone();
        resolved.quantity = None;
        resolved.decision_source = WDecisionSource::Decision;
    }

    if let Some(retained) = decision
        .and_then(|d| d.retained_fraction)
        .filter(|v| v.is_finite() && *v > 0.0 && *v <= 1.0)
    {
        resolved.retained_fraction = Some(retained);
        resolved.decision_source = WDecisionSource::Decision;
    }

    if resolved.kind == WRowKind::Ingredient
        && let Some(product_id) = decision.and_then(|d| non_empty_str(d.product_id.as_deref()))
    {
        resolved.product_id = Some(product_id.to_string());
        resolved.decision_source = WDecisionSource::Decision;
    }

    if explicit_excluded.is_some() {
        resolved.decision_source = WDecisionSource::Decision;
    }

    resolved
}

// ---------------------------------------------------------------------------
// Public WASM / native decision-resolution exports (single owner with UI)
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Debug)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
pub struct WDecisionLineInput {
    pub id: String,
    pub kind: WRowKind,
    pub target_id: String,
    pub name: String,
    #[serde(default)]
    pub amounts: Vec<WAmount>,
    #[serde(default)]
    pub quantity: Option<Quantity>,
    #[serde(default)]
    pub modifier: Option<String>,
    #[serde(default)]
    pub density_qualifier: Option<DensityQualifier>,
    #[serde(default)]
    pub retained_fraction: Option<f64>,
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub optional: bool,
    #[serde(default)]
    pub options: Vec<WLineOption>,
    #[serde(default)]
    pub default_substitute_ingredient_id: Option<String>,
    #[serde(default)]
    pub default_substitute_ingredient_name: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
pub struct WDecisionRecipeInput {
    pub id: String,
    #[serde(default)]
    pub default_substitute_ingredient_id: Option<String>,
    #[serde(default)]
    pub default_substitute_ingredient_name: Option<String>,
    #[serde(default)]
    pub lines: Vec<WDecisionLineInput>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
pub struct WResolveLineChoiceInput {
    pub line: WDecisionLineInput,
    pub line_path: String,
    #[serde(default)]
    pub default_substitute_ingredient_id: Option<String>,
    #[serde(default)]
    pub default_substitute_ingredient_name: Option<String>,
    #[serde(default)]
    pub decisions: WRecipeDecisions,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WResolvedLineChoice {
    pub kind: WRowKind,
    pub target_id: String,
    pub name: String,
    pub amounts: Vec<WAmount>,
    pub quantity: Option<Quantity>,
    pub modifier: Option<String>,
    pub density_qualifier: Option<DensityQualifier>,
    pub excluded: bool,
    pub sub_recipe_mode: WSubRecipeDecisionMode,
    pub active_option_index: Option<u32>,
    pub decision_source: WDecisionSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub product_id: Option<String>,
}

impl From<ResolvedLine> for WResolvedLineChoice {
    fn from(r: ResolvedLine) -> Self {
        Self {
            kind: r.kind,
            target_id: r.target_id,
            name: r.name,
            amounts: r.amounts,
            quantity: r.quantity,
            modifier: r.modifier,
            density_qualifier: r.density_qualifier,
            excluded: r.excluded,
            sub_recipe_mode: r.sub_recipe_mode,
            active_option_index: r.active_option_index,
            decision_source: r.decision_source,
            product_id: r.product_id,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
pub struct WResolveRecipeDecisionsInput {
    pub root_id: String,
    pub recipes: Vec<WDecisionRecipeInput>,
    #[serde(default)]
    pub decisions: WRecipeDecisions,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WResolvedLineEntry {
    pub line_path: String,
    pub resolved: WResolvedLineChoice,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WSubRecipePathsEntry {
    pub sub_recipe_id: String,
    pub paths: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WResolveRecipeDecisionsOutput {
    pub entries: Vec<WResolvedLineEntry>,
    pub sub_recipe_paths: Vec<WSubRecipePathsEntry>,
}

/// Resolve a single recipe line under the shared 3-layer decision precedence.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn resolve_line_choice(input: WResolveLineChoiceInput) -> WResolvedLineChoice {
    let line = &input.line;
    let default_id = input
        .default_substitute_ingredient_id
        .as_deref()
        .or(line.default_substitute_ingredient_id.as_deref());
    let default_name = input
        .default_substitute_ingredient_name
        .as_deref()
        .or(line.default_substitute_ingredient_name.as_deref());
    let default_sub = default_id.map(|id| (id, default_name));
    WResolvedLineChoice::from(resolve_line(
        &line.into(),
        &input.line_path,
        &input.decisions,
        default_sub,
    ))
}

/// Batch-resolve every reachable line in a recipe tree in one WASM crossing,
/// also collecting every active `line_path` whose Option 0 targets each sub-recipe.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn resolve_recipe_decisions(
    input: WResolveRecipeDecisionsInput,
) -> WResolveRecipeDecisionsOutput {
    let recipe_map: BTreeMap<&str, &WDecisionRecipeInput> =
        input.recipes.iter().map(|r| (r.id.as_str(), r)).collect();
    let mut entries = Vec::new();
    let mut sub_recipe_paths: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut visited = std::collections::HashSet::new();

    fn walk(
        recipe_id: &str,
        prefix: &str,
        recipes: &BTreeMap<&str, &WDecisionRecipeInput>,
        decisions: &WRecipeDecisions,
        visited: &mut std::collections::HashSet<String>,
        entries: &mut Vec<WResolvedLineEntry>,
        sub_recipe_paths: &mut BTreeMap<String, Vec<String>>,
    ) {
        let Some(recipe) = recipes.get(recipe_id) else {
            return;
        };
        if !visited.insert(recipe_id.to_owned()) {
            return;
        }
        let mut visited = std::mem::DropGuard::new(visited, |v| {
            v.remove(recipe_id);
        });
        for line in &recipe.lines {
            let line_path = join_path(prefix, &line.id);
            if line.kind == WRowKind::Recipe {
                sub_recipe_paths
                    .entry(line.target_id.clone())
                    .or_default()
                    .push(line_path.clone());
            }
            let target_recipe = if line.kind == WRowKind::Recipe {
                recipes.get(line.target_id.as_str()).copied()
            } else {
                None
            };
            let default_id = target_recipe
                .and_then(|r| r.default_substitute_ingredient_id.as_deref())
                .or(line.default_substitute_ingredient_id.as_deref());
            let default_name = target_recipe
                .and_then(|r| r.default_substitute_ingredient_name.as_deref())
                .or(line.default_substitute_ingredient_name.as_deref());
            let resolved = resolve_line(
                &line.into(),
                &line_path,
                decisions,
                default_id.map(|id| (id, default_name)),
            );
            let child_target = if !resolved.excluded && resolved.kind == WRowKind::Recipe {
                Some(resolved.target_id.clone())
            } else {
                None
            };
            entries.push(WResolvedLineEntry {
                line_path: line_path.clone(),
                resolved: WResolvedLineChoice::from(resolved),
            });
            if let Some(child_id) = child_target {
                walk(
                    &child_id,
                    &line_path,
                    recipes,
                    decisions,
                    &mut visited,
                    entries,
                    sub_recipe_paths,
                );
            }
        }
    }

    walk(
        &input.root_id,
        "",
        &recipe_map,
        &input.decisions,
        &mut visited,
        &mut entries,
        &mut sub_recipe_paths,
    );

    WResolveRecipeDecisionsOutput {
        entries,
        sub_recipe_paths: sub_recipe_paths
            .into_iter()
            .map(|(sub_recipe_id, paths)| WSubRecipePathsEntry {
                sub_recipe_id,
                paths,
            })
            .collect(),
    }
}
