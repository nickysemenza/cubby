//! Canonical nutrition/cost estimate arithmetic.
//!
//! TypeScript owns the nutrient catalog and projects records to named entries;
//! scaling and aggregation stay here so recipe, meal, and serving views share
//! one implementation of range and completeness semantics.

use serde::{Deserialize, Serialize};
#[cfg(feature = "wasm")]
use tsify_next::Tsify;
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

fn is_zero(value: &u32) -> bool {
    *value == 0
}

/// Two independent kinds of completeness. `covered`/`total` count contributors
/// (recipe lines, meal entries); `alternatives_*` count the candidate
/// formulations behind those contributors. A fully covered recipe can still
/// rest on one known product out of four, so neither implies the other.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
pub struct WEstimateCoverage {
    pub covered: u32,
    pub total: u32,
    #[serde(rename = "inferredZero", default, skip_serializing_if = "is_zero")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub inferred_zero: u32,
    /// Unique USDA donors for label omissions. Coverage alone cannot distinguish these from printed values.
    #[serde(
        rename = "supplementFdcIds",
        default,
        skip_serializing_if = "Vec::is_empty"
    )]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub supplement_fdc_ids: Vec<u32>,
    /// Distinct formulations with a known value for this measure, summed over
    /// contributors when aggregated.
    #[serde(
        rename = "alternativesCovered",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub alternatives_covered: Option<u32>,
    /// Distinct linked formulations, known or not.
    #[serde(
        rename = "alternativesTotal",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub alternatives_total: Option<u32>,
    /// Arithmetic mean over the known formulations, each weighted once. Absent
    /// when any input is itself a range: a midpoint is a different statistic.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub mean: Option<f64>,
    /// Product that produced the lower endpoint.
    #[serde(
        rename = "lowerProductId",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub lower_product_id: Option<String>,
    /// Product that produced the upper endpoint.
    #[serde(
        rename = "upperProductId",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub upper_product_id: Option<String>,
}

/// The alternative-product half of [`WEstimateCoverage`], carried through the
/// costing engine beside a value before contributor coverage is known.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct AlternativeEvidence {
    pub covered: Option<u32>,
    pub total: Option<u32>,
    pub mean: Option<f64>,
    pub lower_product_id: Option<String>,
    pub upper_product_id: Option<String>,
}

impl AlternativeEvidence {
    /// Evidence for the same value multiplied by an exact factor.
    pub fn scaled(&self, factor: f64) -> Self {
        Self {
            mean: self.mean.map(|mean| mean * factor),
            ..self.clone()
        }
    }
}

impl WEstimateCoverage {
    pub(crate) fn alternatives(&self) -> AlternativeEvidence {
        AlternativeEvidence {
            covered: self.alternatives_covered,
            total: self.alternatives_total,
            mean: self.mean,
            lower_product_id: self.lower_product_id.clone(),
            upper_product_id: self.upper_product_id.clone(),
        }
    }

    pub(crate) fn with_alternatives(self, evidence: AlternativeEvidence) -> Self {
        Self {
            covered: self.covered,
            total: self.total,
            inferred_zero: self.inferred_zero,
            supplement_fdc_ids: self.supplement_fdc_ids,
            alternatives_covered: evidence.covered,
            alternatives_total: evidence.total,
            mean: evidence.mean,
            lower_product_id: evidence.lower_product_id,
            upper_product_id: evidence.upper_product_id,
        }
    }
}

/// The mean a known value contributes to a sum: its recorded mean, or the value
/// itself when it is a point. A range without a mean has none to offer.
pub(crate) fn contributed_mean(lower: f64, upper: Option<f64>, mean: Option<f64>) -> Option<f64> {
    mean.or_else(|| upper.is_none_or(|bound| bound == lower).then_some(lower))
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
#[serde(rename_all = "snake_case")]
pub enum WUnavailableReason {
    NoData,
    YieldMissing,
    Empty,
    NotApplicable,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
#[serde(rename_all = "snake_case")]
pub enum WPendingReason {
    TotalsMissing,
    TotalsStale,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum WMeasureEstimate {
    Complete {
        lower: f64,
        #[cfg_attr(feature = "wasm", tsify(type = "number | null"))]
        upper: Option<f64>,
        coverage: WEstimateCoverage,
    },
    Partial {
        lower: f64,
        #[cfg_attr(feature = "wasm", tsify(type = "number | null"))]
        upper: Option<f64>,
        coverage: WEstimateCoverage,
    },
    Unavailable {
        reason: WUnavailableReason,
        // Present whenever the aggregate saw at least one contributor (always
        // `covered: 0`); absent for `Empty` and legacy rows persisted before it
        // existed. Lets callers count "0 of N priced" without a known total.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "wasm", tsify(optional))]
        coverage: Option<WEstimateCoverage>,
    },
    Pending {
        reason: WPendingReason,
    },
}

impl WMeasureEstimate {
    pub(crate) fn supplements(&self) -> &[u32] {
        match self {
            Self::Complete { coverage, .. } | Self::Partial { coverage, .. } => {
                &coverage.supplement_fdc_ids
            }
            _ => &[],
        }
    }
    pub(crate) fn with_supplements(mut self, ids: Option<&Vec<u32>>) -> Self {
        if let (Some(ids), Self::Complete { coverage, .. } | Self::Partial { coverage, .. }) =
            (ids, &mut self)
        {
            coverage.supplement_fdc_ids.clone_from(ids);
        }
        self
    }
    pub(crate) fn inferred_zero_count(&self) -> u32 {
        match self {
            Self::Complete { coverage, .. } | Self::Partial { coverage, .. } => {
                coverage.inferred_zero
            }
            _ => 0,
        }
    }
    pub(crate) fn with_inferred_zero(mut self, count: u32) -> Self {
        match &mut self {
            Self::Complete { coverage, .. } | Self::Partial { coverage, .. } => {
                coverage.inferred_zero = count
            }
            _ => {}
        }
        self
    }

    pub(crate) fn with_alternatives(mut self, evidence: AlternativeEvidence) -> Self {
        match &mut self {
            Self::Complete { coverage, .. } | Self::Partial { coverage, .. } => {
                *coverage = std::mem::take(coverage).with_alternatives(evidence);
            }
            _ => {}
        }
        self
    }

    pub(crate) fn known(lower: f64, upper: Option<f64>, covered: bool, total: u32) -> Self {
        let coverage = WEstimateCoverage {
            covered: u32::from(covered),
            total,
            ..Default::default()
        };
        if covered {
            Self::Complete {
                lower,
                upper,
                coverage,
            }
        } else {
            Self::Partial {
                lower,
                upper,
                coverage,
            }
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
pub struct WNamedEstimate {
    pub code: String,
    pub estimate: WMeasureEstimate,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
pub struct WNutritionTotals {
    pub cost: WMeasureEstimate,
    pub nutrition: Vec<WNamedEstimate>,
}

#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
#[serde(transparent)]
pub struct WMeasureEstimates(pub Vec<WMeasureEstimate>);

#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
#[serde(transparent)]
pub struct WNamedEstimates(pub Vec<WNamedEstimate>);

#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
#[serde(transparent)]
pub struct WNutritionTotalsList(pub Vec<WNutritionTotals>);

fn add_count(total: &mut u32, value: u32) {
    *total = total.saturating_add(value);
}

fn add_optional_count(total: &mut Option<u32>, value: Option<u32>) {
    if let Some(value) = value {
        *total = Some(total.unwrap_or(0).saturating_add(value));
    }
}

pub(crate) fn scale_estimate_impl(
    estimate: &WMeasureEstimate,
    lower_factor: f64,
    upper_factor: Option<f64>,
) -> WMeasureEstimate {
    let exact_factor = upper_factor.is_none_or(|factor| factor == lower_factor);
    let scale_known = |lower: f64, upper: Option<f64>, coverage: &WEstimateCoverage| {
        let scaled_lower = lower * lower_factor;
        let scaled_upper = match (upper, upper_factor) {
            (Some(value), factor) => Some(value * factor.unwrap_or(lower_factor)),
            (None, Some(factor)) if factor != lower_factor => Some(lower * factor),
            _ => None,
        };
        // An uncertain factor has no single multiplier, so it leaves no mean.
        let coverage = WEstimateCoverage {
            mean: coverage
                .mean
                .filter(|_| exact_factor)
                .map(|mean| mean * lower_factor),
            ..coverage.clone()
        };
        (scaled_lower, scaled_upper, coverage)
    };

    match estimate {
        WMeasureEstimate::Complete {
            lower,
            upper,
            coverage,
        } => {
            let (lower, upper, coverage) = scale_known(*lower, *upper, coverage);
            WMeasureEstimate::Complete {
                lower,
                upper,
                coverage,
            }
        }
        WMeasureEstimate::Partial {
            lower,
            upper,
            coverage,
        } => {
            let (lower, upper, coverage) = scale_known(*lower, *upper, coverage);
            WMeasureEstimate::Partial {
                lower,
                upper,
                coverage,
            }
        }
        other => other.clone(),
    }
}

pub(crate) fn aggregate_estimates_impl(entries: &[WMeasureEstimate]) -> WMeasureEstimate {
    if entries.is_empty() {
        return WMeasureEstimate::Unavailable {
            reason: WUnavailableReason::Empty,
            coverage: None,
        };
    }

    let mut lower = 0.0;
    let mut upper = 0.0;
    let mut any_upper = false;
    let mut covered = 0_u32;
    let mut inferred_zero = 0_u32;
    let mut supplements = std::collections::BTreeSet::<u32>::new();
    let mut total = 0_u32;
    let mut known_count = 0_u32;
    let mut incomplete = false;
    let mut pending_reason = None;
    let mut unavailable_reason = None;
    let mut alternatives_covered = None;
    let mut alternatives_total = None;
    // `None` once any known contributor is a range without its own mean.
    let mut mean = Some(0.0);
    // All-point sums stay bare: their mean is the value itself.
    let mut any_mean = false;
    let mut sole_coverage: Option<&WEstimateCoverage> = None;

    for entry in entries {
        if let WMeasureEstimate::Complete { coverage, .. }
        | WMeasureEstimate::Partial { coverage, .. }
        | WMeasureEstimate::Unavailable {
            coverage: Some(coverage),
            ..
        } = entry
        {
            add_optional_count(&mut alternatives_covered, coverage.alternatives_covered);
            add_optional_count(&mut alternatives_total, coverage.alternatives_total);
        }
        match entry {
            WMeasureEstimate::Complete {
                lower: value,
                upper: bound,
                coverage,
            }
            | WMeasureEstimate::Partial {
                lower: value,
                upper: bound,
                coverage,
            } => {
                known_count = known_count.saturating_add(1);
                incomplete |= matches!(entry, WMeasureEstimate::Partial { .. });
                lower += value;
                upper += bound.unwrap_or(*value);
                any_upper |= bound.is_some();
                any_mean |= coverage.mean.is_some();
                mean = mean
                    .zip(contributed_mean(*value, *bound, coverage.mean))
                    .map(|(sum, contribution)| sum + contribution);
                if known_count == 1 {
                    sole_coverage = Some(coverage);
                }
                add_count(&mut covered, coverage.covered);
                add_count(&mut inferred_zero, coverage.inferred_zero);
                supplements.extend(&coverage.supplement_fdc_ids);
                add_count(&mut total, coverage.total);
            }
            WMeasureEstimate::Pending { reason } => {
                incomplete = true;
                add_count(&mut total, 1);
                pending_reason = Some(match (pending_reason, reason) {
                    (Some(WPendingReason::TotalsMissing), _)
                    | (_, WPendingReason::TotalsMissing) => WPendingReason::TotalsMissing,
                    _ => WPendingReason::TotalsStale,
                });
            }
            WMeasureEstimate::Unavailable {
                reason: WUnavailableReason::NotApplicable,
                ..
            } => {}
            WMeasureEstimate::Unavailable { reason, coverage } => {
                incomplete = true;
                add_count(&mut total, coverage.as_ref().map_or(1, |c| c.total));
                unavailable_reason = Some(match (unavailable_reason, reason) {
                    (None, reason) => *reason,
                    (Some(current), reason) if current == *reason => current,
                    _ => WUnavailableReason::NoData,
                });
            }
        }
    }

    if known_count > 0 {
        let upper = any_upper.then_some(upper);
        // A sum's endpoint belongs to one product only when one contributor
        // supplied the whole value.
        let (lower_product_id, upper_product_id) = match sole_coverage {
            Some(c) if known_count == 1 => (c.lower_product_id.clone(), c.upper_product_id.clone()),
            _ => (None, None),
        };
        let coverage = WEstimateCoverage {
            covered,
            total,
            inferred_zero,
            supplement_fdc_ids: supplements.into_iter().collect(),
            alternatives_covered,
            alternatives_total,
            mean: mean.filter(|_| any_mean),
            lower_product_id,
            upper_product_id,
        };
        if incomplete || covered < total {
            WMeasureEstimate::Partial {
                lower,
                upper,
                coverage,
            }
        } else {
            WMeasureEstimate::Complete {
                lower,
                upper,
                coverage,
            }
        }
    } else if let Some(reason) = pending_reason {
        WMeasureEstimate::Pending { reason }
    } else {
        WMeasureEstimate::Unavailable {
            reason: unavailable_reason.unwrap_or(WUnavailableReason::NotApplicable),
            coverage: (total > 0).then(|| WEstimateCoverage {
                total,
                alternatives_covered,
                alternatives_total,
                ..Default::default()
            }),
        }
    }
}

fn scale_named_estimates(
    entries: &[WNamedEstimate],
    lower_factor: f64,
    upper_factor: Option<f64>,
) -> Vec<WNamedEstimate> {
    entries
        .iter()
        .map(|entry| WNamedEstimate {
            code: entry.code.clone(),
            estimate: scale_estimate_impl(&entry.estimate, lower_factor, upper_factor),
        })
        .collect()
}

pub(crate) fn scale_totals_impl(
    totals: &WNutritionTotals,
    lower_factor: f64,
    upper_factor: Option<f64>,
) -> WNutritionTotals {
    WNutritionTotals {
        cost: scale_estimate_impl(&totals.cost, lower_factor, upper_factor),
        nutrition: scale_named_estimates(&totals.nutrition, lower_factor, upper_factor),
    }
}

#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn scale_estimate(
    estimate: WMeasureEstimate,
    lower_factor: f64,
    upper_factor: Option<f64>,
) -> WMeasureEstimate {
    scale_estimate_impl(&estimate, lower_factor, upper_factor)
}

#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn aggregate_estimates(entries: WMeasureEstimates) -> WMeasureEstimate {
    aggregate_estimates_impl(&entries.0)
}

#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn scale_nutrition_totals(
    totals: WNutritionTotals,
    lower_factor: f64,
    upper_factor: Option<f64>,
) -> WNutritionTotals {
    scale_totals_impl(&totals, lower_factor, upper_factor)
}

#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn scale_nutrition_estimates(
    entries: WNamedEstimates,
    lower_factor: f64,
    upper_factor: Option<f64>,
) -> WNamedEstimates {
    WNamedEstimates(scale_named_estimates(
        &entries.0,
        lower_factor,
        upper_factor,
    ))
}

#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn aggregate_nutrition_totals(entries: WNutritionTotalsList) -> WNutritionTotals {
    let cost = aggregate_estimates_impl(
        &entries
            .0
            .iter()
            .map(|entry| entry.cost.clone())
            .collect::<Vec<_>>(),
    );
    let codes = entries
        .0
        .iter()
        .flat_map(|totals| totals.nutrition.iter().map(|entry| entry.code.clone()))
        .fold(Vec::<String>::new(), |mut codes, code| {
            if !codes.contains(&code) {
                codes.push(code);
            }
            codes
        });
    let nutrition = codes
        .into_iter()
        .map(|code| {
            let estimates = entries
                .0
                .iter()
                .filter_map(|totals| {
                    totals
                        .nutrition
                        .iter()
                        .find(|entry| entry.code == code)
                        .map(|entry| entry.estimate.clone())
                })
                .collect::<Vec<_>>();
            WNamedEstimate {
                code,
                estimate: aggregate_estimates_impl(&estimates),
            }
        })
        .collect();
    WNutritionTotals { cost, nutrition }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn complete(lower: f64, upper: Option<f64>) -> WMeasureEstimate {
        WMeasureEstimate::Complete {
            lower,
            upper,
            coverage: WEstimateCoverage {
                covered: 1,
                total: 1,
                ..Default::default()
            },
        }
    }

    #[test]
    fn scales_both_ends_of_a_range() {
        assert_eq!(
            scale_estimate_impl(&complete(10.0, Some(12.0)), 2.0, Some(3.0)),
            WMeasureEstimate::Complete {
                lower: 20.0,
                upper: Some(36.0),
                coverage: WEstimateCoverage {
                    covered: 1,
                    total: 1,
                    ..Default::default()
                }
            }
        );
    }

    #[test]
    fn known_plus_pending_is_a_partial_known_sum() {
        assert_eq!(
            aggregate_estimates_impl(&[
                complete(4.0, None),
                WMeasureEstimate::Pending {
                    reason: WPendingReason::TotalsStale
                }
            ]),
            WMeasureEstimate::Partial {
                lower: 4.0,
                upper: None,
                coverage: WEstimateCoverage {
                    covered: 1,
                    total: 2,
                    ..Default::default()
                }
            }
        );
    }

    #[test]
    fn nested_partial_keeps_its_zero_coverage_and_known_subtotal() {
        assert_eq!(
            aggregate_estimates_impl(&[
                WMeasureEstimate::Partial {
                    lower: 5.0,
                    upper: None,
                    coverage: WEstimateCoverage {
                        covered: 0,
                        total: 1,
                        ..Default::default()
                    },
                },
                WMeasureEstimate::Pending {
                    reason: WPendingReason::TotalsStale,
                },
            ]),
            WMeasureEstimate::Partial {
                lower: 5.0,
                upper: None,
                coverage: WEstimateCoverage {
                    covered: 0,
                    total: 2,
                    ..Default::default()
                },
            }
        );
    }

    #[test]
    fn pending_entries_stay_pending_without_known_values() {
        assert_eq!(
            aggregate_estimates_impl(&[
                WMeasureEstimate::Unavailable {
                    reason: WUnavailableReason::NoData,
                    coverage: None,
                },
                WMeasureEstimate::Pending {
                    reason: WPendingReason::TotalsMissing
                }
            ]),
            WMeasureEstimate::Pending {
                reason: WPendingReason::TotalsMissing
            }
        );
    }

    #[test]
    fn empty_aggregate_is_distinct_from_no_data() {
        assert_eq!(
            aggregate_estimates_impl(&[]),
            WMeasureEstimate::Unavailable {
                reason: WUnavailableReason::Empty,
                coverage: None,
            }
        );
    }

    fn unavailable(reason: WUnavailableReason) -> WMeasureEstimate {
        WMeasureEstimate::Unavailable {
            reason,
            coverage: None,
        }
    }

    #[test]
    fn all_unavailable_lines_report_zero_coverage() {
        assert_eq!(
            aggregate_estimates_impl(&[
                unavailable(WUnavailableReason::NoData),
                unavailable(WUnavailableReason::NoData),
                unavailable(WUnavailableReason::NoData),
            ]),
            WMeasureEstimate::Unavailable {
                reason: WUnavailableReason::NoData,
                coverage: Some(WEstimateCoverage {
                    covered: 0,
                    total: 3,
                    ..Default::default()
                }),
            }
        );
    }

    #[test]
    fn mixed_unavailable_reasons_collapse_to_no_data_with_coverage() {
        assert_eq!(
            aggregate_estimates_impl(&[
                unavailable(WUnavailableReason::YieldMissing),
                unavailable(WUnavailableReason::NoData),
            ]),
            WMeasureEstimate::Unavailable {
                reason: WUnavailableReason::NoData,
                coverage: Some(WEstimateCoverage {
                    covered: 0,
                    total: 2,
                    ..Default::default()
                }),
            }
        );
    }

    #[test]
    fn nested_unavailable_contributes_its_contributor_count() {
        assert_eq!(
            aggregate_estimates_impl(&[
                WMeasureEstimate::Unavailable {
                    reason: WUnavailableReason::NoData,
                    coverage: Some(WEstimateCoverage {
                        covered: 0,
                        total: 3,
                        ..Default::default()
                    }),
                },
                unavailable(WUnavailableReason::NoData),
            ]),
            WMeasureEstimate::Unavailable {
                reason: WUnavailableReason::NoData,
                coverage: Some(WEstimateCoverage {
                    covered: 0,
                    total: 4,
                    ..Default::default()
                }),
            }
        );
    }
    #[test]
    fn inferred_zero_coverage_survives_scaling_and_aggregation() {
        let inferred: WMeasureEstimate = serde_json::from_value(serde_json::json!({
            "status": "complete", "lower": 0.0, "upper": null,
            "coverage": { "covered": 1, "total": 1, "inferredZero": 1 }
        }))
        .unwrap();
        let scaled = scale_estimate_impl(&inferred, 2.0, None);
        let aggregate =
            aggregate_estimates_impl(&[scaled, WMeasureEstimate::known(5.0, None, true, 1)]);
        let value = serde_json::to_value(aggregate).unwrap();
        assert_eq!(value["coverage"]["inferredZero"], 1);
        assert_eq!(value["coverage"]["covered"], 2);
        assert_eq!(value["lower"], 5.0);
    }

    #[test]
    fn nutrient_opt_out_does_not_reduce_coverage() {
        let opt_out: WMeasureEstimate = serde_json::from_value(serde_json::json!({
            "status":"unavailable", "reason":"not_applicable"
        }))
        .unwrap();
        let total = aggregate_estimates_impl(&[
            opt_out.clone(),
            WMeasureEstimate::known(2.0, None, true, 1),
        ]);
        assert_eq!(total, WMeasureEstimate::known(2.0, None, true, 1));
        assert_eq!(
            aggregate_estimates_impl(std::slice::from_ref(&opt_out)),
            opt_out
        );
    }
}
