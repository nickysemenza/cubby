use crate::{Amount, FoodPortion};
use recipebridge::{WAmounts, WProductInput, WUnitMapping};

#[uniffi::export]
pub fn recipe_serving_bounds(
    effective: Option<f64>,
    inherited: bool,
    declared_min: Option<f64>,
    declared_max: Option<f64>,
    yields: Vec<Amount>,
) -> Option<Amount> {
    recipebridge::recipe_serving_bounds(
        effective,
        inherited,
        declared_min,
        declared_max,
        WAmounts(yields.into_iter().map(Into::into).collect()),
    )
    .map(Into::into)
}

#[derive(uniffi::Record)]
pub struct ServingEdge {
    pub a: Amount,
    pub b: Amount,
}

#[uniffi::export]
pub fn product_serving_grams(
    label_grams: Option<f64>,
    edges: Vec<ServingEdge>,
    size: Option<f64>,
    unit: Option<String>,
    household: Option<String>,
    portions: Vec<FoodPortion>,
) -> Option<f64> {
    let product = WProductInput {
        id: String::new(),
        price: None,
        name: None,
        package_form: None,
        formulation_id: None,
        unit_mappings: edges
            .into_iter()
            .map(|edge| WUnitMapping {
                a: edge.a.into(),
                b: edge.b.into(),
                source: None,
                source_metadata: None,
            })
            .collect(),
        food: (size.is_some() || !portions.is_empty())
            .then(|| crate::food::food_input(size, unit, household, portions)),
    };
    recipebridge::product_serving_grams(product, label_grams)
}
