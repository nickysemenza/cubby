//! Display formatting and estimate arithmetic UniFFI exports backed by `recipebridge`.

/// Which rounding convention a compact nutrition figure uses; mirrors
/// `recipebridge::WCompactUnit`.
#[derive(uniffi::Enum)]
pub enum CompactUnit {
    Kcal,
    Macro,
}

impl From<CompactUnit> for recipebridge::WCompactUnit {
    fn from(unit: CompactUnit) -> Self {
        match unit {
            CompactUnit::Kcal => Self::Kcal,
            CompactUnit::Macro => Self::Macro,
        }
    }
}

/// A nutrition/cost estimate as the display formatters read it: mirrors
/// `recipebridge::WMeasureEstimate` without the coverage counts no label prints.
#[derive(uniffi::Enum, Clone, Debug, PartialEq)]
pub enum EstimateFigure {
    Complete {
        lower: f64,
        upper: Option<f64>,
        inferred_zero: u32,
    },
    Partial {
        lower: f64,
        upper: Option<f64>,
        inferred_zero: u32,
    },
    Unavailable {
        not_applicable: bool,
    },
    Pending,
}

impl From<EstimateFigure> for recipebridge::WMeasureEstimate {
    fn from(figure: EstimateFigure) -> Self {
        let coverage = |inferred_zero| recipebridge::WEstimateCoverage {
            covered: 0,
            total: 0,
            inferred_zero,
            ..Default::default()
        };
        match figure {
            EstimateFigure::Complete {
                lower,
                upper,
                inferred_zero,
            } => Self::Complete {
                lower,
                upper,
                coverage: coverage(inferred_zero),
            },
            EstimateFigure::Partial {
                lower,
                upper,
                inferred_zero,
            } => Self::Partial {
                lower,
                upper,
                coverage: coverage(inferred_zero),
            },
            EstimateFigure::Unavailable { not_applicable } => Self::Unavailable {
                reason: if not_applicable {
                    recipebridge::WUnavailableReason::NotApplicable
                } else {
                    recipebridge::WUnavailableReason::NoData
                },
                coverage: None,
            },
            EstimateFigure::Pending => Self::Pending {
                reason: recipebridge::WPendingReason::TotalsMissing,
            },
        }
    }
}

impl From<recipebridge::WMeasureEstimate> for EstimateFigure {
    fn from(estimate: recipebridge::WMeasureEstimate) -> Self {
        match estimate {
            recipebridge::WMeasureEstimate::Complete {
                lower,
                upper,
                coverage,
            } => Self::Complete {
                lower,
                upper,
                inferred_zero: coverage.inferred_zero,
            },
            recipebridge::WMeasureEstimate::Partial {
                lower,
                upper,
                coverage,
            } => Self::Partial {
                lower,
                upper,
                inferred_zero: coverage.inferred_zero,
            },
            recipebridge::WMeasureEstimate::Unavailable { reason, .. } => Self::Unavailable {
                not_applicable: reason == recipebridge::WUnavailableReason::NotApplicable,
            },
            recipebridge::WMeasureEstimate::Pending { .. } => Self::Pending,
        }
    }
}

/// Full-fidelity contributor and alternative coverage for estimate arithmetic.
#[derive(uniffi::Record, Clone, Default, Debug, PartialEq)]
pub struct EstimateCoverage {
    pub covered: u32,
    pub total: u32,
    pub inferred_zero: u32,
    pub supplement_fdc_ids: Vec<u32>,
    pub alternatives_covered: Option<u32>,
    pub alternatives_total: Option<u32>,
    pub mean: Option<f64>,
    pub lower_product_id: Option<String>,
    pub upper_product_id: Option<String>,
}

impl From<EstimateCoverage> for recipebridge::WEstimateCoverage {
    fn from(c: EstimateCoverage) -> Self {
        Self {
            covered: c.covered,
            total: c.total,
            inferred_zero: c.inferred_zero,
            supplement_fdc_ids: c.supplement_fdc_ids,
            alternatives_covered: c.alternatives_covered,
            alternatives_total: c.alternatives_total,
            mean: c.mean,
            lower_product_id: c.lower_product_id,
            upper_product_id: c.upper_product_id,
        }
    }
}

impl From<recipebridge::WEstimateCoverage> for EstimateCoverage {
    fn from(c: recipebridge::WEstimateCoverage) -> Self {
        Self {
            covered: c.covered,
            total: c.total,
            inferred_zero: c.inferred_zero,
            supplement_fdc_ids: c.supplement_fdc_ids,
            alternatives_covered: c.alternatives_covered,
            alternatives_total: c.alternatives_total,
            mean: c.mean,
            lower_product_id: c.lower_product_id,
            upper_product_id: c.upper_product_id,
        }
    }
}

#[derive(uniffi::Enum, Clone, Copy, Debug, PartialEq, Eq)]
pub enum UnavailableReason {
    NoData,
    YieldMissing,
    Empty,
    NotApplicable,
}

impl From<UnavailableReason> for recipebridge::WUnavailableReason {
    fn from(r: UnavailableReason) -> Self {
        match r {
            UnavailableReason::NoData => Self::NoData,
            UnavailableReason::YieldMissing => Self::YieldMissing,
            UnavailableReason::Empty => Self::Empty,
            UnavailableReason::NotApplicable => Self::NotApplicable,
        }
    }
}

impl From<recipebridge::WUnavailableReason> for UnavailableReason {
    fn from(r: recipebridge::WUnavailableReason) -> Self {
        match r {
            recipebridge::WUnavailableReason::NoData => Self::NoData,
            recipebridge::WUnavailableReason::YieldMissing => Self::YieldMissing,
            recipebridge::WUnavailableReason::Empty => Self::Empty,
            recipebridge::WUnavailableReason::NotApplicable => Self::NotApplicable,
        }
    }
}

#[derive(uniffi::Enum, Clone, Copy, Debug, PartialEq, Eq)]
pub enum PendingReason {
    TotalsMissing,
    TotalsStale,
}

impl From<PendingReason> for recipebridge::WPendingReason {
    fn from(r: PendingReason) -> Self {
        match r {
            PendingReason::TotalsMissing => Self::TotalsMissing,
            PendingReason::TotalsStale => Self::TotalsStale,
        }
    }
}

impl From<recipebridge::WPendingReason> for PendingReason {
    fn from(r: recipebridge::WPendingReason) -> Self {
        match r {
            recipebridge::WPendingReason::TotalsMissing => Self::TotalsMissing,
            recipebridge::WPendingReason::TotalsStale => Self::TotalsStale,
        }
    }
}

/// Full-fidelity estimate record mirroring `recipebridge::WMeasureEstimate`.
#[derive(uniffi::Enum, Clone, Debug, PartialEq)]
pub enum MeasureEstimateRecord {
    Complete {
        lower: f64,
        upper: Option<f64>,
        coverage: EstimateCoverage,
    },
    Partial {
        lower: f64,
        upper: Option<f64>,
        coverage: EstimateCoverage,
    },
    Unavailable {
        reason: UnavailableReason,
        coverage: Option<EstimateCoverage>,
    },
    Pending {
        reason: PendingReason,
    },
}

impl From<MeasureEstimateRecord> for recipebridge::WMeasureEstimate {
    fn from(est: MeasureEstimateRecord) -> Self {
        match est {
            MeasureEstimateRecord::Complete {
                lower,
                upper,
                coverage,
            } => Self::Complete {
                lower,
                upper,
                coverage: coverage.into(),
            },
            MeasureEstimateRecord::Partial {
                lower,
                upper,
                coverage,
            } => Self::Partial {
                lower,
                upper,
                coverage: coverage.into(),
            },
            MeasureEstimateRecord::Unavailable { reason, coverage } => Self::Unavailable {
                reason: reason.into(),
                coverage: coverage.map(Into::into),
            },
            MeasureEstimateRecord::Pending { reason } => Self::Pending {
                reason: reason.into(),
            },
        }
    }
}

impl From<recipebridge::WMeasureEstimate> for MeasureEstimateRecord {
    fn from(est: recipebridge::WMeasureEstimate) -> Self {
        match est {
            recipebridge::WMeasureEstimate::Complete {
                lower,
                upper,
                coverage,
            } => Self::Complete {
                lower,
                upper,
                coverage: coverage.into(),
            },
            recipebridge::WMeasureEstimate::Partial {
                lower,
                upper,
                coverage,
            } => Self::Partial {
                lower,
                upper,
                coverage: coverage.into(),
            },
            recipebridge::WMeasureEstimate::Unavailable { reason, coverage } => Self::Unavailable {
                reason: reason.into(),
                coverage: coverage.map(Into::into),
            },
            recipebridge::WMeasureEstimate::Pending { reason } => Self::Pending {
                reason: reason.into(),
            },
        }
    }
}

#[derive(uniffi::Record, Clone, Debug, PartialEq)]
pub struct NamedEstimateRecord {
    pub code: String,
    pub estimate: MeasureEstimateRecord,
}

#[derive(uniffi::Record, Clone, Debug, PartialEq)]
pub struct NutritionTotalsRecord {
    pub cost: MeasureEstimateRecord,
    pub nutrition: Vec<NamedEstimateRecord>,
}

/// Which number rule a long-form estimate label uses; mirrors
/// `recipebridge::WEstimateMeasure`.
#[derive(uniffi::Enum)]
pub enum EstimateMeasure {
    Cost,
    Kcal,
    Macro,
    Share,
}

impl From<EstimateMeasure> for recipebridge::WEstimateMeasure {
    fn from(measure: EstimateMeasure) -> Self {
        match measure {
            EstimateMeasure::Cost => Self::Cost,
            EstimateMeasure::Kcal => Self::Kcal,
            EstimateMeasure::Macro => Self::Macro,
            EstimateMeasure::Share => Self::Share,
        }
    }
}

/// A `{ value, unit }` amount as the web renders it (`2 cup`, `3 each`,
/// `2 - 3 tsp`, a bare count `1.5`), through the same Rust the web calls as WASM.
#[uniffi::export]
pub fn format_amount(unit: String, value: f64, upper_value: Option<f64>) -> String {
    recipebridge::format_amount_labeled(recipebridge::WAmount {
        unit,
        value,
        upper_value,
    })
}

/// Shopper-friendly amount rendering (`format_amount_shopper`).
#[uniffi::export]
pub fn format_amount_shopper(unit: String, value: f64, upper_value: Option<f64>) -> String {
    recipebridge::format_amount_shopper(recipebridge::WAmount {
        unit,
        value,
        upper_value,
    })
}

/// A computed quantity in a chosen display unit (`3254 g`, `7.2 lb`, `1 L`,
/// `2⅓ cups`), as the web renders it.
#[uniffi::export]
pub fn format_display_quantity(value: f64, unit: String) -> String {
    recipebridge::format_display_quantity(value, unit)
}

/// USD text with grouping and `min..=max` fraction digits (half away from
/// zero); `-$5.00` for a negative, never `+`.
#[uniffi::export]
pub fn format_currency(value: f64, min_fraction_digits: u32, max_fraction_digits: u32) -> String {
    recipebridge::format_currency(value, min_fraction_digits, max_fraction_digits)
}

/// Money as people read it: whole dollars drop `.00` (`$2,270`), other
/// amounts keep their cents (`$2,270.50`).
#[uniffi::export]
pub fn format_money(value: f64) -> String {
    recipebridge::format_money(value)
}

/// Two USD values joined by an en dash (`$2–$3.50`), collapsing identical cents.
#[uniffi::export]
pub fn format_currency_range(lower: f64, upper: Option<f64>) -> String {
    recipebridge::format_currency_range(lower, upper)
}

/// A bare calorie figure: whole, grouped, `kcal` (`1,234 kcal`).
#[uniffi::export]
pub fn format_kcal(value: f64) -> String {
    recipebridge::format_kcal(value)
}

/// ISO-4217 minor-unit digits for a currency code (`0`, `2`, or `3`).
#[uniffi::export]
pub fn currency_minor_digits(code: String) -> u8 {
    recipebridge::currency_minor_digits(&code)
}

/// Source-currency minor units formatted identically across web and Apple (`€563.50`, `¥1,000`).
#[uniffi::export]
pub fn format_source_money(minor: i64, currency: String) -> String {
    recipebridge::format_source_money(minor, &currency)
}

/// FX rate label (`1 EUR = 1.1627 USD`, inverted below 0.1 as `1 USD = 148.5 JPY`).
#[uniffi::export]
pub fn format_fx_rate(rate: f64, source_currency: String, quote_currency: String) -> String {
    recipebridge::format_fx_rate(rate, &source_currency, &quote_currency)
}

/// Micro-dollar machinery cost label (`$0`, `$0.004`, `$1.20`).
#[uniffi::export]
pub fn format_machinery_cost(micros: i64) -> String {
    recipebridge::format_machinery_cost(micros)
}

/// A bare numeric field: the shortest round-trip decimal, no grouping.
#[uniffi::export]
pub fn format_number(value: f64) -> String {
    recipebridge::format_number(value)
}

#[uniffi::export]
pub fn format_count(value: f64, max_fraction_digits: u32) -> String {
    recipebridge::format_count(value, max_fraction_digits)
}

#[uniffi::export]
pub fn format_plain_date(value: String) -> String {
    recipebridge::format_plain_date(&value)
}

#[uniffi::export]
pub fn format_text(value: Option<String>, empty_label: Option<String>, detail: bool) -> String {
    recipebridge::format_text(value, empty_label, detail)
}

/// The one-line macro/cost cell: a partial figure ends in `+`, unknown is `—`.
#[uniffi::export]
pub fn format_compact_estimate(figure: EstimateFigure, unit: CompactUnit) -> String {
    recipebridge::format_compact_estimate(figure.into(), unit.into())
}

/// The long-form estimate label (`420 kcal known · partial`, `Pending`, `N/A`).
#[uniffi::export]
pub fn format_estimate(
    figure: EstimateFigure,
    measure: EstimateMeasure,
    unit: Option<String>,
) -> String {
    recipebridge::format_estimate(figure.into(), measure.into(), unit)
}

/// Scale a single `MeasureEstimateRecord` by a factor or range.
#[uniffi::export]
pub fn scale_estimate(
    estimate: MeasureEstimateRecord,
    lower_factor: f64,
    upper_factor: Option<f64>,
) -> MeasureEstimateRecord {
    recipebridge::scale_estimate(estimate.into(), lower_factor, upper_factor).into()
}

/// Scale a `NutritionTotalsRecord` (cost + every named nutrient estimate) in one call.
#[uniffi::export]
pub fn scale_nutrition_totals(
    totals: NutritionTotalsRecord,
    lower_factor: f64,
    upper_factor: Option<f64>,
) -> NutritionTotalsRecord {
    recipebridge::scale_nutrition_totals(totals.into(), lower_factor, upper_factor).into()
}

/// Aggregate a set of estimates with the same range and coverage rules as web.
#[uniffi::export]
pub fn aggregate_estimates(entries: Vec<MeasureEstimateRecord>) -> MeasureEstimateRecord {
    recipebridge::aggregate_estimates(recipebridge::WMeasureEstimates(
        entries.into_iter().map(Into::into).collect(),
    ))
    .into()
}

/// Aggregate cost and each named nutrient across contributors in one call.
#[uniffi::export]
pub fn aggregate_nutrition_totals(entries: Vec<NutritionTotalsRecord>) -> NutritionTotalsRecord {
    recipebridge::aggregate_nutrition_totals(recipebridge::WNutritionTotalsList(
        entries.into_iter().map(Into::into).collect(),
    ))
    .into()
}

impl From<NutritionTotalsRecord> for recipebridge::WNutritionTotals {
    fn from(totals: NutritionTotalsRecord) -> Self {
        Self {
            cost: totals.cost.into(),
            nutrition: totals
                .nutrition
                .into_iter()
                .map(|entry| recipebridge::WNamedEstimate {
                    code: entry.code,
                    estimate: entry.estimate.into(),
                })
                .collect(),
        }
    }
}

impl From<recipebridge::WNutritionTotals> for NutritionTotalsRecord {
    fn from(totals: recipebridge::WNutritionTotals) -> Self {
        Self {
            cost: totals.cost.into(),
            nutrition: totals
                .nutrition
                .into_iter()
                .map(|entry| NamedEstimateRecord {
                    code: entry.code,
                    estimate: entry.estimate.into(),
                })
                .collect(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aggregated_totals_preserve_bounds_and_evidence() {
        let alternatives = MeasureEstimateRecord::Complete {
            lower: 100.0,
            upper: Some(140.0),
            coverage: EstimateCoverage {
                covered: 1,
                total: 1,
                supplement_fdc_ids: vec![1234],
                alternatives_covered: Some(2),
                alternatives_total: Some(3),
                mean: Some(120.0),
                lower_product_id: Some("product-a".to_string()),
                upper_product_id: Some("product-b".to_string()),
                ..Default::default()
            },
        };
        let missing = MeasureEstimateRecord::Unavailable {
            reason: UnavailableReason::NoData,
            coverage: None,
        };
        let entry = |estimate| NutritionTotalsRecord {
            cost: MeasureEstimateRecord::Unavailable {
                reason: UnavailableReason::NotApplicable,
                coverage: None,
            },
            nutrition: vec![NamedEstimateRecord {
                code: "kcal".to_string(),
                estimate,
            }],
        };
        let aggregated =
            aggregate_nutrition_totals(vec![entry(alternatives.clone()), entry(missing.clone())]);
        assert_eq!(
            aggregated.nutrition[0].estimate,
            aggregate_estimates(vec![alternatives, missing])
        );
        let scaled = scale_nutrition_totals(aggregated, 0.5, None);
        assert_eq!(
            scaled.nutrition[0].estimate,
            MeasureEstimateRecord::Partial {
                lower: 50.0,
                upper: Some(70.0),
                coverage: EstimateCoverage {
                    covered: 1,
                    total: 2,
                    supplement_fdc_ids: vec![1234],
                    alternatives_covered: Some(2),
                    alternatives_total: Some(3),
                    mean: Some(60.0),
                    lower_product_id: Some("product-a".to_string()),
                    upper_product_id: Some("product-b".to_string()),
                    ..Default::default()
                },
            },
        );
    }

    #[test]
    fn display_exports_are_wired_to_the_shared_formatters() {
        assert_eq!(format_currency(1234.5, 2, 2), "$1,234.50");
        assert_eq!(format_money(2270.0), "$2,270");
        assert_eq!(format_currency_range(2.0, Some(3.5)), "$2–$3.50");
        assert_eq!(format_kcal(1234.4), "1,234 kcal");
        assert_eq!(currency_minor_digits("JPY".to_string()), 0);
        assert_eq!(format_source_money(56_350, "EUR".to_string()), "€563.50");
        assert_eq!(
            format_fx_rate(0.006734006734006734, "JPY".to_string(), "USD".to_string()),
            "1 USD = 148.5 JPY"
        );
        assert_eq!(format_machinery_cost(4_000), "$0.004");
        assert_eq!(format_machinery_cost(1_005_000), "$1.01");
        assert_eq!(format_number(1234.5), "1234.5");
        assert_eq!(format_count(1234.56, 1), "1,234.6");
        assert_eq!(format_plain_date("2026-01-05".to_string()), "Jan 5, 2026");
        assert_eq!(format_text(None, None, false), "—");
        assert_eq!(format_amount("cup".to_string(), 2.5, None), "2½ cups");
        assert_eq!(
            format_amount_shopper("g".to_string(), 500.0, None),
            "1.1 lb"
        );
        let scaled = scale_estimate(
            MeasureEstimateRecord::Complete {
                lower: 100.0,
                upper: None,
                coverage: EstimateCoverage {
                    covered: 1,
                    total: 1,
                    inferred_zero: 0,
                    ..Default::default()
                },
            },
            2.0,
            None,
        );
        std::assert_matches!(
            scaled,
            MeasureEstimateRecord::Complete { lower, upper: None, .. } if (lower - 200.0).abs() < 1e-9
        );
    }
}
