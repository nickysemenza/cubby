//! Interval arithmetic, evidence qualification, goal assessment, and
//! boundary-aware range formatting for `MeasuredAmount`, shared by web
//! (`meal-measurement.ts`, `diary-model.ts`, `nutrition-progress.ts`) and
//! native Apple (`MeasuredAmount.swift`, `MeasuredAmountText.swift`).

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
#[cfg(feature = "wasm")]
use tsify_next::Tsify;
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

use crate::display_format::{format_count, format_number, round_half_away};
use crate::{WEstimateCoverage, WMeasureEstimate, WPendingReason, WUnavailableReason};

/// The two ends of a known measurement. A single reported figure has equal ends.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
#[serde(rename_all = "camelCase")]
pub struct WMeasuredBounds {
    pub lower: f64,
    pub upper: f64,
    #[serde(default)]
    pub inferred_zero_count: u32,
    #[serde(default)]
    pub supplement_fdc_ids: Vec<u32>,
}

impl WMeasuredBounds {
    pub fn point(value: f64) -> Self {
        Self {
            lower: value,
            upper: value,
            inferred_zero_count: 0,
            supplement_fdc_ids: Vec::new(),
        }
    }

    pub fn new(
        lower: f64,
        upper: Option<f64>,
        inferred_zero_count: u32,
        supplement_fdc_ids: Vec<u32>,
    ) -> Self {
        let high = upper.unwrap_or(lower);
        Self {
            lower: lower.min(high),
            upper: lower.max(high),
            inferred_zero_count,
            supplement_fdc_ids,
        }
    }
}

/// Add two known bounds, summing endpoints and inferred-zero counts and merging
/// sorted unique USDA supplement FDC IDs.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn measured_bounds_add(lhs: WMeasuredBounds, rhs: WMeasuredBounds) -> WMeasuredBounds {
    let supplements: BTreeSet<u32> = lhs
        .supplement_fdc_ids
        .into_iter()
        .chain(rhs.supplement_fdc_ids)
        .collect();
    WMeasuredBounds::new(
        lhs.lower + rhs.lower,
        Some(lhs.upper + rhs.upper),
        lhs.inferred_zero_count
            .saturating_add(rhs.inferred_zero_count),
        supplements.into_iter().collect(),
    )
}

/// Scale known bounds by a scalar factor, keeping `lower <= upper` even for
/// negative factors.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn measured_bounds_scale(bounds: WMeasuredBounds, factor: f64) -> WMeasuredBounds {
    WMeasuredBounds::new(
        bounds.lower * factor,
        Some(bounds.upper * factor),
        bounds.inferred_zero_count,
        bounds.supplement_fdc_ids,
    )
}

/// Divide known bounds by a ranged share count: the low end is the small total
/// over many shares. Returns `None` when a share count could be zero or non-finite.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn measured_bounds_divide(
    bounds: WMeasuredBounds,
    shares: WMeasuredBounds,
) -> Option<WMeasuredBounds> {
    if shares.lower <= 0.0 || !shares.upper.is_finite() {
        return None;
    }
    Some(WMeasuredBounds::new(
        bounds.lower / shares.upper,
        Some(bounds.upper / shares.lower),
        bounds.inferred_zero_count,
        bounds.supplement_fdc_ids,
    ))
}

fn estimate_coverage(estimate: &WMeasureEstimate) -> Option<&WEstimateCoverage> {
    match estimate {
        WMeasureEstimate::Complete { coverage, .. }
        | WMeasureEstimate::Partial { coverage, .. } => Some(coverage),
        WMeasureEstimate::Unavailable { coverage, .. } => coverage.as_ref(),
        WMeasureEstimate::Pending { .. } => None,
    }
}

/// True when the estimate's underlying alternative formulations are only
/// partially covered (`alternatives_covered < alternatives_total`).
pub fn estimate_has_missing_alternatives(estimate: &WMeasureEstimate) -> bool {
    let Some(coverage) = estimate_coverage(estimate) else {
        return false;
    };
    matches!(
        (coverage.alternatives_covered, coverage.alternatives_total),
        (Some(covered), Some(total)) if covered < total
    )
}

fn estimate_has_supplements(estimate: &WMeasureEstimate) -> bool {
    match estimate {
        WMeasureEstimate::Complete { coverage, .. }
        | WMeasureEstimate::Partial { coverage, .. } => !coverage.supplement_fdc_ids.is_empty(),
        _ => false,
    }
}

/// Evidence that can contribute to the confirmed lower bound of an intake.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn intake_supports_goals(estimate: WMeasureEstimate, rough: bool, stale: bool) -> bool {
    !rough
        && !stale
        && !estimate_has_missing_alternatives(&estimate)
        && !estimate_has_supplements(&estimate)
}

/// Known bounds when neither a proxy formulation nor a USDA supplement clouds
/// the figure. `None` input represents empty intake (exact zero).
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn measured_factual_bounds(estimate: Option<WMeasureEstimate>) -> Option<WMeasuredBounds> {
    let Some(estimate) = estimate else {
        return Some(WMeasuredBounds::point(0.0));
    };
    if estimate_has_missing_alternatives(&estimate) {
        return None;
    }
    match estimate {
        WMeasureEstimate::Complete {
            lower,
            upper,
            coverage,
        }
        | WMeasureEstimate::Partial {
            lower,
            upper,
            coverage,
        } => {
            if !coverage.supplement_fdc_ids.is_empty() {
                return None;
            }
            Some(WMeasuredBounds::new(
                lower,
                upper,
                coverage.inferred_zero,
                Vec::new(),
            ))
        }
        WMeasureEstimate::Unavailable { .. } | WMeasureEstimate::Pending { .. } => None,
    }
}

/// Confirmed lower bound of an intake, excluding rough, stale, proxy, and
/// USDA-supplemented foods. `None` estimate represents empty intake (`0.0`).
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn measured_certain_lower(
    estimate: Option<WMeasureEstimate>,
    rough: bool,
    stale: bool,
) -> Option<f64> {
    if rough || stale {
        return None;
    }
    measured_factual_bounds(estimate).map(|bounds| bounds.lower)
}

/// Bounds read by automatic balancing decisions: only when every contributor is
/// complete with no missing alternatives or USDA supplements.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
pub struct WSupportedBounds {
    pub lower: f64,
    #[cfg_attr(feature = "wasm", tsify(type = "number | null"))]
    pub upper: Option<f64>,
}

/// Automatic decisions read bounds only when every contributor is known; a
/// proxy or USDA supplement bounds nothing.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn supported_nutrition_bounds(estimate: WMeasureEstimate) -> Option<WSupportedBounds> {
    if estimate_has_missing_alternatives(&estimate) {
        return None;
    }
    match estimate {
        WMeasureEstimate::Complete {
            lower,
            upper,
            coverage,
        } if coverage.supplement_fdc_ids.is_empty() => Some(WSupportedBounds { lower, upper }),
        _ => None,
    }
}

/// Solid/faded fill fractions and over-budget flag for a daily progress bar,
/// pinned by `packages/schemas/golden-vectors/nutrition-progress.json`.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
pub struct WNutritionProgress {
    pub solid: f64,
    pub faded: f64,
    pub over: bool,
}

#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn nutrition_progress(
    certain: f64,
    possible: f64,
    target: f64,
    budget: bool,
) -> WNutritionProgress {
    let fraction = |value: f64| {
        if target > 0.0 {
            (value / target).clamp(0.0, 1.0)
        } else {
            0.0
        }
    };
    WNutritionProgress {
        solid: fraction(certain),
        faded: fraction(certain.max(possible)),
        over: target > 0.0 && budget && certain > target,
    }
}

/// A daily target and which side of it counts as success (native `NutrientGoal`).
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WNutrientGoal {
    Minimum { target: f64 },
    Budget { target: f64 },
}

/// Native `GoalProgress` outcome computed on unrounded interval bounds.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WGoalProgress {
    Unknown,
    Pending,
    Reached,
    Short { bounds: WMeasuredBounds },
    MayHaveReached,
    ShortAtMost { amount: f64 },
    Left { bounds: WMeasuredBounds },
    LeftAtMost { amount: f64 },
    MayBeOver { left: f64, over: Option<f64> },
    Over { bounds: WMeasuredBounds },
    OverAtLeast { amount: f64 },
}

/// Evaluate an intake's interval against a minimum or budget goal.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn evaluate_goal_progress(
    estimate: Option<WMeasureEstimate>,
    has_missing: bool,
    has_pending: bool,
    goal: WNutrientGoal,
) -> WGoalProgress {
    let is_known_bounds = matches!(
        estimate,
        Some(WMeasureEstimate::Complete { .. } | WMeasureEstimate::Partial { .. })
    );
    let is_partial_variant = matches!(estimate, Some(WMeasureEstimate::Partial { .. }));
    let Some(total) = measured_factual_bounds(estimate) else {
        return if has_pending {
            WGoalProgress::Pending
        } else {
            WGoalProgress::Unknown
        };
    };
    // Because `measured_factual_bounds` already rejected proxies, partiality is
    // determined strictly by whether a known measurement is partial or has missing/pending parts.
    let is_partial = is_known_bounds && (has_missing || has_pending || is_partial_variant);

    match goal {
        WNutrientGoal::Minimum { target } => {
            let remaining = WMeasuredBounds::new(
                target - total.upper,
                Some(target - total.lower),
                0,
                Vec::new(),
            );
            if total.lower >= target {
                WGoalProgress::Reached
            } else if total.upper >= target {
                WGoalProgress::MayHaveReached
            } else if is_partial {
                WGoalProgress::ShortAtMost {
                    amount: remaining.upper,
                }
            } else {
                WGoalProgress::Short { bounds: remaining }
            }
        }
        WNutrientGoal::Budget { target } => {
            let remaining = WMeasuredBounds::new(
                target - total.upper,
                Some(target - total.lower),
                0,
                Vec::new(),
            );
            if total.lower > target {
                if is_partial {
                    WGoalProgress::OverAtLeast {
                        amount: total.lower - target,
                    }
                } else {
                    WGoalProgress::Over {
                        bounds: WMeasuredBounds::new(
                            total.lower - target,
                            Some(total.upper - target),
                            0,
                            Vec::new(),
                        ),
                    }
                }
            } else if total.upper > target {
                WGoalProgress::MayBeOver {
                    left: remaining.upper,
                    over: (!is_partial).then_some(total.upper - target),
                }
            } else if is_partial {
                WGoalProgress::LeftAtMost {
                    amount: remaining.upper,
                }
            } else {
                WGoalProgress::Left { bounds: remaining }
            }
        }
    }
}

/// Qualification note for one estimate (`"Stale"`, `"Proxy 1/4"`,
/// `"Known subtotal"`, `"Includes USDA estimate · FDC 1234"`), or `None` when
/// completely unqualified.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn estimate_qualification(estimate: WMeasureEstimate) -> Option<String> {
    match &estimate {
        WMeasureEstimate::Pending { reason } => Some(
            match reason {
                WPendingReason::TotalsStale => "Stale",
                WPendingReason::TotalsMissing => "Pending",
            }
            .to_string(),
        ),
        WMeasureEstimate::Unavailable { reason, .. } => Some(
            match reason {
                WUnavailableReason::Empty => "Nothing logged",
                WUnavailableReason::NotApplicable => "Not applicable",
                WUnavailableReason::YieldMissing => "Yield missing",
                WUnavailableReason::NoData => "No data",
            }
            .to_string(),
        ),
        WMeasureEstimate::Complete { coverage, .. }
        | WMeasureEstimate::Partial { coverage, .. } => {
            let mut notes = Vec::new();
            if let (Some(covered), Some(total)) =
                (coverage.alternatives_covered, coverage.alternatives_total)
                && covered < total
            {
                let label = if covered == 1 { "Proxy" } else { "Coverage" };
                notes.push(format!("{label} {covered}/{total}"));
            }
            if matches!(estimate, WMeasureEstimate::Partial { .. }) && notes.is_empty() {
                notes.push("Known subtotal".to_string());
            }
            if coverage.inferred_zero > 0 {
                notes.push("Includes inferred zero".to_string());
            }
            if !coverage.supplement_fdc_ids.is_empty() {
                let ids: Vec<String> = coverage
                    .supplement_fdc_ids
                    .iter()
                    .map(u32::to_string)
                    .collect();
                notes.push(format!("Includes USDA estimate · FDC {}", ids.join(", ")));
            }
            if notes.is_empty() {
                None
            } else {
                Some(notes.join(" · "))
            }
        }
    }
}

/// Text + accessible spoken text pair.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
pub struct WSpokenText {
    pub text: String,
    pub spoken: String,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
#[serde(rename_all = "lowercase")]
pub enum WMealEstimateKind {
    Kcal,
    Macro,
}

fn to_fixed_f64(value: f64, places: u32) -> f64 {
    if !value.is_finite() {
        return value;
    }
    let (int, frac) = round_half_away(value.abs(), places as usize);
    let mut text = String::with_capacity(int.len() + frac.len() + 2);
    if value.is_sign_negative() {
        text.push('-');
    }
    text.push_str(&int);
    if !frac.is_empty() {
        text.push('.');
        text.push_str(&frac);
    }
    text.parse::<f64>().unwrap_or(value)
}

fn numeric_sign(value: f64) -> i8 {
    if value > 0.0 {
        1
    } else if value < 0.0 {
        -1
    } else {
        0
    }
}

fn amount_precision(values: [f64; 2], mut places: u32, boundary: Option<f64>) -> u32 {
    let Some(boundary) = boundary else {
        return places;
    };
    while places < 20 {
        let rounded_boundary = to_fixed_f64(boundary, places);
        let boundary_changed = rounded_boundary != boundary;
        let side_changed = values.into_iter().any(|value| {
            numeric_sign(value - boundary)
                != numeric_sign(to_fixed_f64(value, places) - rounded_boundary)
        });
        if !boundary_changed && !side_changed {
            break;
        }
        places += 1;
    }
    places
}

/// Format a numeric range with boundary-preserving decimal precision, `<threshold`
/// for tiny non-zero amounts, and `≈` when two distinct ends collapse visually.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn amount_range(lower: f64, upper: f64, places: u32, boundary: Option<f64>) -> WSpokenText {
    let places = places.min(20);
    let precision = amount_precision([lower, upper], places, boundary);
    let format = |value: f64| -> String {
        if let Some(boundary) = boundary
            && value != boundary
            && precision == 20
            && to_fixed_f64(value, precision) == to_fixed_f64(boundary, precision)
        {
            return format_number(value);
        }
        if value != 0.0 && to_fixed_f64(value, precision) == 0.0 {
            let sign = if value < 0.0 { "-" } else { "" };
            let threshold = format_count(10_f64.powi(-(precision as i32)), precision);
            return format!("{sign}<{threshold}");
        }
        format_count(value, precision)
    };
    let low = format(lower);
    let high = format(upper);
    if lower == upper {
        return WSpokenText {
            spoken: low.replace('<', "less than "),
            text: low,
        };
    }
    if low == high {
        if low.contains('<') {
            return WSpokenText {
                spoken: low.replace('<', "less than "),
                text: low,
            };
        }
        return WSpokenText {
            text: format!("≈{low}"),
            spoken: format!("approximately {low}"),
        };
    }
    WSpokenText {
        text: format!("{low}–{high}"),
        spoken: format!(
            "{} to {}",
            low.replace('<', "less than "),
            high.replace('<', "less than ")
        ),
    }
}

/// Web `assessMealGoal` evidence input.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
#[serde(rename_all = "camelCase")]
pub struct WIntakeEvidence {
    pub fully_supported: bool,
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(type = "number | null"))]
    pub supported_lower: Option<f64>,
}

/// Web `GoalAssessment["headroom"]`.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
pub struct WGoalHeadroom {
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(type = "number | null"))]
    pub lower: Option<f64>,
    pub upper: f64,
}

/// Web `GoalAssessment["status"]`.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
pub enum WMealGoalStatus {
    #[serde(rename = "Goal reached")]
    GoalReached,
    #[serde(rename = "Below goal")]
    BelowGoal,
    #[serde(rename = "May have reached goal")]
    MayHaveReachedGoal,
    #[serde(rename = "Goal status uncertain")]
    GoalStatusUncertain,
}

/// Web `GoalAssessment`.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
pub struct WMealGoalAssessment {
    pub status: WMealGoalStatus,
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(type = "WGoalHeadroom | null"))]
    pub headroom: Option<WGoalHeadroom>,
}

/// Assess an estimate against a target with explicit intake evidence.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn assess_meal_goal(
    estimate: WMeasureEstimate,
    target: f64,
    evidence: WIntakeEvidence,
) -> WMealGoalAssessment {
    let missing_alts = estimate_has_missing_alternatives(&estimate);
    if let WMeasureEstimate::Complete {
        lower,
        upper,
        coverage,
    } = estimate
        && evidence.fully_supported
        && coverage.supplement_fdc_ids.is_empty()
        && !missing_alts
    {
        let high = upper.unwrap_or(lower);
        let status = if lower >= target {
            WMealGoalStatus::GoalReached
        } else if high < target {
            WMealGoalStatus::BelowGoal
        } else {
            WMealGoalStatus::MayHaveReachedGoal
        };
        return WMealGoalAssessment {
            status,
            headroom: Some(WGoalHeadroom {
                lower: Some(target - high),
                upper: target - lower,
            }),
        };
    }

    let lower = evidence.supported_lower;
    WMealGoalAssessment {
        status: match lower {
            Some(value) if value >= target => WMealGoalStatus::GoalReached,
            _ => WMealGoalStatus::GoalStatusUncertain,
        },
        headroom: lower.map(|value| WGoalHeadroom {
            lower: None,
            upper: target - value,
        }),
    }
}

/// Human-readable headroom phrase (`"1,300–1,450 kcal left"`,
/// `"100–200 kcal over"`, `"0.02 g over to 0.02 g left"`).
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn headroom_text(headroom: WGoalHeadroom, kind: WMealEstimateKind, unit: &str) -> String {
    let precision = match kind {
        WMealEstimateKind::Kcal => 0,
        WMealEstimateKind::Macro => 1,
    };
    let fmt = |low: f64, high: f64| amount_range(low, high, precision, Some(0.0)).text;
    let upper = headroom.upper;
    let Some(lower) = headroom.lower else {
        return if upper < 0.0 {
            format!("At least {} {unit} over", fmt(-upper, -upper))
        } else {
            format!("Up to {} {unit} left", fmt(upper, upper))
        };
    };
    if lower == 0.0 && upper == 0.0 {
        return format!("0 {unit} left");
    }
    if upper <= 0.0 {
        return format!("{} {unit} over", fmt(-upper, -lower));
    }
    if lower >= 0.0 {
        return format!("{} {unit} left", fmt(lower, upper));
    }
    format!(
        "{} {unit} over to {} {unit} left",
        fmt(-lower, -lower),
        fmt(upper, upper)
    )
}

/// Full display and spoken representation of one meal estimate with qualifiers.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn meal_estimate_text(
    estimate: WMeasureEstimate,
    kind: WMealEstimateKind,
    unit: &str,
    target: Option<f64>,
    rough: bool,
    incomplete_alternatives: bool,
) -> WSpokenText {
    let qualification = estimate_qualification(estimate.clone());
    let missing_alts = estimate_has_missing_alternatives(&estimate);
    let (lower, upper, is_partial) = match estimate {
        WMeasureEstimate::Complete { lower, upper, .. } => (lower, upper.unwrap_or(lower), false),
        WMeasureEstimate::Partial { lower, upper, .. } => (lower, upper.unwrap_or(lower), true),
        WMeasureEstimate::Unavailable { .. } | WMeasureEstimate::Pending { .. } => {
            let label = qualification.unwrap_or_else(|| "No data".to_string());
            return WSpokenText {
                spoken: label.clone(),
                text: label,
            };
        }
    };

    let places = match kind {
        WMealEstimateKind::Kcal => 0,
        WMealEstimateKind::Macro => 1,
    };
    let bounds = amount_range(lower, upper, places, target);

    let mut qualifiers: Vec<String> = Vec::new();
    let has_known_subtotal_in_qual = qualification
        .as_deref()
        .is_some_and(|q| q.contains("Known subtotal"));
    if let Some(q) = qualification {
        qualifiers.push(q);
    }
    if is_partial && !has_known_subtotal_in_qual {
        qualifiers.push("Known subtotal".to_string());
    }
    if incomplete_alternatives && !missing_alts {
        qualifiers.push("Includes incomplete source choices".to_string());
    }
    if rough {
        qualifiers.push("Rough estimate".to_string());
    }

    let text_head = format!("{} {unit}", bounds.text).trim().to_string();
    let spoken_unit = match unit {
        "g" => "grams",
        "kcal" => "kilocalories",
        other => other,
    };
    let spoken_head = format!("{} {spoken_unit}", bounds.spoken)
        .trim()
        .to_string();

    let mut text_parts = Vec::with_capacity(1 + qualifiers.len());
    text_parts.push(text_head);
    text_parts.extend(qualifiers.iter().cloned());

    let mut spoken_parts = Vec::with_capacity(1 + qualifiers.len());
    spoken_parts.push(spoken_head);
    spoken_parts.extend(qualifiers);

    WSpokenText {
        text: text_parts.join(" · "),
        spoken: spoken_parts.join(". "),
    }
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

    fn partial(lower: f64, upper: Option<f64>) -> WMeasureEstimate {
        WMeasureEstimate::Partial {
            lower,
            upper,
            coverage: WEstimateCoverage {
                covered: 1,
                total: 2,
                ..Default::default()
            },
        }
    }

    #[derive(Debug, Deserialize)]
    struct ProgressVector {
        label: String,
        certain: f64,
        possible: f64,
        target: f64,
        budget: bool,
        solid: f64,
        faded: f64,
        over: bool,
    }

    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct EvidenceEntry {
        lower: f64,
        upper: Option<f64>,
        rough: Option<bool>,
        stale: Option<bool>,
        alternatives_covered: Option<u32>,
        alternatives_total: Option<u32>,
        supplemented: Option<bool>,
    }

    #[derive(Debug, Deserialize)]
    struct EvidenceVector {
        label: String,
        entries: Vec<EvidenceEntry>,
        certain: f64,
    }

    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct NutritionProgressFixture {
        cases: Vec<ProgressVector>,
        evidence_cases: Vec<EvidenceVector>,
    }

    fn fixture() -> NutritionProgressFixture {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../packages/schemas/golden-vectors/nutrition-progress.json"
        );
        let text = std::fs::read_to_string(path).unwrap();
        serde_json::from_str(&text).unwrap()
    }

    #[test]
    fn nutrition_progress_matches_shared_golden_vectors() {
        let vectors = fixture();
        for case in vectors.cases {
            assert_eq!(
                nutrition_progress(case.certain, case.possible, case.target, case.budget),
                WNutritionProgress {
                    solid: case.solid,
                    faded: case.faded,
                    over: case.over,
                },
                "{}",
                case.label
            );
        }
        for case in vectors.evidence_cases {
            let sum: f64 = case
                .entries
                .into_iter()
                .filter_map(|entry| {
                    let est = WMeasureEstimate::Complete {
                        lower: entry.lower,
                        upper: entry.upper,
                        coverage: WEstimateCoverage {
                            covered: 1,
                            total: 1,
                            alternatives_covered: entry.alternatives_covered,
                            alternatives_total: entry.alternatives_total,
                            supplement_fdc_ids: if entry.supplemented == Some(true) {
                                vec![1]
                            } else {
                                vec![]
                            },
                            ..Default::default()
                        },
                    };
                    measured_certain_lower(
                        Some(est),
                        entry.rough.unwrap_or(false),
                        entry.stale.unwrap_or(false),
                    )
                })
                .sum();
            assert_eq!(sum, case.certain, "{}", case.label);
        }
    }

    #[test]
    fn bounds_interval_arithmetic_handles_add_scale_and_divide() {
        let a = WMeasuredBounds::new(250.0, Some(300.0), 1, vec![200, 100]);
        let b = WMeasuredBounds::new(400.0, Some(300.0), 2, vec![100, 300]);
        assert_eq!(b.lower, 300.0);
        assert_eq!(b.upper, 400.0);
        let sum = measured_bounds_add(a, b);
        assert_eq!(sum.lower, 550.0);
        assert_eq!(sum.upper, 700.0);
        assert_eq!(sum.inferred_zero_count, 3);
        assert_eq!(sum.supplement_fdc_ids, vec![100, 200, 300]);

        let scaled = measured_bounds_scale(sum.clone(), 0.5);
        assert_eq!((scaled.lower, scaled.upper), (275.0, 350.0));

        let divided = measured_bounds_divide(
            WMeasuredBounds::point(1200.0),
            WMeasuredBounds::new(4.0, Some(6.0), 0, vec![]),
        )
        .unwrap();
        assert_eq!((divided.lower, divided.upper), (200.0, 300.0));
        assert_eq!(
            measured_bounds_divide(
                WMeasuredBounds::point(100.0),
                WMeasuredBounds::new(0.0, Some(2.0), 0, vec![])
            ),
            None
        );
    }

    #[test]
    fn goal_progress_matches_budget_and_minimum_rules() {
        let eval =
            |est, missing, pending, goal| evaluate_goal_progress(est, missing, pending, goal);
        assert_eq!(
            eval(
                Some(complete(550.0, Some(700.0))),
                false,
                false,
                WNutrientGoal::Budget { target: 2000.0 }
            ),
            WGoalProgress::Left {
                bounds: WMeasuredBounds::new(1300.0, Some(1450.0), 0, vec![])
            }
        );
        assert_eq!(
            eval(
                Some(partial(550.0, Some(700.0))),
                true,
                false,
                WNutrientGoal::Budget { target: 2000.0 }
            ),
            WGoalProgress::LeftAtMost { amount: 1450.0 }
        );
        assert_eq!(
            eval(
                Some(complete(1900.0, Some(2100.0))),
                false,
                false,
                WNutrientGoal::Budget { target: 2000.0 }
            ),
            WGoalProgress::MayBeOver {
                left: 100.0,
                over: Some(100.0)
            }
        );
        assert_eq!(
            eval(
                Some(partial(1900.0, Some(2100.0))),
                true,
                false,
                WNutrientGoal::Budget { target: 2000.0 }
            ),
            WGoalProgress::MayBeOver {
                left: 100.0,
                over: None
            }
        );
        assert_eq!(
            eval(
                Some(complete(2100.0, Some(2200.0))),
                false,
                false,
                WNutrientGoal::Budget { target: 2000.0 }
            ),
            WGoalProgress::Over {
                bounds: WMeasuredBounds::new(100.0, Some(200.0), 0, vec![])
            }
        );
        assert_eq!(
            eval(
                Some(partial(2100.0, Some(2200.0))),
                true,
                false,
                WNutrientGoal::Budget { target: 2000.0 }
            ),
            WGoalProgress::OverAtLeast { amount: 100.0 }
        );
        assert_eq!(
            eval(
                Some(complete(94.0, Some(106.0))),
                false,
                false,
                WNutrientGoal::Minimum { target: 100.0 }
            ),
            WGoalProgress::MayHaveReached
        );
        assert_eq!(
            eval(
                Some(partial(100.0, Some(110.0))),
                true,
                false,
                WNutrientGoal::Minimum { target: 100.0 }
            ),
            WGoalProgress::Reached
        );
        assert_eq!(
            eval(
                Some(complete(80.0, Some(90.0))),
                false,
                false,
                WNutrientGoal::Minimum { target: 100.0 }
            ),
            WGoalProgress::Short {
                bounds: WMeasuredBounds::new(10.0, Some(20.0), 0, vec![])
            }
        );
        assert_eq!(
            eval(
                Some(partial(80.0, Some(90.0))),
                true,
                false,
                WNutrientGoal::Minimum { target: 100.0 }
            ),
            WGoalProgress::ShortAtMost { amount: 20.0 }
        );
        assert_eq!(
            eval(None, false, false, WNutrientGoal::Budget { target: 2000.0 }),
            WGoalProgress::Left {
                bounds: WMeasuredBounds::point(2000.0)
            }
        );
        assert_eq!(
            eval(
                Some(WMeasureEstimate::Pending {
                    reason: WPendingReason::TotalsMissing
                }),
                false,
                true,
                WNutrientGoal::Budget { target: 2000.0 }
            ),
            WGoalProgress::Pending
        );
        // Direct callers passing `Partial` without setting `has_missing`/`has_pending`
        // must still receive partial-aware goal progress.
        assert_eq!(
            eval(
                Some(partial(550.0, Some(700.0))),
                false,
                false,
                WNutrientGoal::Budget { target: 2000.0 }
            ),
            WGoalProgress::LeftAtMost { amount: 1450.0 }
        );
        assert_eq!(
            eval(
                Some(partial(80.0, Some(90.0))),
                false,
                false,
                WNutrientGoal::Minimum { target: 100.0 }
            ),
            WGoalProgress::ShortAtMost { amount: 20.0 }
        );
    }

    #[test]
    fn amount_range_clamps_huge_places_without_overflow() {
        let clamped = amount_range(1.25, 1.25, u32::MAX, None);
        assert_eq!(clamped.text, "1.25");
        let tiny = amount_range(1e-30, 1e-30, u32::MAX, None);
        assert_eq!(tiny.text, "<0.00000000000000000001");
    }

    #[test]
    fn web_meal_measurement_formatting_and_assessment_parity() {
        let supported = WIntakeEvidence {
            fully_supported: true,
            supported_lower: None,
        };
        let boundary_est = complete(99.98, Some(100.02));
        assert_eq!(
            meal_estimate_text(
                boundary_est.clone(),
                WMealEstimateKind::Macro,
                "g",
                Some(100.0),
                false,
                false
            ),
            WSpokenText {
                text: "99.98–100.02 g".to_string(),
                spoken: "99.98 to 100.02 grams".to_string(),
            }
        );
        let goal = assess_meal_goal(boundary_est, 100.0, supported);
        assert_eq!(goal.status, WMealGoalStatus::MayHaveReachedGoal);
        assert_eq!(
            headroom_text(goal.headroom.unwrap(), WMealEstimateKind::Macro, "g"),
            "0.02 g over to 0.02 g left"
        );

        let normal = assess_meal_goal(complete(550.0, Some(700.0)), 2000.0, supported);
        assert_eq!(
            headroom_text(normal.headroom.unwrap(), WMealEstimateKind::Kcal, "kcal"),
            "1,300–1,450 kcal left"
        );

        let over = assess_meal_goal(complete(2100.0, Some(2200.0)), 2000.0, supported);
        assert_eq!(
            headroom_text(over.headroom.unwrap(), WMealEstimateKind::Kcal, "kcal"),
            "100–200 kcal over"
        );

        assert_eq!(
            amount_range(82.8, 83.2, 0, None),
            WSpokenText {
                text: "≈83".to_string(),
                spoken: "approximately 83".to_string(),
            }
        );
        assert_eq!(amount_range(0.0, 0.0, 1, None).text, "0");
        assert_eq!(amount_range(0.01, 0.01, 1, None).text, "<0.1");

        let usda = WMeasureEstimate::Complete {
            lower: 4.0,
            upper: None,
            coverage: WEstimateCoverage {
                covered: 1,
                total: 1,
                supplement_fdc_ids: vec![1234],
                ..Default::default()
            },
        };
        assert_eq!(
            meal_estimate_text(
                usda.clone(),
                WMealEstimateKind::Macro,
                "g",
                None,
                false,
                false
            )
            .text,
            "4 g · Includes USDA estimate · FDC 1234"
        );
        assert_eq!(supported_nutrition_bounds(usda), None);

        let proxy = WMeasureEstimate::Complete {
            lower: 120.0,
            upper: None,
            coverage: WEstimateCoverage {
                covered: 1,
                total: 1,
                alternatives_covered: Some(1),
                alternatives_total: Some(4),
                mean: Some(120.0),
                ..Default::default()
            },
        };
        assert_eq!(
            meal_estimate_text(
                proxy.clone(),
                WMealEstimateKind::Macro,
                "g",
                None,
                false,
                false
            )
            .text,
            "120 g · Proxy 1/4"
        );
        assert_eq!(
            assess_meal_goal(proxy.clone(), 100.0, supported),
            WMealGoalAssessment {
                status: WMealGoalStatus::GoalStatusUncertain,
                headroom: None,
            }
        );
        assert_eq!(supported_nutrition_bounds(proxy), None);
        assert_eq!(
            supported_nutrition_bounds(complete(80.0, Some(120.0))),
            Some(WSupportedBounds {
                lower: 80.0,
                upper: Some(120.0),
            })
        );
    }
}
