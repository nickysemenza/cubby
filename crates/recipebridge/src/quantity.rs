//! Shared quantity algebra for recipe lines across needs, costing, and parsing.
//!
//! Resolves structured v2 [`Quantity`] values (`equivalents`, container `per_unit`
//! multiplication, additive `terms`, and quantified `plus_extra` clauses) into
//! effective measures without double-counting, and defines the single deterministic
//! canonical-amount precedence (metric weight > imperial weight > first authored).

use ingredient::unit::{Measure, MeasureKind, Unit, singular};
use ingredient::{PlusExtra, Quantity, from_str as parse_ingredient_str};

use crate::WAmount;

/// Fixed mass ratios in grams, matching `ingredient::unit` constants.
const G_PER_MG: f64 = 0.001;
const G_PER_KG: f64 = 1000.0;
const G_PER_OZ: f64 = 28.349523125;
const G_PER_LB: f64 = 453.59237;

/// Fixed volume ratios in milliliters, matching `ingredient::unit` constants.
const ML_PER_TSP: f64 = 4.92892159375;
const ML_PER_TBSP: f64 = 3.0 * ML_PER_TSP;
const ML_PER_FL_OZ: f64 = 6.0 * ML_PER_TSP;
const ML_PER_CUP: f64 = 48.0 * ML_PER_TSP;
const ML_PER_PINT: f64 = 96.0 * ML_PER_TSP;
const ML_PER_QUART: f64 = 192.0 * ML_PER_TSP;
const ML_PER_GALLON: f64 = 768.0 * ML_PER_TSP;

/// Adjectives/filler words that can sit between `"plus a/an/1"` and the unit in
/// a `plus_extra` clause (e.g. `"plus an extra sprig to garnish"`,
/// `"plus 1 more tbsp for serving"`).
const EXTRA_FILLER_WORDS: &[&str] = &[
    "extra",
    "more",
    "additional",
    "spare",
    "small",
    "medium",
    "large",
    "fresh",
    "heaping",
    "scant",
    "generous",
];

/// Resolved primary equivalents (with compatible quantified `plus_extra` folded
/// in) plus any cross-dimension quantified `plus_extra` measures that require an
/// ingredient's conversion graph to combine (e.g. `"200 g flour, plus 2 tbsp"`).
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct ResolvedQuantity {
    pub primary: Vec<Measure>,
    pub extra: Vec<Measure>,
}

fn is_metric_weight(unit: &Unit) -> bool {
    matches!(
        unit.normalize(),
        Unit::Milligram | Unit::Gram | Unit::Kilogram
    )
}

/// Deterministic canonical amount picker shared across needs expansion and costing.
///
/// Precedence:
/// 1. First metric weight (`mg`, `g`, `kg`) — highest mass precision, independent
///    of whether the recipe wrote `(1 oz; 25 g)` or `(25 g; 1 oz)`.
/// 2. First other weight (`oz`, `lb`).
/// 3. First authored measure.
pub(crate) fn canonical_measure(amounts: &[Measure]) -> Option<&Measure> {
    amounts
        .iter()
        .find(|m| is_metric_weight(m.unit()))
        .or_else(|| {
            amounts
                .iter()
                .find(|m| matches!(m.kind(), MeasureKind::Weight))
        })
        .or_else(|| amounts.first())
}

/// Same precedence as [`canonical_measure`], preserving the authored `WAmount` spelling.
pub(crate) fn canonical_w_amount(amounts: &[WAmount]) -> Option<WAmount> {
    amounts
        .iter()
        .find(|a| is_metric_weight(a.to_measure().unit()))
        .or_else(|| {
            amounts
                .iter()
                .find(|a| matches!(a.to_measure().kind(), MeasureKind::Weight))
        })
        .or_else(|| amounts.first())
        .cloned()
}

fn weight_to_grams(unit: &Unit) -> Option<f64> {
    match unit.normalize() {
        Unit::Milligram => Some(G_PER_MG),
        Unit::Gram => Some(1.0),
        Unit::Kilogram => Some(G_PER_KG),
        Unit::Ounce => Some(G_PER_OZ),
        Unit::Pound => Some(G_PER_LB),
        _ => None,
    }
}

fn volume_to_ml(unit: &Unit) -> Option<f64> {
    match unit.normalize() {
        Unit::Milliliter => Some(1.0),
        Unit::Centiliter => Some(10.0),
        Unit::Deciliter => Some(100.0),
        Unit::Liter => Some(1000.0),
        Unit::Teaspoon => Some(ML_PER_TSP),
        Unit::Tablespoon => Some(ML_PER_TBSP),
        Unit::FluidOunce => Some(ML_PER_FL_OZ),
        Unit::Cup => Some(ML_PER_CUP),
        Unit::Pint => Some(ML_PER_PINT),
        Unit::Quart => Some(ML_PER_QUART),
        Unit::Gallon => Some(ML_PER_GALLON),
        _ => None,
    }
}

fn fixed_conversion_factor(from: &Unit, to: &Unit) -> Option<f64> {
    if from.normalize() == to.normalize() {
        return Some(1.0);
    }
    if let (Some(f), Some(t)) = (weight_to_grams(from), weight_to_grams(to)) {
        return Some(f / t);
    }
    if let (Some(f), Some(t)) = (volume_to_ml(from), volume_to_ml(to)) {
        return Some(f / t);
    }
    None
}

/// Add `extra` into `base` when they share an exact fixed conversion (same unit,
/// both weight, or both volume). Preserves `base`'s unit and range semantics.
fn add_compatible_measure(base: &Measure, extra: &Measure) -> Option<Measure> {
    let factor = fixed_conversion_factor(extra.unit(), base.unit())?;
    let add_lo = extra.value() * factor;
    if !add_lo.is_finite() || add_lo <= 0.0 {
        return None;
    }
    let lo = base.value() + add_lo;
    if !lo.is_finite() {
        return None;
    }
    let base_hi = base.upper_value();
    let extra_hi = extra.upper_value().map(|u| u * factor);
    let unit = base.unit().to_str();
    match (base_hi, extra_hi) {
        (Some(bh), Some(eh)) if (bh + eh) > lo => Some(Measure::with_range(&unit, lo, bh + eh)),
        (Some(bh), None) if (bh + add_lo) > lo => Some(Measure::with_range(&unit, lo, bh + add_lo)),
        (None, Some(eh)) if (base.value() + eh) > lo => {
            Some(Measure::with_range(&unit, lo, base.value() + eh))
        }
        _ => Some(Measure::new(&unit, lo)),
    }
}

fn contains_unit_word(text: &str, unit_word: &str) -> bool {
    let target = singular(unit_word.trim()).to_ascii_lowercase();
    if target.is_empty() {
        return false;
    }
    text.split(|c: char| !c.is_alphanumeric())
        .filter(|tok| !tok.is_empty())
        .any(|tok| singular(&tok.to_ascii_lowercase()) == target)
}

/// Strip leading `"plus "` and filler adjectives between the leading quantifier
/// and the unit, turning `"plus an extra sprig to garnish"` into
/// `"1 sprig to garnish"` so the parser recovers the unit.
fn reparse_extra_clause(text: &str) -> Vec<Measure> {
    let trimmed = text.trim();
    let after_plus = trimmed
        .strip_prefix("plus ")
        .or_else(|| trimmed.strip_prefix("Plus "))
        .or_else(|| trimmed.strip_prefix("PLUS "))
        .unwrap_or(trimmed)
        .trim();
    if after_plus.is_empty() {
        return Vec::new();
    }

    let tokens: Vec<&str> = after_plus.split_whitespace().collect();
    let Some(&first) = tokens.first() else {
        return Vec::new();
    };
    let first_lower = first.to_ascii_lowercase();

    // Only treat clauses with an explicit count/article ("a", "an", "another",
    // or a leading numeric token) as quantified. Phrases like "plus more for
    // dusting" or "plus extra to serve" are unquantified and must stay empty.
    let mut rebuilt: Vec<&str> = Vec::with_capacity(tokens.len());
    let start_idx = if matches!(first_lower.as_str(), "a" | "an" | "another") {
        rebuilt.push("1");
        1
    } else if first.chars().next().is_some_and(|c| c.is_ascii_digit()) {
        rebuilt.push(first);
        1
    } else {
        return Vec::new();
    };

    let mut skipping_fillers = true;
    for &tok in &tokens[start_idx..] {
        let clean = tok.trim_matches(|c: char| !c.is_alphanumeric());
        let lower = clean.to_ascii_lowercase();
        if skipping_fillers && EXTRA_FILLER_WORDS.contains(&lower.as_str()) {
            continue;
        }
        skipping_fillers = false;
        rebuilt.push(tok);
    }

    if rebuilt.len() <= 1 {
        return Vec::new();
    }
    let cleaned = rebuilt.join(" ");
    let parsed = parse_ingredient_str(&cleaned);
    parsed
        .effective_measures()
        .into_iter()
        .filter(|m| m.value().is_finite() && m.value() > 0.0)
        .collect()
}

fn repair_bare_whole_extra(m: Measure, text: &str, primary: &[Measure]) -> Measure {
    if m.unit().normalize() != Unit::Whole {
        return m;
    }

    // 1. Re-parse the filler-stripped clause (handles `"plus an extra sprig to garnish"`).
    let reparsed = reparse_extra_clause(text);
    if let Some(specific) = reparsed
        .iter()
        .find(|cand| cand.unit().normalize() != Unit::Whole)
    {
        let unit = specific.unit().to_str();
        return match m.upper_value() {
            Some(upper) if upper > m.value() => Measure::with_range(&unit, m.value(), upper),
            _ => Measure::new(&unit, m.value()),
        };
    }

    // 2. If the clause explicitly names one of the primary's non-whole units
    //    (e.g. `"plus an extra wedge"` matching `"1 wedge"`), bind to that unit.
    for p in primary {
        if p.unit().normalize() == Unit::Whole {
            continue;
        }
        let unit_str = p.unit().to_str();
        if contains_unit_word(text, &unit_str) {
            return match m.upper_value() {
                Some(upper) if upper > m.value() => {
                    Measure::with_range(&unit_str, m.value(), upper)
                }
                _ => Measure::new(&unit_str, m.value()),
            };
        }
    }

    m
}

fn resolve_plus_extra_measures(
    plus_extra: Option<&PlusExtra>,
    primary: &[Measure],
) -> Vec<Measure> {
    let Some(pe) = plus_extra else {
        return Vec::new();
    };
    if let Some(expr) = &pe.amount {
        return expr
            .effective_measures()
            .into_iter()
            .filter(|m| m.value().is_finite() && m.value() > 0.0)
            .map(|m| repair_bare_whole_extra(m, &pe.text, primary))
            .collect();
    }
    // Upstream `extract_plus_extra` misses `"plus another sprig"` when `"another"`
    // isn't parsed as `1`. Only recover explicitly quantified clauses; leave
    // `"plus more for garnish"` empty.
    reparse_extra_clause(&pe.text)
        .into_iter()
        .map(|m| repair_bare_whole_extra(m, &pe.text, primary))
        .collect()
}

/// Resolve structured `quantity` (or flat `fallback_amounts`) into primary
/// equivalents with compatible quantified `plus_extra` added in, plus any
/// cross-dimension `extra` measures that need an ingredient's unit graph.
pub(crate) fn resolve_quantity(
    quantity: Option<&Quantity>,
    fallback_amounts: &[WAmount],
) -> ResolvedQuantity {
    let Some(Quantity::Measured(mq)) = quantity else {
        return ResolvedQuantity {
            primary: fallback_amounts.iter().map(WAmount::to_measure).collect(),
            extra: Vec::new(),
        };
    };

    let mut primary = mq.effective_measures();
    if primary.is_empty() {
        return ResolvedQuantity {
            primary: fallback_amounts.iter().map(WAmount::to_measure).collect(),
            extra: Vec::new(),
        };
    }

    let extra_measures = resolve_plus_extra_measures(mq.plus_extra.as_ref(), &primary);
    let mut residual_extra = Vec::new();

    for extra in extra_measures {
        let mut combined_any = false;
        for base in &mut primary {
            if let Some(summed) = add_compatible_measure(base, &extra) {
                *base = summed;
                combined_any = true;
            }
        }
        if !combined_any {
            residual_extra.push(extra);
        }
    }

    ResolvedQuantity {
        primary,
        extra: residual_extra,
    }
}

/// Flat effective `WAmount`s from a structured `Quantity` (folding compatible
/// quantified `plus_extra` into `primary`).
pub(crate) fn effective_w_amounts_for_quantity(
    quantity: Option<&Quantity>,
    fallback_amounts: &[WAmount],
) -> Vec<WAmount> {
    let resolved = resolve_quantity(quantity, fallback_amounts);
    resolved.primary.iter().map(WAmount::from).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use ingredient::Quantity;

    #[test]
    fn plus_extra_with_bare_whole_recovers_sprig_and_sums() {
        // Exact stored shape from `"1 small sprig of dill, plus an extra sprig to garnish"`.
        let q: Quantity = serde_json::from_value(serde_json::json!({
            "kind": "measured",
            "value": {
                "equivalents": [{"terms": [{"measure": {"unit": "sprig", "value": 1.0}}]}],
                "plus_extra": {
                    "text": "plus an extra sprig to garnish",
                    "amount": {"terms": [{"measure": {"unit": "whole", "value": 1.0}}]},
                    "purpose": "to garnish"
                }
            }
        }))
        .unwrap();

        let resolved = resolve_quantity(Some(&q), &[]);
        assert!(resolved.extra.is_empty());
        assert_eq!(resolved.primary.len(), 1);
        assert_eq!(resolved.primary[0].unit().to_str(), "sprig");
        assert!((resolved.primary[0].value() - 2.0).abs() < 1e-9);
    }

    #[test]
    fn plus_extra_unquantified_does_not_fabricate_amount() {
        let q: Quantity = serde_json::from_value(serde_json::json!({
            "kind": "measured",
            "value": {
                "equivalents": [{"terms": [{"measure": {"unit": "cup", "value": 1.0}}]}],
                "plus_extra": {
                    "text": "plus more for dusting",
                    "purpose": "for dusting"
                }
            }
        }))
        .unwrap();

        let resolved = resolve_quantity(Some(&q), &[]);
        assert!(resolved.extra.is_empty());
        assert_eq!(resolved.primary.len(), 1);
        assert_eq!(resolved.primary[0].unit().to_str(), "cup");
        assert!((resolved.primary[0].value() - 1.0).abs() < 1e-9);
    }

    #[test]
    fn plus_extra_cross_dimension_preserves_residual_extra() {
        let q: Quantity = serde_json::from_value(serde_json::json!({
            "kind": "measured",
            "value": {
                "equivalents": [{"terms": [{"measure": {"unit": "g", "value": 200.0}}]}],
                "plus_extra": {
                    "text": "plus 2 tbsp for dusting",
                    "amount": {"terms": [{"measure": {"unit": "tbsp", "value": 2.0}}]},
                    "purpose": "for dusting"
                }
            }
        }))
        .unwrap();

        let resolved = resolve_quantity(Some(&q), &[]);
        assert_eq!(resolved.primary.len(), 1);
        assert_eq!(resolved.primary[0].unit().to_str(), "g");
        assert!((resolved.primary[0].value() - 200.0).abs() < 1e-9);
        assert_eq!(resolved.extra.len(), 1);
        assert_eq!(resolved.extra[0].unit().to_str(), "tbsp");
        assert!((resolved.extra[0].value() - 2.0).abs() < 1e-9);
    }

    #[test]
    fn plus_extra_compatible_volume_adds_into_equivalents() {
        let q: Quantity = serde_json::from_value(serde_json::json!({
            "kind": "measured",
            "value": {
                "equivalents": [
                    {"terms": [{"measure": {"unit": "cup", "value": 1.0}}]},
                    {"terms": [{"measure": {"unit": "ml", "value": 240.0}}]}
                ],
                "plus_extra": {
                    "text": "plus 2 tbsp for serving",
                    "amount": {"terms": [{"measure": {"unit": "tbsp", "value": 2.0}}]},
                    "purpose": "for serving"
                }
            }
        }))
        .unwrap();

        let resolved = resolve_quantity(Some(&q), &[]);
        assert!(resolved.extra.is_empty());
        assert_eq!(resolved.primary.len(), 2);
        assert!((resolved.primary[0].value() - 1.125).abs() < 1e-9);
        assert!((resolved.primary[1].value() - (240.0 + 2.0 * ML_PER_TBSP)).abs() < 1e-6);
    }

    #[test]
    fn canonical_measure_prefers_metric_weight_over_imperial_regardless_of_order() {
        let us_first = [
            Measure::new("cup", 1.0),
            Measure::new("oz", 1.0),
            Measure::new("g", 25.0),
        ];
        let metric_first = [
            Measure::new("cup", 1.0),
            Measure::new("g", 25.0),
            Measure::new("oz", 1.0),
        ];
        assert_eq!(canonical_measure(&us_first).unwrap().unit().to_str(), "g");
        assert!((canonical_measure(&us_first).unwrap().value() - 25.0).abs() < 1e-9);
        assert_eq!(
            canonical_measure(&metric_first).unwrap().unit().to_str(),
            "g"
        );
        assert!((canonical_measure(&metric_first).unwrap().value() - 25.0).abs() < 1e-9);
    }
}
