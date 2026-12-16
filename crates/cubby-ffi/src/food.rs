//! Native projection of the same USDA serving evidence as the web adapter.
use crate::Amount;
use recipebridge::{WFoodInput, WFoodPortion, WFoodServing};

#[derive(uniffi::Record)]
pub struct FoodPortion {
    pub amount: f64,
    pub modifier: Option<String>,
    pub gram_weight: f64,
}

#[derive(uniffi::Record)]
pub struct FoodPortionOption {
    pub label: String,
    pub grams: f64,
}

#[derive(uniffi::Record)]
pub struct FoodBasis {
    pub options: Vec<FoodPortionOption>,
    pub unit: String,
    pub serving: Option<Amount>,
}

#[uniffi::export]
pub fn food_basis(
    size: Option<f64>,
    unit: Option<String>,
    portions: Vec<FoodPortion>,
) -> FoodBasis {
    let food = food_input(size, unit.clone(), None, portions);
    FoodBasis {
        options: recipebridge::named_food_portions(&food)
            .into_iter()
            .map(|p| FoodPortionOption {
                label: p.label,
                grams: p.grams,
            })
            .collect(),
        unit: recipebridge::serving_basis_unit(unit),
        serving: recipebridge::food_serving(&food).map(|mapping| mapping.b.into()),
    }
}

pub(crate) fn food_input(
    size: Option<f64>,
    unit: Option<String>,
    household: Option<String>,
    portions: Vec<FoodPortion>,
) -> WFoodInput {
    WFoodInput {
        fdc_id: 0, // Only the amounts cross this boundary. The caller owns the FDC identity.
        serving: Some(WFoodServing {
            serving_size: size,
            serving_size_unit: unit,
            household_serving_fulltext: household,
        }),
        portions: portions
            .into_iter()
            .map(|p| WFoodPortion {
                amount: p.amount,
                modifier: p.modifier,
                gram_weight: p.gram_weight,
            })
            .collect(),
        nutrients_per_100: Vec::new(),
        food_state: None,
        data_type: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn native_reference_and_label_use_the_shared_basis() {
        let portions = || {
            vec![FoodPortion {
                amount: 2.,
                modifier: Some("NLEA servings".into()),
                gram_weight: 240.,
            }]
        };
        let reference = food_basis(None, None, portions());
        assert_eq!(reference.unit, "g");
        assert_eq!(reference.serving.map(|s| s.value), Some(120.));
        let label = food_basis(Some(60.), Some("MLT".into()), portions());
        assert_eq!(label.unit, "ml");
        assert_eq!(label.serving.map(|s| s.value), Some(60.));
    }
}
