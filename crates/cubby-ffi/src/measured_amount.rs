//! Swift access to `MeasuredAmount` interval arithmetic, `certainLower`
//! evidence filtering, goal progress evaluation, and nutrition progress bars.

use crate::MeasureEstimateRecord;

pub type MeasuredBoundsRecord = recipebridge::WMeasuredBounds;
#[uniffi::remote(Record)]
pub struct MeasuredBoundsRecord {
    pub lower: f64,
    pub upper: f64,
    pub inferred_zero_count: u32,
    pub supplement_fdc_ids: Vec<u32>,
}

pub type NutrientGoalRecord = recipebridge::WNutrientGoal;
#[uniffi::remote(Enum)]
pub enum NutrientGoalRecord {
    Minimum { target: f64 },
    Budget { target: f64 },
}

pub type GoalProgressRecord = recipebridge::WGoalProgress;
#[uniffi::remote(Enum)]
pub enum GoalProgressRecord {
    Unknown,
    Pending,
    Reached,
    Short { bounds: MeasuredBoundsRecord },
    MayHaveReached,
    ShortAtMost { amount: f64 },
    Left { bounds: MeasuredBoundsRecord },
    LeftAtMost { amount: f64 },
    MayBeOver { left: f64, over: Option<f64> },
    Over { bounds: MeasuredBoundsRecord },
    OverAtLeast { amount: f64 },
}

pub type NutritionProgressRecord = recipebridge::WNutritionProgress;
#[uniffi::remote(Record)]
pub struct NutritionProgressRecord {
    pub solid: f64,
    pub faded: f64,
    pub over: bool,
}

#[uniffi::export]
pub fn measured_bounds_add(
    lhs: MeasuredBoundsRecord,
    rhs: MeasuredBoundsRecord,
) -> MeasuredBoundsRecord {
    recipebridge::measured_bounds_add(lhs, rhs)
}

#[uniffi::export]
pub fn measured_bounds_scale(bounds: MeasuredBoundsRecord, factor: f64) -> MeasuredBoundsRecord {
    recipebridge::measured_bounds_scale(bounds, factor)
}

#[uniffi::export]
pub fn measured_bounds_divide(
    bounds: MeasuredBoundsRecord,
    shares: MeasuredBoundsRecord,
) -> Option<MeasuredBoundsRecord> {
    recipebridge::measured_bounds_divide(bounds, shares)
}

#[uniffi::export]
pub fn measured_factual_bounds(
    estimate: Option<MeasureEstimateRecord>,
) -> Option<MeasuredBoundsRecord> {
    recipebridge::measured_factual_bounds(estimate)
}

#[uniffi::export]
pub fn measured_certain_lower(
    estimate: Option<MeasureEstimateRecord>,
    rough: bool,
    stale: bool,
) -> Option<f64> {
    recipebridge::measured_certain_lower(estimate, rough, stale)
}

#[uniffi::export]
pub fn evaluate_goal_progress(
    estimate: Option<MeasureEstimateRecord>,
    has_missing: bool,
    has_pending: bool,
    goal: NutrientGoalRecord,
) -> GoalProgressRecord {
    recipebridge::evaluate_goal_progress(estimate, has_missing, has_pending, goal)
}

#[uniffi::export]
pub fn nutrition_progress(
    certain: f64,
    possible: f64,
    target: f64,
    budget: bool,
) -> NutritionProgressRecord {
    recipebridge::nutrition_progress(certain, possible, target, budget)
}

#[uniffi::export]
pub fn estimate_qualification(estimate: MeasureEstimateRecord) -> Option<String> {
    recipebridge::estimate_qualification(estimate)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::EstimateCoverage;

    #[test]
    fn measured_amount_ffi_exports_are_wired() {
        let a = MeasuredBoundsRecord {
            lower: 100.0,
            upper: 120.0,
            inferred_zero_count: 1,
            supplement_fdc_ids: vec![1234],
        };
        let b = MeasuredBoundsRecord {
            lower: 50.0,
            upper: 80.0,
            inferred_zero_count: 0,
            supplement_fdc_ids: vec![1234, 5678],
        };
        let sum = measured_bounds_add(a, b);
        assert_eq!((sum.lower, sum.upper), (150.0, 200.0));
        assert_eq!(sum.inferred_zero_count, 1);
        assert_eq!(sum.supplement_fdc_ids, vec![1234, 5678]);

        let est = MeasureEstimateRecord::Complete {
            lower: 550.0,
            upper: Some(700.0),
            coverage: EstimateCoverage {
                covered: 1,
                total: 1,
                ..Default::default()
            },
        };
        assert_eq!(
            measured_certain_lower(Some(est.clone()), false, false),
            Some(550.0)
        );
        assert_eq!(measured_certain_lower(Some(est.clone()), true, false), None);
        assert_eq!(
            evaluate_goal_progress(
                Some(est),
                false,
                false,
                NutrientGoalRecord::Budget { target: 2000.0 }
            ),
            GoalProgressRecord::Left {
                bounds: MeasuredBoundsRecord {
                    lower: 1300.0,
                    upper: 1450.0,
                    inferred_zero_count: 0,
                    supplement_fdc_ids: vec![],
                }
            }
        );
        assert_eq!(
            nutrition_progress(110.0, 125.0, 100.0, true),
            NutritionProgressRecord {
                solid: 1.0,
                faded: 1.0,
                over: true,
            }
        );
    }
}
