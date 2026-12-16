//! Recipe yield ratios shared by meal logging on the web and native previews.

use ingredient::unit::{
    ConversionTarget, MeasureConversions, MeasureKind, Unit, convert_with_fallback, make_graph,
};

use crate::needs::{yield_ratio_measure, yield_ratio_measure_multi};
use crate::{WAmount, WFoodYieldBasis, WFoodYieldBasisKind, WUnavailableReason};

/// Convert a recipe amount through the built-in unit graph, retaining both range bounds.
pub fn convert_recipe_amount(amount: &WAmount, target_unit: &str) -> Option<WAmount> {
    if !amount.value.is_finite() || amount.upper_value.is_some_and(|upper| !upper.is_finite()) {
        return None;
    }

    let target = target_unit.trim().parse::<Unit>().ok()?;
    let amount = WAmount {
        unit: amount.unit.trim().to_string(),
        ..amount.clone()
    };
    MeasureConversions::new(&[])
        .convert(&amount.to_measure(), ConversionTarget::Unit(target))
        .map(WAmount::from)
}

fn ratio_from_yield(amount: &WAmount, recipe_yield: &WAmount) -> Option<(f64, Option<f64>)> {
    let ratio = yield_ratio_measure(recipe_yield, std::slice::from_ref(amount))?;
    Some((ratio.value(), ratio.upper_value()))
}

fn scale_amount(amount: &WAmount, factor: f64) -> WAmount {
    WAmount {
        value: amount.value * factor,
        upper_value: amount.upper_value.map(|upper| upper * factor),
        unit: amount.unit.clone(),
    }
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
        let measures = [candidate.to_measure()];
        let Some(weight) = convert_with_fallback(&measures, &empty_graph, MeasureKind::Weight)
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
    if !scale.is_finite() || scale <= 0.0 {
        return Err(WUnavailableReason::YieldMissing);
    }

    // Distinguish `recipe` (1x the unscaled base recipe = 1/scale of the
    // scaled batch) from `batch` (100% of the scaled preparation).
    if ingredient::unit::singular(amount.unit.trim()).eq_ignore_ascii_case("recipe") {
        let lower = amount.value / scale;
        let upper = amount
            .upper_value
            .filter(|u| u.is_finite() && *u > amount.value)
            .map(|u| u / scale)
            .filter(|u| u.is_finite() && *u > lower);
        if lower.is_finite() && lower > 0.0 {
            return Ok((lower, upper));
        }
        return Err(WUnavailableReason::NoData);
    }

    let one_batch = WAmount {
        value: 1.0,
        upper_value: None,
        unit: "batch".to_string(),
    };
    if let Some(factor) = ratio_from_yield(amount, &one_batch) {
        return Ok(factor);
    }

    if ingredient::unit::singular(amount.unit.trim()).eq_ignore_ascii_case("serving")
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
        let lower = amount.value / current_upper;
        let upper = amount.upper_value.unwrap_or(amount.value) / current_lower;
        if lower.is_finite() && lower > 0.0 && upper.is_finite() && upper >= lower {
            return Ok((lower, (upper > lower).then_some(upper)));
        }
        return Err(WUnavailableReason::NoData);
    }

    let measures = [amount.to_measure()];
    if let Some(weight) = convert_with_fallback(&measures, &make_graph(&[]), MeasureKind::Weight) {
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
        .map(|y| scale_amount(y, scale))
        .collect();
    if scaled_yields.is_empty() {
        return Err(WUnavailableReason::YieldMissing);
    }
    yield_ratio_measure_multi(&scaled_yields, std::slice::from_ref(amount))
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
