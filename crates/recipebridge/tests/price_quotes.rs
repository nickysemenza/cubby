//! Prices per product and what money buys of them. All products are synthetic.

mod common;

use common::{amount, ingredient, line, mapping, product};
use recipebridge::{
    WAmount, WAvailabilityGroup, WAvailabilityInput, WAvailabilityNeed, WAvailabilityProduct,
    WAveragePrice, WAveragedPrices, WBoughtAmount, WCostingInput, WFoodInput, WFoodPortion,
    WNutrientPer100, WPriceGroup, WPriceQuote, WProductDisplayInputs, WProductInput, WQuoteRequest,
    WQuoteRequests, WRecipe, WUnitMapping, cost_recipes_impl, evaluate_availability,
    product_display_batch, quote_products, spend_on_products,
};
use rstest::rstest;

fn average(unit: &str, price: f64, count: u32) -> WAveragePrice {
    WAveragePrice {
        unit: unit.to_string(),
        price,
        count,
        estimated: false,
    }
}

fn averaged(id: &str, prices: Vec<WAveragePrice>, mappings: Vec<WUnitMapping>) -> WProductInput {
    WProductInput {
        average_prices: Some(prices),
        ..product(id, None, mappings)
    }
}

fn label(kcal: f64) -> WUnitMapping {
    WUnitMapping {
        source: Some("label nutrition".to_string()),
        ..mapping((100.0, "g"), (kcal, "kcal"))
    }
}

/// `$2-4` for each kilogram.
fn ranged_rate() -> WUnitMapping {
    let mut row = mapping((1.0, "kg"), (2.0, "dollar"));
    row.b.upper_value = Some(4.0);
    row
}

/// The inputs are not `Clone`, so every case builds its products afresh.
fn quote(product: WProductInput, value: f64, unit: &str) -> Option<WPriceQuote> {
    quote_products(WQuoteRequests(vec![WQuoteRequest {
        product,
        amounts: vec![amount(value, unit)],
    }]))
    .0
    .remove(0)
    .remove(0)
}

fn price(product: WProductInput, value: f64, unit: &str) -> Option<f64> {
    quote(product, value, unit).map(|quote| quote.price.value)
}

fn spend(products: Vec<WProductInput>, dollars: f64, kind: &str) -> Option<WBoughtAmount> {
    spend_on_products(
        WProductDisplayInputs(products),
        amount(dollars, "dollar"),
        vec![kind.to_string()],
    )
    .0
    .remove(0)
}

fn bought(products: Vec<WProductInput>, dollars: f64, kind: &str) -> Option<f64> {
    spend(products, dollars, kind).map(|purchase| purchase.amount.value)
}

#[test]
fn counts_only_the_prices_that_were_averaged() {
    let mixed = || {
        averaged(
            "mixed",
            vec![
                average("lb", 5.0, 2),
                average("each", 3.0, 1),
                WAveragePrice {
                    estimated: true,
                    ..average("lb", 9.0, 1)
                },
            ],
            vec![],
        )
    };
    let two_by_weight = Some(WAveragedPrices {
        count: 2,
        groups: vec![WPriceGroup {
            unit: "lb".to_string(),
            count: 2,
            estimated: false,
        }],
    });

    let display = product_display_batch(WProductDisplayInputs(vec![mixed()]))
        .0
        .remove(0);
    assert_eq!(display.natural.unwrap().unit, "oz");
    assert_eq!(display.averaged, two_by_weight);

    let by_weight = quote(mixed(), 1.0, "lb").unwrap();
    assert_eq!(by_weight.price.value, 5.0);
    assert_eq!(by_weight.averaged, two_by_weight);
    assert_eq!(
        quote(mixed(), 1.0, "each").unwrap().averaged.unwrap().count,
        1
    );

    // With a size, the same three real prices all answer.
    let mut sized = mixed();
    sized.unit_mappings = vec![mapping((1.0, "each"), (1.0, "lb"))];
    let all = quote(sized, 1.0, "lb").unwrap();
    assert!((all.price.value - 13.0 / 3.0).abs() < 1e-9);
    assert_eq!(all.averaged.unwrap().count, 3);

    // A price that is not an average says so.
    let valuation = quote(product("scalar", Some(3.0), vec![]), 1.0, "each").unwrap();
    assert_eq!(valuation.price.value, 3.0);
    assert_eq!(valuation.averaged, None);
}

#[test]
fn a_ranged_rate_buys_a_range() {
    let rice = || product("rice", None, vec![ranged_rate()]);
    let quoted = quote(rice(), 1.0, "kg").unwrap().price;
    assert_eq!((quoted.value, quoted.upper_value), (2.0, Some(4.0)));

    let purchase = spend(vec![rice()], 8.0, "weight").unwrap();
    assert_eq!(purchase.product_id, "rice");
    assert_eq!(
        purchase.amount,
        WAmount {
            unit: "g".to_string(),
            value: 2000.0,
            upper_value: Some(4000.0),
        }
    );
}

#[test]
fn a_rate_that_may_be_free_has_no_answer() {
    let free = || averaged("free", vec![average("lb", 0.0, 1)], vec![]);
    assert_eq!(price(free(), 1.0, "lb"), Some(0.0));
    assert_eq!(bought(vec![free()], 8.0, "weight"), None);

    let mut maybe = ranged_rate();
    maybe.b.value = 0.0;
    let maybe_free = product("maybe", None, vec![maybe]);
    assert_eq!(bought(vec![maybe_free], 8.0, "weight"), None);

    // The cheapest product answers, so a free one leaves no answer.
    let paid = averaged("paid", vec![average("lb", 4.0, 1)], vec![]);
    assert_eq!(bought(vec![paid, free()], 8.0, "weight"), None);
}

#[rstest]
#[case::per_pound(vec![average("lb", 5.0, 2)], "weight")]
#[case::per_package(vec![average("each", 7.0, 1)], "weight")]
#[case::through_a_density(vec![average("lb", 3.0, 1)], "volume")]
#[case::to_a_count(vec![average("lb", 3.0, 1)], "other:each")]
#[case::to_calories(vec![average("each", 7.0, 1)], "calories")]
fn a_positive_rate_round_trips(#[case] prices: Vec<WAveragePrice>, #[case] kind: &str) {
    let item = || {
        averaged(
            "item",
            prices.clone(),
            vec![
                mapping((1.0, "each"), (340.0, "g")),
                mapping((1.0, "cup"), (130.0, "g")),
                label(355.0),
            ],
        )
    };
    for dollars in [0.01, 1.0, 4.0, 8.0, 12.34, 99.99] {
        let purchase = spend(vec![item()], dollars, kind).unwrap();
        assert_eq!(purchase.amount.upper_value, None);
        let back = price(item(), purchase.amount.value, &purchase.amount.unit);
        assert_eq!(back, Some(dollars), "{dollars} as {kind}");
    }
}

/// Each group's price is rounded to six figures before averaging.
#[test]
fn an_average_across_units_round_trips_to_five_figures() {
    let item = || {
        averaged(
            "item",
            vec![average("lb", 5.0, 2), average("each", 3.0, 1)],
            vec![mapping((1.0, "each"), (340.0, "g"))],
        )
    };
    let grams = bought(vec![item()], 8.0, "weight").unwrap();
    assert!((price(item(), grams, "g").unwrap() / 8.0 - 1.0).abs() < 1e-5);
}

#[test]
fn cents_and_dollars_buy_the_same() {
    let item = || {
        averaged(
            "item",
            vec![average("each", 4.0, 1)],
            vec![mapping((1.0, "each"), (120.0, "g"))],
        )
    };
    let cents = spend_on_products(
        WProductDisplayInputs(vec![item()]),
        amount(400.0, "cents"),
        vec!["weight".to_string(), "money".to_string()],
    );
    assert_eq!(cents.0[0], spend(vec![item()], 4.0, "weight"));
    assert_eq!(cents.0[0].as_ref().unwrap().amount.value, 120.0);
    assert_eq!(cents.0[1], None);
    assert_eq!(
        spend_on_products(
            WProductDisplayInputs(vec![item()]),
            amount(400.0, "g"),
            vec!["weight".to_string()],
        )
        .0,
        vec![None]
    );
}

#[test]
fn the_cheapest_product_answers_both_ways() {
    let cheap = || product("cheap", None, vec![mapping((100.0, "g"), (2.0, "dollar"))]);
    let dear = || {
        product(
            "dear",
            None,
            vec![
                mapping((100.0, "g"), (4.0, "dollar")),
                mapping((1.0, "cup"), (200.0, "g")),
            ],
        )
    };
    let out = [dear(), cheap()].map(|item| price(item, 100.0, "g").unwrap());
    assert_eq!(out, [4.0, 2.0]);
    for pair in [vec![dear(), cheap()], vec![cheap(), dear()]] {
        let purchase = spend(pair, 2.0, "weight").unwrap();
        assert_eq!(purchase.product_id, "cheap");
        assert_eq!(purchase.amount.value, 100.0);
    }
    // Only the dearer product knows its volume, so each kind chooses alone.
    let volume = spend(vec![cheap(), dear()], 8.0, "volume").unwrap();
    assert_eq!(volume.product_id, "dear");
    assert!((volume.amount.value - 236.588).abs() < 0.01);
}

#[test]
fn a_price_never_uses_another_products_size() {
    let unsized_item = || averaged("unsized", vec![average("each", 1.0, 1)], vec![]);
    let sized = || {
        averaged(
            "sized",
            vec![average("each", 10.0, 1)],
            vec![mapping((1.0, "each"), (500.0, "g"))],
        )
    };
    let quotes = quote_products(WQuoteRequests(
        [unsized_item(), sized()]
            .into_iter()
            .map(|product| WQuoteRequest {
                product,
                amounts: vec![amount(500.0, "g")],
            })
            .collect(),
    ))
    .0;
    assert_eq!(quotes[0][0], None);
    assert_eq!(quotes[1][0].as_ref().unwrap().price.value, 10.0);

    // The cheaper product has no size of its own, so it cannot answer in grams.
    let purchase = spend(vec![unsized_item(), sized()], 10.0, "weight").unwrap();
    assert_eq!(purchase.product_id, "sized");
    assert_eq!(purchase.amount.value, 500.0);
    assert_eq!(bought(vec![unsized_item()], 10.0, "weight"), None);
}

#[test]
fn nutrition_prices_only_amounts_that_are_nutrition() {
    let labelled = || {
        averaged(
            "labelled",
            vec![average("each", 4.0, 1)],
            vec![mapping((1.0, "each"), (200.0, "g")), label(100.0)],
        )
    };
    assert_eq!(price(labelled(), 100.0, "kcal"), Some(2.0));
    assert_eq!(bought(vec![labelled()], 4.0, "calories"), Some(200.0));

    let usda = || WProductInput {
        food: Some(WFoodInput {
            fdc_id: 1,
            nutrients_per_100: vec![
                WNutrientPer100 {
                    unit: "kcal".to_string(),
                    amount: 50.0,
                },
                WNutrientPer100 {
                    unit: "g protein".to_string(),
                    amount: 10.0,
                },
            ],
            data_type: Some("sr_legacy_food".to_string()),
            ..Default::default()
        }),
        ..averaged(
            "usda",
            vec![average("each", 4.0, 1)],
            vec![mapping((1.0, "each"), (200.0, "g"))],
        )
    };
    assert_eq!(price(usda(), 100.0, "kcal"), Some(4.0));
    assert_eq!(bought(vec![usda()], 4.0, "nutrient:g protein"), Some(20.0));
    // A printed label wins over USDA, as it does in recipe costing.
    let mut both = usda();
    both.unit_mappings.push(label(100.0));
    assert_eq!(price(both, 100.0, "kcal"), Some(2.0));

    // Calories stated per package and per weight must not imply a package weight.
    let stated = || {
        averaged(
            "stated",
            vec![average("each", 4.0, 1)],
            vec![mapping((1.0, "each"), (200.0, "kcal")), label(100.0)],
        )
    };
    let display = product_display_batch(WProductDisplayInputs(vec![stated()]))
        .0
        .remove(0);
    let natural = display.natural.unwrap();
    assert_eq!((natural.unit.as_str(), natural.price), ("each", 4.0));
    assert_eq!(display.per_gram, None);
    assert_eq!(price(stated(), 200.0, "g"), None);
    assert_eq!(bought(vec![stated()], 4.0, "weight"), None);
    assert_eq!(price(stated(), 100.0, "kcal"), Some(2.0));
    let shopped = evaluate_availability(WAvailabilityInput {
        groups: vec![WAvailabilityGroup {
            needs: vec![WAvailabilityNeed {
                amount: amount(200.0, "g"),
                ..Default::default()
            }],
            products: vec![WAvailabilityProduct {
                product: stated(),
                on_hand: vec![],
            }],
            ..Default::default()
        }],
    });
    assert_eq!(shopped.groups[0].estimated_cost, None);
}

#[rstest]
#[case::loose("Synthetic Yellow Onion, 1 Each", None, Some(1.5))]
#[case::bagged("Synthetic Yellow Onions, 3 lb Bag, 1 Each", None, None)]
#[case::boxed("Synthetic Yellow Onion, 1 Each", Some("box"), None)]
fn one_whole_costs_what_a_recipe_says(
    #[case] name: &str,
    #[case] package_form: Option<&str>,
    #[case] expected: Option<f64>,
) {
    let onion = || WProductInput {
        name: Some(name.to_string()),
        package_form: package_form.map(str::to_string),
        food: Some(WFoodInput {
            fdc_id: 1,
            portions: vec![WFoodPortion {
                amount: 1.0,
                modifier: Some("medium".to_string()),
                gram_weight: 110.0,
            }],
            ..Default::default()
        }),
        ..averaged("onion", vec![average("each", 1.5, 1)], vec![])
    };
    let costed = cost_recipes_impl(&WCostingInput {
        root_ids: vec!["root".to_string()],
        ingredients: vec![recipebridge::WCostingIngredient {
            products: vec![onion()],
            ..ingredient("onion", vec![])
        }],
        recipes: vec![WRecipe {
            id: "root".to_string(),
            rows: vec![line("row", "onion", 1.0, "whole")],
            ..Default::default()
        }],
        ..Default::default()
    })
    .unwrap();
    let recipe = costed.recipes[0].price;
    assert_eq!(recipe, expected.unwrap_or(0.0));
    assert_eq!(price(onion(), 1.0, "whole"), expected);
}
