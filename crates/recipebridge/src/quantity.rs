//! Shared quantity algebra for recipe lines across needs, costing, and parsing.
//!
//! Thin adapter over [`ingredient::Quantity::resolve_with_plus_extra`] and
//! [`ingredient::canonical_measure`], preserving Cubby's fallback to flat
//! `WAmount` slices when a line carries no structured `Quantity`.

use ingredient::Quantity;
use ingredient::unit::Measure;
pub(crate) use ingredient::{ResolvedQuantity, canonical_measure};

use crate::WAmount;

/// Same precedence as [`canonical_measure`], preserving the authored `WAmount` spelling.
pub(crate) fn canonical_w_amount(amounts: &[WAmount]) -> Option<WAmount> {
    let measures: Vec<Measure> = amounts.iter().map(WAmount::to_measure).collect();
    let chosen = canonical_measure(&measures)?;
    let idx = measures.iter().position(|m| m == chosen)?;
    amounts.get(idx).cloned()
}

/// Resolve structured `quantity` (or flat `fallback_amounts`) into primary
/// equivalents with compatible quantified `plus_extra` added in, plus any
/// cross-dimension `extra` measures that need an ingredient's unit graph.
pub(crate) fn resolve_quantity(
    quantity: Option<&Quantity>,
    fallback_amounts: &[WAmount],
) -> ResolvedQuantity {
    if let Some(q) = quantity {
        let resolved = q.resolve_with_plus_extra();
        if !resolved.primary.is_empty() {
            return resolved;
        }
    }
    ResolvedQuantity {
        primary: fallback_amounts.iter().map(WAmount::to_measure).collect(),
        extra: Vec::new(),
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
        assert!((resolved.primary[1].value() - (240.0 + 2.0 * 3.0 * 4.92892)).abs() < 1e-3);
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
