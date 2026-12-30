//! Several products linked to one ingredient: each is evaluated alone, then
//! compared. All foods, labels, and prices here are synthetic.

use recipebridge::{calculate_food_amount_impl, cost_recipes_impl};
use serde_json::{Value, json};

fn edge(a: (f64, &str), b: (f64, &str)) -> Value {
    json!({"a": {"value": a.0, "unit": a.1}, "b": {"value": b.0, "unit": b.1}})
}

fn label(nutrient: (f64, &str)) -> Value {
    let mut mapping = edge((100.0, "g"), nutrient);
    mapping["source"] = json!("label nutrition");
    mapping
}

fn inferred_zero(unit: &str) -> Value {
    let mut mapping = label((0.0, unit));
    mapping["sourceMetadata"] =
        json!({"type": "product", "productId": "synthetic", "inferredZero": true});
    mapping
}

fn product(id: &str, mappings: Vec<Value>) -> Value {
    json!({"id": id, "price": null, "measured_prices": [], "food": null, "unit_mappings": mappings})
}

fn with_usda(mut product: Value, data_type: &str, nutrients: &[(&str, f64)]) -> Value {
    let nutrients: Vec<_> = nutrients
        .iter()
        .map(|(unit, amount)| json!({"unit": unit, "amount": amount}))
        .collect();
    product["food"] = json!({
        "fdc_id": 1, "portions": [], "serving": null,
        "nutrients_per_100": nutrients, "data_type": data_type
    });
    product
}

fn formulation(mut product: Value, id: &str) -> Value {
    product["formulation_id"] = json!(id);
    product
}

fn priced(mut product: Value, price: f64) -> Value {
    product["price"] = json!(price);
    product
}

fn targets() -> Value {
    json!([
        {"code": "208", "unit": "kcal"},
        {"code": "203", "unit": "g protein"},
        {"code": "303", "unit": "mg iron"}
    ])
}

fn reversed(products: &[Value]) -> Vec<Value> {
    products.iter().rev().cloned().collect()
}

/// Direct log, checked to be independent of product order.
#[cfg(test)]
fn log(amount: Value, products: &[Value]) -> Value {
    let calculate = |products: Vec<Value>| {
        let input = serde_json::from_value(json!({
            "amount": amount,
            "source": {"kind": "mapped", "products": products},
            "nutrient_targets": targets()
        }))
        .unwrap();
        serde_json::to_value(calculate_food_amount_impl(input).unwrap()).unwrap()
    };
    let result = calculate(products.to_vec());
    if products.len() > 1 {
        assert_eq!(result, calculate(reversed(products)), "input order leaked");
    }
    result
}

#[cfg(test)]
fn nutrient<'v>(totals: &'v Value, code: &str) -> &'v Value {
    let entry = totals["nutrition"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["code"] == code)
        .unwrap();
    &entry["estimate"]
}

fn grams(value: f64) -> Value {
    json!({"value": value, "unit": "g"})
}

#[cfg(test)]
fn recipe(ingredients: Value, recipes: Value, decisions: Value) -> Value {
    let input = serde_json::from_value(json!({
        "root_ids": ["root"], "explain": false, "nutrient_targets": targets(),
        "ingredients": ingredients, "recipes": recipes, "root_decisions": [decisions]
    }))
    .unwrap();
    serde_json::to_value(cost_recipes_impl(&input).unwrap()).unwrap()["recipes"][0].clone()
}

fn line(id: &str, target: &str, amount: Value) -> Value {
    json!({"id": id, "kind": "ingredient", "target_id": target, "name": "synthetic food", "amounts": [amount]})
}

/// 100 kcal in a 20 g serving, 150 kcal in a 50 g serving. Pairing the second
/// serving's mass with the first food's density would invent 250 kcal.
#[test]
fn one_serving_never_mixes_one_products_mass_with_anothers_density() {
    let light = product(
        "light",
        vec![edge((1.0, "serving"), (20.0, "g")), label((500.0, "kcal"))],
    );
    let heavy = product(
        "heavy",
        vec![edge((1.0, "serving"), (50.0, "g")), label((300.0, "kcal"))],
    );
    let products = [light, heavy];
    let result = log(json!({"value": 1, "unit": "serving"}), &products);
    let kcal = nutrient(&result["totals"], "208");
    assert_eq!(kcal["lower"], 100.0);
    assert_eq!(kcal["upper"], 150.0);
    assert_eq!(kcal["coverage"]["mean"], 125.0);
    assert_eq!(kcal["coverage"]["lowerProductId"], "light");
    assert_eq!(kcal["coverage"]["upperProductId"], "heavy");
    assert_eq!(result["weight"]["lower"], 20.0);
    assert_eq!(result["weight"]["upper"], 50.0);
    assert_eq!(result["grams"], Value::Null);

    // A recipe line goes through the same evaluation.
    let costed = recipe(
        json!([{"id": "food", "products": products}]),
        json!([{"id": "root", "rows": [line("r", "food", json!({"value": 1, "unit": "serving"}))]}]),
        json!({}),
    );
    assert_eq!(nutrient(&costed["estimates"], "208"), kcal);
}

#[test]
fn one_formulation_in_two_packages_gets_one_vote() {
    let small = formulation(
        product(
            "a-small",
            vec![
                edge((1.0, "each"), (200.0, "g")),
                label((10.0, "g protein")),
            ],
        ),
        "recipe-a",
    );
    let large = formulation(
        product(
            "a-large",
            vec![
                edge((1.0, "each"), (400.0, "g")),
                label((10.0, "g protein")),
            ],
        ),
        "recipe-a",
    );
    let other = product("b", vec![label((20.0, "g protein"))]);
    let products = [small, large, other];

    let protein = log(grams(100.0), &products);
    let protein = nutrient(&protein["totals"], "203");
    assert_eq!(
        (&protein["lower"], &protein["upper"]),
        (&json!(10.0), &json!(20.0))
    );
    assert_eq!(protein["coverage"]["mean"], 15.0);
    assert_eq!(protein["coverage"]["alternativesCovered"], 2);
    assert_eq!(protein["coverage"]["alternativesTotal"], 2);

    // Per package the sizes still differ, and that spread is not averaged away.
    let each = log(json!({"value": 1, "unit": "each"}), &products);
    let protein = nutrient(&each["totals"], "203");
    assert_eq!(
        (&protein["lower"], &protein["upper"]),
        (&json!(20.0), &json!(40.0))
    );
    assert_eq!(protein["coverage"]["alternativesCovered"], 1);
    assert_eq!(protein["coverage"]["alternativesTotal"], 2);
    assert!(protein["coverage"]["mean"].is_null());
}

#[test]
fn nutrient_evidence_is_shared_only_inside_a_formulation() {
    let silent = product("silent", vec![label((10.0, "g protein"))]);
    let iron = product(
        "iron",
        vec![label((10.0, "g protein")), label((4.0, "mg iron"))],
    );
    let unverified = log(grams(100.0), &[silent.clone(), iron.clone()]);
    let coverage = &nutrient(&unverified["totals"], "303")["coverage"];
    assert_eq!(coverage["alternativesCovered"], 1);
    assert_eq!(coverage["alternativesTotal"], 2);

    let verified = log(
        grams(100.0),
        &[
            formulation(silent.clone(), "same"),
            formulation(iron.clone(), "same"),
        ],
    );
    let pinned = recipe(
        json!([{"id":"food","products":[formulation(silent,"same"),formulation(iron,"same")]}]),
        json!([{"id":"root","rows":[line("row","food",grams(100.0))]}]),
        json!({"row":{"product_id":"silent"}}),
    );
    let filled = nutrient(&pinned["estimates"], "303");
    assert_eq!(filled["coverage"]["lowerProductId"], "iron");
    assert_eq!(filled["coverage"]["upperProductId"], "iron");
    let estimate = nutrient(&verified["totals"], "303");
    assert_eq!(estimate["lower"], 4.0);
    assert_eq!(estimate["upper"], Value::Null);
    assert_eq!(estimate["coverage"]["alternativesCovered"], 1);
    assert_eq!(estimate["coverage"]["alternativesTotal"], 1);
}

#[test]
fn evidence_precedence_is_per_nutrient() {
    // Printed beats reported, even at zero. Reported beats an inferred zero.
    let labelled = with_usda(
        product(
            "labelled",
            vec![label((0.0, "g protein")), inferred_zero("mg iron")],
        ),
        "branded_food",
        &[("g protein", 9.0), ("mg iron", 2.0), ("kcal", 50.0)],
    );
    let result = log(grams(100.0), std::slice::from_ref(&labelled));
    let totals = &result["totals"];
    assert_eq!(nutrient(totals, "203")["lower"], 0.0);
    assert!(nutrient(totals, "203")["coverage"]["inferredZero"].is_null());
    assert_eq!(nutrient(totals, "303")["lower"], 2.0);
    assert!(nutrient(totals, "303")["coverage"]["inferredZero"].is_null());
    assert_eq!(nutrient(totals, "208")["lower"], 50.0);

    // A printed zero stays a real low endpoint beside another food. A sparse
    // Branded zero does not.
    let reference = with_usda(
        product("reference", vec![]),
        "sr_legacy_food",
        &[("g protein", 6.0)],
    );
    let printed = log(grams(100.0), &[labelled, reference.clone()]);
    let protein = nutrient(&printed["totals"], "203");
    assert_eq!(
        (&protein["lower"], &protein["upper"]),
        (&json!(0.0), &json!(6.0))
    );
    let sparse = with_usda(
        product("sparse", vec![]),
        "branded_food",
        &[("g protein", 0.0)],
    );
    let gap = log(grams(100.0), &[sparse.clone(), reference]);
    let protein = nutrient(&gap["totals"], "203");
    assert_eq!(
        (&protein["lower"], &protein["upper"]),
        (&json!(6.0), &Value::Null)
    );
    assert_eq!(protein["coverage"]["alternativesCovered"], 1);

    // A sparse Branded zero alone is still missing evidence.
    let alone = log(grams(100.0), &[sparse]);
    assert_eq!(nutrient(&alone["totals"], "203")["status"], "unavailable");
}

#[test]
fn a_proxy_is_complete_by_line_but_not_by_alternative() {
    let known = product("known", vec![label((415.0, "kcal"))]);
    let products = [
        known,
        product("x", vec![]),
        product("y", vec![]),
        product("z", vec![]),
    ];
    let result = log(grams(20.0), &products);
    let kcal = nutrient(&result["totals"], "208");
    assert_eq!(kcal["status"], "complete");
    assert_eq!(kcal["lower"], 83.0);
    assert_eq!(kcal["coverage"]["alternativesCovered"], 1);
    assert_eq!(kcal["coverage"]["alternativesTotal"], 4);
    let iron = nutrient(&result["totals"], "303");
    assert_eq!(iron["status"], "unavailable");
    assert_eq!(iron["coverage"]["covered"], 0);
    assert_eq!(iron["coverage"]["alternativesCovered"], 0);
    assert_eq!(iron["coverage"]["alternativesTotal"], 4);
}

#[test]
fn means_survive_rollup_but_never_stand_in_for_a_range() {
    let foods = json!([
        {"id": "varied", "products": [
            product("low", vec![label((100.0, "kcal"))]),
            product("mid", vec![label((110.0, "kcal"))]),
            product("high", vec![label((180.0, "kcal"))])
        ]},
        {"id": "plain", "products": [product("plain", vec![label((50.0, "kcal"))])]}
    ]);
    let batch = |root_amount: Value, varied: Value| {
        recipe(
            foods.clone(),
            json!([
                {"id": "sub", "recipe_yield": {"value": 4, "unit": "cup"},
                 "rows": [line("v", "varied", varied), line("p", "plain", grams(100.0))]},
                {"id": "root", "rows": [{"id": "s", "kind": "recipe", "target_id": "sub",
                 "name": "synthetic sub", "amounts": [root_amount]}]}
            ]),
            json!({}),
        )
    };
    // (100, 110, 180) averages 130, not the 140 midpoint; plus 50, then halved.
    let exact = batch(json!({"value": 2, "unit": "cup"}), grams(100.0));
    let kcal = nutrient(&exact["estimates"], "208");
    assert_eq!(
        (&kcal["lower"], &kcal["upper"]),
        (&json!(75.0), &json!(115.0))
    );
    assert_eq!(kcal["coverage"]["mean"], 90.0);
    assert_eq!(kcal["coverage"]["alternativesCovered"], 4);
    assert_eq!(kcal["coverage"]["alternativesTotal"], 4);
    // Two foods built this total, so no single product owns an endpoint.
    assert!(kcal["coverage"]["lowerProductId"].is_null());

    for ranged in [
        batch(
            json!({"value": 2, "upper_value": 3, "unit": "cup"}),
            grams(100.0),
        ),
        batch(
            json!({"value": 2, "unit": "cup"}),
            json!({"value": 100, "upper_value": 120, "unit": "g"}),
        ),
    ] {
        assert!(nutrient(&ranged["estimates"], "208")["coverage"]["mean"].is_null());
    }
}

#[test]
fn additive_parts_are_summed_inside_each_product() {
    let dense = product(
        "dense",
        vec![edge((1.0, "cup"), (200.0, "g")), label((100.0, "kcal"))],
    );
    let fluffy = product(
        "fluffy",
        vec![edge((1.0, "cup"), (100.0, "g")), label((300.0, "kcal"))],
    );
    let no_cup = product("no-cup", vec![label((900.0, "kcal"))]);
    let parsed = recipebridge::parse_ingredient("100 g synthetic flour, plus 1 cup");
    let mut row = line("r", "food", grams(0.0));
    row["amounts"] = json!([]);
    row["quantity"] = serde_json::to_value(&parsed.quantity).unwrap();
    let result = recipe(
        json!([{"id": "food", "products": [dense, fluffy, no_cup]}]),
        json!([{"id": "root", "rows": [row]}]),
        json!({}),
    );
    // dense: 300 g × 1 = 300; fluffy: 200 g × 3 = 600. Crossing them would give
    // 200 or 900, and no-cup cannot answer for the whole amount.
    let kcal = nutrient(&result["estimates"], "208");
    assert_eq!(
        (&kcal["lower"], &kcal["upper"]),
        (&json!(300.0), &json!(600.0))
    );
    assert_eq!(kcal["coverage"]["alternativesCovered"], 2);
    assert_eq!(kcal["coverage"]["alternativesTotal"], 3);
}

#[test]
fn cost_stays_the_cheapest_package_not_a_product_range() {
    let pack = |id, size, price| {
        priced(
            formulation(
                product(
                    id,
                    vec![edge((1.0, "each"), (size, "g")), label((100.0, "kcal"))],
                ),
                "same",
            ),
            price,
        )
    };
    let result = log(
        grams(100.0),
        &[pack("bulk", 1000.0, 5.0), pack("snack", 50.0, 1.0)],
    );
    let cost = &result["totals"]["cost"];
    assert_eq!(cost["lower"], 0.5);
    assert_eq!(cost["upper"], Value::Null);
    assert!(cost["coverage"]["alternativesTotal"].is_null());
}

/// Dividing combined bounds would pair 900 kcal from one product with another's
/// 20 g piece and report 45 kcal/g.
#[test]
fn energy_density_warning_reads_one_product_at_a_time() {
    let tiny = product("tiny", vec![edge((1.0, "piece"), (20.0, "g"))]);
    let oily = product(
        "oily",
        vec![edge((1.0, "piece"), (100.0, "g")), label((900.0, "kcal"))],
    );
    let result = recipe(
        json!([{"id": "food", "products": [tiny, oily]}]),
        json!([{"id": "root", "rows": [line("r", "food", json!({"value": 1, "unit": "piece"}))]}]),
        json!({}),
    );
    assert_eq!(result["rows"][0]["gram"]["value"], 20.0);
    assert!(result["rows"][0]["warnings"].is_null());
}

fn pinnable() -> Value {
    json!([{"id": "food", "products": [
        priced(product("cheap", vec![edge((1.0, "cup"), (100.0, "g")), edge((1.0, "each"), (100.0, "g")), label((100.0, "kcal"))]), 1.0),
        priced(product("rich", vec![edge((1.0, "cup"), (200.0, "g")), edge((1.0, "each"), (100.0, "g")), label((300.0, "kcal"))]), 4.0)
    ]}])
}

fn cup() -> Value {
    json!({"value": 1, "unit": "cup"})
}

#[test]
fn a_pin_uses_only_that_product_for_every_measure() {
    let rows = json!([{"id": "root", "rows": [line("pinned", "food", cup()), line("open", "food", cup())]}]);
    let result = recipe(pinnable(), rows, json!({"pinned": {"product_id": "rich"}}));
    let pinned = &result["rows"][0];
    assert_eq!(pinned["gram"]["value"], 200.0);
    assert_eq!(pinned["price"]["value"], 8.0);
    let kcal = &pinned["nutrition"][0]["estimate"];
    assert_eq!(
        (&kcal["lower"], &kcal["upper"]),
        (&json!(600.0), &Value::Null)
    );
    assert_eq!(kcal["coverage"]["alternativesTotal"], 1);
    // The neighbouring line of the same ingredient keeps every alternative.
    let open = &result["rows"][1]["nutrition"][0]["estimate"];
    assert_eq!(
        (&open["lower"], &open["upper"]),
        (&json!(100.0), &json!(600.0))
    );
}

#[test]
fn an_unlinked_pin_is_unknown_and_never_falls_back() {
    let rows = |amount| json!([{"id": "root", "rows": [line("r", "food", amount)]}]);
    let pin = json!({"r": {"product_id": "removed"}});
    let by_cup = recipe(pinnable(), rows(cup()), pin.clone());
    let row = &by_cup["rows"][0];
    for measure in ["price", "gram", "nutrients"] {
        assert_eq!(row[measure]["ok"], false, "{measure}");
    }
    let kcal = &row["nutrition"][0]["estimate"];
    assert_eq!(kcal["status"], "unavailable");
    assert_eq!(kcal["coverage"]["alternativesCovered"], 0);
    assert_eq!(kcal["coverage"]["alternativesTotal"], 1);

    // A written mass is still that mass, whatever the product was.
    let by_mass = recipe(pinnable(), rows(grams(50.0)), pin);
    assert_eq!(by_mass["rows"][0]["gram"]["value"], 50.0);
    assert_eq!(by_mass["rows"][0]["price"]["ok"], false);
}

/// The same sub-recipe appears twice. Pinning through one path must not leak
/// into the other through the shared sub-recipe memo.
#[test]
fn a_nested_pin_applies_to_its_own_path_only() {
    let sub_line = |id| {
        json!({"id": id, "kind": "recipe", "target_id": "sub", "name": "synthetic sub",
               "amounts": [{"value": 1, "unit": "batch"}]})
    };
    for (pinned, open) in [("first", "second"), ("second", "first")] {
        let mut decisions = json!({});
        decisions[format!("{pinned}/inner")] = json!({"product_id": "rich"});
        let result = recipe(
            pinnable(),
            json!([
                {"id": "sub", "rows": [line("inner", "food", cup())]},
                {"id": "root", "rows": [sub_line("first"), sub_line("second")]}
            ]),
            decisions,
        );
        let kcal = |id: &str| {
            let row = result["rows"]
                .as_array()
                .unwrap()
                .iter()
                .find(|row| row["id"] == id);
            let estimate = &row.unwrap()["nutrition"][0]["estimate"];
            (estimate["lower"].clone(), estimate["upper"].clone())
        };
        assert_eq!(kcal(pinned), (json!(600.0), Value::Null));
        assert_eq!(kcal(open), (json!(100.0), json!(600.0)));
    }
}

#[test]
fn a_derived_line_accepts_only_its_own_linked_product() {
    let dry = |id, kcal: f64| {
        priced(
            product(
                id,
                vec![edge((1.0, "each"), (100.0, "g")), label((kcal, "kcal"))],
            ),
            1.0,
        )
    };
    let ingredients = json!([
        {"id": "dry", "products": [dry("dry-a", 300.0), dry("dry-b", 360.0)]},
        {"id": "cooked", "products": [product("cooked-cup", vec![edge((1.0, "cup"), (150.0, "g"))])],
         "derived_from": {"source_ingredient_id": "dry", "yield_factor": 3.0, "nutrition_mode": "conserved"}}
    ]);
    let kcal = |pin: Value| {
        let result = recipe(
            ingredients.clone(),
            json!([{"id": "root", "rows": [line("r", "cooked", cup())]}]),
            pin,
        );
        let estimate = &result["rows"][0]["nutrition"][0]["estimate"];
        (
            estimate["status"].clone(),
            estimate["lower"].clone(),
            estimate["upper"].clone(),
        )
    };
    // 150 g cooked is 50 g dry.
    let open = (json!("complete"), json!(150.0), json!(180.0));
    assert_eq!(kcal(json!({})), open);
    assert_eq!(kcal(json!({"r": {"product_id": "cooked-cup"}})), open);
    for unlinked in ["dry-b", "removed"] {
        let pin = json!({"r": {"product_id": unlinked}});
        assert_eq!(kcal(pin).0, "unavailable", "{unlinked}");
    }
}

#[test]
fn coverage_json_from_before_alternatives_round_trips_unchanged() {
    let old = json!({"status": "complete", "lower": 5.0, "upper": null,
                     "coverage": {"covered": 1, "total": 1}});
    let estimate: recipebridge::WMeasureEstimate = serde_json::from_value(old.clone()).unwrap();
    assert_eq!(serde_json::to_value(&estimate).unwrap(), old);
}

#[test]
fn chosen_packages_keep_their_own_printed_values() {
    let products = [
        formulation(product("small", vec![label((100.0, "kcal"))]), "same"),
        formulation(product("large", vec![label((110.0, "kcal"))]), "same"),
    ];
    for (id, amount) in [("small", 100.0), ("large", 110.0)] {
        let result = recipe(
            json!([{"id":"food","products":products}]),
            json!([{"id":"root","rows":[line("food-line","food",grams(100.0))]}]),
            json!({"food-line":{"product_id":id}}),
        );
        assert_eq!(nutrient(&result["estimates"], "208")["lower"], amount);
    }
}

#[test]
fn a_product_id_does_not_grant_access_to_a_formulations_evidence() {
    let standalone = product("overlap", vec![label((10.0, "g protein"))]);
    let unrelated = formulation(product("iron", vec![label((4.0, "mg iron"))]), "overlap");
    let direct = log(grams(100.0), &[standalone.clone(), unrelated.clone()]);
    let iron = nutrient(&direct["totals"], "303");
    assert_eq!(iron["coverage"]["alternativesCovered"], 1);
    assert_eq!(iron["coverage"]["alternativesTotal"], 2);
    let pinned = recipe(
        json!([{"id":"food","products":[standalone,unrelated]}]),
        json!([{"id":"root","rows":[line("row","food",grams(100.0))]}]),
        json!({"row":{"product_id":"overlap"}}),
    );
    assert_eq!(
        nutrient(&pinned["estimates"], "303")["status"],
        "unavailable"
    );
}

#[test]
fn superseded_printed_positive_cannot_fill_a_sibling_packages_omission() {
    let labeled = formulation(
        product(
            "labeled",
            vec![label((4.0, "mg iron")), label((0.0, "mg iron"))],
        ),
        "shared",
    );
    let sibling = formulation(product("sibling", vec![]), "shared");
    let rows = json!([{"id":"root","rows":[line("row","food",grams(100.0))]}]);
    for id in ["labeled", "sibling"] {
        let result = recipe(
            json!([{"id":"food","products":[labeled,sibling]}]),
            rows.clone(),
            json!({"row":{"product_id":id}}),
        );
        assert_eq!(nutrient(&result["estimates"], "303")["lower"], 0.0);
    }
}
