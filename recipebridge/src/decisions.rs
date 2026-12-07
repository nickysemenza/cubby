//! Shared transitive cook/plan decision resolution for recipe costing and needs.
//!
//! Precedence ladder (identical across costing, needs expansion, and the TS UI helper):
//! 1. `decisions[line_path]` (explicit override: `excluded`, `substitute_ingredient_id`,
//!    `option_index`, `amounts_override`, `sub_recipe_mode`).
//! 2. `Recipe.default_substitute_ingredient_id` when Option 0 is a sub-recipe (matching an
//!    ingredient option on the line when present so option-specific amounts/modifiers win,
//!    else substituting the default ingredient directly).
//! 3. Option 0 (the authored primary row).

use std::collections::BTreeMap;

use ingredient::DensityQualifier;
use ingredient::unit::Measure;
use serde::{Deserialize, Serialize};
#[cfg(feature = "wasm")]
use tsify_next::Tsify;
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

use crate::costing::WRowKind;
use crate::{WAmount, WQuantity};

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
    #[cfg_attr(feature = "wasm", tsify(optional, type = "WQuantity | null"))]
    pub quantity: Option<WQuantity>,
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
    pub quantity: Option<&'a WQuantity>,
    pub modifier: Option<&'a str>,
    pub density_qualifier: Option<DensityQualifier>,
    pub retained_fraction: Option<f64>,
    pub options: &'a [WLineOption],
}

/// Resolved effective target, amounts, and decision provenance for one line.
#[derive(Clone, Debug)]
pub struct ResolvedLine {
    pub kind: WRowKind,
    pub target_id: String,
    pub name: String,
    pub amounts: Vec<WAmount>,
    pub quantity: Option<WQuantity>,
    pub modifier: Option<String>,
    pub density_qualifier: Option<DensityQualifier>,
    pub retained_fraction: Option<f64>,
    pub excluded: bool,
    pub sub_recipe_mode: WSubRecipeDecisionMode,
    pub active_option_index: Option<u32>,
    pub decision_source: WDecisionSource,
}

impl ResolvedLine {
    /// Effective `Measure`s from structured v2 `quantity` (when measured) else flat `amounts`.
    pub(crate) fn effective_measures(&self) -> Vec<Measure> {
        if let Some(quantity) = &self.quantity {
            let eff = quantity.effective_measures();
            if !eff.is_empty() {
                return eff;
            }
        }
        self.amounts.iter().map(WAmount::to_measure).collect()
    }

    /// Effective `WAmount`s from structured v2 `quantity` (when measured) else flat `amounts`.
    pub(crate) fn effective_w_amounts(&self) -> Vec<WAmount> {
        if let Some(quantity) = &self.quantity {
            let eff = quantity.effective_measures();
            if !eff.is_empty() {
                return eff.iter().map(WAmount::from).collect();
            }
        }
        self.amounts.clone()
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
}

/// Resolve an option's effective amounts/quantity, inheriting the primary row's
/// amounts/quantity when the option carries neither.
pub(crate) fn option_amounts_or_primary(
    opt: &WLineOption,
    primary_quantity: Option<&WQuantity>,
    primary_amounts: &[WAmount],
) -> (Vec<WAmount>, Option<WQuantity>) {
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

fn non_empty_str(s: Option<&str>) -> Option<&str> {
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
    let excluded = decision.is_some_and(|d| d.excluded == Some(true));
    let sub_recipe_mode = decision
        .and_then(|d| d.sub_recipe_mode)
        .unwrap_or(WSubRecipeDecisionMode::Expand);

    let mut resolved = if let Some(sub_id) = decision
        .and_then(|d| d.substitute_ingredient_id.as_deref())
        .and_then(|s| non_empty_str(Some(s)))
    {
        let name = decision
            .and_then(|d| non_empty_str(d.substitute_ingredient_name.as_deref()))
            .unwrap_or(primary.name)
            .to_string();
        ResolvedLine {
            kind: WRowKind::Ingredient,
            target_id: sub_id.to_string(),
            name,
            amounts: primary.amounts.to_vec(),
            quantity: primary.quantity.cloned(),
            modifier: primary.modifier.map(str::to_string),
            density_qualifier: primary.density_qualifier,
            retained_fraction: primary.retained_fraction,
            excluded,
            sub_recipe_mode,
            active_option_index: None,
            decision_source: WDecisionSource::Decision,
        }
    } else if let Some(idx) = decision.and_then(|d| d.option_index) {
        if idx == 0 {
            from_primary(
                primary,
                excluded,
                sub_recipe_mode,
                WDecisionSource::Decision,
            )
        } else if let Some(opt) = idx
            .checked_sub(1)
            .and_then(|i| usize::try_from(i).ok())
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
            ResolvedLine {
                kind: WRowKind::Ingredient,
                target_id: sub_id.to_string(),
                name: non_empty_str(sub_name).unwrap_or(primary.name).to_string(),
                amounts: primary.amounts.to_vec(),
                quantity: primary.quantity.cloned(),
                modifier: primary.modifier.map(str::to_string),
                density_qualifier: primary.density_qualifier,
                retained_fraction: primary.retained_fraction,
                excluded,
                sub_recipe_mode,
                active_option_index: None,
                decision_source: WDecisionSource::RecipeDefault,
            }
        }
    } else {
        from_primary(
            primary,
            excluded,
            sub_recipe_mode,
            if excluded {
                WDecisionSource::Decision
            } else {
                WDecisionSource::Primary
            },
        )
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

    if excluded {
        resolved.decision_source = WDecisionSource::Decision;
    }

    resolved
}
