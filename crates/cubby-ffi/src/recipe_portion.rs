//! Swift access to the same recipe portion factors and unit conversions used on the web.

use crate::Amount;
use recipebridge::{WFoodYieldBasis, WFoodYieldBasisKind};

#[derive(uniffi::Record)]
pub struct RecipePortionBounds {
    pub lower: f64,
    pub upper: Option<f64>,
}

#[uniffi::export]
pub fn recipe_portion_factor(
    amount: Amount,
    yield_grams: Option<RecipePortionBounds>,
    yields: Vec<Amount>,
    servings: Option<RecipePortionBounds>,
    scale: f64,
) -> Option<RecipePortionBounds> {
    let yield_basis = WFoodYieldBasis {
        kind: if yield_grams.is_some() {
            WFoodYieldBasisKind::Recipe
        } else {
            WFoodYieldBasisKind::Missing
        },
        lower_grams: yield_grams.as_ref().map(|grams| grams.lower),
        upper_grams: yield_grams.and_then(|grams| grams.upper),
    };
    let (primary, equivalents) = yields
        .split_first()
        .map_or_default(|(first, rest)| (Some(first), rest));
    let (lower, upper) = recipebridge::recipe_factor(
        &amount,
        &yield_basis,
        primary,
        equivalents,
        servings.map(|count| (count.lower, count.upper)),
        scale,
    )
    .ok()?;
    Some(RecipePortionBounds { lower, upper })
}

#[uniffi::export]
pub fn recipe_unit_kind(unit: String) -> Option<String> {
    recipebridge::unit_kind(unit.trim())
}

#[uniffi::export]
pub fn convert_recipe_amount(amount: Amount, target_unit: String) -> Option<Amount> {
    recipebridge::convert_recipe_amount(&amount, &target_unit)
}
