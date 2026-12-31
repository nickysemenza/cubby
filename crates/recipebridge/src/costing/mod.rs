//! Recipe costing: consumption model + two-pass totals engine + boundary types.
//!
//! Port of apps/web/src/lib/recipe-costing.ts — the TS module is now a thin
//! wrapper over the `cost_recipes` export in lib.rs. Pure serde + `ingredient`
//! code (no JsValue) so the parity suite runs under native `cargo test`.

mod alternatives;
mod consumption;
mod engine;
mod graphs;
mod types;

pub use consumption::*;
pub use types::*;

use crate::WRecipeDecisions;
use engine::Engine;
pub(crate) use engine::resolve_mapped_food;
pub(crate) use graphs::{ProductGraphs, ProductMoney, ResolvedConversion, valid_measured_price};
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

/// Cost every root recipe in the input: one `WRecipeCosting` per `root_ids`
/// entry, in order. Errors only on malformed input (a root id missing from the
/// closure); per-row conversion failures are in-band `{ok:false}` results.
pub fn cost_recipes_impl(input: &WCostingInput) -> Result<WCostingResult, String> {
    let engine = Engine::new(input);
    let empty_decisions = WRecipeDecisions::new();
    let mut recipes = Vec::with_capacity(input.root_ids.len());
    for (idx, root_id) in input.root_ids.iter().enumerate() {
        let recipe = engine
            .recipe(root_id)
            .ok_or_else(|| format!("unknown root recipe id: {root_id}"))?;
        let decisions = input.root_decisions.get(idx).unwrap_or(&empty_decisions);
        recipes.push(engine.cost_recipe_with_decisions(recipe, input.explain, decisions));
    }
    Ok(WCostingResult { recipes })
}

/// Cost a batch of recipes in one call: totals + per-row resolved measures +
/// usage estimates + baker percentages + diagnostics (and, with
/// `input.explain`, unit-graph conversion paths). The whole two-pass
/// consumption-model engine runs in Rust — the TS `computeRecipeCosting` is a
/// thin wrapper that assembles the input and reshapes the result.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn cost_recipes(input: WCostingInput) -> Result<WCostingResult, String> {
    cost_recipes_impl(&input)
}
