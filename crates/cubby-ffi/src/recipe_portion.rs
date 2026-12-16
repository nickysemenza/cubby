//! Swift access to the same recipe portion factors and unit conversions used on the web.

use crate::Amount;
use recipebridge::{WAmount, WFoodYieldBasis, WFoodYieldBasisKind};

#[derive(uniffi::Record)]
pub struct RecipePortionBounds {
    pub lower: f64,
    pub upper: Option<f64>,
}

#[uniffi::export]
pub fn recipe_portion_factor(
    mut amount: Amount,
    yield_grams: Option<RecipePortionBounds>,
    yields: Vec<Amount>,
    servings: Option<RecipePortionBounds>,
    scale: f64,
) -> Option<RecipePortionBounds> {
    if !amount.value.is_finite()
        || amount.value <= 0.0
        || amount
            .upper_value
            .is_some_and(|upper| !upper.is_finite() || upper < amount.value)
    {
        return None;
    }
    let unit = amount.unit.trim();
    // Native diary records also use "portion" as a serving alias.
    if servings.is_some()
        && (unit.eq_ignore_ascii_case("portion") || unit.eq_ignore_ascii_case("portions"))
    {
        amount.unit = "serving".into();
    } else if unit != amount.unit {
        amount.unit = unit.to_owned();
    }
    let yield_basis = WFoodYieldBasis {
        kind: if yield_grams.is_some() {
            WFoodYieldBasisKind::Recipe
        } else {
            WFoodYieldBasisKind::Missing
        },
        lower_grams: yield_grams.as_ref().map(|grams| grams.lower),
        upper_grams: yield_grams.and_then(|grams| grams.upper),
    };
    let yields: Vec<WAmount> = yields.into_iter().map(Into::into).collect();
    let (primary, equivalents) = yields
        .split_first()
        .map_or((None, &[][..]), |(first, rest)| (Some(first), rest));
    let (lower, upper) = recipebridge::recipe_factor(
        &amount.into(),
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
    recipebridge::convert_recipe_amount(&amount.into(), &target_unit).map(Into::into)
}
