#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
//! Regression tests covering quantity algebra (`plus_extra`, canonical weight
//! precedence), single-source canonical nutrition selection, strict package
//! rounding (`no silent underbuy`), marinade/explicit retention precedence,
//! sub-recipe volume-to-weight scaling, and costing warnings.
//!
//! Uses synthetic fixtures only (no real household records or identifiers).

use recipebridge::{
    WAvailabilityGroup, WAvailabilityNeed, WAvailabilityProduct, WCostingInput, WFoodInput,
    WMeasureResult, WNeedsInput, WNutrientPer100, WNutrientsResult, WProductInput, WRowWarningCode,
    WUnitMapping, cost_recipes, evaluate_availability, expand_recipe_needs, package_count_for,
};

#[test]
fn plus_extra_dill_garnish_doubles_sprigs_across_needs_and_costing_without_double_counting() {
    // 1 sprig + 1 extra sprig to garnish = 2 sprigs per cocktail -> 50 sprigs at 25x.
    let dill_quantity = serde_json::json!({
        "kind": "measured",
        "value": {
            "equivalents": [{"terms": [{"measure": {"unit": "sprig", "value": 1.0}}]}],
            "plus_extra": {
                "text": "plus an extra sprig to garnish",
                "amount": {"terms": [{"measure": {"unit": "whole", "value": 1.0}}]},
                "purpose": "to garnish"
            }
        }
    });

    // Unquantified "plus more for garnish" must NOT fabricate extra quantity.
    let unquantified_quantity = serde_json::json!({
        "kind": "measured",
        "value": {
            "equivalents": [{"terms": [{"measure": {"unit": "cup", "value": 1.0}}]}],
            "plus_extra": {
                "text": "plus more for garnish",
                "purpose": "for garnish"
            }
        }
    });

    // Needs expansion at 25x cocktail + 2x herb salad.
    let needs_input: WNeedsInput = serde_json::from_value(serde_json::json!({
        "lines": [
            {"recipe_id": "rcp-cocktail", "scale": 25.0, "line_index": 0},
            {"recipe_id": "rcp-salad", "scale": 2.0, "line_index": 1}
        ],
        "recipes": [
            {
                "id": "rcp-cocktail",
                "name": "Herb Cocktail",
                "rows": [{
                    "id": "line-dill",
                    "kind": "ingredient",
                    "target_id": "ing-dill",
                    "name": "dill",
                    "amounts": [{"value": 1.0, "unit": "sprig"}],
                    "quantity": dill_quantity
                }]
            },
            {
                "id": "rcp-salad",
                "name": "Herb Salad",
                "rows": [{
                    "id": "line-parsley",
                    "kind": "ingredient",
                    "target_id": "ing-parsley",
                    "name": "parsley",
                    "amounts": [{"value": 1.0, "unit": "cup"}],
                    "quantity": unquantified_quantity
                }]
            }
        ]
    }))
    .unwrap();

    let expanded = expand_recipe_needs(needs_input).unwrap();
    let dill_need = expanded
        .needs
        .iter()
        .find(|n| n.ingredient_id == "ing-dill")
        .expect("dill need");
    let dill_amt = dill_need.amount.as_ref().expect("dill amount");
    assert_eq!(dill_amt.unit, "sprig");
    assert!(
        (dill_amt.value - 50.0).abs() < 1e-6,
        "expected 50 sprigs (25x * 2), got {}",
        dill_amt.value
    );

    let parsley_need = expanded
        .needs
        .iter()
        .find(|n| n.ingredient_id == "ing-parsley")
        .expect("parsley need");
    let parsley_amt = parsley_need.amount.as_ref().expect("parsley amount");
    assert_eq!(parsley_amt.unit, "cup");
    assert!((parsley_amt.value - 2.0).abs() < 1e-6);

    // Costing must agree (2 sprigs * 0.2 g/sprig = 0.4 g per cocktail).
    let costing_input: WCostingInput = serde_json::from_value(serde_json::json!({
        "root_ids": ["rcp-cocktail"],
        "explain": false,
        "nutrient_targets": [{"code": "208", "unit": "kcal"}],
        "ingredients": [{
            "id": "ing-dill",
            "products": [{
                "id": "prd-dill",
                "price": 2.0,
                "food": null,
                "unit_mappings": [
                    {"a": {"value": 1, "unit": "each"}, "b": {"value": 28, "unit": "g"}},
                    {"a": {"value": 1, "unit": "sprig"}, "b": {"value": 0.2, "unit": "g"}},
                    {"a": {"value": 100, "unit": "g"}, "b": {"value": 43, "unit": "kcal"}}
                ]
            }]
        }],
        "recipes": [{
            "id": "rcp-cocktail",
            "rows": [{
                "id": "line-dill",
                "kind": "ingredient",
                "target_id": "ing-dill",
                "name": "dill",
                "amounts": [{"value": 1.0, "unit": "sprig"}],
                "quantity": dill_quantity
            }]
        }]
    }))
    .unwrap();

    let costed = cost_recipes(costing_input).unwrap();
    let r = &costed.recipes[0];
    assert!((r.weight - 0.4).abs() < 1e-6, "got {} g", r.weight);
    assert!(
        (r.nutrients[0].value - 0.172).abs() < 1e-4,
        "got {} kcal",
        r.nutrients[0].value
    );

    // Explicit amounts_override replaces quantity completely (no double-counting).
    let overridden: WNeedsInput = serde_json::from_value(serde_json::json!({
        "lines": [{
            "recipe_id": "rcp-cocktail",
            "scale": 10.0,
            "line_index": 0,
            "decisions": {
                "line-dill": {
                    "amounts_override": [{"value": 3.0, "unit": "sprig"}]
                }
            }
        }],
        "recipes": [{
            "id": "rcp-cocktail",
            "name": "Herb Cocktail",
            "rows": [{
                "id": "line-dill",
                "kind": "ingredient",
                "target_id": "ing-dill",
                "name": "dill",
                "amounts": [{"value": 1.0, "unit": "sprig"}],
                "quantity": dill_quantity
            }]
        }]
    }))
    .unwrap();
    let overridden_exp = expand_recipe_needs(overridden).unwrap();
    assert!(
        (overridden_exp.needs[0].amount.as_ref().unwrap().value - 30.0).abs() < 1e-6,
        "amounts_override must not also re-add plus_extra"
    );
}

#[test]
fn cross_dimension_plus_extra_combines_through_density_in_costing_and_needs() {
    let flour_qty = serde_json::json!({
        "kind": "measured",
        "value": {
            "equivalents": [{"terms": [{"measure": {"unit": "g", "value": 200.0}}]}],
            "plus_extra": {
                "text": "plus 2 tbsp for dusting",
                "amount": {"terms": [{"measure": {"unit": "tbsp", "value": 2.0}}]},
                "purpose": "for dusting"
            }
        }
    });

    // 1 tbsp = 7.5 g -> 200 g + 15 g = 215 g total.
    let costing_input: WCostingInput = serde_json::from_value(serde_json::json!({
        "root_ids": ["rcp-dough"],
        "explain": false,
        "nutrient_targets": [{"code": "208", "unit": "kcal"}],
        "ingredients": [{
            "id": "ing-flour",
            "products": [{
                "id": "prd-flour",
                "price": 4.0,
                "food": null,
                "unit_mappings": [
                    {"a": {"value": 1, "unit": "each"}, "b": {"value": 1000, "unit": "g"}},
                    {"a": {"value": 1, "unit": "tbsp"}, "b": {"value": 7.5, "unit": "g"}},
                    {"a": {"value": 100, "unit": "g"}, "b": {"value": 364, "unit": "kcal"}}
                ]
            }]
        }],
        "recipes": [{
            "id": "rcp-dough",
            "rows": [{
                "id": "line-flour",
                "kind": "ingredient",
                "target_id": "ing-flour",
                "name": "all-purpose flour",
                "amounts": [{"value": 200.0, "unit": "g"}],
                "quantity": flour_qty
            }]
        }]
    }))
    .unwrap();

    let costed = cost_recipes(costing_input).unwrap();
    let r = &costed.recipes[0];
    assert!(
        (r.weight - 215.0).abs() < 1e-4,
        "expected 215 g (200g + 2 tbsp), got {}",
        r.weight
    );
    assert!((r.price - 0.86).abs() < 1e-4, "got ${}", r.price);

    let needs_input: WNeedsInput = serde_json::from_value(serde_json::json!({
        "lines": [{"recipe_id": "rcp-dough", "scale": 1.0, "line_index": 0}],
        "recipes": [{
            "id": "rcp-dough",
            "name": "Dough",
            "rows": [{
                "id": "line-flour",
                "kind": "ingredient",
                "target_id": "ing-flour",
                "name": "all-purpose flour",
                "amounts": [{"value": 200.0, "unit": "g"}],
                "quantity": flour_qty
            }]
        }]
    }))
    .unwrap();
    let expanded = expand_recipe_needs(needs_input).unwrap();
    assert_eq!(expanded.needs.len(), 2);
}

#[test]
fn dual_weight_equivalents_prefer_metric_grams_deterministically_in_needs_and_costing() {
    // "1 cup herbs (1 oz; 25 g)" -> 25 g per batch (50 g at 2x), not 56.699 g.
    let needs_input: WNeedsInput = serde_json::from_value(serde_json::json!({
        "lines": [{"recipe_id": "rcp-curry", "scale": 2.0, "line_index": 0}],
        "recipes": [{
            "id": "rcp-curry",
            "name": "Chickpea Curry",
            "rows": [{
                "id": "line-herbs",
                "kind": "ingredient",
                "target_id": "ing-herbs",
                "name": "fresh herbs",
                "amounts": [
                    {"value": 1.0, "unit": "cup"},
                    {"value": 1.0, "unit": "oz"},
                    {"value": 25.0, "unit": "g"}
                ]
            }]
        }]
    }))
    .unwrap();
    let expanded = expand_recipe_needs(needs_input).unwrap();
    let amt = expanded.needs[0].amount.as_ref().unwrap();
    assert_eq!(amt.unit, "g");
    assert!((amt.value - 50.0).abs() < 1e-6);

    let costing_input: WCostingInput = serde_json::from_value(serde_json::json!({
        "root_ids": ["rcp-curry"],
        "explain": false,
        "nutrient_targets": [{"code": "208", "unit": "kcal"}],
        "ingredients": [{
            "id": "ing-herbs",
            "products": [{
                "id": "prd-herbs",
                "price": 2.0,
                "food": null,
                "unit_mappings": [
                    {"a": {"value": 1, "unit": "each"}, "b": {"value": 100, "unit": "g"}},
                    {"a": {"value": 100, "unit": "g"}, "b": {"value": 23, "unit": "kcal"}}
                ]
            }]
        }],
        "recipes": [{
            "id": "rcp-curry",
            "rows": [{
                "id": "line-herbs",
                "kind": "ingredient",
                "target_id": "ing-herbs",
                "name": "fresh herbs",
                "amounts": [
                    {"value": 1.0, "unit": "cup"},
                    {"value": 1.0, "unit": "oz"},
                    {"value": 25.0, "unit": "g"}
                ]
            }]
        }]
    }))
    .unwrap();
    let costed = cost_recipes(costing_input).unwrap();
    assert!((costed.recipes[0].weight - 25.0).abs() < 1e-6);
}

#[test]
fn sparse_branded_zeros_never_lower_a_reported_nutrient() {
    let sr_legacy = WProductInput {
        id: "prd-sr".to_string(),
        name: Some("White Rice SR Legacy".to_string()),
        package_form: None,
        formulation_id: None,
        price: Some(5.14),
        unit_mappings: vec![WUnitMapping {
            a: recipebridge::WAmount {
                value: 1.0,
                unit: "each".to_string(),
                upper_value: None,
            },
            b: recipebridge::WAmount {
                value: 32.0,
                unit: "oz".to_string(),
                upper_value: None,
            },
            source: None,
            source_metadata: None,
        }],
        food: Some(WFoodInput {
            fdc_id: 169756,
            portions: vec![],
            serving: None,
            nutrients_per_100: vec![
                WNutrientPer100 {
                    unit: "kcal".to_string(),
                    amount: 365.0,
                },
                WNutrientPer100 {
                    unit: "g fat".to_string(),
                    amount: 0.66,
                },
                WNutrientPer100 {
                    unit: "g fiber".to_string(),
                    amount: 1.3,
                },
            ],
            food_state: None,
            data_type: Some("sr_legacy_food".to_string()),
        }),
    };

    let branded = WProductInput {
        id: "prd-branded".to_string(),
        name: Some("Organic White Rice Branded".to_string()),
        package_form: None,
        formulation_id: None,
        price: Some(4.74),
        unit_mappings: vec![],
        food: Some(WFoodInput {
            fdc_id: 999001,
            portions: vec![],
            serving: None,
            nutrients_per_100: vec![
                WNutrientPer100 {
                    unit: "kcal".to_string(),
                    amount: 356.0,
                },
                WNutrientPer100 {
                    unit: "g fat".to_string(),
                    amount: 0.0,
                },
                WNutrientPer100 {
                    unit: "g fiber".to_string(),
                    amount: 0.0,
                },
            ],
            food_state: None,
            data_type: Some("branded_food".to_string()),
        }),
    };

    for products in [
        vec![
            serde_json::to_value(&sr_legacy).unwrap(),
            serde_json::to_value(&branded).unwrap(),
        ],
        vec![
            serde_json::to_value(&branded).unwrap(),
            serde_json::to_value(&sr_legacy).unwrap(),
        ],
    ] {
        let input: WCostingInput = serde_json::from_value(serde_json::json!({
            "root_ids": ["rcp-rice"],
            "explain": false,
            "nutrient_targets": [
                {"code": "208", "unit": "kcal"},
                {"code": "204", "unit": "g fat"},
                {"code": "291", "unit": "g fiber"}
            ],
            "ingredients": [{
                "id": "ing-rice",
                "products": products
            }],
            "recipes": [{
                "id": "rcp-rice",
                "rows": [{
                    "id": "line-rice",
                    "kind": "ingredient",
                    "target_id": "ing-rice",
                    "name": "white basmati rice",
                    "amounts": [{"value": 200.0, "unit": "g"}]
                }]
            }]
        }))
        .unwrap();

        let res = cost_recipes(input).unwrap();
        let entries = match &res.recipes[0].rows[0].nutrients {
            WNutrientsResult::Ok(ok) => &ok.entries,
            other => panic!("expected nutrients ok, got {other:?}"),
        };
        let bounds = |code: &str| {
            let entry = entries.iter().find(|e| e.code == code).unwrap();
            (entry.value, entry.upper_value)
        };
        // Both foods report calories, so both count.
        assert_eq!(bounds("208"), (712.0, Some(730.0)));
        // Only SR Legacy measured fat and fiber. Branded's 0 is a gap (#4959).
        assert_eq!(bounds("204"), (1.32, None));
        assert_eq!(bounds("291"), (2.6, None));
        let fat = serde_json::to_value(&res.recipes[0].estimates.nutrition[1].estimate).unwrap();
        assert_eq!(fat["status"], "complete");
        assert_eq!(fat["coverage"]["alternativesCovered"], 1);
        assert_eq!(fat["coverage"]["alternativesTotal"], 2);
    }
}

#[test]
fn costing_warnings_flag_drained_canned_weight_salt_mismatch_and_raw_subrecipe_weight() {
    let input: WCostingInput = serde_json::from_value(serde_json::json!({
        "root_ids": ["rcp-main"],
        "explain": false,
        "nutrient_targets": [{"code": "208", "unit": "kcal"}],
        "ingredients": [
            {
                "id": "ing-beans",
                "products": [{
                    "id": "prd-beans",
                    "price": 1.29,
                    "food": null,
                    "unit_mappings": [
                        {"a": {"value": 1, "unit": "each"}, "b": {"value": 15.5, "unit": "oz"}},
                        {"a": {"value": 100, "unit": "g"}, "b": {"value": 139, "unit": "kcal"}}
                    ]
                }]
            },
            {
                "id": "ing-salt",
                "products": [{
                    "id": "prd-salt",
                    "price": 8.0,
                    "food": null,
                    "unit_mappings": [
                        {"a": {"value": 1, "unit": "each"}, "b": {"value": 1360, "unit": "g"}},
                        {"a": {"value": 1, "unit": "tsp"}, "b": {"value": 2.8, "unit": "g"}}
                    ]
                }]
            },
            {
                "id": "ing-tomato",
                "products": [{
                    "id": "prd-tomato",
                    "price": 2.19,
                    "food": null,
                    "unit_mappings": [
                        {"a": {"value": 1, "unit": "each"}, "b": {"value": 28, "unit": "oz"}},
                        {"a": {"value": 100, "unit": "g"}, "b": {"value": 16, "unit": "kcal"}}
                    ]
                }]
            }
        ],
        "recipes": [
            {
                "id": "rcp-sauce",
                "recipe_yield": {"value": 1.0, "unit": "batch"},
                "rows": [{
                    "id": "s-tom",
                    "kind": "ingredient",
                    "target_id": "ing-tomato",
                    "name": "chopped tomatoes",
                    "amounts": [{"value": 800.0, "unit": "g"}]
                }]
            },
            {
                "id": "rcp-main",
                "rows": [
                    {
                        "id": "r-beans-unadjusted",
                        "kind": "ingredient",
                        "target_id": "ing-beans",
                        "name": "chickpeas",
                        "raw_line": "2 (14-ounce) cans chickpeas, drained and rinsed",
                        "amounts": [{"value": 28.0, "unit": "oz"}]
                    },
                    {
                        "id": "r-beans-adjusted",
                        "kind": "ingredient",
                        "target_id": "ing-beans",
                        "name": "chickpeas",
                        "raw_line": "2 (14-ounce) cans chickpeas, drained and rinsed",
                        "amounts": [{"value": 28.0, "unit": "oz"}],
                        "retained_fraction": 0.62
                    },
                    {
                        "id": "r-salt-vol",
                        "kind": "ingredient",
                        "target_id": "ing-salt",
                        "name": "Diamond Crystal kosher salt",
                        "raw_line": "2 tsp fine sea salt",
                        "amounts": [{"value": 2.0, "unit": "tsp"}]
                    },
                    {
                        "id": "r-salt-mass",
                        "kind": "ingredient",
                        "target_id": "ing-salt",
                        "name": "Diamond Crystal kosher salt",
                        "raw_line": "5 g fine sea salt",
                        "amounts": [{"value": 5.0, "unit": "g"}]
                    },
                    {
                        "id": "r-sauce",
                        "kind": "recipe",
                        "target_id": "rcp-sauce",
                        "name": "Reduced Sauce",
                        "amounts": [{"value": 1.0, "unit": "batch"}]
                    }
                ]
            }
        ]
    }))
    .unwrap();

    let res = cost_recipes(input).unwrap();
    let rows = &res.recipes[0].rows;

    // 1. Drained canned beans without retained_fraction warns; with retained_fraction does not.
    assert!(
        rows[0]
            .warnings
            .iter()
            .any(|w| w.code == WRowWarningCode::DrainedWeightMismatch),
        "expected DrainedWeightMismatch, got {:?}",
        rows[0].warnings
    );
    assert!(
        !rows[1]
            .warnings
            .iter()
            .any(|w| w.code == WRowWarningCode::DrainedWeightMismatch)
    );
    // And retained_fraction keeps full cost while scaling edible weight/kcal!
    let full_price = match &rows[0].price {
        WMeasureResult::Ok(m) => m.value,
        other => panic!("{other:?}"),
    };
    let adj_price = match &rows[1].price {
        WMeasureResult::Ok(m) => m.value,
        other => panic!("{other:?}"),
    };
    assert!((full_price - adj_price).abs() < 1e-6);
    let full_g = match &rows[0].gram {
        WMeasureResult::Ok(m) => m.value,
        other => panic!("{other:?}"),
    };
    let adj_g = match &rows[1].gram {
        WMeasureResult::Ok(m) => m.value,
        other => panic!("{other:?}"),
    };
    assert!((adj_g - full_g * 0.62).abs() < 1e-3);

    // 2. Volume fine sea salt -> Diamond Crystal warns; mass fine sea salt does NOT warn.
    assert!(
        rows[2]
            .warnings
            .iter()
            .any(|w| w.code == WRowWarningCode::SaltDensityMismatch),
        "expected SaltDensityMismatch on volume fine sea salt, got {:?}",
        rows[2].warnings
    );
    assert!(
        !rows[3]
            .warnings
            .iter()
            .any(|w| w.code == WRowWarningCode::SaltDensityMismatch),
        "mass-measured salt must not emit SaltDensityMismatch"
    );

    // 3. Batch-only sub-recipe with no weight yield warns that weight is raw-input fallback.
    assert!(
        rows[4]
            .warnings
            .iter()
            .any(|w| w.code == WRowWarningCode::SubrecipeRawWeightFallback),
        "expected SubrecipeRawWeightFallback, got {:?}",
        rows[4].warnings
    );
}

#[test]
fn marinade_default_retention_is_overridden_by_explicit_and_decision_retained_fraction() {
    let base_json = |explicit_ret: Option<f64>, decision_ret: Option<f64>| {
        let mut row = serde_json::json!({
            "id": "r-yogurt",
            "kind": "ingredient",
            "target_id": "ing-yogurt",
            "name": "Greek yogurt",
            "section_name": "FOR THE MARINADE",
            "amounts": [{"value": 75.0, "unit": "g"}]
        });
        if let Some(r) = explicit_ret {
            row["retained_fraction"] = serde_json::json!(r);
        }
        let root_decisions = if let Some(r) = decision_ret {
            serde_json::json!([{"r-yogurt": {"retained_fraction": r}}])
        } else {
            serde_json::json!([])
        };
        serde_json::from_value::<WCostingInput>(serde_json::json!({
            "root_ids": ["rcp-marinated"],
            "root_decisions": root_decisions,
            "explain": false,
            "nutrient_targets": [{"code": "208", "unit": "kcal"}],
            "ingredients": [{
                "id": "ing-yogurt",
                "products": [{
                    "id": "prd-yogurt",
                    "price": 1.5,
                    "food": null,
                    "unit_mappings": [
                        {"a": {"value": 1, "unit": "each"}, "b": {"value": 150, "unit": "g"}},
                        {"a": {"value": 100, "unit": "g"}, "b": {"value": 100, "unit": "kcal"}}
                    ]
                }]
            }],
            "recipes": [{
                "id": "rcp-marinated",
                "rows": [row]
            }]
        }))
        .unwrap()
    };

    // Default marinade retention = 15% eaten (11.25 g, 11.25 kcal), 100% cost ($0.75).
    let def = cost_recipes(base_json(None, None)).unwrap();
    assert!((def.recipes[0].price - 0.75).abs() < 1e-6);
    assert!((def.recipes[0].weight - 11.25).abs() < 1e-4);

    // Explicit line override = 75% eaten (56.25 g, 56.25 kcal), 100% cost ($0.75).
    let exp = cost_recipes(base_json(Some(0.75), None)).unwrap();
    assert!((exp.recipes[0].price - 0.75).abs() < 1e-6);
    assert!((exp.recipes[0].weight - 56.25).abs() < 1e-4);

    // Decision override wins over line override = 50% eaten (37.5 g), 100% cost ($0.75).
    let dec = cost_recipes(base_json(Some(0.75), Some(0.5))).unwrap();
    assert!((dec.recipes[0].price - 0.75).abs() < 1e-6);
    assert!((dec.recipes[0].weight - 37.5).abs() < 1e-4);
}

#[test]
fn no_silent_underbuy_invariant_holds_for_package_rounding_and_checkout_cost() {
    assert_eq!(package_count_for(3993.786, 793.786), 6.0);
    assert_eq!(package_count_for(780.0, 750.0), 2.0);
    assert_eq!(package_count_for(793.786 * 4.0 + 1e-4, 793.786), 4.0);

    let groups = vec![WAvailabilityGroup {
        key: "ing-tom".to_string(),
        usually_on_hand: false,
        needs: vec![
            WAvailabilityNeed {
                amount: recipebridge::WAmount {
                    value: 3200.0,
                    unit: "g".to_string(),
                    upper_value: None,
                },
                line_index: 0,
                optional: false,
                usage: None,
                density_qualifier: None,
                co_product_part: None,
            },
            WAvailabilityNeed {
                amount: recipebridge::WAmount {
                    value: 28.0,
                    unit: "oz".to_string(),
                    upper_value: None,
                },
                line_index: 1,
                optional: false,
                usage: None,
                density_qualifier: None,
                co_product_part: None,
            },
        ],
        products: vec![WAvailabilityProduct {
            product: WProductInput {
                id: "prd-tom-28".to_string(),
                name: Some("Whole Peeled Tomatoes Can 28 oz".to_string()),
                package_form: Some("can".to_string()),
                formulation_id: None,
                price: Some(2.19),
                unit_mappings: vec![WUnitMapping {
                    a: recipebridge::WAmount {
                        value: 1.0,
                        unit: "each".to_string(),
                        upper_value: None,
                    },
                    b: recipebridge::WAmount {
                        value: 28.0,
                        unit: "oz".to_string(),
                        upper_value: None,
                    },
                    source: None,
                    source_metadata: None,
                }],
                food: None,
            },
            on_hand: vec![],
        }],
        alternates: vec![],
        pinned: false,
        stock_scope: None,
    }];

    let out = evaluate_availability(recipebridge::WAvailabilityInput { groups });
    let g = &out.groups[0];
    let est = g.estimated_cost.expect("estimated cost");
    let chk = g.checkout_cost.expect("checkout cost");
    assert!(
        chk >= est,
        "checkout cost (${chk}) must never be less than estimated used cost (${est})"
    );
    assert!((chk - 6.0 * 2.19).abs() < 1e-6);
}
