//! Synthetic integration tests for transitive `RecipeDecisions` across
//! `costing`, `needs`, and `availability`.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::BTreeMap;

use recipebridge::{
    WAmount, WCostingIngredient, WCostingInput, WCostingRecipe, WCostingRow, WDecisionSource,
    WLineOption, WNeedsBlockReason, WNeedsInput, WNeedsLine, WNeedsRecipe, WNeedsRow,
    WNutrientTarget, WProductInput, WRecipeDecisions, WRecipeLineDecision, WRowKind,
    WSourceMetadata, WSubRecipeDecisionMode, WUnitMapping, cost_recipes_impl,
    expand_recipe_needs_impl,
};
use recipebridge::{
    WAvailabilityAlternate, WAvailabilityGroup, WAvailabilityInput, WAvailabilityNeed,
    WAvailabilityProduct, WAvailabilityStatus, evaluate_availability,
};

fn amt(value: f64, unit: &str) -> WAmount {
    WAmount {
        unit: unit.to_string(),
        value,
        upper_value: None,
    }
}

fn mapping(a: (f64, &str), b: (f64, &str)) -> WUnitMapping {
    WUnitMapping {
        a: amt(a.0, a.1),
        b: amt(b.0, b.1),
        source: Some("synthetic".to_string()),
        source_metadata: Some(WSourceMetadata::Manual),
    }
}

fn costing_ing(id: &str, price_per_100g: f64, kcal_per_100g: f64) -> WCostingIngredient {
    WCostingIngredient {
        id: id.to_string(),
        nutrient_opt_out_codes: vec![],
        derived_from: None,
        products: vec![WProductInput {
            name: None,
            package_form: None,
            formulation_id: None,
            id: format!("prod-{id}"),
            price: None,
            unit_mappings: vec![
                mapping((100.0, "g"), (price_per_100g, "dollar")),
                mapping((100.0, "g"), (kcal_per_100g, "kcal")),
            ],
            food: None,
        }],
    }
}

fn kcal_targets() -> Vec<WNutrientTarget> {
    vec![WNutrientTarget {
        code: "208".to_string(),
        unit: "kcal".to_string(),
    }]
}

fn kcal_of(nutrients: &[recipebridge::WNutrientAmount]) -> f64 {
    nutrients
        .iter()
        .find(|n| n.code == "208")
        .map_or_default(|n| n.value)
}

fn close(actual: f64, expected: f64) {
    assert!(
        (actual - expected).abs() < 1e-4,
        "expected {expected}, got {actual}"
    );
}

#[test]
fn three_level_transitive_switching_and_sibling_memoization_safety() {
    // Root -> Sauce (r-sauce) -> SpiceMix (r-sauce/r-spice)
    // Root -> SpiceMix directly (r-direct-spice)
    // SpiceMix homemade uses 100 g spice-seed ($10, 400 kcal) per 100 g batch.
    // Option 1 on both SpiceMix rows is store-bought spice-jar ($2 per 100 g, 200 kcal).
    // Sauce yields 100 g from 100 g SpiceMix (1 batch) + 100 g base ($1, 100 kcal).
    let spice_opt = WLineOption {
        kind: WRowKind::Ingredient,
        target_id: "spice-jar".to_string(),
        name: "store-bought spice".to_string(),
        amounts: vec![],
        quantity: None,
        modifier: None,
        density_qualifier: None,
    };

    let spice_mix_costing = WCostingRecipe {
        id: "spice-mix".to_string(),
        recipe_yield: Some(amt(100.0, "g")),
        rows: vec![WCostingRow {
            id: "r-seed".to_string(),
            kind: WRowKind::Ingredient,
            target_id: "spice-seed".to_string(),
            name: "whole spice seeds".to_string(),
            amounts: vec![amt(100.0, "g")],
            ..Default::default()
        }],
        ..Default::default()
    };
    let sauce_costing = WCostingRecipe {
        id: "sauce".to_string(),
        recipe_yield: Some(amt(100.0, "g")),
        rows: vec![
            WCostingRow {
                id: "r-spice".to_string(),
                kind: WRowKind::Recipe,
                target_id: "spice-mix".to_string(),
                name: "Spice Mix".to_string(),
                amounts: vec![amt(100.0, "g")],
                options: vec![spice_opt.clone()],
                ..Default::default()
            },
            WCostingRow {
                id: "r-base".to_string(),
                kind: WRowKind::Ingredient,
                target_id: "base".to_string(),
                name: "sauce base".to_string(),
                amounts: vec![amt(100.0, "g")],
                ..Default::default()
            },
        ],
        ..Default::default()
    };
    let root_costing = WCostingRecipe {
        id: "root".to_string(),
        rows: vec![
            WCostingRow {
                id: "r-sauce".to_string(),
                kind: WRowKind::Recipe,
                target_id: "sauce".to_string(),
                name: "Sauce".to_string(),
                amounts: vec![amt(100.0, "g")],
                ..Default::default()
            },
            WCostingRow {
                id: "r-direct-spice".to_string(),
                kind: WRowKind::Recipe,
                target_id: "spice-mix".to_string(),
                name: "Spice Mix".to_string(),
                amounts: vec![amt(100.0, "g")],
                options: vec![spice_opt.clone()],
                ..Default::default()
            },
        ],
        ..Default::default()
    };

    let ingredients = vec![
        costing_ing("spice-seed", 10.0, 400.0),
        costing_ing("spice-jar", 2.0, 200.0),
        costing_ing("base", 1.0, 100.0),
    ];

    // Run 3 roots in ONE call to prove sub_totals memoization never poisons siblings:
    // root[0]: override ONLY nested "r-sauce/r-spice" -> store-bought ($2 + $1 + $10 = $13)
    // root[1]: default (no decisions) -> homemade everywhere ($10 + $1 + $10 = $21)
    // root[2]: override BOTH "r-sauce/r-spice" and "r-direct-spice" -> store-bought ($2 + $1 + $2 = $5)
    let mut only_nested: WRecipeDecisions = BTreeMap::new();
    only_nested.insert(
        "r-sauce/r-spice".to_string(),
        WRecipeLineDecision {
            option_index: Some(1),
            ..Default::default()
        },
    );
    let mut both_switched = only_nested.clone();
    both_switched.insert(
        "r-direct-spice".to_string(),
        WRecipeLineDecision {
            option_index: Some(1),
            ..Default::default()
        },
    );

    let costing = cost_recipes_impl(&WCostingInput {
        root_ids: vec!["root".to_string(), "root".to_string(), "root".to_string()],
        recipes: vec![root_costing, sauce_costing, spice_mix_costing],
        ingredients,
        nutrient_targets: kcal_targets(),
        explain: false,
        root_decisions: vec![only_nested.clone(), BTreeMap::new(), both_switched.clone()],
    })
    .expect("costing succeeds");

    close(costing.recipes[0].price, 13.0);
    close(kcal_of(&costing.recipes[0].nutrients), 700.0);
    close(costing.recipes[1].price, 21.0);
    close(kcal_of(&costing.recipes[1].nutrients), 900.0);
    close(costing.recipes[2].price, 5.0);
    close(kcal_of(&costing.recipes[2].nutrients), 500.0);

    // Same topology in needs expansion (single Expander call with 3 lines).
    let spice_mix_needs = WNeedsRecipe {
        id: "spice-mix".to_string(),
        name: "Spice Mix".to_string(),
        recipe_yield: Some(amt(100.0, "g")),
        rows: vec![WNeedsRow {
            id: "r-seed".to_string(),
            kind: WRowKind::Ingredient,
            target_id: "spice-seed".to_string(),
            name: "whole spice seeds".to_string(),
            amounts: vec![amt(100.0, "g")],
            ..Default::default()
        }],
        ..Default::default()
    };
    let sauce_needs = WNeedsRecipe {
        id: "sauce".to_string(),
        name: "Sauce".to_string(),
        recipe_yield: Some(amt(100.0, "g")),
        rows: vec![
            WNeedsRow {
                id: "r-spice".to_string(),
                kind: WRowKind::Recipe,
                target_id: "spice-mix".to_string(),
                name: "Spice Mix".to_string(),
                amounts: vec![amt(100.0, "g")],
                options: vec![spice_opt.clone()],
                ..Default::default()
            },
            WNeedsRow {
                id: "r-base".to_string(),
                kind: WRowKind::Ingredient,
                target_id: "base".to_string(),
                name: "sauce base".to_string(),
                amounts: vec![amt(100.0, "g")],
                ..Default::default()
            },
        ],
        ..Default::default()
    };
    let root_needs = WNeedsRecipe {
        id: "root".to_string(),
        name: "Root Dish".to_string(),
        rows: vec![
            WNeedsRow {
                id: "r-sauce".to_string(),
                kind: WRowKind::Recipe,
                target_id: "sauce".to_string(),
                name: "Sauce".to_string(),
                amounts: vec![amt(100.0, "g")],
                ..Default::default()
            },
            WNeedsRow {
                id: "r-direct-spice".to_string(),
                kind: WRowKind::Recipe,
                target_id: "spice-mix".to_string(),
                name: "Spice Mix".to_string(),
                amounts: vec![amt(100.0, "g")],
                options: vec![spice_opt],
                ..Default::default()
            },
        ],
        ..Default::default()
    };

    let needs_res = expand_recipe_needs_impl(&WNeedsInput {
        lines: vec![
            WNeedsLine {
                recipe_id: "root".to_string(),
                scale: 1.0,
                line_index: 0,
                decisions: only_nested,
            },
            WNeedsLine {
                recipe_id: "root".to_string(),
                scale: 1.0,
                line_index: 1,
                decisions: BTreeMap::new(),
            },
            WNeedsLine {
                recipe_id: "root".to_string(),
                scale: 1.0,
                line_index: 2,
                decisions: both_switched,
            },
        ],
        recipes: vec![root_needs, sauce_needs, spice_mix_needs],
    })
    .expect("needs expand");

    let ids_for = |idx: u32| -> Vec<(&str, &str)> {
        needs_res
            .needs
            .iter()
            .filter(|n| n.line_index == idx)
            .map(|n| (n.ingredient_id.as_str(), n.line_path.as_str()))
            .collect()
    };
    assert_eq!(
        ids_for(0),
        vec![
            ("spice-jar", "r-sauce/r-spice"),
            ("base", "r-sauce/r-base"),
            ("spice-seed", "r-direct-spice/r-seed"),
        ]
    );
    assert_eq!(
        ids_for(1),
        vec![
            ("spice-seed", "r-sauce/r-spice/r-seed"),
            ("base", "r-sauce/r-base"),
            ("spice-seed", "r-direct-spice/r-seed"),
        ]
    );
    assert_eq!(
        ids_for(2),
        vec![
            ("spice-jar", "r-sauce/r-spice"),
            ("base", "r-sauce/r-base"),
            ("spice-jar", "r-direct-spice"),
        ]
    );
}

#[test]
fn on_hand_drops_child_needs_while_preserving_full_cost_and_nutrition() {
    let sauce_costing = WCostingRecipe {
        id: "sauce".to_string(),
        recipe_yield: Some(amt(200.0, "g")),
        rows: vec![WCostingRow {
            id: "r-tomato".to_string(),
            kind: WRowKind::Ingredient,
            target_id: "tomato".to_string(),
            name: "tomato".to_string(),
            amounts: vec![amt(200.0, "g")],
            ..Default::default()
        }],
        ..Default::default()
    };
    let root_costing = WCostingRecipe {
        id: "root".to_string(),
        rows: vec![
            WCostingRow {
                id: "r-sauce".to_string(),
                kind: WRowKind::Recipe,
                target_id: "sauce".to_string(),
                name: "Sauce".to_string(),
                amounts: vec![amt(100.0, "g")],
                ..Default::default()
            },
            WCostingRow {
                id: "r-pasta".to_string(),
                kind: WRowKind::Ingredient,
                target_id: "pasta".to_string(),
                name: "pasta".to_string(),
                amounts: vec![amt(100.0, "g")],
                ..Default::default()
            },
        ],
        ..Default::default()
    };

    let mut decisions: WRecipeDecisions = BTreeMap::new();
    decisions.insert(
        "r-sauce".to_string(),
        WRecipeLineDecision {
            sub_recipe_mode: Some(WSubRecipeDecisionMode::OnHand),
            ..Default::default()
        },
    );

    let costing = cost_recipes_impl(&WCostingInput {
        root_ids: vec!["root".to_string()],
        recipes: vec![root_costing, sauce_costing],
        ingredients: vec![
            costing_ing("tomato", 4.0, 50.0),
            costing_ing("pasta", 1.0, 350.0),
        ],
        nutrient_targets: kcal_targets(),
        explain: false,
        root_decisions: vec![decisions.clone()],
    })
    .expect("costing succeeds");

    // 100g of 200g sauce = $4, 50 kcal + 100g pasta = $1, 350 kcal -> $5, 400 kcal!
    close(costing.recipes[0].price, 5.0);
    close(kcal_of(&costing.recipes[0].nutrients), 400.0);

    // Needs expansion: sauce is OnHand -> tomato is NOT requested and no blocked warning!
    // Even if sauce had NO yield, OnHand must not emit a MissingYield blocked warning.
    let sauce_needs = WNeedsRecipe {
        id: "sauce".to_string(),
        name: "Sauce".to_string(),
        recipe_yield: None,
        rows: vec![WNeedsRow {
            id: "r-tomato".to_string(),
            kind: WRowKind::Ingredient,
            target_id: "tomato".to_string(),
            name: "tomato".to_string(),
            amounts: vec![amt(200.0, "g")],
            ..Default::default()
        }],
        ..Default::default()
    };
    let root_needs = WNeedsRecipe {
        id: "root".to_string(),
        name: "Dinner".to_string(),
        rows: vec![
            WNeedsRow {
                id: "r-sauce".to_string(),
                kind: WRowKind::Recipe,
                target_id: "sauce".to_string(),
                name: "Sauce".to_string(),
                amounts: vec![amt(100.0, "g")],
                ..Default::default()
            },
            WNeedsRow {
                id: "r-pasta".to_string(),
                kind: WRowKind::Ingredient,
                target_id: "pasta".to_string(),
                name: "pasta".to_string(),
                amounts: vec![amt(100.0, "g")],
                ..Default::default()
            },
        ],
        ..Default::default()
    };

    let needs_res = expand_recipe_needs_impl(&WNeedsInput {
        lines: vec![WNeedsLine {
            recipe_id: "root".to_string(),
            scale: 1.0,
            line_index: 0,
            decisions,
        }],
        recipes: vec![root_needs, sauce_needs],
    })
    .expect("needs expand");

    assert!(needs_res.blocked.is_empty());
    assert_eq!(needs_res.needs.len(), 1);
    assert_eq!(needs_res.needs[0].ingredient_id, "pasta");
    let sauce_node = needs_res
        .decision_nodes
        .iter()
        .find(|n| n.line_path == "r-sauce")
        .expect("sauce decision node");
    assert_eq!(sauce_node.sub_recipe_mode, WSubRecipeDecisionMode::OnHand);
    assert_eq!(sauce_node.decision_source, WDecisionSource::Decision);
}

#[test]
fn excluded_rows_drop_from_totals_and_needs_while_preserving_row_alignment() {
    let root_costing = WCostingRecipe {
        id: "root".to_string(),
        rows: vec![
            WCostingRow {
                id: "r-flour".to_string(),
                kind: WRowKind::Ingredient,
                target_id: "flour".to_string(),
                name: "all-purpose flour".to_string(),
                amounts: vec![amt(100.0, "g")],
                ..Default::default()
            },
            WCostingRow {
                id: "r-garnish".to_string(),
                kind: WRowKind::Ingredient,
                target_id: "missing-herb".to_string(),
                name: "fancy garnish".to_string(),
                amounts: vec![amt(50.0, "g")],
                optional: true,
                ..Default::default()
            },
            WCostingRow {
                id: "r-salt".to_string(),
                kind: WRowKind::Ingredient,
                target_id: "salt".to_string(),
                name: "salt".to_string(),
                amounts: vec![],
                modifier: Some("to taste".to_string()),
                ..Default::default()
            },
        ],
        ..Default::default()
    };

    let mut decisions: WRecipeDecisions = BTreeMap::new();
    decisions.insert(
        "r-garnish".to_string(),
        WRecipeLineDecision {
            excluded: Some(true),
            ..Default::default()
        },
    );

    let costing = cost_recipes_impl(&WCostingInput {
        root_ids: vec!["root".to_string()],
        recipes: vec![root_costing],
        ingredients: vec![
            costing_ing("flour", 2.0, 360.0),
            costing_ing("salt", 0.1, 0.0),
        ],
        nutrient_targets: kcal_targets(),
        explain: false,
        root_decisions: vec![decisions.clone()],
    })
    .expect("costing succeeds");

    let rec = &costing.recipes[0];
    // 1:1 row alignment preserved (3 rows), but total_ingredients is 2 active rows.
    assert_eq!(rec.rows.len(), 3);
    assert_eq!(rec.baker_percentages.len(), 3);
    assert_eq!(rec.total_ingredients, 2);
    assert!(rec.rows[1].excluded);
    assert!(rec.rows[1].nutrition.is_empty());
    assert!(!rec.rows[1].missing.price);
    assert!(!rec.rows[1].missing.weight);
    assert!(!rec.rows[1].missing.nutrients);
    // Excluded missing-herb must NOT appear in missing_by_type.
    assert!(rec.missing_by_type.price.is_empty());
    assert!(rec.missing_by_type.weight.is_empty());
    assert!(rec.missing_by_type.nutrients.is_empty());
    assert_eq!(rec.nutrient_coverage[0].covered, 2);

    // Needs: excluded row emits a decision node with excluded=true, and zero needs.
    let root_needs = WNeedsRecipe {
        id: "root".to_string(),
        name: "Bread".to_string(),
        rows: vec![
            WNeedsRow {
                id: "r-flour".to_string(),
                kind: WRowKind::Ingredient,
                target_id: "flour".to_string(),
                name: "all-purpose flour".to_string(),
                amounts: vec![amt(100.0, "g")],
                ..Default::default()
            },
            WNeedsRow {
                id: "r-garnish".to_string(),
                kind: WRowKind::Ingredient,
                target_id: "missing-herb".to_string(),
                name: "fancy garnish".to_string(),
                amounts: vec![amt(50.0, "g")],
                optional: true,
                ..Default::default()
            },
        ],
        ..Default::default()
    };
    let needs_res = expand_recipe_needs_impl(&WNeedsInput {
        lines: vec![WNeedsLine {
            recipe_id: "root".to_string(),
            scale: 1.0,
            line_index: 0,
            decisions,
        }],
        recipes: vec![root_needs],
    })
    .expect("needs expand");

    assert_eq!(needs_res.needs.len(), 1);
    assert_eq!(needs_res.needs[0].ingredient_id, "flour");
    assert_eq!(needs_res.decision_nodes.len(), 1);
    assert!(needs_res.decision_nodes[0].excluded);
    assert_eq!(needs_res.decision_nodes[0].line_path, "r-garnish");
}

#[test]
fn default_substitute_three_layer_precedence() {
    // Sub-recipe `garam` has `default_substitute_ingredient_id = Some("garam-jar")`.
    // Homemade `garam` costs $10 / 100g; store-bought `garam-jar` costs $2 / 100g;
    // ad-hoc substitute `curry-powder` costs $3 / 100g.
    let garam_costing = WCostingRecipe {
        id: "garam".to_string(),
        recipe_yield: Some(amt(100.0, "g")),
        default_substitute_ingredient_id: Some("garam-jar".to_string()),
        default_substitute_ingredient_name: Some("store-bought garam".to_string()),
        rows: vec![WCostingRow {
            id: "r-cardamom".to_string(),
            kind: WRowKind::Ingredient,
            target_id: "cardamom".to_string(),
            name: "cardamom".to_string(),
            amounts: vec![amt(100.0, "g")],
            ..Default::default()
        }],
        ..Default::default()
    };
    // Row 1 lists `garam-jar` as Option 1 with custom amount 50 g -> should pick Option 1 ($1)!
    // Row 2 has NO options -> should substitute `garam-jar` directly inheriting 100 g ($2)!
    let root_costing = WCostingRecipe {
        id: "root".to_string(),
        rows: vec![
            WCostingRow {
                id: "r-with-opt".to_string(),
                kind: WRowKind::Recipe,
                target_id: "garam".to_string(),
                name: "Garam Masala".to_string(),
                amounts: vec![amt(100.0, "g")],
                options: vec![WLineOption {
                    kind: WRowKind::Ingredient,
                    target_id: "garam-jar".to_string(),
                    name: "jarred garam".to_string(),
                    amounts: vec![amt(50.0, "g")],
                    quantity: None,
                    modifier: None,
                    density_qualifier: None,
                }],
                ..Default::default()
            },
            WCostingRow {
                id: "r-no-opt".to_string(),
                kind: WRowKind::Recipe,
                target_id: "garam".to_string(),
                name: "Garam Masala".to_string(),
                amounts: vec![amt(100.0, "g")],
                ..Default::default()
            },
        ],
        ..Default::default()
    };

    let ingredients = vec![
        costing_ing("cardamom", 10.0, 300.0),
        costing_ing("garam-jar", 2.0, 250.0),
        costing_ing("curry-powder", 3.0, 200.0),
    ];

    // Layer 2 (no decision): r-with-opt -> Option 1 (50g = $1), r-no-opt -> default sub (100g = $2) => $3.
    // Layer 1 override: r-with-opt -> option_index 0 (homemade 100g = $10), r-no-opt -> ad-hoc curry-powder with 200g override ($6) => $16.
    let mut override_decisions: WRecipeDecisions = BTreeMap::new();
    override_decisions.insert(
        "r-with-opt".to_string(),
        WRecipeLineDecision {
            option_index: Some(0),
            ..Default::default()
        },
    );
    override_decisions.insert(
        "r-no-opt".to_string(),
        WRecipeLineDecision {
            substitute_ingredient_id: Some("curry-powder".to_string()),
            substitute_ingredient_name: Some("curry powder".to_string()),
            amounts_override: Some(vec![amt(200.0, "g")]),
            ..Default::default()
        },
    );

    let result = cost_recipes_impl(&WCostingInput {
        root_ids: vec!["root".to_string(), "root".to_string()],
        recipes: vec![root_costing, garam_costing],
        ingredients,
        nutrient_targets: kcal_targets(),
        explain: false,
        root_decisions: vec![BTreeMap::new(), override_decisions],
    })
    .expect("costing succeeds");

    // RecipeDefault layer
    let def = &result.recipes[0];
    close(def.price, 3.0);
    assert_eq!(def.rows[0].active_option_index, Some(1));
    assert_eq!(def.rows[0].effective_target_id, "garam-jar");
    assert_eq!(def.rows[0].kind, WRowKind::Ingredient);
    assert_eq!(def.rows[1].active_option_index, None);
    assert_eq!(def.rows[1].effective_target_id, "garam-jar");
    assert_eq!(def.rows[1].name, "store-bought garam");

    // Decision layer overrides RecipeDefault
    let ovr = &result.recipes[1];
    close(ovr.price, 16.0);
    assert_eq!(ovr.rows[0].active_option_index, Some(0));
    assert_eq!(ovr.rows[0].effective_target_id, "garam");
    assert_eq!(ovr.rows[0].kind, WRowKind::Recipe);
    assert_eq!(ovr.rows[1].active_option_index, None);
    assert_eq!(ovr.rows[1].effective_target_id, "curry-powder");
    assert_eq!(ovr.rows[1].name, "curry powder");
}

#[test]
fn quantified_or_alternatives_across_costing_needs_and_availability() {
    // "100 g garlic or 200 g ginger"
    let ginger_opt = WLineOption {
        kind: WRowKind::Ingredient,
        target_id: "ginger".to_string(),
        name: "fresh ginger".to_string(),
        amounts: vec![amt(200.0, "g")],
        quantity: None,
        modifier: None,
        density_qualifier: None,
    };

    // Costing: garlic $5/100g, ginger $1/100g -> Option 0 costs $5, Option 1 (200g) costs $2.
    let recipe_costing = WCostingRecipe {
        id: "paste".to_string(),
        rows: vec![WCostingRow {
            id: "r-aro".to_string(),
            kind: WRowKind::Ingredient,
            target_id: "garlic".to_string(),
            name: "garlic".to_string(),
            amounts: vec![amt(100.0, "g")],
            options: vec![ginger_opt.clone()],
            ..Default::default()
        }],
        ..Default::default()
    };
    let mut pick_ginger: WRecipeDecisions = BTreeMap::new();
    pick_ginger.insert(
        "r-aro".to_string(),
        WRecipeLineDecision {
            option_index: Some(1),
            ..Default::default()
        },
    );
    let costing = cost_recipes_impl(&WCostingInput {
        root_ids: vec!["paste".to_string(), "paste".to_string()],
        recipes: vec![recipe_costing],
        ingredients: vec![
            costing_ing("garlic", 5.0, 150.0),
            costing_ing("ginger", 1.0, 80.0),
        ],
        nutrient_targets: kcal_targets(),
        explain: false,
        root_decisions: vec![BTreeMap::new(), pick_ginger],
    })
    .expect("costing succeeds");
    close(costing.recipes[0].price, 5.0);
    close(costing.recipes[1].price, 2.0);
    close(costing.recipes[1].weight, 200.0);

    // Needs at 2x scale: garlic = 200g, alternate ginger = 400g!
    let needs_res = expand_recipe_needs_impl(&WNeedsInput {
        lines: vec![WNeedsLine {
            recipe_id: "paste".to_string(),
            scale: 2.0,
            line_index: 0,
            decisions: BTreeMap::new(),
        }],
        recipes: vec![WNeedsRecipe {
            id: "paste".to_string(),
            name: "Paste".to_string(),
            rows: vec![WNeedsRow {
                id: "r-aro".to_string(),
                kind: WRowKind::Ingredient,
                target_id: "garlic".to_string(),
                name: "garlic".to_string(),
                amounts: vec![amt(100.0, "g")],
                options: vec![ginger_opt],
                ..Default::default()
            }],
            ..Default::default()
        }],
    })
    .expect("needs expand");

    let need = &needs_res.needs[0];
    close(need.amount.as_ref().unwrap().value, 200.0);
    assert_eq!(need.alternate_options.len(), 1);
    assert_eq!(need.alternate_options[0].option_index, 1);
    assert_eq!(need.alternate_options[0].ingredient_id, "ginger");
    close(
        need.alternate_options[0].amount.as_ref().unwrap().value,
        400.0,
    );

    // Availability: 0g garlic on hand, 500g ginger on hand vs 400g ginger alternate need -> Ok via option_index 1!
    {
        let avail = evaluate_availability(WAvailabilityInput {
            groups: vec![WAvailabilityGroup {
                key: "garlic".to_string(),
                usually_on_hand: false,
                needs: vec![WAvailabilityNeed {
                    amount: amt(200.0, "g"),
                    line_index: 0,
                    optional: false,
                    usage: None,
                    density_qualifier: None,
                    co_product_part: None,
                }],
                products: vec![],
                alternates: vec![WAvailabilityAlternate {
                    ingredient_id: "ginger".to_string(),
                    option_index: 1,
                    usually_on_hand: false,
                    products: vec![WAvailabilityProduct {
                        product: WProductInput {
                            name: None,
                            package_form: None,
                            formulation_id: None,
                            id: "p-ginger".to_string(),
                            price: None,
                            unit_mappings: vec![],
                            food: None,
                        },
                        on_hand: vec![amt(500.0, "g")],
                    }],
                    needs: Some(vec![WAvailabilityNeed {
                        amount: amt(400.0, "g"),
                        line_index: 0,
                        optional: false,
                        usage: None,
                        density_qualifier: None,
                        co_product_part: None,
                    }]),
                    need_indices: None,
                }],
                pinned: false,
                stock_scope: None,
            }],
        });
        let g = &avail.groups[0];
        assert_eq!(g.status, WAvailabilityStatus::Ok);
        assert_eq!(g.satisfied_by_alternate_id.as_deref(), Some("ginger"));
        assert_eq!(g.satisfied_by_option_index, Some(1));
        assert_eq!(g.need_value, Some(400.0));
        assert_eq!(g.have_value, Some(500.0));
    }
}

#[test]
fn out_of_bounds_option_index_fallback_and_cycle_safety() {
    // Recipe A -> Recipe B (with Option 1 = Recipe A creating a cycle if chosen).
    // Also tests out-of-bounds option_index = 99 falling back cleanly to Option 0.
    let mut decisions: WRecipeDecisions = BTreeMap::new();
    decisions.insert(
        "r-oob".to_string(),
        WRecipeLineDecision {
            option_index: Some(99),
            ..Default::default()
        },
    );
    decisions.insert(
        "r-b/r-cycle".to_string(),
        WRecipeLineDecision {
            option_index: Some(1),
            ..Default::default()
        },
    );

    let recipe_a = WNeedsRecipe {
        id: "rec-a".to_string(),
        name: "A".to_string(),
        recipe_yield: Some(amt(100.0, "g")),
        rows: vec![
            WNeedsRow {
                id: "r-oob".to_string(),
                kind: WRowKind::Ingredient,
                target_id: "flour".to_string(),
                name: "flour".to_string(),
                amounts: vec![amt(100.0, "g")],
                ..Default::default()
            },
            WNeedsRow {
                id: "r-b".to_string(),
                kind: WRowKind::Recipe,
                target_id: "rec-b".to_string(),
                name: "B".to_string(),
                amounts: vec![amt(100.0, "g")],
                ..Default::default()
            },
        ],
        ..Default::default()
    };
    let recipe_b = WNeedsRecipe {
        id: "rec-b".to_string(),
        name: "B".to_string(),
        recipe_yield: Some(amt(100.0, "g")),
        rows: vec![WNeedsRow {
            id: "r-cycle".to_string(),
            kind: WRowKind::Ingredient,
            target_id: "salt".to_string(),
            name: "salt".to_string(),
            amounts: vec![amt(10.0, "g")],
            options: vec![WLineOption {
                kind: WRowKind::Recipe,
                target_id: "rec-a".to_string(),
                name: "A".to_string(),
                amounts: vec![amt(50.0, "g")],
                quantity: None,
                modifier: None,
                density_qualifier: None,
            }],
            ..Default::default()
        }],
        ..Default::default()
    };

    let needs_res = expand_recipe_needs_impl(&WNeedsInput {
        lines: vec![WNeedsLine {
            recipe_id: "rec-a".to_string(),
            scale: 1.0,
            line_index: 0,
            decisions,
        }],
        recipes: vec![recipe_a, recipe_b],
    })
    .expect("cycle terminates cleanly");

    // Out-of-bounds option_index 99 fell back to Option 0 (flour).
    assert_eq!(needs_res.needs.len(), 1);
    assert_eq!(needs_res.needs[0].ingredient_id, "flour");
    assert_eq!(needs_res.needs[0].active_option_index, 0);
    // Option 1 on rec-b created a cycle back to rec-a -> blocked with Cycle, no infinite loop.
    assert_eq!(needs_res.blocked.len(), 1);
    assert_eq!(needs_res.blocked[0].recipe_id, "rec-a");
    assert_eq!(needs_res.blocked[0].reason, WNeedsBlockReason::Cycle);
}

#[test]
fn needs_decision_nodes_surface_authored_and_synthetic_recipe_defaults() {
    // Sub-recipe 1: homemade syrup with store-bought default `syrup-bottle`.
    let syrup_recipe = WNeedsRecipe {
        id: "rec-syrup".to_string(),
        name: "Homemade Citrus Syrup".to_string(),
        recipe_yield: Some(amt(450.0, "ml")),
        default_substitute_ingredient_id: Some("syrup-bottle".to_string()),
        default_substitute_ingredient_name: Some("commercial syrup".to_string()),
        rows: vec![
            WNeedsRow {
                id: "r-sugar".to_string(),
                kind: WRowKind::Ingredient,
                target_id: "sugar".to_string(),
                name: "sugar".to_string(),
                amounts: vec![amt(250.0, "g")],
                ..Default::default()
            },
            WNeedsRow {
                id: "r-acid".to_string(),
                kind: WRowKind::Ingredient,
                target_id: "citric-acid".to_string(),
                name: "citric acid".to_string(),
                amounts: vec![amt(25.0, "g")],
                ..Default::default()
            },
        ],
        ..Default::default()
    };

    // Sub-recipe 2: homemade spice blend with store-bought default `blend-jar`,
    // NOT listed as an authored option on the parent line (synthetic default).
    let blend_recipe = WNeedsRecipe {
        id: "rec-blend".to_string(),
        name: "Homemade Spice Blend".to_string(),
        recipe_yield: Some(amt(100.0, "g")),
        default_substitute_ingredient_id: Some("blend-jar".to_string()),
        default_substitute_ingredient_name: Some("jarred spice blend".to_string()),
        rows: vec![WNeedsRow {
            id: "r-seed".to_string(),
            kind: WRowKind::Ingredient,
            target_id: "whole-spice".to_string(),
            name: "whole spice".to_string(),
            amounts: vec![amt(100.0, "g")],
            ..Default::default()
        }],
        ..Default::default()
    };

    let drink_recipe = WNeedsRecipe {
        id: "rec-drink".to_string(),
        name: "Citrus Drink".to_string(),
        rows: vec![
            WNeedsRow {
                id: "r-syrup".to_string(),
                kind: WRowKind::Recipe,
                target_id: "rec-syrup".to_string(),
                name: "Homemade Citrus Syrup".to_string(),
                amounts: vec![amt(27.0, "ml")],
                options: vec![WLineOption {
                    kind: WRowKind::Ingredient,
                    target_id: "syrup-bottle".to_string(),
                    name: "commercial syrup".to_string(),
                    amounts: vec![amt(40.0, "ml")],
                    quantity: None,
                    modifier: None,
                    density_qualifier: None,
                }],
                ..Default::default()
            },
            WNeedsRow {
                id: "r-blend".to_string(),
                kind: WRowKind::Recipe,
                target_id: "rec-blend".to_string(),
                name: "Homemade Spice Blend".to_string(),
                amounts: vec![amt(2.0, "g")],
                ..Default::default()
            },
        ],
        ..Default::default()
    };

    // 1. Run both default (line 0) and explicit `option_index: 0` override (line 1)
    // in one expansion pass at scale 25.
    let mut explicit = BTreeMap::new();
    explicit.insert(
        "r-syrup".to_string(),
        WRecipeLineDecision {
            option_index: Some(0),
            ..Default::default()
        },
    );
    explicit.insert(
        "r-blend".to_string(),
        WRecipeLineDecision {
            option_index: Some(0),
            ..Default::default()
        },
    );
    let res = expand_recipe_needs_impl(&WNeedsInput {
        lines: vec![
            WNeedsLine {
                recipe_id: "rec-drink".to_string(),
                scale: 25.0,
                line_index: 0,
                decisions: BTreeMap::new(),
            },
            WNeedsLine {
                recipe_id: "rec-drink".to_string(),
                scale: 25.0,
                line_index: 1,
                decisions: explicit,
            },
        ],
        recipes: vec![drink_recipe, syrup_recipe, blend_recipe],
    })
    .expect("expand succeeds");

    // Line 0 (no explicit decisions): both sub-recipes resolve via `recipe_default`.
    let syrup_need = res
        .needs
        .iter()
        .find(|n| n.line_index == 0 && n.ingredient_id == "syrup-bottle")
        .expect("commercial syrup selected by recipe_default");
    close(syrup_need.amount.as_ref().unwrap().value, 1000.0);

    let blend_need = res
        .needs
        .iter()
        .find(|n| n.line_index == 0 && n.ingredient_id == "blend-jar")
        .expect("jarred spice blend selected by synthetic recipe_default");
    close(blend_need.amount.as_ref().unwrap().value, 50.0);

    // Authored-option node: Option 1 is active and marked `is_recipe_default`.
    let syrup_node = res
        .decision_nodes
        .iter()
        .find(|n| n.line_index == 0 && n.line_path == "r-syrup")
        .expect("syrup decision node");
    assert_eq!(syrup_node.decision_source, WDecisionSource::RecipeDefault);
    assert_eq!(syrup_node.active_option_index, Some(1));
    assert_eq!(syrup_node.options.len(), 2);
    assert_eq!(syrup_node.options[0].option_index, Some(0));
    assert!(!syrup_node.options[0].is_recipe_default);
    close(syrup_node.options[0].amount.as_ref().unwrap().value, 675.0);
    assert_eq!(syrup_node.options[1].option_index, Some(1));
    assert!(syrup_node.options[1].is_recipe_default);
    close(syrup_node.options[1].amount.as_ref().unwrap().value, 1000.0);

    // Synthetic-default node: `active_option_index` stays `None` (NOT coerced to 0!),
    // and `options` appends a synthetic option with `option_index: None, is_recipe_default: true`.
    let blend_node = res
        .decision_nodes
        .iter()
        .find(|n| n.line_index == 0 && n.line_path == "r-blend")
        .expect("blend decision node");
    assert_eq!(blend_node.decision_source, WDecisionSource::RecipeDefault);
    assert_eq!(blend_node.active_option_index, None);
    assert_eq!(blend_node.options.len(), 2);
    assert_eq!(blend_node.options[0].option_index, Some(0));
    assert_eq!(blend_node.options[0].kind, WRowKind::Recipe);
    assert!(!blend_node.options[0].is_recipe_default);
    assert_eq!(blend_node.options[1].option_index, None);
    assert_eq!(blend_node.options[1].kind, WRowKind::Ingredient);
    assert_eq!(blend_node.options[1].target_id, "blend-jar");
    assert_eq!(blend_node.options[1].name, "jarred spice blend");
    assert!(blend_node.options[1].is_recipe_default);
    close(blend_node.options[1].amount.as_ref().unwrap().value, 50.0);

    // Line 1 (explicit `option_index: 0`): expands homemade children while keeping
    // the synthetic default option visible for switching back.
    // 675 ml / 450 ml = 1.5x syrup batch -> 375g sugar, 37.5g citric acid; 50g / 100g = 0.5x blend -> 50g whole spice.
    assert!(
        res.needs
            .iter()
            .filter(|n| n.line_index == 1)
            .all(|n| n.ingredient_id != "syrup-bottle" && n.ingredient_id != "blend-jar")
    );
    let sugar_need = res
        .needs
        .iter()
        .find(|n| n.line_index == 1 && n.ingredient_id == "sugar")
        .unwrap();
    close(sugar_need.amount.as_ref().unwrap().value, 375.0);
    let acid_need = res
        .needs
        .iter()
        .find(|n| n.line_index == 1 && n.ingredient_id == "citric-acid")
        .unwrap();
    close(acid_need.amount.as_ref().unwrap().value, 37.5);
    let spice_need = res
        .needs
        .iter()
        .find(|n| n.line_index == 1 && n.ingredient_id == "whole-spice")
        .unwrap();
    close(spice_need.amount.as_ref().unwrap().value, 50.0);

    let blend_override_node = res
        .decision_nodes
        .iter()
        .find(|n| n.line_index == 1 && n.line_path == "r-blend")
        .unwrap();
    assert_eq!(
        blend_override_node.decision_source,
        WDecisionSource::Decision
    );
    assert_eq!(blend_override_node.active_option_index, Some(0));
    assert_eq!(blend_override_node.options.len(), 2);
    assert!(blend_override_node.options[1].is_recipe_default);
    assert_eq!(blend_override_node.options[1].option_index, None);
}
