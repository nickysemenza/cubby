//! Recipe yield ratios shared by meal logging on the web and native previews.

use ingredient::unit::{
    ConversionTarget, MeasureConversions, MeasureKind, Unit, convert_measure_with_graph, make_graph,
};

use crate::needs::yield_ratio_measure_multi;
use crate::{WAmount, WFoodYieldBasis, WFoodYieldBasisKind, WUnavailableReason};

/// Convert a recipe amount through the built-in unit graph, retaining both range bounds.
pub fn convert_recipe_amount(amount: &WAmount, target_unit: &str) -> Option<WAmount> {
    if !amount.value.is_finite() || amount.upper_value.is_some_and(|upper| !upper.is_finite()) {
        return None;
    }

    let target = target_unit.trim().parse::<Unit>().ok()?;
    let amount = WAmount {
        unit: amount.unit.trim().to_string(),
        ..*amount
    };
    MeasureConversions::new(&[])
        .convert(&amount.to_measure(), ConversionTarget::Unit(target))
        .map(WAmount::from)
}

fn weight_yield_bounds_from_amounts(
    recipe_yield: Option<&WAmount>,
    recipe_yield_equivalents: &[WAmount],
    scale: f64,
) -> Option<(f64, Option<f64>)> {
    if !scale.is_finite() || scale <= 0.0 {
        return None;
    }
    let empty_graph = make_graph(&[]);
    for candidate in recipe_yield
        .into_iter()
        .chain(recipe_yield_equivalents.iter())
    {
        if !candidate.value.is_finite() || candidate.value <= 0.0 {
            continue;
        }
        let Some(weight) =
            convert_measure_with_graph(&candidate.to_measure(), MeasureKind::Weight, &empty_graph)
        else {
            continue;
        };
        let lower = weight.value() * scale;
        if !lower.is_finite() || lower <= 0.0 {
            continue;
        }
        let upper = weight
            .upper_value()
            .map(|u| u * scale)
            .filter(|u| u.is_finite() && *u >= lower);
        return Some((lower, upper));
    }
    None
}

pub(crate) fn effective_weight_bounds(
    yield_basis: &WFoodYieldBasis,
    recipe_yield: Option<&WAmount>,
    recipe_yield_equivalents: &[WAmount],
    scale: f64,
) -> Option<(f64, Option<f64>)> {
    yield_basis
        .bounds()
        .or_else(|| weight_yield_bounds_from_amounts(recipe_yield, recipe_yield_equivalents, scale))
}

/// Resolve a portion as a share of the scaled batch. Authored yields and servings
/// are at 1×, while the cooked weight basis already reflects the preparation scale.
pub fn recipe_factor(
    amount: &WAmount,
    yield_basis: &WFoodYieldBasis,
    recipe_yield: Option<&WAmount>,
    recipe_yield_equivalents: &[WAmount],
    servings: Option<(f64, Option<f64>)>,
    scale: f64,
) -> Result<(f64, Option<f64>), WUnavailableReason> {
    if !amount.value.is_finite()
        || amount.value <= 0.0
        || amount
            .upper_value
            .is_some_and(|upper| !upper.is_finite() || upper < amount.value)
    {
        return Err(WUnavailableReason::NoData);
    }
    if !scale.is_finite() || scale <= 0.0 {
        return Err(WUnavailableReason::YieldMissing);
    }

    let trimmed_unit = amount.unit.trim();
    // Diary records also use "portion" / "portions" as a serving alias.
    let normalized_unit = if servings.is_some()
        && (trimmed_unit.eq_ignore_ascii_case("portion")
            || trimmed_unit.eq_ignore_ascii_case("portions"))
    {
        "serving"
    } else {
        trimmed_unit
    };
    let normalized = WAmount {
        unit: normalized_unit.to_owned(),
        value: amount.value,
        upper_value: amount.upper_value,
    };

    // Distinguish `recipe` (1x the unscaled base recipe = 1/scale of the
    // scaled batch) from `batch` (100% of the scaled preparation).
    let unit = ingredient::unit::singular(normalized_unit);
    if unit.eq_ignore_ascii_case("recipe") {
        let lower = normalized.value / scale;
        let upper = normalized
            .upper_value
            .filter(|u| u.is_finite() && *u > normalized.value)
            .map(|u| u / scale)
            .filter(|u| u.is_finite() && *u > lower);
        if lower.is_finite() && lower > 0.0 {
            return Ok((lower, upper));
        }
        return Err(WUnavailableReason::NoData);
    }

    let amounts = std::slice::from_ref(&normalized);
    if let Some(ratio) = yield_ratio_measure_multi(&[], amounts) {
        return Ok((ratio.value(), ratio.upper_value()));
    }

    if unit.eq_ignore_ascii_case("serving")
        && let Some((lower, upper)) = servings
    {
        let current_lower = lower * scale;
        let current_upper = upper.unwrap_or(lower) * scale;
        if !current_lower.is_finite()
            || current_lower <= 0.0
            || !current_upper.is_finite()
            || current_upper < current_lower
        {
            return Err(WUnavailableReason::YieldMissing);
        }
        let lower = normalized.value / current_upper;
        let upper = normalized.upper_value.unwrap_or(normalized.value) / current_lower;
        if lower.is_finite() && lower > 0.0 && upper.is_finite() && upper >= lower {
            return Ok((lower, (upper > lower).then_some(upper)));
        }
        return Err(WUnavailableReason::NoData);
    }

    if let Some(weight) = convert_measure_with_graph(
        &normalized.to_measure(),
        MeasureKind::Weight,
        &make_graph(&[]),
    ) {
        let Some((lower, upper)) =
            effective_weight_bounds(yield_basis, recipe_yield, recipe_yield_equivalents, scale)
        else {
            return Err(WUnavailableReason::YieldMissing);
        };
        let factor_lower = weight.value() / upper.unwrap_or(lower);
        let factor_upper = weight.upper_value().unwrap_or(weight.value()) / lower;
        if factor_lower.is_finite() && factor_lower > 0.0 && factor_upper.is_finite() {
            return Ok((
                factor_lower,
                (factor_upper > factor_lower).then_some(factor_upper),
            ));
        }
        return Err(WUnavailableReason::YieldMissing);
    }

    let scaled_yields: Vec<WAmount> = recipe_yield
        .into_iter()
        .chain(recipe_yield_equivalents.iter())
        .map(|y| WAmount {
            value: y.value * scale,
            upper_value: y.upper_value.map(|upper| upper * scale),
            unit: y.unit.clone(),
        })
        .collect();
    if scaled_yields.is_empty() {
        return Err(WUnavailableReason::YieldMissing);
    }
    yield_ratio_measure_multi(&scaled_yields, amounts)
        .map(|r| (r.value(), r.upper_value()))
        .ok_or(WUnavailableReason::NoData)
}

impl WFoodYieldBasis {
    fn bounds(&self) -> Option<(f64, Option<f64>)> {
        if self.kind == WFoodYieldBasisKind::Missing {
            return None;
        }
        let lower = self
            .lower_grams
            .filter(|value| value.is_finite() && *value > 0.0)?;
        let upper = self
            .upper_grams
            .filter(|value| value.is_finite() && *value >= lower);
        Some((lower, upper))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn amt(value: f64, unit: &str, upper_value: Option<f64>) -> WAmount {
        WAmount {
            unit: unit.to_owned(),
            value,
            upper_value,
        }
    }

    fn missing_yield() -> WFoodYieldBasis {
        WFoodYieldBasis {
            kind: WFoodYieldBasisKind::Missing,
            lower_grams: None,
            upper_grams: None,
        }
    }

    fn recipe_yield_grams(lower: f64, upper: Option<f64>) -> WFoodYieldBasis {
        WFoodYieldBasis {
            kind: WFoodYieldBasisKind::Recipe,
            lower_grams: Some(lower),
            upper_grams: upper,
        }
    }

    #[test]
    fn aliases_portion_and_portions_to_serving_when_servings_present() {
        for raw in ["portion", "portions", "  Portion  ", "PORTIONS"] {
            let factor = recipe_factor(
                &amt(2.0, raw, None),
                &missing_yield(),
                None,
                &[],
                Some((4.0, None)),
                1.0,
            )
            .expect("portion aliases to serving");
            assert_eq!(factor, (0.5, None));
        }

        // Without servings metadata, "portion" is not aliased into a serving ratio.
        assert_eq!(
            recipe_factor(
                &amt(2.0, "portion", None),
                &missing_yield(),
                None,
                &[],
                None,
                1.0
            ),
            Err(WUnavailableReason::YieldMissing)
        );
    }

    #[test]
    fn trims_unit_before_weight_conversion() {
        let factor = recipe_factor(
            &amt(100.0, "  g  ", None),
            &recipe_yield_grams(400.0, None),
            None,
            &[],
            None,
            1.0,
        )
        .expect("trimmed weight unit");
        assert_eq!(factor, (0.25, None));
    }

    #[test]
    fn rejects_non_finite_non_positive_and_inverted_amounts() {
        let yield_basis = recipe_yield_grams(400.0, None);
        for bad in [
            amt(f64::NAN, "g", None),
            amt(f64::INFINITY, "g", None),
            amt(0.0, "g", None),
            amt(-10.0, "g", None),
            amt(100.0, "g", Some(f64::NAN)),
            amt(100.0, "g", Some(f64::INFINITY)),
            amt(100.0, "g", Some(50.0)),
        ] {
            assert_eq!(
                recipe_factor(&bad, &yield_basis, None, &[], Some((4.0, None)), 1.0),
                Err(WUnavailableReason::NoData),
                "expected rejection for {bad:?}"
            );
        }
    }
}
