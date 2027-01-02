//! Numeric reconciliation shared by recipe costing, availability, pricing, and pack parsing.

use ingredient::unit::Measure;

/// Drop non-finite values before they enter a sum — a NaN/Inf from broken data
/// poisons every downstream f64 total (recipe price/weight/nutrients, availability
/// have-totals), with no way to notice in TS. Shared by both engines.
pub(crate) fn finite(x: f64) -> Option<f64> {
    x.is_finite().then_some(x)
}

/// Keep only finite, strictly positive values.
pub(crate) fn positive(value: f64) -> Option<f64> {
    (value.is_finite() && value > 0.0).then_some(value)
}

/// Lower and upper bounds of a `Measure`, collapsing point values to `(v, v)`.
pub(crate) fn bounds(measure: &Measure) -> (f64, f64) {
    let lower = measure.value();
    (lower, measure.upper_value().unwrap_or(lower))
}
