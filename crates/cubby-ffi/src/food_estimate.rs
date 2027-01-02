//! Swift access to the heuristic voice/text food estimate parser and
//! macro-implied calorie calculation shared with web.

pub type FoodEstimateAmount = recipebridge::WFoodEstimateAmount;
#[uniffi::remote(Record)]
pub struct FoodEstimateAmount {
    pub value: f64,
    pub unit: String,
}

pub type FoodEstimateDraft = recipebridge::WFoodEstimateDraft;
#[uniffi::remote(Record)]
pub struct FoodEstimateDraft {
    pub id: String,
    pub name: String,
    pub amount: Option<FoodEstimateAmount>,
    pub kcal: String,
    pub protein: String,
    pub carbs: String,
    pub fat: String,
    pub fiber: String,
    pub is_estimate: bool,
    pub has_parsed_macros: bool,
}

/// Parse a spoken or typed food phrase into structured editable drafts using
/// the same 35-unit + fraction + macro heuristic parser as web.
#[uniffi::export]
pub fn parse_food_estimate_heuristic(transcript: String) -> Vec<FoodEstimateDraft> {
    recipebridge::parse_food_estimate_heuristic(&transcript).0
}

/// Macro-implied calories (`4*P + 4*C + 9*F`) rounded to the nearest whole kcal,
/// or `None` when no positive finite macro is present.
#[uniffi::export]
pub fn implied_macro_kcal(
    protein: Option<f64>,
    carbs: Option<f64>,
    fat: Option<f64>,
) -> Option<f64> {
    recipebridge::implied_macro_kcal(protein, carbs, fat)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn food_estimate_ffi_exports_match_shared_parser() {
        let parsed = parse_food_estimate_heuristic(
            "1 1/2 cups oats 300 kcal 10p 54c 6f 8g fiber and 2 eggs".to_string(),
        );
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].name, "Oats");
        assert_eq!(
            parsed[0].amount,
            Some(FoodEstimateAmount {
                value: 1.5,
                unit: "cup".to_string(),
            })
        );
        assert_eq!(parsed[0].kcal, "300");
        assert_eq!(parsed[0].fiber, "8");
        assert_eq!(parsed[1].name, "Eggs");
        assert_eq!(
            parsed[1].amount,
            Some(FoodEstimateAmount {
                value: 2.0,
                unit: "each".to_string(),
            })
        );
        assert_eq!(
            implied_macro_kcal(Some(30.0), Some(50.0), Some(15.0)),
            Some(455.0)
        );
    }
}
