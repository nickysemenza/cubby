//! Serving resolution for stored recipes and effective field reads.
use crate::{WAmount, WAmounts, WProductInput, WUnitMappings, product_mappings};
use ingredient::unit::{Measure, MeasureKind};
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

/// An explicit count always wins. An inherited field can only widen to a
/// declared range if its effective value still matches the lower endpoint.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn recipe_serving_bounds(
    effective: Option<f64>,
    inherited: bool,
    declared_min: Option<f64>,
    declared_max: Option<f64>,
    yields: WAmounts,
) -> Option<WAmount> {
    let declared = declared_min.map(|min| (min, declared_max)).or_else(|| {
        yields
            .0
            .into_iter()
            .find(|a| matches!(a.unit.as_str(), "serving" | "servings"))
            .map(|a| (a.value, a.upper_value))
    });
    let (value, upper) = match effective {
        Some(value) => (
            value,
            declared
                .filter(|(lower, _)| inherited && *lower == value)
                .and_then(|(_, upper)| upper),
        ),
        None => declared?,
    };
    if !value.is_finite() || value <= 0. {
        return None;
    }
    let upper_value = match upper {
        Some(high) if high.is_finite() && high > value => Some(high),
        Some(high) if high != value && effective.is_none() => return None,
        _ => None,
    };
    Some(WAmount {
        unit: "serving".into(),
        value,
        upper_value,
    })
}

/// Resolve a single serving through this package's graph only.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn product_serving_grams(product: WProductInput, label_grams: Option<f64>) -> Option<f64> {
    if let Some(value) = label_grams {
        return Some(value).filter(|v| v.is_finite() && *v > 0.);
    }
    let pairs = WUnitMappings(product_mappings(&product)).to_pairs();
    let mass =
        Measure::new("serving", 1.).convert_measure_via_mappings(MeasureKind::Weight, &pairs)?;
    Some(mass.value())
        .filter(|v| v.is_finite() && *v > 0. && mass.upper_value().is_none_or(|u| u == *v))
}
