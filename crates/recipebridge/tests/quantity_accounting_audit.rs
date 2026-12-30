//! Regression tests covering quantity algebra (`plus_extra`, canonical weight
//! precedence), single-source canonical nutrition selection, strict package
//! rounding (`no silent underbuy`), marinade/explicit retention precedence,
//! sub-recipe volume-to-weight scaling, and costing warnings.
//!
//! Uses synthetic fixtures only (no real household records or identifiers).

mod common;

use common::{amount, mapping, product};
use recipebridge::{
    WAvailabilityGroup, WAvailabilityInput, WAvailabilityNeed, WAvailabilityProduct, WFoodInput,
    WMeasureResult, WNeedsResult, WNutrientPer100, WNutrientsResult, WProductInput, WRecipeCosting,
    WRowWarningCode, cost_recipes, evaluate_availability, expand_recipe_needs, package_count_for,
};
use serde_json::{Value, json};

/// Expands `lines` over `recipes`.
#[cfg(test)]
fn expand(lines: Value, recipes: &Value) -> WNeedsResult {
    let input = json!({"lines": lines, "recipes": recipes});
    expand_recipe_needs(serde_json::from_value(input).unwrap()).unwrap()
}

/// Costs `root` over `recipes`, targeting calories.
#[cfg(test)]
fn cost(root: &str, ingredients: Value, recipes: &Value) -> WRecipeCosting {
    let input = json!({
        "root_ids": [root],
        "explain": false,
        "nutrient_targets": [{"code": "208", "unit": "kcal"}],
        "ingredients": ingredients,
        "recipes": recipes
    });
    cost_recipes(serde_json::from_value(input).unwrap())
        .unwrap()
        .recipes
        .remove(0)
}

/// The two sides of one unit mapping.
type Edge<'a> = ((f64, &'a str), (f64, &'a str));

/// An ingredient backed by one priced product with these unit mappings.
#[cfg(test)]
fn priced(slug: &str, price: f64, edges: &[Edge]) -> Value {
    let mappings: Vec<_> = edges
        .iter()
        .map(|(a, b)| json!({"a": {"value": a.0, "unit": a.1}, "b": {"value": b.0, "unit": b.1}}))
        .collect();
    json!({
        "id": format!("ing-{slug}"),
        "products": [{
            "id": format!("prd-{slug}"),
            "price": price,
            "measured_prices": [],
            "food": null,
            "unit_mappings": mappings
        }]
    })
}

#[test]
fn plus_extra_dill_garnish_doubles_sprigs_across_needs_and_costing_without_double_counting() {
    // 1 sprig + 1 extra sprig to garnish = 2 sprigs per cocktail -> 50 sprigs at 25x.
    let dill_quantity = json!({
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
    let unquantified_quantity = json!({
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
    let recipes = json!([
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
    ]);
    let expanded = expand(
        json!([
            {"recipe_id": "rcp-cocktail", "scale": 25.0, "line_index": 0},
            {"recipe_id": "rcp-salad", "scale": 2.0, "line_index": 1}
        ]),
        &recipes,
    );
    assert_eq!(expanded.needs.len(), 2);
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
    let r = cost(
        "rcp-cocktail",
        json!([priced(
            "dill",
            2.0,
            &[
                ((1.0, "each"), (28.0, "g")),
                ((1.0, "sprig"), (0.2, "g")),
                ((100.0, "g"), (43.0, "kcal")),
            ],
        )]),
        &recipes,
    );
    assert!((r.weight - 0.4).abs() < 1e-6, "got {} g", r.weight);
    assert!(
        (r.nutrients[0].value - 0.172).abs() < 1e-4,
        "got {} kcal",
        r.nutrients[0].value
    );

    // Explicit amounts_override replaces quantity completely (no double-counting).
    let overridden_exp = expand(
        json!([{
            "recipe_id": "rcp-cocktail",
            "scale": 10.0,
            "line_index": 0,
            "decisions": {
                "line-dill": {
                    "amounts_override": [{"value": 3.0, "unit": "sprig"}]
                }
            }
        }]),
        &recipes,
    );
    assert_eq!(overridden_exp.needs.len(), 1);
    assert_eq!(overridden_exp.needs[0].ingredient_id, "ing-dill");
    assert!(
        (overridden_exp.needs[0].amount.as_ref().unwrap().value - 30.0).abs() < 1e-6,
        "amounts_override must not also re-add plus_extra"
    );
}

#[test]
fn cross_dimension_plus_extra_combines_through_density_in_costing_and_needs() {
    let flour_qty = json!({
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
    let recipes = json!([{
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
    }]);
    let r = cost(
        "rcp-dough",
        json!([priced(
            "flour",
            4.0,
            &[
                ((1.0, "each"), (1000.0, "g")),
                ((1.0, "tbsp"), (7.5, "g")),
                ((100.0, "g"), (364.0, "kcal")),
            ],
        )]),
        &recipes,
    );
    assert!(
        (r.weight - 215.0).abs() < 1e-4,
        "expected 215 g (200g + 2 tbsp), got {}",
        r.weight
    );
    assert!((r.price - 0.86).abs() < 1e-4, "got ${}", r.price);

    let expanded = expand(
        json!([{"recipe_id": "rcp-dough", "scale": 1.0, "line_index": 0}]),
        &recipes,
    );
    assert_eq!(expanded.needs.len(), 2);
    let mut amounts: Vec<_> = expanded
        .needs
        .iter()
        .map(|need| {
            assert_eq!(need.ingredient_id, "ing-flour");
            assert_eq!(need.line_path, "line-flour");
            let amount = need.amount.as_ref().expect("flour amount");
            (amount.unit.as_str(), amount.value)
        })
        .collect();
    amounts.sort_by_key(|(unit, _)| *unit);
    assert_eq!(amounts, [("g", 200.0), ("tbsp", 2.0)]);
}

#[test]
fn dual_weight_equivalents_prefer_metric_grams_deterministically_in_needs_and_costing() {
    // "1 cup herbs (1 oz; 25 g)" -> 25 g per batch (50 g at 2x), not 56.699 g.
    let recipes = json!([{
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
    }]);
    let expanded = expand(
        json!([{"recipe_id": "rcp-curry", "scale": 2.0, "line_index": 0}]),
        &recipes,
    );
    let amt = expanded.needs[0].amount.as_ref().unwrap();
    assert_eq!(amt.unit, "g");
    assert!((amt.value - 50.0).abs() < 1e-6);

    let costed = cost(
        "rcp-curry",
        json!([priced(
            "herbs",
            2.0,
            &[
                ((1.0, "each"), (100.0, "g")),
                ((100.0, "g"), (23.0, "kcal")),
            ],
        )]),
        &recipes,
    );
    assert!((costed.weight - 25.0).abs() < 1e-6);
}

#[test]
fn sparse_branded_zeros_never_lower_a_reported_nutrient() {
    let rice =
        |id: &str, name: &str, price, fdc_id, data_type: &str, [kcal, fat, fiber]: [f64; 3]| {
            let per_100 = |unit: &str, amount| WNutrientPer100 {
                unit: unit.to_string(),
                amount,
            };
            WProductInput {
                name: Some(name.to_string()),
                food: Some(WFoodInput {
                    fdc_id,
                    nutrients_per_100: vec![
                        per_100("kcal", kcal),
                        per_100("g fat", fat),
                        per_100("g fiber", fiber),
                    ],
                    data_type: Some(data_type.to_string()),
                    ..Default::default()
                }),
                ..product(id, Some(price), vec![])
            }
        };
    let sr_legacy = WProductInput {
        unit_mappings: vec![mapping((1.0, "each"), (32.0, "oz"))],
        ..rice(
            "prd-sr",
            "White Rice SR Legacy",
            5.14,
            169756,
            "sr_legacy_food",
            [365.0, 0.66, 1.3],
        )
    };
    let branded = rice(
        "prd-branded",
        "Organic White Rice Branded",
        4.74,
        999001,
        "branded_food",
        [356.0, 0.0, 0.0],
    );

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
        let input = serde_json::from_value(json!({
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
    let recipes = json!([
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
    ]);
    let costed = cost(
        "rcp-main",
        json!([
            priced(
                "beans",
                1.29,
                &[
                    ((1.0, "each"), (15.5, "oz")),
                    ((100.0, "g"), (139.0, "kcal")),
                ],
            ),
            priced(
                "salt",
                8.0,
                &[((1.0, "each"), (1360.0, "g")), ((1.0, "tsp"), (2.8, "g")),],
            ),
            priced(
                "tomato",
                2.19,
                &[
                    ((1.0, "each"), (28.0, "oz")),
                    ((100.0, "g"), (16.0, "kcal")),
                ],
            ),
        ]),
        &recipes,
    );
    let rows = &costed.rows;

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
    let value = |measure: &WMeasureResult| match measure {
        WMeasureResult::Ok(m) => m.value,
        other => panic!("{other:?}"),
    };
    let full_price = value(&rows[0].price);
    let adj_price = value(&rows[1].price);
    assert!((full_price - adj_price).abs() < 1e-6);
    let full_g = value(&rows[0].gram);
    let adj_g = value(&rows[1].gram);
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
        let mut row = json!({
            "id": "r-yogurt",
            "kind": "ingredient",
            "target_id": "ing-yogurt",
            "name": "Greek yogurt",
            "section_name": "FOR THE MARINADE",
            "amounts": [{"value": 75.0, "unit": "g"}]
        });
        if let Some(r) = explicit_ret {
            row["retained_fraction"] = json!(r);
        }
        let root_decisions = if let Some(r) = decision_ret {
            json!([{"r-yogurt": {"retained_fraction": r}}])
        } else {
            json!([])
        };
        serde_json::from_value(json!({
            "root_ids": ["rcp-marinated"],
            "root_decisions": root_decisions,
            "explain": false,
            "nutrient_targets": [{"code": "208", "unit": "kcal"}],
            "ingredients": [priced(
                "yogurt",
                1.5,
                &[
                    ((1.0, "each"), (150.0, "g")),
                    ((100.0, "g"), (100.0, "kcal")),
                ],
            )],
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

    let need = |amount, line_index| WAvailabilityNeed {
        amount,
        line_index,
        ..Default::default()
    };
    let out = evaluate_availability(WAvailabilityInput {
        groups: vec![WAvailabilityGroup {
            key: "ing-tom".to_string(),
            needs: vec![need(amount(3200.0, "g"), 0), need(amount(28.0, "oz"), 1)],
            products: vec![WAvailabilityProduct {
                product: WProductInput {
                    name: Some("Whole Peeled Tomatoes Can 28 oz".to_string()),
                    package_form: Some("can".to_string()),
                    ..product(
                        "prd-tom-28",
                        Some(2.19),
                        vec![mapping((1.0, "each"), (28.0, "oz"))],
                    )
                },
                on_hand: vec![],
            }],
            ..Default::default()
        }],
    });
    let g = &out.groups[0];
    let est = g.estimated_cost.expect("estimated cost");
    let chk = g.checkout_cost.expect("checkout cost");
    assert!(
        chk >= est,
        "checkout cost (${chk}) must never be less than estimated used cost (${est})"
    );
    assert!((chk - 6.0 * 2.19).abs() < 1e-6);
}

fn plus_extra_quantity(base: Value, extra: Value) -> Value {
    json!({
        "kind": "measured",
        "value": {
            "equivalents": [{"terms": [{"measure": base}]}],
            "plus_extra": {"text": "plus extra", "amount": {"terms": [{"measure": extra}]}}
        }
    })
}

#[test]
fn additive_subrecipe_amount_scales_needs_cost_and_tree_together() {
    let quantity = plus_extra_quantity(
        json!({"value": 200.0, "unit": "g"}),
        json!({"value": 1.0, "unit": "cup"}),
    );
    let recipe_yield = json!({"value":400.0,"unit":"g"});
    let equivalents = json!([{"value":2.0,"unit":"cup"}]);
    let recipes = json!([
        {"id":"parent","rows":[{"id":"sub","kind":"recipe","target_id":"child","name":"sauce","quantity":quantity}]},
        {"id":"child","recipe_yield":recipe_yield,"recipe_yield_equivalents":equivalents,
         "rows":[{"id":"leaf","kind":"ingredient","target_id":"ing-leaf","name":"flour","amounts":[{"value":100.0,"unit":"g"}]}]}
    ]);
    let need = expand(
        json!([{"recipe_id":"parent","scale":1.0,"line_index":0}]),
        &recipes,
    );
    assert!(need.blocked.is_empty());
    assert_eq!(need.needs.len(), 1);
    assert_eq!(need.needs[0].amount.as_ref().unwrap().value, 100.0);

    let tree = recipebridge::recipe_yield_fraction(serde_json::from_value(json!({
        "quantity": quantity, "recipe_yield": recipe_yield, "recipe_yield_equivalents": equivalents,
    })).unwrap());
    assert_eq!(tree.fraction, Some(1.0));

    let priced_leaf = priced(
        "leaf",
        4.0,
        &[
            ((1.0, "each"), (100.0, "g")),
            ((100.0, "g"), (300.0, "kcal")),
        ],
    );
    let result = cost("parent", json!([priced_leaf]), &recipes);
    assert!((result.price - 4.0).abs() < 1e-6);
    assert!(
        (result.weight - 400.0).abs() < 1e-6,
        "declared cooked weight: {}",
        result.weight
    );
    let WNutrientsResult::Ok(nutrients) = &result.rows[0].nutrients else {
        panic!("expected calories")
    };
    assert_eq!(nutrients.entries[0].value, 300.0);
}

#[test]
fn an_expanded_alternate_moves_every_part_of_a_line_in_one_split() {
    use recipebridge::WAvailabilityAlternate;

    let recipes = json!([{"id":"root","rows":[
        {"id":"selectable","kind":"ingredient","target_id":"flour","name":"flour",
         "modifier":"chopped",
         "quantity":plus_extra_quantity(json!({"value":200.0,"unit":"g"}), json!({"value":2.0,"unit":"tbsp"})),
         "options":[{"kind":"ingredient","target_id":"starch","name":"starch","amounts":[{"value":100.0,"unit":"g"}]}]},
        {"id":"fixed","kind":"ingredient","target_id":"flour","name":"flour","amounts":[{"value":20.0,"unit":"g"}]}
    ]}]);
    let expanded = expand(
        json!([{"recipe_id":"root","scale":1.0,"line_index":0}]),
        &recipes,
    );
    assert_eq!(expanded.needs.len(), 3);
    assert_eq!(
        serde_json::to_value(expanded.needs[0].density_qualifier).unwrap(),
        "chopped"
    );
    let to_need = |amount, line_index| WAvailabilityNeed {
        amount,
        line_index,
        ..Default::default()
    };
    let needs = expanded
        .needs
        .iter()
        .map(|need| to_need(need.amount.clone().unwrap(), need.line_index))
        .collect();
    let (indices, alternate_needs): (Vec<_>, Vec<_>) = expanded
        .needs
        .iter()
        .enumerate()
        .filter_map(|(index, need)| {
            let option = need.alternate_options.first()?;
            Some((
                index as u32,
                to_need(option.amount.clone().unwrap(), need.line_index),
            ))
        })
        .unzip();
    let input = WAvailabilityGroup {
        needs,
        alternates: vec![WAvailabilityAlternate {
            ingredient_id: "starch".into(),
            option_index: 1,
            usually_on_hand: false,
            products: vec![WAvailabilityProduct {
                product: WProductInput {
                    id: "starch".into(),
                    ..Default::default()
                },
                on_hand: vec![amount(100.0, "g")],
            }],
            need_indices: Some(indices),
            needs: Some(alternate_needs),
        }],
        ..Default::default()
    };
    let out = evaluate_availability(WAvailabilityInput {
        groups: vec![input],
    });
    let result = &out.groups[0];
    assert_eq!(result.need_value, Some(20.0));
    assert_eq!(result.alternate_splits.len(), 1);
    assert_eq!(result.alternate_splits[0].need_indices, [0, 1]);
    assert_eq!(result.alternate_splits[0].result.need_value, Some(100.0));
}

#[test]
fn additive_weight_conversion_warns_about_routes_on_other_products() {
    let quantity = plus_extra_quantity(
        json!({"value":100.0,"unit":"g"}),
        json!({"value":1.0,"unit":"tbsp"}),
    );
    let recipes = json!([{"id":"root","rows":[
        {"id":"spice","kind":"ingredient","target_id":"spice","name":"ground spice","quantity":quantity}
    ]}]);
    let products: Vec<_> = [("normal", 8.0), ("implausible", 150.0)]
        .into_iter()
        .map(|(id, grams)| json!({"id":id,"measured_prices":[],"unit_mappings":[mapping((1.0, "tbsp"), (grams, "g"))]}))
        .collect();
    let result = cost(
        "root",
        json!([{"id":"spice","products":products}]),
        &recipes,
    );
    assert!(
        result.rows[0]
            .warnings
            .iter()
            .any(|warning| warning.code == WRowWarningCode::SuspiciousUnitConversion)
    );
}

#[test]
fn conserved_nutrition_with_every_resolved_target_opted_out_is_missing() {
    let input = json!({
        "root_ids":["root"],"explain":false,
        "nutrient_targets":[{"code":"204","unit":"g fat"}],
        "ingredients":[
            {"id":"source","products":[{"id":"source-item","measured_prices":[],"unit_mappings":[mapping((100.0, "g"), (5.0, "g fat"))]}]},
            {"id":"derived","products":[],"nutrient_opt_out_codes":["204"],
             "derived_from":{"source_ingredient_id":"source","yield_factor":1.0,"nutrition_mode":"conserved"}}
        ],
        "recipes":[{"id":"root","rows":[
            {"id":"row","kind":"ingredient","target_id":"derived","name":"test food","amounts":[amount(100.0,"g")]}
        ]}]
    });
    let result = cost_recipes(serde_json::from_value(input).unwrap()).unwrap();
    let recipe = &result.recipes[0];
    assert!(matches!(recipe.rows[0].nutrients, WNutrientsResult::Err(_)));
    let estimate = serde_json::to_value(&recipe.rows[0].nutrition[0].estimate).unwrap();
    assert_eq!(estimate["reason"], "not_applicable");
}

#[test]
fn alternate_only_additive_part_does_not_increase_the_active_ingredient() {
    let recipes = json!([
        {"id":"root","rows":[
            {"id":"nested","kind":"recipe","target_id":"sub","name":"sub",
             "amounts":[amount(1.0,"cup")]}
        ]},
        {"id":"sub","recipe_yield":amount(2.0,"cup"),"rows":[
            {"id":"selectable","kind":"ingredient","target_id":"flour","name":"flour",
             "amounts":[amount(100.0,"g")],
             "options":[{"kind":"ingredient","target_id":"starch","name":"starch",
                         "quantity":plus_extra_quantity(json!(amount(100.0,"g")), json!(amount(2.0,"tbsp")))}]},
            {"id":"written-zero","kind":"ingredient","target_id":"oil","name":"oil",
             "amounts":[amount(0.0,"g")]}
        ]}
    ]);
    let expanded = expand(
        json!([{"recipe_id":"root","scale":4.0,"line_index":0}]),
        &recipes,
    );
    assert_eq!(expanded.needs.len(), 3);
    let wire = serde_json::to_value(&expanded.needs).unwrap();
    assert_eq!(wire[0]["amount"], json!(amount(200.0, "g")));
    assert!(wire[0].get("alternate_only").is_none());
    assert_eq!(wire[1]["amount"], json!(amount(0.0, "g")));
    assert_eq!(wire[1]["alternate_only"], true, "{wire}");
    assert_eq!(wire[2]["amount"], json!(amount(0.0, "g")));
    assert!(wire[2].get("alternate_only").is_none());

    let evaluate = |starch_stock| {
        let group = json!({
            "key": "flour",
            "needs": [
                {"amount": wire[0]["amount"], "line_index": 0},
                {"amount": wire[1]["amount"], "line_index": 0}
            ],
            "products": [{
                "product": {"id": "flour", "measured_prices": [], "unit_mappings": []},
                "on_hand": [amount(180.0, "g")]
            }],
            "alternates": [{
                "ingredient_id": "starch",
                "option_index": 1,
                "products": [{
                    "product": {"id": "starch", "measured_prices": [], "unit_mappings": [mapping((1.0, "tbsp"), (10.0, "g"))]},
                    "on_hand": [amount(starch_stock, "g")]
                }],
                "need_indices": [0, 1],
                "needs": [
                    {"amount": wire[0]["alternate_options"][0]["amount"], "line_index": 0},
                    {"amount": wire[1]["alternate_options"][0]["amount"], "line_index": 0}
                ]
            }]
        });
        let result =
            evaluate_availability(serde_json::from_value(json!({"groups": [group]})).unwrap());
        result.groups.into_iter().next().unwrap()
    };
    let short = evaluate(200.0);
    assert_eq!(short.need_value, Some(200.0));
    assert_eq!(short.satisfied_by_option_index, None);
    let covered = evaluate(240.0);
    assert_eq!(covered.need_value, Some(240.0));
    assert_eq!(covered.satisfied_by_option_index, Some(1));
}
