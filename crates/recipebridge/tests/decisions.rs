//! Synthetic integration tests for transitive `RecipeDecisions` across
//! `costing`, `needs`, and `availability`.

mod common;

use common::{
    amount as amt, ingredient, line, mapping, nutrient, nutrient_targets, option, product, recipe,
    sub_line,
};
use recipebridge::{
    WAvailabilityAlternate, WAvailabilityGroup, WAvailabilityInput, WAvailabilityNeed,
    WAvailabilityProduct, WAvailabilityStatus, WCostingIngredient, WCostingInput, WDecisionSource,
    WLineOption, WNeedsBlockReason, WNeedsInput, WNeedsLine, WNeedsResult, WNutrientAmount,
    WRecipe, WRecipeCosting, WRecipeDecisions, WRecipeLineDecision, WRecipeRow, WRowKind,
    WSubRecipeDecisionMode, cost_recipes_impl, evaluate_availability, expand_recipe_needs_impl,
};

fn costing_ing(id: &str, price_per_100g: f64, kcal_per_100g: f64) -> WCostingIngredient {
    ingredient(
        id,
        vec![
            mapping((100.0, "g"), (price_per_100g, "dollar")),
            mapping((100.0, "g"), (kcal_per_100g, "kcal")),
        ],
    )
}

fn kcal_of(nutrients: &[WNutrientAmount]) -> f64 {
    nutrient(nutrients, "208")
}

fn close(actual: f64, expected: f64) {
    assert!(
        (actual - expected).abs() < 1e-4,
        "expected {expected}, got {actual}"
    );
}

/// An ingredient line for `target`, in grams.
fn ing(id: &str, target: &str, grams: f64) -> WRecipeRow {
    line(id, target, grams, "g")
}

/// A sub-recipe line for `target`, in grams.
fn sub(id: &str, target: &str, grams: f64) -> WRecipeRow {
    sub_line(id, target, grams, "g")
}

fn decide<const N: usize>(lines: [(&str, WRecipeLineDecision); N]) -> WRecipeDecisions {
    lines
        .map(|(path, decision)| (path.to_string(), decision))
        .into()
}

fn pick(option_index: u32) -> WRecipeLineDecision {
    WRecipeLineDecision {
        option_index: Some(option_index),
        ..Default::default()
    }
}

/// Costs `recipes[0]` once per decision set, all in ONE call.
#[cfg(test)]
fn cost(
    recipes: Vec<WRecipe>,
    ingredients: Vec<WCostingIngredient>,
    root_decisions: Vec<WRecipeDecisions>,
) -> Vec<WRecipeCosting> {
    cost_recipes_impl(&WCostingInput {
        root_ids: vec![recipes[0].id.clone(); root_decisions.len()],
        recipes,
        ingredients,
        nutrient_targets: nutrient_targets(&[("208", "kcal")]),
        explain: false,
        root_decisions,
    })
    .expect("costing succeeds")
    .recipes
}

/// Expands `recipes[0]` once per decision set in ONE call; `line_index` is the set's position.
#[cfg(test)]
fn needs(recipes: Vec<WRecipe>, scale: f64, decisions: Vec<WRecipeDecisions>) -> WNeedsResult {
    let lines = (0..)
        .zip(decisions)
        .map(|(line_index, decisions)| WNeedsLine {
            recipe_id: recipes[0].id.clone(),
            scale,
            line_index,
            decisions,
        })
        .collect();
    expand_recipe_needs_impl(&WNeedsInput { lines, recipes }).expect("needs expand")
}

#[test]
fn three_level_transitive_switching_and_sibling_memoization_safety() {
    // Root -> Sauce (r-sauce) -> SpiceMix (r-sauce/r-spice)
    // Root -> SpiceMix directly (r-direct-spice)
    // SpiceMix homemade uses 100 g spice-seed ($10, 400 kcal) per 100 g batch.
    // Option 1 on both SpiceMix rows is store-bought spice-jar ($2 per 100 g, 200 kcal).
    // Sauce yields 100 g from 100 g SpiceMix (1 batch) + 100 g base ($1, 100 kcal).
    let jar = || vec![option("spice-jar", "store-bought spice", vec![])];
    let recipes = || {
        vec![
            recipe(
                "root",
                None,
                vec![
                    sub("r-sauce", "sauce", 100.0),
                    WRecipeRow {
                        options: jar(),
                        ..sub("r-direct-spice", "spice-mix", 100.0)
                    },
                ],
            ),
            recipe(
                "sauce",
                Some(amt(100.0, "g")),
                vec![
                    WRecipeRow {
                        options: jar(),
                        ..sub("r-spice", "spice-mix", 100.0)
                    },
                    ing("r-base", "base", 100.0),
                ],
            ),
            recipe(
                "spice-mix",
                Some(amt(100.0, "g")),
                vec![ing("r-seed", "spice-seed", 100.0)],
            ),
        ]
    };

    // Run 3 roots in ONE call to prove sub_totals memoization never poisons siblings:
    // root[0]: override ONLY nested "r-sauce/r-spice" -> store-bought ($2 + $1 + $10 = $13)
    // root[1]: default (no decisions) -> homemade everywhere ($10 + $1 + $10 = $21)
    // root[2]: override BOTH "r-sauce/r-spice" and "r-direct-spice" -> store-bought ($2 + $1 + $2 = $5)
    let decisions = vec![
        decide([("r-sauce/r-spice", pick(1))]),
        decide([]),
        decide([("r-sauce/r-spice", pick(1)), ("r-direct-spice", pick(1))]),
    ];

    let costing = cost(
        recipes(),
        vec![
            costing_ing("spice-seed", 10.0, 400.0),
            costing_ing("spice-jar", 2.0, 200.0),
            costing_ing("base", 1.0, 100.0),
        ],
        decisions.clone(),
    );

    close(costing[0].price, 13.0);
    close(kcal_of(&costing[0].nutrients), 700.0);
    close(costing[1].price, 21.0);
    close(kcal_of(&costing[1].nutrients), 900.0);
    close(costing[2].price, 5.0);
    close(kcal_of(&costing[2].nutrients), 500.0);

    // Same topology in needs expansion (single Expander call with 3 lines).
    let needs_res = needs(recipes(), 1.0, decisions);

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
    let recipes = |sauce_yield| {
        vec![
            recipe(
                "root",
                None,
                vec![
                    sub("r-sauce", "sauce", 100.0),
                    ing("r-pasta", "pasta", 100.0),
                ],
            ),
            recipe("sauce", sauce_yield, vec![ing("r-tomato", "tomato", 200.0)]),
        ]
    };
    let decisions = decide([(
        "r-sauce",
        WRecipeLineDecision {
            sub_recipe_mode: Some(WSubRecipeDecisionMode::OnHand),
            ..Default::default()
        },
    )]);

    let costing = cost(
        recipes(Some(amt(200.0, "g"))),
        vec![
            costing_ing("tomato", 4.0, 50.0),
            costing_ing("pasta", 1.0, 350.0),
        ],
        vec![decisions.clone()],
    );

    // 100g of 200g sauce = $4, 50 kcal + 100g pasta = $1, 350 kcal -> $5, 400 kcal!
    close(costing[0].price, 5.0);
    close(kcal_of(&costing[0].nutrients), 400.0);

    // Needs expansion: sauce is OnHand -> tomato is NOT requested and no blocked warning!
    // Even if sauce had NO yield, OnHand must not emit a MissingYield blocked warning.
    let needs_res = needs(recipes(None), 1.0, vec![decisions]);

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
    let flour = || ing("r-flour", "flour", 100.0);
    let garnish = || WRecipeRow {
        name: "fancy garnish".to_string(),
        optional: false,
        ..ing("r-garnish", "missing-herb", 50.0)
    };
    let salt = WRecipeRow {
        amounts: vec![],
        modifier: Some("to taste".to_string()),
        ..ing("r-salt", "salt", 0.0)
    };
    let decisions = decide([(
        "r-garnish",
        WRecipeLineDecision {
            excluded: Some(true),
            ..Default::default()
        },
    )]);

    let costing = cost(
        vec![recipe("root", None, vec![flour(), garnish(), salt])],
        vec![
            costing_ing("flour", 2.0, 360.0),
            costing_ing("salt", 0.1, 0.0),
        ],
        vec![decisions.clone()],
    );

    let rec = &costing[0];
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
    let needs_res = needs(
        vec![recipe("root", None, vec![flour(), garnish()])],
        1.0,
        vec![decisions],
    );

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
    let garam = WRecipe {
        default_substitute_ingredient_id: Some("garam-jar".to_string()),
        default_substitute_ingredient_name: Some("store-bought garam".to_string()),
        ..recipe(
            "garam",
            Some(amt(100.0, "g")),
            vec![ing("r-cardamom", "cardamom", 100.0)],
        )
    };
    // Row 1 lists `garam-jar` as Option 1 with custom amount 50 g -> should pick Option 1 ($1)!
    // Row 2 has NO options -> should substitute `garam-jar` directly inheriting 100 g ($2)!
    let root = recipe(
        "root",
        None,
        vec![
            WRecipeRow {
                options: vec![option("garam-jar", "jarred garam", vec![amt(50.0, "g")])],
                ..sub("r-with-opt", "garam", 100.0)
            },
            sub("r-no-opt", "garam", 100.0),
        ],
    );

    // Layer 2 (no decision): r-with-opt -> Option 1 (50g = $1), r-no-opt -> default sub (100g = $2) => $3.
    // Layer 1 override: r-with-opt -> option_index 0 (homemade 100g = $10), r-no-opt -> ad-hoc curry-powder with 200g override ($6) => $16.
    let override_decisions = decide([
        ("r-with-opt", pick(0)),
        (
            "r-no-opt",
            WRecipeLineDecision {
                substitute_ingredient_id: Some("curry-powder".to_string()),
                substitute_ingredient_name: Some("curry powder".to_string()),
                amounts_override: Some(vec![amt(200.0, "g")]),
                ..Default::default()
            },
        ),
    ]);

    let result = cost(
        vec![root, garam],
        vec![
            costing_ing("cardamom", 10.0, 300.0),
            costing_ing("garam-jar", 2.0, 250.0),
            costing_ing("curry-powder", 3.0, 200.0),
        ],
        vec![decide([]), override_decisions],
    );

    // RecipeDefault layer
    let def = &result[0];
    close(def.price, 3.0);
    assert_eq!(def.rows[0].active_option_index, Some(1));
    assert_eq!(def.rows[0].effective_target_id, "garam-jar");
    assert_eq!(def.rows[0].kind, WRowKind::Ingredient);
    assert_eq!(def.rows[1].active_option_index, None);
    assert_eq!(def.rows[1].effective_target_id, "garam-jar");
    assert_eq!(def.rows[1].name, "store-bought garam");

    // Decision layer overrides RecipeDefault
    let ovr = &result[1];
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
    let paste = || {
        let garlic_or_ginger = WRecipeRow {
            options: vec![option("ginger", "fresh ginger", vec![amt(200.0, "g")])],
            ..ing("r-aro", "garlic", 100.0)
        };
        vec![recipe("paste", None, vec![garlic_or_ginger])]
    };

    // Costing: garlic $5/100g, ginger $1/100g -> Option 0 costs $5, Option 1 (200g) costs $2.
    let costing = cost(
        paste(),
        vec![
            costing_ing("garlic", 5.0, 150.0),
            costing_ing("ginger", 1.0, 80.0),
        ],
        vec![decide([]), decide([("r-aro", pick(1))])],
    );
    close(costing[0].price, 5.0);
    close(costing[1].price, 2.0);
    close(costing[1].weight, 200.0);

    // Needs at 2x scale: garlic = 200g, alternate ginger = 400g!
    let needs_res = needs(paste(), 2.0, vec![decide([])]);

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
        let need = |grams| WAvailabilityNeed {
            amount: amt(grams, "g"),
            ..Default::default()
        };
        let avail = evaluate_availability(WAvailabilityInput {
            groups: vec![WAvailabilityGroup {
                key: "garlic".to_string(),
                needs: vec![need(200.0)],
                alternates: vec![WAvailabilityAlternate {
                    ingredient_id: "ginger".to_string(),
                    option_index: 1,
                    products: vec![WAvailabilityProduct {
                        product: product("p-ginger", None, vec![]),
                        on_hand: vec![amt(500.0, "g")],
                    }],
                    needs: Some(vec![need(400.0)]),
                    ..Default::default()
                }],
                ..Default::default()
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
    let recipe_a = recipe(
        "rec-a",
        Some(amt(100.0, "g")),
        vec![ing("r-oob", "flour", 100.0), sub("r-b", "rec-b", 100.0)],
    );
    let recipe_b = recipe(
        "rec-b",
        Some(amt(100.0, "g")),
        vec![WRecipeRow {
            options: vec![WLineOption {
                kind: WRowKind::Recipe,
                ..option("rec-a", "A", vec![amt(50.0, "g")])
            }],
            ..ing("r-cycle", "salt", 10.0)
        }],
    );

    let needs_res = needs(
        vec![recipe_a, recipe_b],
        1.0,
        vec![decide([("r-oob", pick(99)), ("r-b/r-cycle", pick(1))])],
    );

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
    let syrup_recipe = WRecipe {
        default_substitute_ingredient_id: Some("syrup-bottle".to_string()),
        default_substitute_ingredient_name: Some("commercial syrup".to_string()),
        ..recipe(
            "rec-syrup",
            Some(amt(450.0, "ml")),
            vec![
                ing("r-sugar", "sugar", 250.0),
                ing("r-acid", "citric-acid", 25.0),
            ],
        )
    };

    // Sub-recipe 2: homemade spice blend with store-bought default `blend-jar`,
    // NOT listed as an authored option on the parent line (synthetic default).
    let blend_recipe = WRecipe {
        default_substitute_ingredient_id: Some("blend-jar".to_string()),
        default_substitute_ingredient_name: Some("jarred spice blend".to_string()),
        ..recipe(
            "rec-blend",
            Some(amt(100.0, "g")),
            vec![ing("r-seed", "whole-spice", 100.0)],
        )
    };

    let drink_recipe = recipe(
        "rec-drink",
        None,
        vec![
            WRecipeRow {
                options: vec![option(
                    "syrup-bottle",
                    "commercial syrup",
                    vec![amt(40.0, "ml")],
                )],
                ..sub_line("r-syrup", "rec-syrup", 27.0, "ml")
            },
            sub("r-blend", "rec-blend", 2.0),
        ],
    );

    // 1. Run both default (line 0) and explicit `option_index: 0` override (line 1)
    // in one expansion pass at scale 25.
    let res = needs(
        vec![drink_recipe, syrup_recipe, blend_recipe],
        25.0,
        vec![
            decide([]),
            decide([("r-syrup", pick(0)), ("r-blend", pick(0))]),
        ],
    );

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

#[test]
fn decision_walker_uses_the_same_path_as_needs_for_an_empty_child_id() {
    let input = serde_json::from_value(serde_json::json!({
        "root_id": "root",
        "recipes": [
            {"id": "root", "lines": [
                {"id": "parent-line", "kind": "recipe", "target_id": "child", "name": "child"}
            ]},
            {"id": "child", "lines": [
                {"id": "", "kind": "ingredient", "target_id": "ingredient", "name": "ingredient"}
            ]}
        ]
    }))
    .unwrap();
    let result = recipebridge::resolve_recipe_decisions(input);
    assert_eq!(result.entries.len(), 2);
    assert_eq!(
        result.entries[1].line_path,
        recipebridge::join_path("parent-line", "")
    );
}
