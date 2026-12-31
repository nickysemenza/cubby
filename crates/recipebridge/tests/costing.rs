//! Parity suite for the costing engine — the `calculateTotals` cases from
//! apps/web/src/lib/recipe-costing.unit.test.ts, expected values preserved.
//! The TS suite re-verifies the same numbers through the wasm boundary; this
//! file is the native-target net that runs in CI without a wasm runtime.

// Integration tests are a separate crate, so lib.rs's `cfg_attr(test, …)` allow
// doesn't reach here — test assertions legitimately unwrap/expect.
mod common;

use std::assert_matches;

use common::{amount, ingredient, mapping, multi_product, product, recipe, sub_line};
use recipebridge::{
    ComponentSource, WAmount, WCostingIngredient, WCostingInput, WMeasureEstimate, WMeasureResult,
    WMeasuredPrice, WNutrientTarget, WNutrientsResult, WProductInput, WRecipe, WRecipeCosting,
    WRecipeRow, WRowKind, WUnitMapping, cost_recipes_impl, parse_ingredient,
};

// ─── Fixture builders (mirror the TS test builders) ─────────────────────────

/// An ingredient with no product at all (forces missing price/weight/nutrients).
fn empty_ingredient(id: &str) -> WCostingIngredient {
    multi_product(id, vec![])
}

fn row(
    id: &str,
    name: &str,
    amt: Option<(f64, &str)>,
    modifier: Option<&str>,
    section: Option<&str>,
) -> WRecipeRow {
    WRecipeRow {
        id: id.to_string(),
        kind: WRowKind::Ingredient,
        target_id: id.to_string(),
        name: name.to_string(),
        amounts: amt.map(|(v, u)| amount(v, u)).into_iter().collect(),
        modifier: modifier.map(String::from),
        section_name: section.map(String::from),
        ..Default::default()
    }
}

fn sub_recipe_row(sub_id: &str, amt: (f64, &str)) -> WRecipeRow {
    WRecipeRow {
        name: "sub-recipe".to_string(),
        ..sub_line(&format!("link-{sub_id}"), sub_id, amt.0, amt.1)
    }
}

fn targets() -> Vec<WNutrientTarget> {
    // The relevant TIER1 subset, kcal last like the TS yield-mapping order
    // doesn't require — order only drives output entry order.
    common::nutrient_targets(&[("203", "g protein"), ("307", "mg sodium"), ("208", "kcal")])
}

fn cost(
    rows: Vec<WRecipeRow>,
    ingredients: Vec<WCostingIngredient>,
    sub_recipes: Vec<WRecipe>,
) -> WRecipeCosting {
    cost_with(rows, ingredients, sub_recipes, false)
}

#[cfg(test)]
fn cost_with(
    rows: Vec<WRecipeRow>,
    ingredients: Vec<WCostingIngredient>,
    sub_recipes: Vec<WRecipe>,
    explain: bool,
) -> WRecipeCosting {
    let mut recipes = vec![recipe("root", None, rows)];
    recipes.extend(sub_recipes);
    let input = WCostingInput {
        root_ids: vec!["root".to_string()],
        recipes,
        ingredients,
        nutrient_targets: targets(),
        explain,
        root_decisions: vec![],
    };
    cost_recipes_impl(&input)
        .expect("costing succeeds")
        .recipes
        .remove(0)
}

fn nutrient(r: &WRecipeCosting, code: &str) -> f64 {
    common::nutrient(&r.nutrients, code)
}

#[cfg(test)]
fn nutrient_estimate<'a>(r: &'a WRecipeCosting, code: &str) -> &'a WMeasureEstimate {
    &r.estimates
        .nutrition
        .iter()
        .find(|entry| entry.code == code)
        .unwrap_or_else(|| panic!("missing estimate for nutrient {code}"))
        .estimate
}

fn assert_close(actual: f64, expected: f64, tol: f64, what: &str) {
    assert!(
        (actual - expected).abs() < tol,
        "{what}: expected ~{expected}, got {actual}"
    );
}

/// Assert a `WMeasureResult` is `Ok` and within `tol` of `expected`.
#[cfg(test)]
fn assert_measure_close(result: &WMeasureResult, expected: f64, tol: f64, what: &str) {
    assert_matches!(
        result,
        WMeasureResult::Ok(m) if (m.value - expected).abs() < tol,
        "{what}: expected ~{expected}"
    );
}

// ─── Shared ingredients (the TS describe-block fixtures) ────────────────────

fn chicken() -> WCostingIngredient {
    ingredient(
        "ing1",
        vec![
            mapping((1.0, "pound"), (453.59, "gram")),
            mapping((1.0, "pound"), (5.99, "dollar")),
            mapping((100.0, "g"), (20.0, "g protein")),
            mapping((100.0, "g"), (200.0, "kcal")),
        ],
    )
}

fn flour_mappings() -> Vec<WUnitMapping> {
    vec![
        mapping((1.0, "cup"), (100.0, "gram")),
        mapping((100.0, "g"), (364.0, "kcal")),
        mapping((100.0, "g"), (10.0, "g protein")),
        mapping((1.0, "cup"), (1.0, "dollar")),
    ]
}

fn oil() -> WCostingIngredient {
    ingredient(
        "oil",
        vec![
            mapping((100.0, "g"), (884.0, "kcal")),
            mapping((1000.0, "g"), (5.0, "dollar")),
        ],
    )
}

fn flour_cup() -> WRecipeRow {
    row("flour", "flour", Some((1.0, "cup")), None, None)
}

fn frying_oil() -> WRecipeRow {
    row("oil", "neutral oil", None, Some("for frying"), None)
}

// ─── calculateTotals ─────────────────────────────────────────────────────────

#[test]
fn calculates_totals_with_all_data_available() {
    // rice: 1 cup = 200 g; 1 cup = $2.50; 100 g = 7 g protein = 130 kcal
    let rice = ingredient(
        "ing2",
        vec![
            mapping((1.0, "cup"), (200.0, "gram")),
            mapping((1.0, "cup"), (2.5, "dollar")),
            mapping((100.0, "g"), (7.0, "g protein")),
            mapping((100.0, "g"), (130.0, "kcal")),
        ],
    );
    let r = cost(
        vec![
            row("ing1", "chicken", Some((1.0, "pound")), None, None),
            row("ing2", "rice", Some((2.0, "cup")), None, None),
        ],
        vec![chicken(), rice],
        vec![],
    );

    assert_eq!(r.total_ingredients, 2);
    assert_close(r.price, 10.99, 0.005, "price"); // 5.99 + 5.00
    assert_close(r.weight, 853.592, 0.05, "weight"); // 1 lb = 453.592 g, + 400
    assert_close(nutrient(&r, "208"), 1427.18, 0.05, "kcal");
    assert_close(nutrient(&r, "203"), 118.718, 0.05, "protein");
    assert!(r.missing_by_type.price.is_empty());
    assert!(r.missing_by_type.weight.is_empty());
    assert!(r.missing_by_type.nutrients.is_empty());
}

#[test]
fn handles_completely_missing_data() {
    let r = cost(
        vec![row(
            "ing1",
            "unknown ingredient",
            Some((1.0, "unknownunit")),
            None,
            None,
        )],
        vec![empty_ingredient("ing1")],
        vec![],
    );

    assert_eq!(r.total_ingredients, 1);
    assert_eq!(r.price, 0.0);
    assert_eq!(r.weight, 0.0);
    assert_eq!(nutrient(&r, "203"), 0.0);
    assert_eq!(nutrient(&r, "208"), 0.0);
    assert_eq!(r.missing_by_type.price, vec!["unknown ingredient"]);
    assert_eq!(r.missing_by_type.weight, vec!["unknown ingredient"]);
    assert_eq!(r.missing_by_type.nutrients, vec!["unknown ingredient"]);
}

#[test]
fn handles_partially_missing_data() {
    let r = cost(
        vec![
            row("ing1", "chicken", Some((1.0, "pound")), None, None),
            row("ing2", "unknown spice", Some((1.0, "teaspoon")), None, None),
        ],
        vec![chicken(), empty_ingredient("ing2")],
        vec![],
    );

    assert_eq!(r.total_ingredients, 2);
    assert_close(r.price, 5.99, 0.005, "price");
    assert_close(r.weight, 453.592, 0.05, "weight");
    assert_eq!(r.missing_by_type.price, vec!["unknown spice"]);
    assert_eq!(r.missing_by_type.weight, vec!["unknown spice"]);
    assert_eq!(r.missing_by_type.nutrients, vec!["unknown spice"]);
}

#[test]
fn handles_missing_only_specific_data_types() {
    let name = "ingredient with weight only";
    let weight_only = ingredient("ing1", vec![mapping((1.0, "cup"), (240.0, "gram"))]);
    let r = cost(
        vec![row("ing1", name, Some((1.0, "cup")), None, None)],
        vec![weight_only],
        vec![],
    );

    assert_eq!(r.price, 0.0);
    assert_eq!(r.weight, 240.0);
    assert_eq!(r.missing_by_type.price, vec![name]);
    assert!(r.missing_by_type.weight.is_empty());
    assert_eq!(r.missing_by_type.nutrients, vec![name]);
}

#[test]
fn handles_row_with_no_amounts() {
    let name = "problematic ingredient";
    let r = cost(
        vec![row("ing1", name, None, None, None)],
        vec![empty_ingredient("ing1")],
        vec![],
    );

    assert_eq!(r.price, 0.0);
    assert_eq!(r.weight, 0.0);
    assert_eq!(r.missing_by_type.price, vec![name]);
    assert_eq!(r.missing_by_type.weight, vec![name]);
    assert_eq!(r.missing_by_type.nutrients, vec![name]);
}

// ─── Sub-recipes ─────────────────────────────────────────────────────────────

#[test]
fn rolls_sub_recipe_totals_into_parent_scaled_by_yield() {
    let tomato = ingredient(
        "tomato",
        vec![
            mapping((1.0, "cup"), (100.0, "gram")),
            mapping((1.0, "cup"), (1.0, "dollar")),
            mapping((100.0, "g"), (10.0, "g protein")),
            mapping((100.0, "g"), (50.0, "kcal")),
        ],
    );
    let pasta = ingredient(
        "pasta",
        vec![
            mapping((1.0, "scoop"), (100.0, "gram")),
            mapping((1.0, "scoop"), (3.0, "dollar")),
            mapping((100.0, "g"), (5.0, "g protein")),
            mapping((100.0, "g"), (100.0, "kcal")),
        ],
    );
    // Sub-recipe "tomato sauce" yields 4 cups; uses 4 cups of tomato.
    // Its totals: $4, 400 g, 40 g protein, 200 kcal.
    let sauce = recipe(
        "sauce",
        Some(amount(4.0, "cup")),
        vec![row("tomato", "tomato", Some((4.0, "cup")), None, None)],
    );

    // Parent: 1 scoop pasta + 2 cups of the 4-cup sauce (= half).
    let r = cost(
        vec![
            row("pasta", "pasta", Some((1.0, "scoop")), None, None),
            sub_recipe_row("sauce", (2.0, "cup")),
        ],
        vec![tomato, pasta],
        vec![sauce],
    );

    assert_close(r.price, 5.0, 0.005, "price"); // pasta $3 + half of $4
    assert_close(r.weight, 300.0, 0.05, "weight"); // 100 + half of 400
    assert_close(nutrient(&r, "203"), 25.0, 0.05, "protein"); // 5 + 20
    assert_close(nutrient(&r, "208"), 200.0, 0.05, "kcal"); // 100 + 100
    assert!(r.missing_by_type.price.is_empty());
    assert!(r.missing_by_type.weight.is_empty());
    assert!(r.missing_by_type.nutrients.is_empty());
    assert_eq!(r.total_ingredients, 2);
}

fn partial_tomato_sauce_fixture() -> (WCostingIngredient, WRecipe) {
    let tomato = ingredient(
        "tomato",
        vec![
            mapping((1.0, "cup"), (100.0, "gram")),
            mapping((100.0, "g"), (50.0, "kcal")),
        ],
    );
    let sauce = recipe(
        "sauce",
        Some(amount(4.0, "cup")),
        vec![row("tomato", "tomato", Some((4.0, "cup")), None, None)],
    );
    (tomato, sauce)
}

fn assert_partial_sauce_costing(r: &WRecipeCosting) {
    assert_eq!(r.price, 0.0);
    assert_close(r.weight, 200.0, 0.05, "weight");
    assert_close(nutrient(r, "208"), 100.0, 0.05, "kcal");
    assert_eq!(r.missing_by_type.price, vec!["sub-recipe"]);
    assert!(r.missing_by_type.weight.is_empty());
    assert!(r.missing_by_type.nutrients.is_empty());
    assert!(r.rows[0].missing.price);
    assert!(!r.rows[0].missing.weight);
    assert!(!r.rows[0].missing.nutrients);
}

#[test]
fn partial_sub_recipe_totals_still_contribute_but_mark_parent_missing() {
    let (tomato, sauce) = partial_tomato_sauce_fixture();

    let r = cost(
        vec![sub_recipe_row("sauce", (2.0, "cup"))],
        vec![tomato],
        vec![sauce],
    );

    assert_partial_sauce_costing(&r);
}

#[test]
fn partial_sub_recipe_missing_flags_propagate_through_nested_recipes() {
    let (tomato, sauce) = partial_tomato_sauce_fixture();
    let composed = recipe(
        "composed",
        Some(amount(1.0, "batch")),
        vec![sub_recipe_row("sauce", (2.0, "cup"))],
    );

    let r = cost(
        vec![sub_recipe_row("composed", (1.0, "batch"))],
        vec![tomato],
        vec![sauce, composed],
    );

    assert_partial_sauce_costing(&r);
}

#[test]
fn diamond_sub_recipe_dependencies_resolve_consistently() {
    // root uses the same yielded sub twice (memoized after the first
    // encounter) — both rows must contribute identical, correct values.
    let tomato = ingredient(
        "tomato",
        vec![
            mapping((1.0, "cup"), (100.0, "gram")),
            mapping((1.0, "cup"), (1.0, "dollar")),
        ],
    );
    let sauce = recipe(
        "sauce",
        Some(amount(4.0, "cup")),
        vec![row("tomato", "tomato", Some((4.0, "cup")), None, None)],
    );
    let mut second = sub_recipe_row("sauce", (2.0, "cup"));
    second.id = "link-sauce-2".to_string();

    let r = cost(
        vec![sub_recipe_row("sauce", (2.0, "cup")), second],
        vec![tomato],
        vec![sauce],
    );

    // Each 2-cup row = half of the sauce's $4 / 400 g.
    assert_close(r.price, 4.0, 0.005, "price");
    assert_close(r.weight, 400.0, 0.05, "weight");
    assert!(r.missing_by_type.price.is_empty());
}

#[test]
fn guards_against_cycles_without_hanging() {
    // A uses B, B uses A. A's known ingredient must be counted only once.
    let recipe_a = recipe(
        "recA",
        Some(amount(1.0, "batch")),
        vec![
            row("known", "known ingredient", Some((100.0, "g")), None, None),
            sub_recipe_row("recB", (1.0, "batch")),
        ],
    );
    let recipe_b = recipe(
        "recB",
        Some(amount(1.0, "batch")),
        vec![sub_recipe_row("recA", (1.0, "batch"))],
    );
    let input = WCostingInput {
        root_ids: vec!["recA".to_string()],
        recipes: vec![recipe_a, recipe_b],
        ingredients: vec![ingredient(
            "known",
            vec![mapping((100.0, "g"), (2.0, "dollar"))],
        )],
        nutrient_targets: targets(),
        explain: false,
        root_decisions: vec![],
    };

    // Should terminate (visited-set cycle guard), not hang.
    let result = cost_recipes_impl(&input).expect("terminates");
    let rec_a = &result.recipes[0];
    assert_eq!(rec_a.price, 2.0, "root ingredient counted once");
    assert_eq!(rec_a.weight, 100.0, "root ingredient weight counted once");
    assert_eq!(rec_a.missing_by_type.price, vec!["sub-recipe"]);

    // The root guard also owns a direct self-reference.
    let mut input = input;
    input.recipes[0].rows[1] = sub_recipe_row("recA", (1.0, "batch"));
    let result = cost_recipes_impl(&input).expect("self-reference terminates");
    assert_eq!(result.recipes[0].price, 2.0);
    assert_eq!(result.recipes[0].weight, 100.0);
}

#[test]
fn sub_recipe_referenced_both_inside_and_outside_a_cycle() {
    // The hardest memo/taint topology. root references S directly (clean) AND
    // references T, whose subtree is cyclic (T→U→T) but also reaches the same
    // S (U→S). S must resolve to identical values in both the clean direct
    // encounter and the tainted subtree — the cache (filled clean, read under
    // taint) must neither poison S nor be poisoned by the cycle.
    let tomato = ingredient(
        "tomato",
        vec![
            mapping((1.0, "cup"), (100.0, "gram")),
            mapping((1.0, "cup"), (1.0, "dollar")),
        ],
    );
    // S "sauce": yields 4 cup; 4 cup tomato → $4 / 400 g. 2 cup of it = $2 / 200 g.
    let sauce = recipe(
        "S",
        Some(amount(4.0, "cup")),
        vec![row("tomato", "tomato", Some((4.0, "cup")), None, None)],
    );
    // U "u": yields 1 batch; references T (closes the cycle → guarded → missing)
    // and S (2 cup → $2 / 200 g). So U = $2 / 200 g.
    let u = recipe(
        "U",
        Some(amount(1.0, "batch")),
        vec![
            sub_recipe_row("T", (1.0, "batch")),
            sub_recipe_row("S", (2.0, "cup")),
        ],
    );
    // T "t": yields 1 batch; references U (1 batch → full U = $2 / 200 g).
    let t = recipe(
        "T",
        Some(amount(1.0, "batch")),
        vec![sub_recipe_row("U", (1.0, "batch"))],
    );

    // root: direct S row FIRST (fills the clean cache), then the cyclic T branch
    // (reaches S again via U, as a cache hit).
    let mut direct_s = sub_recipe_row("S", (2.0, "cup"));
    direct_s.id = "link-S-direct".to_string();
    let r = cost(
        vec![direct_s, sub_recipe_row("T", (1.0, "batch"))],
        vec![tomato],
        vec![sauce, u, t],
    );

    // Direct S row resolves to $2 / 200 g — the cache value is correct.
    assert_measure_close(&r.rows[0].price, 2.0, 0.005, "direct S price");
    // Both branches contribute $2 / 200 g (S directly + T→U→S), so the cycle is
    // broken cleanly and S is identical across the clean/tainted boundary. The
    // cyclic branch still marks the parent row incomplete: it contributed the
    // non-cyclic numeric portion, but part of its child graph failed.
    assert_close(r.price, 4.0, 0.005, "total price");
    assert_close(r.weight, 400.0, 0.05, "total weight");
    assert_eq!(r.missing_by_type.price, vec!["sub-recipe"]);
    assert_eq!(r.missing_by_type.weight, vec!["sub-recipe"]);
}

#[test]
fn empty_recipe_costs_to_zero() {
    let r = cost(vec![], vec![], vec![]);
    assert_eq!(r.total_ingredients, 0);
    assert_eq!(r.price, 0.0);
    assert_eq!(r.weight, 0.0);
    assert!(r.nutrients.is_empty());
    assert!(r.rows.is_empty());
    assert!(r.baker_percentages.is_empty());
    assert!(r.missing_by_type.price.is_empty());
    assert!(r.missing_by_type.weight.is_empty());
    assert!(r.missing_by_type.nutrients.is_empty());
}

#[test]
fn flags_yield_less_sub_recipe_as_missing() {
    let sauce = recipe(
        "sauce",
        None,
        vec![row("tomato", "tomato", Some((1.0, "cup")), None, None)],
    );
    let r = cost(
        vec![sub_recipe_row("sauce", (2.0, "cup"))],
        vec![],
        vec![sauce],
    );

    assert_eq!(r.price, 0.0);
    assert_eq!(r.weight, 0.0);
    assert_eq!(r.missing_by_type.price, vec!["sub-recipe"]);
    assert_eq!(r.missing_by_type.weight, vec!["sub-recipe"]);
    assert_eq!(r.missing_by_type.nutrients, vec!["sub-recipe"]);
}

// ─── Consumption model (through the real classifier) ────────────────────────

fn cost_flour_and_frying_oil(explain: bool) -> WRecipeCosting {
    cost_with(
        vec![flour_cup(), frying_oil()],
        vec![ingredient("flour", flour_mappings()), oil()],
        vec![],
        explain,
    )
}

#[test]
fn unmeasured_frying_oil_absorbed_estimate() {
    let r = cost_flour_and_frying_oil(false);

    // batter = 100 g flour; absorbed oil = 0.15 * 100 = 15 g
    assert_close(r.weight, 115.0, 0.5, "weight");
    // kcal: flour 364 + oil (15/100 * 884 = 132.6, graph-rounded)
    assert_close(nutrient(&r, "208"), 496.6, 0.5, "kcal");
    assert_close(nutrient(&r, "203"), 10.0, 0.5, "protein"); // flour only
    assert_close(r.price, 1.075, 0.05, "price"); // $1 + ~$0.075
    assert!(r.missing_by_type.price.is_empty());
    assert!(r.missing_by_type.weight.is_empty());
    assert!(r.missing_by_type.nutrients.is_empty());
    assert_eq!(r.total_ingredients, 2);
}

#[test]
fn control_without_frying_medium_is_unchanged() {
    let r = cost(
        vec![flour_cup()],
        vec![ingredient("flour", flour_mappings())],
        vec![],
    );
    assert_close(r.weight, 100.0, 0.5, "weight");
    assert_close(nutrient(&r, "208"), 364.0, 0.5, "kcal");
}

#[test]
fn measured_frying_oil_full_cost_absorbed_weight_excluded_from_basis() {
    // "100 g oil, for frying" — the amount is the pot, not consumption.
    let measured_oil = row(
        "oil",
        "neutral oil",
        Some((100.0, "g")),
        Some("for frying"),
        None,
    );
    let r = cost(
        vec![flour_cup(), measured_oil],
        vec![ingredient("flour", flour_mappings()), oil()],
        vec![],
    );

    // Weight: flour 100 + absorbed 15 — NOT 200; the pot never feeds the basis.
    assert_close(r.weight, 115.0, 0.5, "weight");
    // kcal: 364 + 132.6 — NOT 364 + 884.
    assert_close(nutrient(&r, "208"), 496.6, 0.5, "kcal");
    // Price: flour $1 + the FULL pot $0.50 — you bought it.
    assert_close(r.price, 1.5, 0.005, "price");
    assert!(r.missing_by_type.price.is_empty());
}

#[test]
fn prefers_stated_weight_over_volume_sharing_one_basis() {
    // Flour written as both "2 cups" and "8½ oz", with only a cup→g density
    // mapping (no oz mapping). The canonical amount is the ounce: weight resolves
    // via the mass identity to 241 g (not 2×100 = 200 g from the cup density),
    // and calories ride that same 241 g basis — not a mix.
    let flour_row = WRecipeRow {
        amounts: vec![amount(2.0, "cup"), amount(8.5, "oz")],
        ..flour_cup()
    };
    let flour = ingredient(
        "flour",
        vec![
            mapping((1.0, "cup"), (100.0, "gram")),
            mapping((100.0, "g"), (364.0, "kcal")),
        ],
    );

    let r = cost(vec![flour_row], vec![flour], vec![]);

    assert_close(r.weight, 241.0, 0.6, "weight"); // 8.5 oz, not the 200 g cup density
    assert_close(nutrient(&r, "208"), 877.0, 2.0, "kcal"); // 241 g basis, not 200 g
}

#[test]
fn frying_medium_with_no_mapping_fails_gracefully() {
    let r = cost(
        vec![flour_cup(), frying_oil()],
        vec![
            ingredient("flour", flour_mappings()),
            empty_ingredient("oil"),
        ],
        vec![],
    );

    // 100 g flour + ~15 g estimated absorbed oil. The oil has no mappings, but
    // its estimated weight is already in grams, so it resolves via the unit
    // engine's mass identity (no density needed) and counts toward total weight —
    // consistent with a mapped frying medium. Cost/nutrients still can't resolve
    // (no food link), so the oil stays in missing_by_type.nutrients.
    assert_close(r.weight, 115.0, 0.5, "weight");
    assert_close(nutrient(&r, "208"), 364.0, 0.5, "kcal");
    assert!(
        r.missing_by_type
            .nutrients
            .contains(&"neutral oil".to_string())
    );
}

#[test]
fn estimate_only_recipe_has_no_basis() {
    let r = cost(vec![frying_oil()], vec![oil()], vec![]);

    assert_eq!(r.weight, 0.0);
    assert!(r.missing_by_type.price.contains(&"neutral oil".to_string()));
    assert!(
        r.missing_by_type
            .weight
            .contains(&"neutral oil".to_string())
    );
    assert!(
        r.missing_by_type
            .nutrients
            .contains(&"neutral oil".to_string())
    );
}

/// salt: 100 g = 38758 mg sodium; 100 g = $0.10
fn salt() -> WCostingIngredient {
    ingredient(
        "salt",
        vec![
            mapping((100.0, "g"), (38758.0, "mg sodium")),
            mapping((100.0, "g"), (0.1, "dollar")),
        ],
    )
}

#[test]
fn totals_are_order_independent() {
    let ings = || vec![ingredient("flour", flour_mappings()), oil(), salt()];
    let salt_to_taste = || row("salt", "salt", None, Some("to taste"), None);

    let forward = cost(
        vec![flour_cup(), frying_oil(), salt_to_taste()],
        ings(),
        vec![],
    );
    let reversed = cost(
        vec![salt_to_taste(), frying_oil(), flour_cup()],
        ings(),
        vec![],
    );

    assert_close(reversed.weight, forward.weight, 1e-5, "weight");
    assert_close(reversed.price, forward.price, 1e-5, "price");
    for n in &forward.nutrients {
        assert_close(nutrient(&reversed, &n.code), n.value, 1e-9, &n.code);
    }
    assert_eq!(forward.nutrients.len(), reversed.nutrients.len());
}

#[test]
fn seasoning_salt_to_taste_one_percent_of_basis() {
    let r = cost(
        vec![
            flour_cup(),
            row("salt", "salt", None, Some("to taste"), None),
        ],
        vec![ingredient("flour", flour_mappings()), salt()],
        vec![],
    );

    // 1 g salt (0.01 × 100 g flour) → ~387.6 mg sodium, ~$0.001
    assert_close(r.weight, 101.0, 0.5, "weight");
    assert_close(nutrient(&r, "307"), 387.6, 0.5, "sodium");
    // Tight on purpose: the salt's $0.001 is a tenth of a cent, so a conversion
    // that rounds to whole cents drops it entirely and leaves the flour's $1.00
    // alone. At 0.005 that passed while the seasoning cost nothing.
    assert_close(r.price, 1.001, 1e-9, "price");
    assert!(r.missing_by_type.nutrients.is_empty());
}

/// RCP-57WV: 825 g of bread flour out of a 5 lb bag priced at $8 reported $0.00,
/// because resolving the amount to `each` rounded 0.363763 bags down to zero
/// whole bags. The recipe still claimed full cost coverage, so nothing surfaced
/// it — a focaccia costed 95¢.
#[test]
fn scalar_priced_product_costs_a_fraction_of_a_package() {
    let bread_flour = multi_product(
        "bread-flour",
        vec![product(
            "prod-bread-flour",
            Some(8.0),
            vec![
                mapping((1.0, "each"), (5.0, "lb")),
                mapping((1.0, "cup"), (120.0, "g")),
            ],
        )],
    );
    let r = cost(
        vec![row(
            "bread-flour",
            "bread flour",
            Some((825.0, "g")),
            None,
            None,
        )],
        vec![bread_flour],
        vec![],
    );

    // 825 / (5 × 453.59237) = 0.363763 bags × $8
    assert_close(r.price, 2.910104, 1e-5, "price");
    assert!(r.missing_by_type.price.is_empty());
}

/// A whole-package amount must still cost one package — the fix restores
/// fractions without disturbing the integral case.
#[test]
fn scalar_priced_product_still_costs_whole_packages_exactly() {
    let bags = multi_product(
        "bags",
        vec![product(
            "prod-bags",
            Some(8.0),
            vec![mapping((1.0, "each"), (5.0, "lb"))],
        )],
    );
    let r = cost(
        vec![row("bags", "bags", Some((2.0, "each")), None, None)],
        vec![bags],
        vec![],
    );
    assert_close(r.price, 16.0, 1e-9, "price");
}

/// A scalar price must not mask a stored money edge that is cheaper and more
/// precise. Olive oil carries both: one product priced per bottle, another with
/// a real per-ml edge. Selecting the scalar unconditionally ignored the latter.
#[test]
fn stored_money_edge_wins_when_cheaper_than_the_scalar_price() {
    let olive_oil = multi_product(
        "olive-oil",
        vec![
            // 750 ml bottle @ $15.29 → $0.0204/ml
            product(
                "prod-bottle",
                Some(15.29),
                vec![
                    mapping((1.0, "each"), (750.0, "ml")),
                    mapping((1.0, "ml"), (0.92, "g")),
                ],
            ),
            // 499.79 ml @ $7.79 → $0.0156/ml, the cheaper per-ml price
            product(
                "prod-per-ml",
                None,
                vec![
                    mapping((499.79, "ml"), (7.79, "dollar")),
                    mapping((1.0, "ml"), (0.92, "g")),
                ],
            ),
        ],
    );
    let r = cost_with(
        vec![row("olive-oil", "olive oil", Some((30.0, "g")), None, None)],
        vec![olive_oil],
        vec![],
        true,
    );

    // 30 g ÷ 0.92 g/ml = 32.6087 ml × $0.0155864/ml = $0.5083
    assert_close(r.price, 0.5083, 1e-3, "price");
    assert_money_path(&r, 30.0);
}

/// The other side of that comparison: when the scalar price is the cheaper of
/// the two, it must win. Guards against "cheapest" quietly becoming "always
/// prefer the stored edge" — the mirror-image of the bug above.
#[test]
fn scalar_price_wins_when_cheaper_than_the_stored_money_edge() {
    // One product, both routes: $1/bag of 1000 g, and a stored edge at ten times
    // that. The bag works out to $0.10 for 100 g, the edge to $1.00.
    let both = multi_product(
        "both",
        vec![product(
            "prod-both",
            Some(1.0),
            vec![
                mapping((1.0, "each"), (1000.0, "g")),
                mapping((100.0, "g"), (1.0, "dollar")),
            ],
        )],
    );
    let r = cost_with(
        vec![row("both", "both", Some((100.0, "g")), None, None)],
        vec![both],
        vec![],
        true,
    );

    assert_close(r.price, 0.1, 1e-9, "price");
    assert_money_path(&r, 100.0);
}

/// These cases enter money paths at grams and leave at the normalized cent.
#[cfg(test)]
fn assert_money_path(result: &WRecipeCosting, grams: f64) {
    let path = result.rows[0]
        .paths
        .as_ref()
        .expect("row paths")
        .money
        .as_ref()
        .expect("winning money path");
    assert_eq!(path.first().expect("money hop").from_unit, "g");
    assert_eq!(path.last().expect("money hop").to_unit, "cent");
    let cents = path.iter().fold(grams, |value, step| value * step.factor);
    assert_close(cents / 100.0, result.price, 1e-5, "explained price");
}

#[test]
fn explain_uses_the_reachable_fallback_amount() {
    let mut food_row = row("food", "food", Some((100.0, "g")), None, None);
    food_row.amounts.push(amount(2.0, "scoop"));
    let result = cost_with(
        vec![food_row],
        vec![ingredient(
            "food",
            vec![mapping((1.0, "scoop"), (3.0, "dollar"))],
        )],
        vec![],
        true,
    );
    assert_close(result.price, 6.0, 1e-9, "fallback price");
    let path = result.rows[0]
        .paths
        .as_ref()
        .unwrap()
        .money
        .as_ref()
        .unwrap();
    assert_eq!(path.first().unwrap().from_unit, "scoop");
    let cents = path.iter().fold(2.0, |value, step| value * step.factor);
    assert_close(cents / 100.0, 6.0, 1e-9, "fallback explained price");
}

/// `each` is a different package on every product, and every `1 each = <size>`
/// normalizes onto the one `whole ↔ g` edge, which the graph keeps last-wins.
/// Resolving `each` on the merged graph and multiplying by a different
/// product's price mixed one product's package with another's price: 36 g of
/// Thai basil became 0.16 of the 0.5 lb bag × the 0.5 oz pack's price. The
/// price leg must resolve `each` through the priced product's OWN package.
/// Both product orders are asserted because the old result depended on which
/// product was listed last (36/226 × $1 = $0.16 one way, $2.57 the other).
#[test]
fn each_resolves_through_the_priced_products_own_package() {
    let pack = || product("pack", Some(1.0), vec![mapping((1.0, "each"), (14.0, "g"))]);
    let bag = || {
        product(
            "bag",
            Some(3.59),
            vec![mapping((1.0, "each"), (226.0, "g"))],
        )
    };
    for products in [vec![pack(), bag()], vec![bag(), pack()]] {
        let r = cost(
            vec![row("basil", "thai basil", Some((36.0, "g")), None, None)],
            vec![multi_product("basil", products)],
            vec![],
        );
        // min(36/14 × $1 = $2.5714, 36/226 × $3.59 = $0.5719)
        assert_close(r.price, 36.0 / 226.0 * 3.59, 1e-6, "price");
        assert!(r.missing_by_type.price.is_empty());
    }
}

/// Each product answers `1 cup` and `1 each` from its own edges. The nutrition
/// record has no cup of its own, so it cannot supply protein for one by way of
/// the cup pack's weight.
#[test]
fn physical_routes_stay_inside_one_product_and_span_package_sizes() {
    let cup_pack = || {
        product(
            "cup-pack",
            Some(2.0),
            vec![
                mapping((1.0, "cup"), (1.0, "each")),
                mapping((1.0, "each"), (100.0, "g")),
            ],
        )
    };
    let large_pack = || {
        product(
            "large-pack",
            None,
            vec![mapping((1.0, "each"), (200.0, "g"))],
        )
    };
    let nutrition = || {
        product(
            "nutrition",
            None,
            vec![mapping((100.0, "g"), (10.0, "g protein"))],
        )
    };
    for products in [
        vec![cup_pack(), large_pack(), nutrition()],
        vec![nutrition(), large_pack(), cup_pack()],
    ] {
        let r = cost_with(
            vec![
                row("food", "food", Some((1.0, "cup")), None, None),
                row("food", "food", Some((1.0, "each")), None, None),
            ],
            vec![multi_product("food", products)],
            vec![],
            true,
        );
        assert_measure_close(&r.rows[0].gram, 100.0, 1e-9, "cup package weight");
        assert!(r.rows[0].missing.nutrients);
        let path = r.rows[0].paths.as_ref().unwrap().weight.as_ref().unwrap();
        let grams = path.iter().fold(48.0, |value, step| value * step.factor);
        assert_close(grams, 100.0, 1e-4, "isolated physical path");

        assert_measure_close(&r.rows[1].gram, 100.0, 1e-9, "smaller package");
        let WMeasureResult::Ok(each) = &r.rows[1].gram else {
            panic!("each resolves");
        };
        assert_eq!(each.upper_value, Some(200.0));
        assert!(r.rows[1].missing.nutrients);
    }
}

/// A priced product with no `each` package mapping of its own must NOT borrow
/// a different sibling product's package size (e.g. fresh pineapple $2.99 must
/// not borrow dried pineapple rings' 5.5 oz bag).
#[test]
fn unmapped_priced_product_does_not_borrow_a_siblings_package() {
    let pineapple = multi_product(
        "pineapple",
        vec![
            product(
                "dried-rings",
                None,
                vec![mapping((1.0, "each"), (156.0, "g"))],
            ),
            product("fresh-unmapped", Some(2.99), vec![]),
        ],
    );
    let r = cost(
        vec![row(
            "pineapple",
            "pineapple",
            Some((1000.0, "g")),
            None,
            None,
        )],
        vec![pineapple],
        vec![],
    );
    assert!(
        !r.missing_by_type.price.is_empty(),
        "price-only product without its own package size must remain unpriced"
    );
}

/// A bottle that states only its volume has no gram price, even when a sibling
/// states a density: that density describes the sibling's food.
#[test]
fn a_siblings_density_does_not_complete_the_price_graph() {
    let bottle = |mut own: Vec<WUnitMapping>| {
        own.push(mapping((1.0, "each"), (750.0, "ml")));
        product("bottle", Some(15.29), own)
    };
    let generic = || product("generic", None, vec![mapping((1.0, "ml"), (0.92, "g"))]);
    let price = |products| {
        cost(
            vec![row("oil", "olive oil", Some((30.0, "g")), None, None)],
            vec![multi_product("oil", products)],
            vec![],
        )
    };
    let borrowed = price(vec![bottle(vec![]), generic()]);
    assert!(!borrowed.missing_by_type.price.is_empty());

    let own = price(vec![
        bottle(vec![mapping((1.0, "ml"), (0.92, "g"))]),
        generic(),
    ]);
    // 30 g ÷ 0.92 g/ml ÷ 750 ml/each × $15.29
    assert_close(own.price, 30.0 / 0.92 / 750.0 * 15.29, 1e-4, "price");
}

/// A product that declares its own package but can't reach `each` from the
/// row's amount is skipped — it must not fall back to a sibling's package.
#[test]
fn own_package_that_cannot_reach_each_contributes_nothing() {
    let herbs = multi_product(
        "herbs",
        vec![
            product("bag", Some(2.0), vec![mapping((1.0, "each"), (100.0, "g"))]),
            product(
                "bunch",
                Some(1.0),
                vec![mapping((1.0, "each"), (1.0, "bunch"))],
            ),
        ],
    );
    let r = cost(
        vec![row("herbs", "herbs", Some((50.0, "g")), None, None)],
        vec![herbs],
        vec![],
    );
    // Only the bag prices: 50/100 × $2. The bunch's $0.50 would need 50 g → bunch.
    assert_close(r.price, 1.0, 1e-9, "price");
}

#[test]
fn measured_salt_is_normal_even_with_to_taste() {
    let r = cost(
        vec![
            flour_cup(),
            row("salt", "salt", Some((5.0, "g")), Some("to taste"), None),
        ],
        vec![ingredient("flour", flour_mappings()), salt()],
        vec![],
    );

    assert_close(r.weight, 105.0, 0.5, "weight");
    assert_close(nutrient(&r, "307"), 1937.9, 0.5, "sodium");
}

#[test]
fn pan_grease_butter_flat_ten_grams() {
    // butter: 100 g = 717 kcal; 100 g = $1
    let butter = ingredient(
        "butter",
        vec![
            mapping((100.0, "g"), (717.0, "kcal")),
            mapping((100.0, "g"), (1.0, "dollar")),
        ],
    );
    let r = cost(
        vec![
            flour_cup(),
            row("butter", "butter", None, Some("for the pan"), None),
        ],
        vec![ingredient("flour", flour_mappings()), butter],
        vec![],
    );

    assert_close(r.weight, 110.0, 0.5, "weight");
    assert_close(nutrient(&r, "208"), 364.0 + 71.7, 0.5, "kcal");
    assert_close(r.price, 1.1, 0.005, "price");
}

#[test]
fn garnish_parsley_flat_five_grams_unmapped_measures_missing() {
    // parsley: 100 g = 36 kcal (no price mapping on purpose)
    let parsley = ingredient("parsley", vec![mapping((100.0, "g"), (36.0, "kcal"))]);
    let r = cost(
        vec![
            flour_cup(),
            row("parsley", "parsley", None, Some("for garnish"), None),
        ],
        vec![ingredient("flour", flour_mappings()), parsley],
        vec![],
    );

    assert_close(r.weight, 105.0, 0.5, "weight");
    // Tight on purpose: 5 g of parsley is 1.8 kcal, which a whole-kcal round
    // inflated to 2. At 0.5 the assertion couldn't tell the two apart.
    assert_close(nutrient(&r, "208"), 364.0 + 1.8, 1e-9, "kcal");
    assert_eq!(r.missing_by_type.price, vec!["parsley"]);
}

#[test]
fn unmeasured_dredging_flour_five_percent_of_basis() {
    let r = cost(
        vec![
            flour_cup(),
            row("flour2", "flour", None, Some("for dusting"), None),
        ],
        vec![
            ingredient("flour", flour_mappings()),
            ingredient("flour2", flour_mappings()),
        ],
        vec![],
    );

    assert_close(r.weight, 105.0, 0.5, "weight");
    assert_close(nutrient(&r, "208"), 364.0 + 18.2, 0.5, "kcal");
}

#[test]
fn measured_dredging_full_cost_twenty_percent_retained_excluded_from_basis() {
    let dredge = row(
        "flour2",
        "flour",
        Some((1.0, "cup")),
        Some("for dredging"),
        None,
    );
    let r = cost(
        vec![flour_cup(), dredge, frying_oil()],
        vec![
            ingredient("flour", flour_mappings()),
            ingredient("flour2", flour_mappings()),
            oil(),
        ],
        vec![],
    );

    // Basis is the normal flour's 100 g ONLY (oil = 15 g, not 19).
    // Weight: 100 + 20 (0.2 × 100) + 15 = 135.
    assert_close(r.weight, 135.0, 0.5, "weight");
    // kcal: 364 + 72.8 (0.2 × 364) + 132.6 = 569.4
    assert_close(nutrient(&r, "208"), 569.4, 0.5, "kcal");
    // Price: $1 + FULL $1 (discarding doesn't refund) + oil.
    assert_close(r.price, 2.075, 0.05, "price");
}

#[test]
fn measured_marinade_by_section_name_full_cost_fifteen_percent_retained() {
    // soy sauce: 100 g = 53 kcal; 100 g = $1
    let soy = ingredient(
        "soy",
        vec![
            mapping((100.0, "g"), (53.0, "kcal")),
            mapping((100.0, "g"), (1.0, "dollar")),
        ],
    );
    let r = cost(
        vec![
            flour_cup(),
            row(
                "soy",
                "soy sauce",
                Some((100.0, "g")),
                None,
                Some("Marinade"),
            ),
        ],
        vec![ingredient("flour", flour_mappings()), soy],
        vec![],
    );

    assert_close(r.weight, 115.0, 0.5, "weight"); // 100 + 15 retained
    assert_close(nutrient(&r, "208"), 364.0 + 7.95, 0.5, "kcal");
    assert_close(r.price, 2.0, 0.005, "price"); // $1 + FULL $1
}

#[test]
fn unmeasured_marinade_stays_missing() {
    let soy = ingredient(
        "soy",
        vec![
            mapping((100.0, "g"), (53.0, "kcal")),
            mapping((100.0, "g"), (1.0, "dollar")),
        ],
    );
    let r = cost(
        vec![
            flour_cup(),
            row("soy", "soy sauce", None, None, Some("Marinade")),
        ],
        vec![ingredient("flour", flour_mappings()), soy],
        vec![],
    );

    assert_close(r.weight, 100.0, 0.5, "weight");
    assert!(r.missing_by_type.weight.contains(&"soy sauce".to_string()));
    assert!(r.missing_by_type.price.contains(&"soy sauce".to_string()));
}

#[test]
fn classifier_traps_refried_beans_and_stir_fry_sauce_are_normal() {
    let beans = ingredient("beans", vec![mapping((1.0, "can"), (400.0, "gram"))]);
    let stirfry = ingredient("stirfry", vec![mapping((1.0, "tbsp"), (15.0, "gram"))]);
    let r = cost(
        vec![
            row("beans", "refried beans", Some((1.0, "can")), None, None),
            row("stirfry", "stir-fry sauce", Some((2.0, "tbsp")), None, None),
        ],
        vec![beans, stirfry],
        vec![],
    );

    // Full measured weights — bare "fried"/"fry" substrings never classify.
    assert_close(r.weight, 430.0, 0.5, "weight");
}

// ─── Per-row results (the old per-row view helpers) ─────────────────────────

#[test]
fn estimated_rows_carry_the_estimate_and_flag() {
    let r = cost_flour_and_frying_oil(false);

    let oil_row = &r.rows[1];
    assert!(oil_row.estimated);
    assert_eq!(
        oil_row.usage,
        ingredient::usage::IngredientUsage::FryingMedium
    );
    assert_measure_close(&oil_row.gram, 15.0, 0.5, "oil est gram");
    match &oil_row.nutrients {
        WNutrientsResult::Ok(n) => {
            let kcal = n.entries.iter().find(|e| e.code == "208").expect("kcal");
            assert_close(kcal.value, 132.6, 0.5, "oil est kcal");
        }
        WNutrientsResult::Err(e) => panic!("expected nutrients ok, got {e:?}"),
    }

    let flour_row = &r.rows[0];
    assert!(!flour_row.estimated);
}

#[test]
fn measured_fry_row_displays_est_weight_but_own_cost() {
    let measured_oil = row(
        "oil",
        "neutral oil",
        Some((100.0, "g")),
        Some("for frying"),
        None,
    );
    let r = cost(
        vec![flour_cup(), measured_oil],
        vec![ingredient("flour", flour_mappings()), oil()],
        vec![],
    );

    let oil_row = &r.rows[1];
    assert!(oil_row.estimated);
    // Displayed weight is the absorbed estimate, not the pot…
    assert_measure_close(&oil_row.gram, 15.0, 0.5, "est gram");
    // …while cost stays the full written amount.
    assert_measure_close(&oil_row.price, 0.5, 0.005, "own cost");
    // The pot's own gram weight (100 g) feeds baker %, not the totals.
    assert_eq!(oil_row.own_gram, Some(100.0));
}

#[test]
fn baker_percentages_own_gram_based() {
    let flour_row = flour_cup();
    let water = ingredient("water", vec![mapping((1.0, "g"), (1.0, "gram"))]);
    let r = cost(
        vec![
            flour_row,
            row("water", "water", Some((200.0, "g")), None, None),
        ],
        vec![ingredient("flour", flour_mappings()), water],
        vec![],
    );

    let pct = |id: &str| {
        r.baker_percentages
            .iter()
            .find(|b| b.row_id == id)
            .and_then(|b| b.pct)
    };
    assert_close(pct("flour").expect("flour pct"), 100.0, 0.005, "flour pct");
    assert_close(pct("water").expect("water pct"), 200.0, 0.005, "water pct");
}

#[test]
fn baker_percentages_use_pre_estimate_gram_for_estimated_flour_rows() {
    // A measured "for dredging" flour row is estimated (20% retained weight),
    // but baker % must use its PRE-estimate own gram (the written 100 g), not
    // the 20 g retained. Two flour rows of 100 g each → flour basis 200 g, so
    // each is 50%. If the retained estimate (20 g) fed the denominator, the
    // normal flour would read ~83% instead.
    let flour_row = flour_cup();
    let dredge_row = row(
        "flour2",
        "flour",
        Some((1.0, "cup")),
        Some("for dredging"),
        None,
    );

    let r = cost(
        vec![flour_row, dredge_row],
        vec![
            ingredient("flour", flour_mappings()),
            ingredient("flour2", flour_mappings()),
        ],
        vec![],
    );

    // The dredge row is estimated, displays 20 g, but reports own_gram = 100 g.
    let dredge = &r.rows[1];
    assert!(dredge.estimated);
    assert_eq!(dredge.own_gram, Some(100.0));
    assert_measure_close(&dredge.gram, 20.0, 0.5, "dredge displayed gram");

    let pct = |id: &str| {
        r.baker_percentages
            .iter()
            .find(|b| b.row_id == id)
            .and_then(|b| b.pct)
    };
    assert_close(pct("flour").expect("flour pct"), 50.0, 0.005, "flour pct");
    assert_close(
        pct("flour2").expect("dredge pct"),
        50.0,
        0.005,
        "dredge pct",
    );
}

#[test]
fn baker_percentages_null_without_flour() {
    // No flour in the recipe → no baker's-% base, so every row is null. (The
    // engine now classifies flour by name, so this must use a non-flour row.)
    let water = ingredient("water", vec![mapping((1.0, "g"), (1.0, "gram"))]);
    let r = cost(
        vec![row("water", "water", Some((200.0, "g")), None, None)],
        vec![water],
        vec![],
    );
    assert_eq!(r.baker_percentages.len(), 1);
    assert_eq!(r.baker_percentages[0].row_id, "water");
    assert_eq!(r.baker_percentages[0].pct, None);
}

// ─── Diagnostics (the zod rowDiagnostic contract) ───────────────────────────

#[test]
fn records_usage_fired_rule_basis_and_values_in_input_order() {
    let r = cost_flour_and_frying_oil(false);

    assert_eq!(r.rows.len(), 2);
    let flour_diag = &r.rows[0];
    assert_eq!(flour_diag.name, "flour");
    assert_eq!(flour_diag.kind, WRowKind::Ingredient);
    assert_eq!(flour_diag.usage, ingredient::usage::IngredientUsage::Normal);
    assert!(flour_diag.measured);
    assert_eq!(flour_diag.basis_grams, None);
    assert_eq!(flour_diag.plan.cost, ComponentSource::OwnFull);
    match &flour_diag.price {
        WMeasureResult::Ok(m) => {
            assert_eq!(m.value, 1.0);
            assert_eq!(m.unit, "$");
        }
        WMeasureResult::Err(e) => panic!("expected price ok, got {e:?}"),
    }

    let oil_diag = &r.rows[1];
    assert_eq!(oil_diag.name, "neutral oil");
    assert_eq!(
        oil_diag.usage,
        ingredient::usage::IngredientUsage::FryingMedium
    );
    assert!(!oil_diag.measured);
    assert_eq!(oil_diag.basis_grams, Some(100.0));
    assert_eq!(
        oil_diag.plan.weight,
        ComponentSource::BasisFraction { fraction: 0.15 }
    );
}

#[test]
fn keeps_exact_error_strings() {
    let r = cost(
        vec![
            // No amounts on a normal row → "has no amounts" on all three.
            row("flour", "flour", None, None, None),
            // Measured but no product/mappings → per-measure conversion errors.
            row("mystery", "mystery", Some((1.0, "cup")), None, None),
        ],
        vec![
            ingredient("flour", flour_mappings()),
            empty_ingredient("mystery"),
        ],
        vec![],
    );

    let err_of = |m: &WMeasureResult| match m {
        WMeasureResult::Err(e) => e.error.clone(),
        WMeasureResult::Ok(_) => String::new(),
    };
    let no_amounts = &r.rows[0];
    let no_mappings = &r.rows[1];
    assert!(err_of(&no_amounts.price).contains("has no amounts"));
    assert!(err_of(&no_mappings.price).to_lowercase().contains("money"));
    assert!(err_of(&no_mappings.gram).to_lowercase().contains("weight"));
    assert_matches!(
        &no_mappings.nutrients,
        WNutrientsResult::Err(e) if e.error.to_lowercase().contains("nutrient")
    );
    // missingByType (names only) is unchanged for existing consumers.
    assert_eq!(r.missing_by_type.price, vec!["flour", "mystery"]);
}

#[test]
fn row_result_serde_matches_the_zod_row_diagnostic_shape() {
    let r = cost_flour_and_frying_oil(false);

    let flour_json = serde_json::to_value(&r.rows[0]).unwrap();
    assert_eq!(flour_json["sectionName"], serde_json::Value::Null);
    assert_eq!(flour_json["basisGrams"], serde_json::Value::Null);
    assert_eq!(flour_json["kind"], "ingredient");
    assert_eq!(flour_json["usage"], "normal");
    assert_eq!(flour_json["measured"], true);
    assert_eq!(flour_json["plan"]["cost"]["kind"], "own-full");
    assert_eq!(flour_json["price"]["ok"], true);
    assert_eq!(flour_json["price"]["unit"], "$");

    let oil_json = serde_json::to_value(&r.rows[1]).unwrap();
    assert_eq!(oil_json["usage"], "frying_medium");
    assert_eq!(oil_json["basisGrams"], 100.0);
    assert_eq!(oil_json["plan"]["weight"]["kind"], "basis-fraction");
    assert_eq!(oil_json["plan"]["weight"]["fraction"], 0.15);
}

// ─── Explain mode ────────────────────────────────────────────────────────────

#[test]
fn explain_attaches_paths_driven_by_own_or_estimated_amounts() {
    let r = cost_flour_and_frying_oil(true);

    // Measured flour: paths off its own 1 cup.
    let flour_paths = r.rows[0].paths.as_ref().expect("flour paths");
    assert!(flour_paths.money.as_ref().is_some_and(|p| !p.is_empty()));
    assert!(flour_paths.weight.as_ref().is_some_and(|p| !p.is_empty()));

    // Unmeasured fry oil: paths off the estimated 15 g.
    let oil_paths = r.rows[1].paths.as_ref().expect("oil paths");
    assert!(oil_paths.calories.as_ref().is_some_and(|p| !p.is_empty()));
    // No money→weight path confusion: oil's weight path exists (g→g, 0 hops).
    assert!(oil_paths.weight.is_some());
}

#[test]
fn explain_skips_rows_with_nothing_to_trace() {
    let r = cost_with(
        vec![row("mystery", "mystery", Some((1.0, "cup")), None, None)],
        vec![empty_ingredient("mystery")],
        vec![],
        true,
    );
    // No mappings → nothing to trace.
    assert!(r.rows[0].paths.is_none());
}

#[test]
fn explain_off_means_no_paths() {
    let r = cost(
        vec![flour_cup()],
        vec![ingredient("flour", flour_mappings())],
        vec![],
    );
    assert!(r.rows[0].paths.is_none());
}

#[test]
fn kcal_requires_unit_kcal_not_a_generic_nutrient_unit() {
    // Documents a key engine detail (ported from the old TS suite verbatim):
    // the kcal target maps to MeasureKind::Calories → Unit::KCal (built-in),
    // while a generic nutrient target maps to Unit::Other(...). A mapping
    // written as "kcal kcal" parses to Other("kcal kcal") and never reaches
    // the Calories node — only "kcal" (Unit::KCal) does.
    let bad = ingredient("bad", vec![mapping((100.0, "g"), (200.0, "kcal kcal"))]);
    let r = cost(
        vec![row("bad", "mystery powder", Some((100.0, "g")), None, None)],
        vec![bad],
        vec![],
    );
    assert_eq!(
        nutrient(&r, "208"),
        0.0,
        "Other(\"kcal kcal\") must not match"
    );

    let good = ingredient("good", vec![mapping((100.0, "g"), (200.0, "kcal"))]);
    let r = cost(
        vec![row(
            "good",
            "mystery powder",
            Some((100.0, "g")),
            None,
            None,
        )],
        vec![good],
        vec![],
    );
    assert_eq!(nutrient(&r, "208"), 200.0, "Unit::KCal matches Calories");
}

#[test]
fn unknown_root_id_is_an_error() {
    let input = WCostingInput {
        root_ids: vec!["nope".to_string()],
        recipes: vec![],
        ingredients: vec![],
        nutrient_targets: targets(),
        explain: false,
        root_decisions: vec![],
    };
    assert!(cost_recipes_impl(&input).is_err());
}

#[test]
fn multiple_roots_return_in_order() {
    let a = recipe("a", None, vec![flour_cup()]);
    let b = recipe("b", None, vec![]);
    let input = WCostingInput {
        root_ids: vec!["b".to_string(), "a".to_string()],
        recipes: vec![a, b],
        ingredients: vec![ingredient("flour", flour_mappings())],
        nutrient_targets: targets(),
        explain: false,
        root_decisions: vec![],
    };
    let result = cost_recipes_impl(&input).expect("costs");
    assert_eq!(result.recipes[0].recipe_id, "b");
    assert_eq!(result.recipes[1].recipe_id, "a");
    assert_eq!(result.recipes[0].total_ingredients, 0);
    assert_eq!(result.recipes[1].total_ingredients, 1);
}

// ─── Amount ranges (min–max) ────────────────────────────────────────────────

fn ranged_amount(lower: f64, upper: f64, unit: &str) -> WAmount {
    WAmount {
        unit: unit.to_string(),
        value: lower,
        upper_value: Some(upper),
    }
}

fn ranged_row(id: &str, name: &str, lower: f64, upper: f64, unit: &str) -> WRecipeRow {
    WRecipeRow {
        amounts: vec![ranged_amount(lower, upper, unit)],
        ..row(id, name, None, None, None)
    }
}

fn nutrient_upper(r: &WRecipeCosting, code: &str) -> Option<f64> {
    r.nutrients
        .iter()
        .find(|n| n.code == code)
        .and_then(|n| n.upper_value)
}

#[cfg(test)]
fn nutrient_coverage(r: &WRecipeCosting, code: &str) -> u32 {
    r.nutrient_coverage
        .iter()
        .find(|coverage| coverage.code == code)
        .map(|coverage| coverage.covered)
        .unwrap_or_else(|| panic!("missing coverage for nutrient {code}"))
}

fn per_target_coverage_fixture() -> (Vec<WRecipeRow>, Vec<WCostingIngredient>) {
    let complete = ingredient(
        "complete",
        vec![
            mapping((1.0, "cup"), (100.0, "g")),
            mapping((100.0, "g"), (10.0, "g protein")),
            mapping((100.0, "g"), (100.0, "kcal")),
        ],
    );
    let kcal_only = ingredient(
        "kcal-only",
        vec![
            mapping((1.0, "cup"), (100.0, "g")),
            mapping((100.0, "g"), (50.0, "kcal")),
        ],
    );
    let rows = vec![
        row("complete", "complete", Some((1.0, "cup")), None, None),
        row("kcal-only", "kcal-only", Some((1.0, "cup")), None, None),
    ];
    (rows, vec![complete, kcal_only])
}

#[test]
fn nutrient_coverage_is_per_target_not_broad_nutrient_success() {
    let (rows, ingredients) = per_target_coverage_fixture();
    let r = cost(rows, ingredients, vec![]);

    // Both rows have *some* nutrient conversion, so the legacy broad missing
    // bucket is empty. Exact coverage must still identify the absent protein.
    assert!(r.missing_by_type.nutrients.is_empty());
    assert_eq!(nutrient_coverage(&r, "208"), 2);
    assert_eq!(nutrient_coverage(&r, "203"), 1);
    assert_eq!(nutrient_coverage(&r, "307"), 0);
}

#[test]
fn partial_sub_recipe_nutrient_coverage_propagates_to_parent() {
    let (rows, ingredients) = per_target_coverage_fixture();
    let sauce = recipe("sauce", Some(amount(2.0, "cup")), rows);
    let r = cost(
        vec![sub_recipe_row("sauce", (1.0, "cup"))],
        ingredients,
        vec![sauce],
    );

    assert_eq!(r.total_ingredients, 1);
    assert_eq!(nutrient_coverage(&r, "208"), 1);
    // The parent can carry a numeric protein partial from the sub-recipe, but
    // its one recipe row is not fully protein-covered.
    assert_eq!(nutrient_coverage(&r, "203"), 0);
    match nutrient_estimate(&r, "203") {
        WMeasureEstimate::Partial {
            lower, coverage, ..
        } => {
            assert_close(*lower, 5.0, 1e-9, "known protein subtotal");
            assert_eq!(coverage.covered, 0);
            assert_eq!(coverage.total, 1);
        }
        estimate => panic!("expected partial protein estimate, got {estimate:?}"),
    }
    assert_matches!(
        &r.rows[0].nutrition[0].estimate,
        WMeasureEstimate::Partial { lower, .. } if (*lower - 5.0).abs() < 1e-9,
        "row protein subtotal"
    );
}

#[test]
fn ranged_amount_yields_ranged_totals() {
    // flour "2–3 cup": 1 cup = 100 g = $1 = 364 kcal = 10 g protein.
    // price $2–3, weight 200–300 g, kcal 728–1092, protein 20–30 g.
    let r = cost(
        vec![ranged_row("flour", "flour", 2.0, 3.0, "cup")],
        vec![ingredient("flour", flour_mappings())],
        vec![],
    );

    assert_close(r.price, 2.0, 0.005, "price lower");
    assert_close(
        r.price_upper.expect("price ranged"),
        3.0,
        0.005,
        "price upper",
    );
    assert_close(r.weight, 200.0, 0.5, "weight lower");
    assert_close(
        r.weight_upper.expect("weight ranged"),
        300.0,
        0.5,
        "weight upper",
    );
    assert_close(nutrient(&r, "208"), 728.0, 1.0, "kcal lower");
    assert_close(
        nutrient_upper(&r, "208").expect("kcal ranged"),
        1092.0,
        1.0,
        "kcal upper",
    );
    assert_close(
        nutrient_upper(&r, "203").expect("protein ranged"),
        30.0,
        0.5,
        "protein upper",
    );
    match &r.estimates.cost {
        WMeasureEstimate::Complete { lower, upper, .. } => {
            assert_close(*lower, 2.0, 0.005, "estimate cost lower");
            assert_close(
                upper.expect("estimate ranged"),
                3.0,
                0.005,
                "estimate cost upper",
            );
        }
        estimate => panic!("expected complete ranged cost, got {estimate:?}"),
    }
}

#[test]
fn point_amount_leaves_totals_unranged() {
    // A non-ranged recipe must not carry any upper bound (renders as one number).
    let r = cost(
        vec![flour_cup()],
        vec![ingredient("flour", flour_mappings())],
        vec![],
    );
    assert!(r.price_upper.is_none(), "price_upper: {:?}", r.price_upper);
    assert!(
        r.weight_upper.is_none(),
        "weight_upper: {:?}",
        r.weight_upper
    );
    assert!(
        nutrient_upper(&r, "208").is_none(),
        "kcal upper should be absent"
    );
}

#[test]
fn partial_range_sums_lower_and_upper_independently() {
    // One ranged row (flour 2–3 cup → $2–3) + one point row (flour 1 cup → $1).
    // Totals: lower $3, upper $4.
    let r = cost(
        vec![
            ranged_row("flour", "flour", 2.0, 3.0, "cup"),
            row("flour2", "flour", Some((1.0, "cup")), None, None),
        ],
        vec![
            ingredient("flour", flour_mappings()),
            ingredient("flour2", flour_mappings()),
        ],
        vec![],
    );
    assert_close(r.price, 3.0, 0.005, "price lower 2+1");
    assert_close(
        r.price_upper.expect("price ranged"),
        4.0,
        0.005,
        "price upper 3+1",
    );
}

#[test]
fn ranged_sub_recipe_rolls_up_scaled() {
    // Sub-recipe "dough" yields 1 batch and contains flour "2–3 cup" → $2–3 per
    // batch. Parent uses 2 batches → $4–6. The range rides the yield-mapping edge
    // through the (now range-aware) unit graph.
    let dough = recipe(
        "dough",
        Some(amount(1.0, "batch")),
        vec![ranged_row("flour", "flour", 2.0, 3.0, "cup")],
    );
    let r = cost(
        vec![sub_recipe_row("dough", (2.0, "batch"))],
        vec![ingredient("flour", flour_mappings())],
        vec![dough],
    );
    assert_close(r.price, 4.0, 0.01, "parent price lower 2×2");
    assert_close(
        r.price_upper.expect("price ranged"),
        6.0,
        0.01,
        "parent price upper 2×3",
    );
}

/// A sub-recipe that genuinely costs $0 and carries 0 kcal (water) must report
/// those zeros, not "missing". The yield edges are emitted at face value: money
/// and nutrient mappings are only ever traversed yield→measure, where a zero
/// factor is the correct answer.
#[test]
fn legitimately_zero_sub_recipe_totals_are_reported_not_missing() {
    let water = ingredient(
        "water",
        vec![
            mapping((1.0, "ml"), (0.0, "dollar")),
            mapping((1.0, "ml"), (0.0, "kcal")),
            mapping((1.0, "ml"), (1.0, "g")),
        ],
    );
    let sub = recipe(
        "sub",
        Some(amount(1.0, "batch")),
        vec![row("water", "water", Some((100.0, "g")), None, None)],
    );
    let r = cost(
        vec![sub_recipe_row("sub", (1.0, "batch"))],
        vec![water],
        vec![sub],
    );

    assert_close(r.price, 0.0, 1e-9, "price");
    assert_close(nutrient(&r, "208"), 0.0, 1e-9, "kcal");
    assert!(
        r.missing_by_type.price.is_empty(),
        "$0 is a price, not a gap"
    );
    assert!(
        r.missing_by_type.nutrients.is_empty(),
        "0 kcal is a value, not a gap"
    );
    assert_matches!(
        &r.estimates.cost,
        WMeasureEstimate::Complete { lower, .. } if *lower == 0.0
    );
    assert_matches!(
        nutrient_estimate(&r, "208"),
        WMeasureEstimate::Complete { lower, .. } if *lower == 0.0
    );
}

/// A zero WEIGHT total is the one that must not become an edge. Nothing weighs
/// 0 g, so it only ever means "no row could be weighed" — and unlike money, the
/// weight edge IS traversed in reverse, by a parent referencing the sub-recipe
/// by weight. `make_graph` divides by the mapping value, so "1 batch = 0 g"
/// hands that lookup 1/0; the rational conversion saturates instead of going
/// infinite, so without the guard the parent reports a ~9.2e16 price that
/// `finite` cannot reject and `missing_by_type` calls covered.
#[test]
fn zero_weight_sub_recipe_referenced_by_weight_is_missing_not_astronomical() {
    // Only a money edge, so the sub-recipe's weight total stays 0.
    let priced_only = ingredient("po", vec![mapping((1.0, "cup"), (2.0, "dollar"))]);
    let sub = recipe(
        "sub",
        Some(amount(1.0, "batch")),
        vec![row("po", "priced only", Some((1.0, "cup")), None, None)],
    );
    let mut link = sub_recipe_row("sub", (200.0, "g"));
    link.name = "sub".to_string();
    let r = cost(vec![link], vec![priced_only], vec![sub]);

    assert_close(r.price, 0.0, 1e-9, "price");
    assert_eq!(r.missing_by_type.price, vec!["sub"]);
}

// ─── Measured prices ────────────────────────────────────────────────────────

fn measured(value: f64, unit: &str, price: f64) -> WMeasuredPrice {
    WMeasuredPrice {
        amount: amount(value, unit),
        price,
    }
}

fn product_with_measured(
    id: &str,
    price: Option<f64>,
    mappings: Vec<WUnitMapping>,
    measured_prices: Vec<WMeasuredPrice>,
) -> WProductInput {
    WProductInput {
        id: id.to_string(),
        price,
        measured_prices,
        unit_mappings: mappings,
        ..Default::default()
    }
}

#[test]
fn measured_price_parity_across_units() {
    struct ParityCase {
        label: &'static str,
        priced: (f64, &'static str, f64),
        base_mappings: Vec<WUnitMapping>,
        recipe_amount: (f64, &'static str),
    }

    let cases = [
        ParityCase {
            label: "lb->lb",
            priced: (1.0, "lb", 6.99),
            base_mappings: vec![],
            recipe_amount: (1.5, "lb"),
        },
        ParityCase {
            label: "lb->g",
            priced: (1.0, "lb", 6.99),
            base_mappings: vec![],
            recipe_amount: (200.0, "g"),
        },
        ParityCase {
            label: "oz->g",
            priced: (8.0, "oz", 3.50),
            base_mappings: vec![],
            recipe_amount: (100.0, "g"),
        },
        ParityCase {
            label: "g->oz",
            priced: (500.0, "g", 4.25),
            base_mappings: vec![],
            recipe_amount: (4.0, "oz"),
        },
        ParityCase {
            label: "cup->tbsp",
            priced: (1.0, "cup", 4.00),
            base_mappings: vec![],
            recipe_amount: (2.0, "tbsp"),
        },
        ParityCase {
            label: "cup->ml",
            priced: (1.0, "cup", 4.00),
            base_mappings: vec![],
            recipe_amount: (120.0, "ml"),
        },
        ParityCase {
            label: "ml->cup",
            priced: (500.0, "ml", 3.20),
            base_mappings: vec![],
            recipe_amount: (1.0, "cup"),
        },
        ParityCase {
            label: "stick->tbsp",
            priced: (1.0, "stick", 1.25),
            base_mappings: vec![],
            recipe_amount: (2.0, "tbsp"),
        },
        ParityCase {
            label: "stick->g",
            priced: (1.0, "stick", 1.25),
            base_mappings: vec![mapping((1.0, "cup"), (227.0, "g"))],
            recipe_amount: (113.5, "g"),
        },
        ParityCase {
            label: "medium->g",
            priced: (1.0, "medium", 0.75),
            base_mappings: vec![mapping((1.0, "medium"), (110.0, "g"))],
            recipe_amount: (220.0, "g"),
        },
        ParityCase {
            label: "bag->bag",
            priced: (1.0, "bag", 3.99),
            base_mappings: vec![],
            recipe_amount: (2.0, "bag"),
        },
        ParityCase {
            label: "bunch->bunch",
            priced: (1.0, "bunch", 2.50),
            base_mappings: vec![],
            recipe_amount: (0.5, "bunch"),
        },
    ];

    for case in &cases {
        let (pv, pu, price) = case.priced;
        let (rv, ru) = case.recipe_amount;
        let mut stored_mappings = case.base_mappings.clone();
        stored_mappings.push(mapping((pv, pu), (price, "dollar")));
        let stored_ing = multi_product("item", vec![product("p", None, stored_mappings)]);
        let measured_ing = multi_product(
            "item",
            vec![product_with_measured(
                "p",
                None,
                case.base_mappings.clone(),
                vec![measured(pv, pu, price)],
            )],
        );

        let stored_res = cost(
            vec![row("item", "synthetic item", Some((rv, ru)), None, None)],
            vec![stored_ing],
            vec![],
        );
        let measured_res = cost(
            vec![row("item", "synthetic item", Some((rv, ru)), None, None)],
            vec![measured_ing],
            vec![],
        );

        assert!(
            stored_res.missing_by_type.price.is_empty(),
            "{}: stored missing",
            case.label
        );
        assert!(
            measured_res.missing_by_type.price.is_empty(),
            "{}: measured missing",
            case.label
        );
        assert_close(measured_res.price, stored_res.price, 1e-4, case.label);
    }
}

#[test]
fn measured_price_parity_with_ranges_qualifiers_containers_and_additive_parts() {
    // 1. Ranged recipe amount (1-2 lb) and ranged measured price (1-2 lb = $6).
    let mut ranged_row = row("item", "synthetic veg", None, None, None);
    ranged_row.amounts = vec![WAmount {
        unit: "lb".to_string(),
        value: 1.0,
        upper_value: Some(2.0),
    }];
    let stored = cost(
        vec![WRecipeRow {
            amounts: ranged_row.amounts.clone(),
            ..row("item", "synthetic veg", None, None, None)
        }],
        vec![multi_product(
            "item",
            vec![product(
                "p",
                None,
                vec![mapping((1.0, "lb"), (5.0, "dollar"))],
            )],
        )],
        vec![],
    );
    let via_measured = cost(
        vec![ranged_row],
        vec![multi_product(
            "item",
            vec![product_with_measured(
                "p",
                None,
                vec![],
                vec![measured(1.0, "lb", 5.0)],
            )],
        )],
        vec![],
    );
    assert_close(via_measured.price, stored.price, 1e-5, "ranged lower");
    assert_close(
        via_measured.price_upper.expect("ranged upper"),
        stored.price_upper.expect("stored ranged upper"),
        1e-5,
        "ranged upper",
    );

    // 2. Density qualifier (`1 cup`, chopped) with `1 cup = 120 g`, `1 cup chopped = 150 g`.
    let base_density = vec![
        mapping((1.0, "cup"), (120.0, "g")),
        mapping((1.0, "cup chopped"), (150.0, "g")),
    ];
    let mut qual_row = row("item", "synthetic veg", Some((1.0, "cup")), None, None);
    qual_row.density_qualifier = Some(ingredient::DensityQualifier::Chopped);
    for (pv, pu, p_dollars) in [(1.0, "lb", 5.0), (1.0, "cup", 4.0)] {
        let mut stored_m = base_density.clone();
        stored_m.push(mapping((pv, pu), (p_dollars, "dollar")));
        let stored_q = cost(
            vec![WRecipeRow {
                density_qualifier: qual_row.density_qualifier,
                ..row("item", "synthetic veg", Some((1.0, "cup")), None, None)
            }],
            vec![multi_product("item", vec![product("p", None, stored_m)])],
            vec![],
        );
        let measured_q = cost(
            vec![WRecipeRow {
                density_qualifier: qual_row.density_qualifier,
                ..row("item", "synthetic veg", Some((1.0, "cup")), None, None)
            }],
            vec![multi_product(
                "item",
                vec![product_with_measured(
                    "p",
                    None,
                    base_density.clone(),
                    vec![measured(pv, pu, p_dollars)],
                )],
            )],
            vec![],
        );
        assert_close(measured_q.price, stored_q.price, 1e-4, pu);
    }

    // 3. Container amount (`1 box`) bridged via `1 each = 500 g` to `$/lb`.
    let stored_box = cost(
        vec![row(
            "item",
            "synthetic pasta",
            Some((1.0, "box")),
            None,
            None,
        )],
        vec![multi_product(
            "item",
            vec![product(
                "p",
                None,
                vec![
                    mapping((1.0, "each"), (500.0, "g")),
                    mapping((1.0, "lb"), (4.50, "dollar")),
                ],
            )],
        )],
        vec![],
    );
    let measured_box = cost(
        vec![row(
            "item",
            "synthetic pasta",
            Some((1.0, "box")),
            None,
            None,
        )],
        vec![multi_product(
            "item",
            vec![product_with_measured(
                "p",
                None,
                vec![mapping((1.0, "each"), (500.0, "g"))],
                vec![measured(1.0, "lb", 4.50)],
            )],
        )],
        vec![],
    );
    assert_close(measured_box.price, stored_box.price, 1e-4, "box->lb");

    // 4. Additive parts (`200 g flour, plus 2 tbsp`).
    let parsed = parse_ingredient("200 g flour, plus 2 tbsp");
    let additive_row = || WRecipeRow {
        id: "flour".to_string(),
        kind: WRowKind::Ingredient,
        target_id: "flour".to_string(),
        name: "flour".to_string(),
        quantity: Some(parsed.quantity.clone()),
        ..Default::default()
    };
    let stored_add = cost(
        vec![additive_row()],
        vec![multi_product(
            "flour",
            vec![product(
                "p",
                None,
                vec![
                    mapping((1.0, "cup"), (120.0, "g")),
                    mapping((1.0, "lb"), (3.0, "dollar")),
                ],
            )],
        )],
        vec![],
    );
    let measured_add = cost(
        vec![additive_row()],
        vec![multi_product(
            "flour",
            vec![product_with_measured(
                "p",
                None,
                vec![mapping((1.0, "cup"), (120.0, "g"))],
                vec![measured(1.0, "lb", 3.0)],
            )],
        )],
        vec![],
    );
    assert_close(measured_add.price, stored_add.price, 1e-4, "additive parts");
}

#[test]
fn measured_price_and_scalar_each_pick_cheaper_route() {
    // 1 each = 2 lb: $10/each = $5/lb beats $6/lb measured.
    let each_cheaper = product_with_measured(
        "p",
        Some(10.0),
        vec![mapping((1.0, "each"), (2.0, "lb"))],
        vec![measured(1.0, "lb", 6.0)],
    );
    let r = cost(
        vec![row(
            "item",
            "synthetic produce",
            Some((1.0, "lb")),
            None,
            None,
        )],
        vec![multi_product("item", vec![each_cheaper])],
        vec![],
    );
    assert_close(r.price, 5.0, 1e-6, "per-each cheaper");

    // 1 each = 2 lb: $14/each = $7/lb loses to $6/lb measured.
    let measured_cheaper = product_with_measured(
        "p",
        Some(14.0),
        vec![mapping((1.0, "each"), (2.0, "lb"))],
        vec![measured(1.0, "lb", 6.0)],
    );
    let r = cost(
        vec![row(
            "item",
            "synthetic produce",
            Some((1.0, "lb")),
            None,
            None,
        )],
        vec![multi_product("item", vec![measured_cheaper])],
        vec![],
    );
    assert_close(r.price, 6.0, 1e-6, "measured cheaper");
}

#[test]
fn measured_prices_use_first_convertible_and_fall_through_on_miss() {
    // Paid $/lb first, saved $/bunch second: `1 bunch` cannot reach lb so it falls to $/bunch.
    let p = product_with_measured(
        "p",
        None,
        vec![],
        vec![measured(1.0, "lb", 6.0), measured(1.0, "bunch", 2.5)],
    );
    let r_bunch = cost(
        vec![row(
            "item",
            "synthetic herb",
            Some((1.0, "bunch")),
            None,
            None,
        )],
        vec![multi_product("item", vec![p])],
        vec![],
    );
    assert_close(
        r_bunch.price,
        2.5,
        1e-6,
        "fallback to second measured price",
    );

    // Paid $/lb ($6/lb -> $3 for 8 oz) beats saved $/oz ($0.25/oz -> $2 for 8 oz) because order wins.
    let ordered = product_with_measured(
        "p",
        None,
        vec![],
        vec![measured(1.0, "lb", 6.0), measured(1.0, "oz", 0.25)],
    );
    let r_oz = cost(
        vec![row(
            "item",
            "synthetic cheese",
            Some((8.0, "oz")),
            None,
            None,
        )],
        vec![multi_product("item", vec![ordered])],
        vec![],
    );
    assert_close(
        r_oz.price,
        3.0,
        1e-5,
        "first convertible measured price wins",
    );
}

#[test]
fn measured_price_beats_stored_money_conversion_on_same_product() {
    let p = product_with_measured(
        "p",
        None,
        vec![
            mapping((1.0, "lb"), (2.0, "dollar")),
            mapping((1.0, "bunch"), (1.75, "dollar")),
        ],
        vec![measured(1.0, "lb", 6.0)],
    );
    let r_lb = cost(
        vec![row("item", "synthetic item", Some((1.0, "lb")), None, None)],
        vec![multi_product("item", vec![p])],
        vec![],
    );
    assert_close(r_lb.price, 6.0, 1e-6, "measured beats cheaper stored edge");

    // A unit no measured price covers still falls back to a legacy stored money edge.
    let p2 = product_with_measured(
        "p",
        None,
        vec![
            mapping((1.0, "lb"), (2.0, "dollar")),
            mapping((1.0, "bunch"), (1.75, "dollar")),
        ],
        vec![measured(1.0, "lb", 6.0)],
    );
    let r_bunch = cost(
        vec![row(
            "item",
            "synthetic item",
            Some((1.0, "bunch")),
            None,
            None,
        )],
        vec![multi_product("item", vec![p2])],
        vec![],
    );
    assert_close(r_bunch.price, 1.75, 1e-6, "fallback to stored edge");
}

#[test]
fn sibling_products_with_different_weight_prices_stay_isolated_and_do_not_bridge_weight() {
    // Sibling A has density + $5/lb; Sibling B has $2/lb without cup density.
    let make_siblings = || {
        vec![
            product_with_measured(
                "p-dense",
                None,
                vec![mapping((1.0, "cup"), (200.0, "g"))],
                vec![measured(1.0, "lb", 5.0)],
            ),
            product_with_measured("p-cheap", None, vec![], vec![measured(1.0, "lb", 2.0)]),
        ]
    };

    // 1 cup only converts on p-dense (never borrows p-dense's density onto p-cheap).
    let r_cup = cost(
        vec![row(
            "item",
            "synthetic grain",
            Some((1.0, "cup")),
            None,
            None,
        )],
        vec![multi_product("item", make_siblings())],
        vec![],
    );
    assert_close(
        r_cup.price,
        200.0 / 453.592 * 5.0,
        1e-4,
        "cup priced on p-dense only",
    );

    // 1 lb converts on both and picks the cheaper sibling ($2/lb).
    let r_lb = cost(
        vec![row(
            "item",
            "synthetic grain",
            Some((1.0, "lb")),
            None,
            None,
        )],
        vec![multi_product("item", make_siblings())],
        vec![],
    );
    assert_close(r_lb.price, 2.0, 1e-6, "lb picks cheaper sibling");

    // Two measured prices (cup and lb) must NOT bridge cup to weight through money.
    let two_rates = product_with_measured(
        "p-rates",
        None,
        vec![],
        vec![measured(1.0, "cup", 2.0), measured(1.0, "lb", 4.0)],
    );
    let r_no_bridge = cost(
        vec![row(
            "item",
            "synthetic grain",
            Some((1.0, "cup")),
            None,
            None,
        )],
        vec![multi_product("item", vec![two_rates])],
        vec![],
    );
    assert_close(r_no_bridge.price, 2.0, 1e-6, "cup priced");
    assert_eq!(r_no_bridge.missing_by_type.weight, vec!["synthetic grain"]);
}

#[test]
fn price_per_bag_keeps_existing_bag_to_each_bridge() {
    let p = product_with_measured(
        "p-bag",
        None,
        vec![mapping((1.0, "each"), (500.0, "g"))],
        vec![measured(1.0, "bag", 4.0)],
    );
    let r = cost(
        vec![row(
            "item",
            "synthetic greens",
            Some((1.0, "bag")),
            None,
            None,
        )],
        vec![multi_product("item", vec![p])],
        vec![],
    );
    assert_close(r.weight, 500.0, 1e-6, "bag still bridges to 1 each = 500 g");
    assert_close(r.price, 4.0, 1e-6, "bag priced by measured price");

    // With a cheaper per-each price, the bag bridge also lets per-each compete.
    let p_with_each = product_with_measured(
        "p-bag",
        Some(3.0),
        vec![mapping((1.0, "each"), (500.0, "g"))],
        vec![measured(1.0, "bag", 4.0)],
    );
    let r2 = cost(
        vec![row(
            "item",
            "synthetic greens",
            Some((1.0, "bag")),
            None,
            None,
        )],
        vec![multi_product("item", vec![p_with_each])],
        vec![],
    );
    assert_close(r2.weight, 500.0, 1e-6, "weight preserved");
    assert_close(r2.price, 3.0, 1e-6, "cheaper per-each wins via bag bridge");
}

#[test]
fn zero_measured_price_is_valid_and_non_finite_or_invalid_inputs_are_ignored() {
    let free = product_with_measured("p-free", None, vec![], vec![measured(1.0, "lb", 0.0)]);
    let r_free = cost(
        vec![row(
            "item",
            "synthetic sample",
            Some((2.0, "lb")),
            None,
            None,
        )],
        vec![multi_product("item", vec![free])],
        vec![],
    );
    assert_close(r_free.price, 0.0, 1e-9, "$0 measured price");
    assert!(r_free.missing_by_type.price.is_empty());

    // Invalid entries before a valid entry are silently skipped.
    let dirty = product_with_measured(
        "p-dirty",
        None,
        vec![],
        vec![
            measured(1.0, "lb", f64::NAN),
            measured(1.0, "lb", f64::INFINITY),
            measured(1.0, "lb", -2.0),
            measured(0.0, "lb", 5.0),
            measured(-1.0, "lb", 5.0),
            measured(f64::NAN, "lb", 5.0),
            measured(f64::INFINITY, "lb", 5.0),
            measured(1.0, "", 5.0),
            measured(1.0, "dollar", 5.0),
            measured(1.0, "lb", 4.0),
        ],
    );
    let r_dirty = cost(
        vec![row("item", "synthetic item", Some((1.0, "lb")), None, None)],
        vec![multi_product("item", vec![dirty])],
        vec![],
    );
    assert_close(
        r_dirty.price,
        4.0,
        1e-6,
        "valid entry after invalid entries",
    );

    // Only invalid entries leave the row unpriced.
    let only_bad = product_with_measured(
        "p-bad",
        None,
        vec![],
        vec![measured(1.0, "lb", f64::NAN), measured(0.0, "lb", 3.0)],
    );
    let r_bad = cost_with(
        vec![row("item", "synthetic item", Some((1.0, "lb")), None, None)],
        vec![multi_product("item", vec![only_bad])],
        vec![],
        true,
    );
    assert_eq!(r_bad.missing_by_type.price, vec!["synthetic item"]);
    assert!(r_bad.rows[0].paths.is_none());

    // A valid measured-price-only product counts as `has_price` and emits explain paths.
    let priced_only = product_with_measured("p-only", None, vec![], vec![measured(1.0, "lb", 5.0)]);
    let r_explain = cost_with(
        vec![row("item", "synthetic item", Some((2.0, "lb")), None, None)],
        vec![multi_product("item", vec![priced_only])],
        vec![],
        true,
    );
    assert_close(r_explain.price, 10.0, 1e-6, "explain measured price");
    let money_path = r_explain.rows[0]
        .paths
        .as_ref()
        .and_then(|paths| paths.money.as_ref())
        .expect("money explain path present");
    assert_eq!(money_path.last().unwrap().from_unit, "g");
    assert_eq!(money_path.last().unwrap().to_unit, "cent");
}

#[test]
fn average_prices_cover_weighting_estimates_ranges_steps_and_legacy_fallback() {
    use recipebridge::WAveragePrice;

    let avg = |unit: &str, price: f64, count: u32, estimated: bool| WAveragePrice {
        unit: unit.to_string(),
        price,
        count,
        estimated,
    };

    // (1) $4 for a 2 oz pack + $6 for 0.125 lb weighed ($48/lb) -> $2.50/oz across 2 observations;
    //     explain steps start from the graph's normalized unit (`g`) and carry the averaged 500c/each rate.
    let make_spice = || WProductInput {
        id: "p-spice".to_string(),
        price: Some(4.0),
        measured_prices: vec![measured(1.0, "lb", 48.0)],
        average_prices: Some(vec![avg("each", 4.0, 1, false), avg("lb", 48.0, 1, false)]),
        unit_mappings: vec![mapping((1.0, "each"), (2.0, "oz"))],
        ..Default::default()
    };
    let r = cost_with(
        vec![row(
            "item",
            "synthetic spice",
            Some((1.0, "oz")),
            None,
            None,
        )],
        vec![multi_product("item", vec![make_spice()])],
        vec![],
        true,
    );
    assert_close(r.price, 2.5, 1e-4, "average of $2/oz and $3/oz");
    let steps = r.rows[0]
        .paths
        .as_ref()
        .and_then(|p| p.money.as_ref())
        .expect("averaged money explain path");
    assert_eq!(steps.first().unwrap().from_unit, "g");
    assert_eq!(steps.last().unwrap().from_unit, "each");
    assert_eq!(steps.last().unwrap().to_unit, "cent");
    assert_close(
        steps.last().unwrap().factor,
        500.0,
        1e-4,
        "1 oz average step rate is 500 cents per 2 oz each",
    );
    let one_oz_g = 28.349523125;
    let one_oz_cents: f64 = one_oz_g * steps.iter().map(|s| s.factor).product::<f64>();
    assert_close(
        one_oz_cents / 100.0,
        r.price,
        1e-4,
        "explain steps from first step's from_unit multiply out to $2.50",
    );

    // Asking for 2 oz (one full pack) yields $5.00 and 500 cents per each.
    let r_two_oz = cost_with(
        vec![row(
            "item",
            "synthetic spice",
            Some((2.0, "oz")),
            None,
            None,
        )],
        vec![multi_product("item", vec![make_spice()])],
        vec![],
        true,
    );
    assert_close(r_two_oz.price, 5.0, 1e-4, "2 oz average is $5.00");
    let two_oz_steps = r_two_oz.rows[0]
        .paths
        .as_ref()
        .and_then(|p| p.money.as_ref())
        .expect("2 oz averaged money explain path");
    assert_eq!(two_oz_steps.first().unwrap().from_unit, "g");
    assert_eq!(two_oz_steps.last().unwrap().from_unit, "each");
    assert_eq!(two_oz_steps.last().unwrap().to_unit, "cent");
    assert_close(
        two_oz_steps.last().unwrap().factor,
        500.0,
        1e-4,
        "2 oz average step rate is 500 cents per each",
    );
    let two_oz_cents: f64 =
        (2.0 * one_oz_g) * two_oz_steps.iter().map(|s| s.factor).product::<f64>();
    assert_close(
        two_oz_cents / 100.0,
        r_two_oz.price,
        1e-4,
        "2 oz explain steps from g multiply out to $5.00",
    );

    // A range whose lower bound is zero still averages its upper bound and updates the explain rate.
    let r_zero_range = cost_with(
        vec![WRecipeRow {
            id: "r-zero-range".to_string(),
            kind: WRowKind::Ingredient,
            target_id: "item".to_string(),
            name: "synthetic spice".to_string(),
            amounts: vec![WAmount {
                value: 0.0,
                unit: "oz".to_string(),
                upper_value: Some(2.0),
            }],
            ..Default::default()
        }],
        vec![multi_product("item", vec![make_spice()])],
        vec![],
        true,
    );
    assert_close(
        r_zero_range.price,
        0.0,
        1e-6,
        "zero-lower range lower bound",
    );
    assert_close(
        r_zero_range
            .price_upper
            .expect("zero-lower range upper bound"),
        5.0,
        1e-4,
        "zero-lower range upper bound averaged to $5.00",
    );
    let zero_range_steps = r_zero_range.rows[0]
        .paths
        .as_ref()
        .and_then(|p| p.money.as_ref())
        .expect("zero-lower range explain path");
    assert_close(
        zero_range_steps.last().unwrap().factor,
        500.0,
        1e-4,
        "zero-lower range explain rate is averaged 500 cents per each, not first group's 400",
    );

    // An exact 0 oz request also carries the averaged 500 cents per each rate (not 400).
    let r_exact_zero = cost_with(
        vec![row(
            "item",
            "synthetic spice",
            Some((0.0, "oz")),
            None,
            None,
        )],
        vec![multi_product("item", vec![make_spice()])],
        vec![],
        true,
    );
    assert_close(r_exact_zero.price, 0.0, 1e-6, "exact 0 oz costs $0");
    let exact_zero_steps = r_exact_zero.rows[0]
        .paths
        .as_ref()
        .and_then(|p| p.money.as_ref())
        .expect("exact 0 oz explain path");
    assert_close(
        exact_zero_steps.last().unwrap().factor,
        500.0,
        1e-4,
        "exact 0 oz explain rate is averaged 500 cents per each, not first group's 400",
    );

    // A $0 real group alongside a $6 real group averages to $3 and keeps a non-zero explain rate.
    let free_and_paid = WProductInput {
        id: "p-free-paid".to_string(),
        average_prices: Some(vec![avg("each", 0.0, 1, false), avg("each", 6.0, 1, false)]),
        ..Default::default()
    };
    let r_free_paid = cost_with(
        vec![row(
            "item",
            "synthetic jar",
            Some((1.0, "each")),
            None,
            None,
        )],
        vec![multi_product("item", vec![free_and_paid])],
        vec![],
        true,
    );
    assert_close(r_free_paid.price, 3.0, 1e-4, "average of $0 and $6 is $3");
    let free_paid_steps = r_free_paid.rows[0]
        .paths
        .as_ref()
        .and_then(|p| p.money.as_ref())
        .expect("free + paid explain path");
    assert_close(
        free_paid_steps.last().unwrap().factor,
        300.0,
        1e-4,
        "explain rate reflects $3/each average",
    );

    // Count-weighted across 3 observations: 1x $2/oz + 2x $3/oz = $8/3 ~= $2.6667/oz.
    let spice_three = WProductInput {
        id: "p-spice-3".to_string(),
        price: Some(4.0),
        measured_prices: vec![measured(1.0, "lb", 48.0)],
        average_prices: Some(vec![avg("each", 4.0, 1, false), avg("lb", 48.0, 2, false)]),
        unit_mappings: vec![mapping((1.0, "each"), (2.0, "oz"))],
        ..Default::default()
    };
    let r3 = cost(
        vec![WRecipeRow {
            id: "r-range".to_string(),
            kind: WRowKind::Ingredient,
            target_id: "item".to_string(),
            name: "synthetic spice".to_string(),
            amounts: vec![WAmount {
                value: 1.0,
                unit: "oz".to_string(),
                upper_value: Some(3.0),
            }],
            ..Default::default()
        }],
        vec![multi_product("item", vec![spice_three])],
        vec![],
    );
    assert_close(r3.price, 8.0 / 3.0, 1e-4, "lower bound averaged across 3");
    assert_close(
        r3.price_upper.expect("upper bound present"),
        8.0,
        1e-4,
        "upper bound averaged across 3",
    );

    // (2) Estimate beside a convertible real price is ignored; estimate alone is used;
    //     a real price that cannot convert does not suppress an estimate that can.
    let real_and_est = WProductInput {
        id: "p-real-est".to_string(),
        average_prices: Some(vec![avg("lb", 4.0, 1, false), avg("lb", 10.0, 1, true)]),
        ..Default::default()
    };
    let r_real = cost(
        vec![row(
            "item",
            "synthetic grain",
            Some((1.0, "lb")),
            None,
            None,
        )],
        vec![multi_product("item", vec![real_and_est])],
        vec![],
    );
    assert_close(r_real.price, 4.0, 1e-4, "real price ignores estimate");

    let est_only = WProductInput {
        id: "p-est-only".to_string(),
        average_prices: Some(vec![avg("lb", 10.0, 1, true)]),
        ..Default::default()
    };
    let r_est = cost(
        vec![row(
            "item",
            "synthetic grain",
            Some((1.0, "lb")),
            None,
            None,
        )],
        vec![multi_product("item", vec![est_only])],
        vec![],
    );
    assert_close(r_est.price, 10.0, 1e-4, "estimate alone is used");

    let unconvertible_real_plus_est = WProductInput {
        id: "p-unconv-real".to_string(),
        average_prices: Some(vec![avg("bunch", 3.0, 1, false), avg("lb", 8.0, 1, true)]),
        ..Default::default()
    };
    let r_fallback_est = cost(
        vec![row(
            "item",
            "synthetic greens",
            Some((1.0, "lb")),
            None,
            None,
        )],
        vec![multi_product("item", vec![unconvertible_real_plus_est])],
        vec![],
    );
    assert_close(
        r_fallback_est.price,
        8.0,
        1e-4,
        "unconvertible real price does not suppress convertible estimate",
    );

    // (3) Absent groups (old stored evidence) keep the legacy rule (cheapest of measured and scalar).
    let legacy = WProductInput {
        id: "p-legacy".to_string(),
        price: Some(4.0),
        measured_prices: vec![measured(1.0, "lb", 48.0)],
        average_prices: None,
        unit_mappings: vec![mapping((1.0, "each"), (2.0, "oz"))],
        ..Default::default()
    };
    let r_legacy = cost(
        vec![row(
            "item",
            "synthetic spice",
            Some((1.0, "oz")),
            None,
            None,
        )],
        vec![multi_product("item", vec![legacy])],
        vec![],
    );
    assert_close(
        r_legacy.price,
        2.0,
        1e-4,
        "absent average_prices keeps legacy cheapest route",
    );

    // (4) Across sibling products of one ingredient, the cheapest product still wins.
    let expensive_avg = WProductInput {
        id: "p-exp".to_string(),
        average_prices: Some(vec![avg("lb", 10.0, 2, false)]),
        ..Default::default()
    };
    let cheaper_avg = WProductInput {
        id: "p-cheap".to_string(),
        average_prices: Some(vec![avg("lb", 4.0, 2, false)]),
        ..Default::default()
    };
    let r_siblings = cost(
        vec![row("item", "synthetic bean", Some((1.0, "lb")), None, None)],
        vec![multi_product("item", vec![expensive_avg, cheaper_avg])],
        vec![],
    );
    assert_close(
        r_siblings.price,
        4.0,
        1e-4,
        "cheapest sibling product still wins",
    );
}
