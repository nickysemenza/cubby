//! recipebridge: cubby's shared Rust over the ingredient-parser crates, built as
//! the Worker and browser wasm packages and linked natively by `cubby-ffi`.
//!
//! The `wasm` feature owns the whole JavaScript boundary: `#[wasm_bindgen]`
//! exports, Tsify derives, the `AmountKind` extern, and the wasm init below.
//! Without it the same `pub fn`s and structs compile as plain Rust, so native
//! builds and tests never link wasm-bindgen, js-sys, or tsify.
//!
//! This file holds the wasm init and the shared boundary primitives (`WAmount`,
//! `WUnitMapping`); the exports live in focused modules:
//! - [`parse`] — ingredient lines, rich instruction text, yields
//! - [`conversion`] — unit-kind conversion, explained paths, graph debugging
//! - [`food_mappings`] — USDA food/product → unit-mapping synthesis
//! - [`food_calculation`] — live product, ingredient, recipe, and manual food totals
//! - [`costing`] — the recipe costing engine (consumption model, two-pass totals)
//! - [`scaling`] — scale-factor anchors and scaled-count rounding shared with native
//! - [`needs`] — sub-recipe expansion into flat, scaled ingredient needs
//! - [`availability`] — ingredient pantry availability evaluation
//! - [`display_format`] — currency, bare-number, and compact nutrition cell text shared with native
//! - [`isbn`] — ISBN-10/ISBN-13 validation and GTIN-14 normalization
//! - [`pack_mass`] — verified package and purchased mass
//! - [`portion_plan`] — dividing a cooked batch between diners, shared with native
//! - [`price_quotes`] — a product's price for an amount, and what money buys of it
//! - [`title_size`] — product title unit-size extraction
//!
//! Heavy Worker-only codecs and HTML parsers live in sibling crates
//! (`cubby-media` and `cubby-html`) so one unified `recipebridge` WASM serves
//! both the browser and the Worker.
//!
//! Boundary types: `#[derive(Tsify)]` (under `wasm`) generates the `.d.ts` from
//! the Rust structs. The `From<upstream>` impls are the compile-time drift check
//! against ingredient-parser. The `W` prefix is the generated TypeScript name
//! the web imports, so it stays even though native callers share the types.

// Production code is held to the `[lints.clippy]` gate in Cargo.toml (no
// unwrap/expect/panic — a panic here is a hard browser crash). Tests legitimately
// use them; allow only under `cfg(test)`, which covers every inline `mod tests`.
use ingredient::unit::Measure;
use serde::{Deserialize, Serialize};
#[cfg(feature = "wasm")]
use tsify_next::Tsify;
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

mod availability;
mod conversion;
mod costing;
mod decisions;
mod display_format;
mod estimates;
mod food_calculation;
mod food_estimate;
mod food_mappings;
mod isbn;
mod measured_amount;
mod needs;
mod pack_mass;
mod parse;
mod portion_plan;
mod price_quotes;
mod quantity;
mod recipe_portion;
mod reconcile;
mod scaling;
mod servings;
mod title_size;

pub use availability::*;
pub use conversion::*;
pub use costing::*;
pub use decisions::*;
pub use display_format::*;
pub use estimates::*;
pub use food_calculation::*;
pub use food_estimate::*;
pub use food_mappings::*;
pub use isbn::*;
pub use measured_amount::*;
pub use needs::*;
pub use pack_mass::*;
pub use parse::*;
pub use portion_plan::*;
pub use price_quotes::*;
pub use quantity::{WQuantity, effective_amounts_for_quantity};
pub use recipe_portion::*;
pub use scaling::*;
pub use servings::*;
pub use title_size::*;

// WASM initialization - called automatically when module loads
#[cfg(feature = "wasm")]
#[wasm_bindgen(start)]
pub fn init() {
    console_error_panic_hook::set_once();
}

// A pair of measures that can be used for unit conversion
pub(crate) type UnitMappingPairs = Vec<(Measure, Measure)>;

/// A measurement value + unit (mirrors `Measure`).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
pub struct WAmount {
    pub unit: String,
    pub value: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upper_value: Option<f64>,
}

impl WAmount {
    pub(crate) fn to_measure(&self) -> Measure {
        match self.upper_value {
            Some(upper) => Measure::with_range(&self.unit, self.value, upper),
            None => Measure::new(&self.unit, self.value),
        }
    }

    /// Multiply by `factor`, leaving non-scalable kinds alone. A recipe scaled
    /// 2× needs twice the flour but not an 18-inch pan, a 700°F oven, or a
    /// 60-minute rest — `Measure::scale` owns that rule, and routing through it
    /// is what keeps the decision in one place instead of at each call site.
    ///
    /// The caller's unit spelling is preserved rather than canonicalized.
    /// `Measure::scale` deliberately does not normalize, so scaling changes the
    /// numbers and nothing else; without this, the `Measure` round-trip would
    /// re-spell `"inch"` as `"` and `"tablespoons"` as `"tbsp"`, making a scaled
    /// recipe read differently from the same recipe at 1×.
    pub(crate) fn scale(&self, factor: f64) -> Self {
        Self {
            unit: self.unit.clone(),
            ..Self::from(self.to_measure().scale(factor))
        }
    }
}

impl From<&Measure> for WAmount {
    fn from(m: &Measure) -> Self {
        Self {
            // `unit().to_str()` (canonical/singular, matching serde) — NOT
            // `unit_as_string()`, which pluralizes for display. `to_str` now
            // returns `Cow`, so own it for the `String` field.
            unit: m.unit().to_str().into_owned(),
            value: m.value(),
            upper_value: m.upper_value(),
        }
    }
}

impl From<Measure> for WAmount {
    fn from(m: Measure) -> Self {
        Self::from(&m)
    }
}

/// A unit-conversion pair, with optional provenance — the single boundary shape
/// for the TS `UnitMapping`. Stored DB rows and synthesized food/price edges
/// carry `sourceMetadata`; plain conversion inputs don't need it (serde ignores
/// it on the way in, skips it when absent).
#[derive(Serialize, Deserialize, Clone)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
pub struct WUnitMapping {
    pub a: WAmount,
    pub b: WAmount,
    // `string | null`, not `string`: callers pass DB rows with a nullable
    // `source` column (serde maps a JSON `null` to `None`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "string | null"))]
    pub source: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        rename = "sourceMetadata"
    )]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub source_metadata: Option<WSourceMetadata>,
}

impl WUnitMapping {
    pub(crate) fn to_pair(&self) -> (Measure, Measure) {
        (self.a.to_measure(), self.b.to_measure())
    }
}

/// `WUnitMapping[]` as a single wasm arg/return (wasm-bindgen can't take a bare
/// `Vec<TsifyStruct>` parameter); `transparent` → `type WUnitMappings = WUnitMapping[]`.
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
#[serde(transparent)]
pub struct WUnitMappings(pub Vec<WUnitMapping>);

impl WUnitMappings {
    pub(crate) fn to_pairs(&self) -> UnitMappingPairs {
        self.0.iter().map(WUnitMapping::to_pair).collect()
    }
}

// serde boundary helpers shared by the export modules.
#[cfg(feature = "wasm")]
pub(crate) fn from_js<T: for<'de> Deserialize<'de>>(
    v: impl Into<JsValue>,
    ctx: &str,
) -> Result<T, String> {
    serde_wasm_bindgen::from_value(v.into()).map_err(|e| format!("Failed to parse {ctx}: {e}"))
}

#[cfg(feature = "wasm")]
pub(crate) fn to_js<T: Serialize>(v: &T, ctx: &str) -> Result<JsValue, String> {
    serde_wasm_bindgen::to_value(v).map_err(|e| format!("Failed to serialize {ctx}: {e}"))
}

#[cfg(test)]
mod amount_scale_tests {
    use super::WAmount;

    fn amount(unit: &str, value: f64) -> WAmount {
        WAmount {
            unit: unit.into(),
            value,
            upper_value: None,
        }
    }

    #[test]
    fn scales_both_ends_of_a_range() {
        let scaled = WAmount {
            upper_value: Some(20.0),
            ..amount("g", 10.0)
        }
        .scale(2.5);
        assert_eq!(scaled.value, 25.0);
        assert_eq!(scaled.upper_value, Some(50.0));
    }

    /// The bug this crate shipped before `Measure::scale` existed: doubling a
    /// recipe resized the pan, reset the oven, and doubled the resting time.
    #[test]
    fn leaves_non_scalable_kinds_alone() {
        for unit in ["inch", "minute", "°F"] {
            let scaled = amount(unit, 9.0).scale(2.0);
            assert_eq!(scaled.value, 9.0, "{unit} must not scale");
            assert_eq!(scaled.unit, unit);
        }
    }

    /// Scaling changes numbers only. Canonicalizing here would make a 2× recipe
    /// read "tbsp" where the 1× recipe (returned untouched) reads "tablespoons".
    #[test]
    fn preserves_the_authored_unit_spelling() {
        for unit in ["tablespoons", "inch", "Cups"] {
            assert_eq!(amount(unit, 2.0).scale(2.0).unit, unit);
        }
    }

    /// Exact because `Measure` multiplies rationals, not floats — `1/3 × 3` is
    /// `1`, not `0.9999999999999998`.
    #[test]
    fn thirds_scale_exactly() {
        assert_eq!(amount("cup", 1.0 / 3.0).scale(3.0).value, 1.0);
    }
}
