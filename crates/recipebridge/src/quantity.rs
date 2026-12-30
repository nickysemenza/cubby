//! Shared quantity algebra for recipe lines across needs, costing, and parsing.
//!
//! Thin adapter over [`ingredient::Quantity::resolve_with_plus_extra`] and
//! [`ingredient::canonical_measure`], preserving Cubby's fallback to flat
//! `WAmount` slices when a line carries no structured `Quantity`.

use ingredient::Quantity;
use ingredient::unit::Measure;
pub(crate) use ingredient::{ResolvedQuantity, canonical_measure};
use serde::{Deserialize, Serialize};
#[cfg(feature = "wasm")]
use tsify_next::Tsify;
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

use crate::{WAmount, WAmounts};

/// Same precedence as [`canonical_measure`], preserving the authored `WAmount` spelling.
pub(crate) fn canonical_w_amount(amounts: &[WAmount]) -> Option<WAmount> {
    let measures: Vec<Measure> = amounts.iter().map(WAmount::to_measure).collect();
    let chosen = canonical_measure(&measures)?;
    measures
        .iter()
        .zip(amounts)
        .find_map(|(m, amount)| std::ptr::eq(m, chosen).then(|| amount.clone()))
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

/// `Quantity` (`transparent` → `type WQuantity = Quantity`), the WASM input
/// wrapper for [`effective_amounts_for_quantity`].
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
#[serde(transparent)]
pub struct WQuantity(pub Quantity);

/// Resolve a structured v2 `Quantity` into flat effective `WAmount`s using the
/// canonical [`ingredient::Quantity::resolve_with_plus_extra`] resolver.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn effective_amounts_for_quantity(quantity: WQuantity) -> WAmounts {
    WAmounts(effective_w_amounts_for_quantity(Some(&quantity.0), &[]))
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

    #[test]
    fn wasm_export_resolves_sprig_plus_bare_whole_containers_ranges_and_sums() {
        let parse_eff = |val: serde_json::Value| -> Vec<WAmount> {
            let q: Quantity = serde_json::from_value(val).unwrap();
            effective_amounts_for_quantity(WQuantity(q)).0
        };

        // `Quantity::None` -> empty.
        assert!(parse_eff(serde_json::json!({ "kind": "none" })).is_empty());

        // 06-360: sprig + bare `whole` extra -> 2 sprig.
        let sprig = parse_eff(serde_json::json!({
            "kind": "measured",
            "value": {
                "equivalents": [{"terms": [{"measure": {"unit": "sprig", "value": 1.0}}]}],
                "plus_extra": {
                    "text": "plus an extra sprig to garnish",
                    "amount": {"terms": [{"measure": {"unit": "whole", "value": 1.0}}]},
                    "purpose": "to garnish"
                }
            }
        }));
        assert_eq!(sprig.len(), 1);
        assert_eq!(sprig[0].unit, "sprig");
        assert!((sprig[0].value - 2.0).abs() < 1e-9);
        assert_eq!(sprig[0].upper_value, None);

        // Scaled bare `whole` range preserves stored bounds while rebinding unit.
        let sprig_range = parse_eff(serde_json::json!({
            "kind": "measured",
            "value": {
                "equivalents": [{"terms": [{"measure": {"unit": "sprig", "value": 1.0}}]}],
                "plus_extra": {
                    "text": "plus 1 to 2 extra sprigs",
                    "amount": {"terms": [{"measure": {"unit": "whole", "value": 1.0, "upper_value": 2.0}}]}
                }
            }
        }));
        assert_eq!(sprig_range.len(), 1);
        assert_eq!(sprig_range[0].unit, "sprig");
        assert!((sprig_range[0].value - 2.0).abs() < 1e-9);
        assert!((sprig_range[0].upper_value.unwrap() - 3.0).abs() < 1e-9);

        // Additive sum + container `per_unit` match canonical Rust `effective_measures`.
        let compound = parse_eff(serde_json::json!({
            "kind": "measured",
            "value": {
                "equivalents": [
                    {
                        "terms": [
                            {"measure": {"unit": "cup", "value": 1.0}},
                            {"measure": {"unit": "tbsp", "value": 2.0}}
                        ]
                    },
                    {
                        "terms": [
                            {
                                "measure": {"unit": "can", "value": 2.0},
                                "per_unit": {"unit": "oz", "value": 14.5}
                            }
                        ]
                    }
                ]
            }
        }));
        assert_eq!(compound.len(), 3);
        assert_eq!(compound[0].unit, "tsp");
        assert!((compound[0].value - 54.0).abs() < 1e-9);
        assert_eq!(compound[1].unit, "can");
        assert!((compound[1].value - 2.0).abs() < 1e-9);
        assert_eq!(compound[2].unit, "oz");
        assert!((compound[2].value - 29.0).abs() < 1e-9);
    }
}
