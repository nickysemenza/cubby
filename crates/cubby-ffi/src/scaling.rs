use crate::Amount;

/// An amount multiplied by a recipe scale factor, by the rule web runs as WASM: weight, volume
/// and counts scale, a pan size, oven temperature or rest time does not, and the authored unit
/// spelling is kept.
#[uniffi::export]
pub fn scale_amount(amount: Amount, factor: f64) -> Amount {
    recipebridge::scale_amount(amount, factor)
}

/// A usable scale factor: finite, positive, floored at 0.01; anything else is 1 (unscaled).
#[uniffi::export]
pub fn clamp_scale_factor(factor: f64) -> f64 {
    recipebridge::clamp_scale_factor(factor)
}

/// The factor that makes an ingredient's primary amount `new_value` when its unscaled amount is
/// `original_value` (the "make this much of it" anchor).
#[uniffi::export]
pub fn scale_factor_for_ingredient(original_value: f64, new_value: f64) -> f64 {
    recipebridge::scale_factor_for_ingredient(original_value, new_value)
}

/// The factor that makes the recipe's total weigh `target_grams` (the "make this much" anchor).
/// `scaled_weight` is the weight as currently displayed (`unscaled x current_factor`), so the
/// target is measured against the original, not compounded on the current scale; an unknown
/// weight (`<= 0`) leaves the recipe unscaled.
#[uniffi::export]
pub fn scale_factor_for_total_weight(
    target_grams: f64,
    scaled_weight: f64,
    current_factor: f64,
) -> f64 {
    recipebridge::scale_factor_for_total_weight(target_grams, scaled_weight, current_factor)
}

/// A yield or serving count at `factor`, rounded to two decimals as web does.
#[uniffi::export]
pub fn scale_display_count(value: f64, factor: f64) -> f64 {
    recipebridge::scale_display_count(value, factor)
}

/// Scale and format a slice of amounts in one FFI crossing (replaces per-amount
/// `scale_amount` + `format_amount` loops in Swift recipe rendering).
#[uniffi::export]
pub fn scale_and_format_amounts(amounts: Vec<Amount>, factor: f64) -> Vec<String> {
    amounts
        .into_iter()
        .map(|amount| {
            let scaled = recipebridge::scale_amount(amount, factor);
            recipebridge::format_amount_labeled(scaled)
        })
        .collect()
}

/// Batch sibling for scaling and formatting every line's amounts in a recipe in one call.
#[uniffi::export]
pub fn scale_and_format_amount_groups(groups: Vec<Vec<Amount>>, factor: f64) -> Vec<Vec<String>> {
    groups
        .into_iter()
        .map(|group| scale_and_format_amounts(group, factor))
        .collect()
}
