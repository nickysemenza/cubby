//! What an amount of one product costs, and what an amount of money buys of it.
//!
//! Each product answers from its own prices and sizes only. Both directions read
//! one unrounded rate, so a price and its inverse cannot disagree.

use std::str::FromStr;

use ingredient::unit::{Measure, MeasureKind, Unit};
use serde::{Deserialize, Serialize};
#[cfg(feature = "wasm")]
use tsify_next::Tsify;
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

use crate::costing::{ProductGraphs, is_nutrition};
use crate::food_mappings::priceable_measure;
use crate::{WAmount, WAveragedPrices, WConversionStep, WProductDisplayInputs, WProductInput};

/// The amounts to price for one product.
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
pub struct WQuoteRequest {
    pub product: WProductInput,
    pub amounts: Vec<WAmount>,
}

#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
#[serde(transparent)]
pub struct WQuoteRequests(pub Vec<WQuoteRequest>);

/// The price of one amount of one product.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WPriceQuote {
    /// Dollars, with an `upper_value` when the amount or a size is a range.
    pub price: WAmount,
    /// The averaged prices behind it, absent when no average answered.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub averaged: Option<WAveragedPrices>,
    /// The conversion route. An average over several units shows one route,
    /// ending in the averaged rate.
    pub steps: Vec<WConversionStep>,
}

/// One list per request, one entry per amount, both in input order.
#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
#[serde(transparent)]
pub struct WProductQuotes(pub Vec<Vec<Option<WPriceQuote>>>);

/// What money buys of the cheapest product that reaches the kind.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WBoughtAmount {
    pub product_id: String,
    pub amount: WAmount,
    /// The price of one `amount.unit`, which `amount` was divided out of.
    pub rate: WPriceQuote,
}

/// One entry per requested kind, in input order.
#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
#[serde(transparent)]
pub struct WBoughtAmounts(pub Vec<Option<WBoughtAmount>>);

/// What one unit of a product costs.
struct Rate {
    /// Lowest and highest, unrounded.
    cents: (f64, f64),
    averaged: Option<WAveragedPrices>,
    steps: Vec<WConversionStep>,
}

struct Quoter<'a> {
    product: &'a WProductInput,
    graphs: ProductGraphs,
    /// Built on demand and used only when the unit itself is nutrition.
    nutrition: std::cell::OnceCell<Option<ProductGraphs>>,
}

impl<'a> Quoter<'a> {
    fn new(product: &'a WProductInput) -> Self {
        Self {
            product,
            graphs: ProductGraphs::without_nutrition(product),
            nutrition: std::cell::OnceCell::new(),
        }
    }

    /// The price of `one` unit. Money has no price of its own.
    fn rate(&self, one: &Measure) -> Option<Rate> {
        let kind = one.kind();
        if kind == MeasureKind::Money {
            return None;
        }
        let graphs = if is_nutrition(&kind) {
            self.nutrition
                .get_or_init(|| ProductGraphs::with_nutrition(self.product))
                .as_ref()?
        } else {
            &self.graphs
        };
        let stored = self.product.price.filter(|price| *price >= 0.0);
        let money = graphs.product_money(0, stored, std::slice::from_ref(one), None, true)?;
        let averaged = WAveragedPrices::of(&money);
        let cents = money.resolved.exact;
        (cents.0.is_finite() && cents.1.is_finite()).then(|| Rate {
            cents,
            averaged,
            steps: money
                .resolved
                .steps
                .into_iter()
                .map(WConversionStep::from)
                .collect(),
        })
    }
}

impl Rate {
    fn quote(self, (least, most): (f64, f64)) -> Option<WPriceQuote> {
        let (value, upper) = (
            tidy(least * self.cents.0 / 100.0, 12),
            tidy(most * self.cents.1 / 100.0, 12),
        );
        (value.is_finite() && upper.is_finite()).then(|| WPriceQuote {
            price: WAmount {
                unit: Unit::Dollar.to_str().into_owned(),
                value,
                upper_value: (upper > value).then_some(upper),
            },
            averaged: self.averaged,
            steps: self.steps,
        })
    }
}

fn bounds(measure: &Measure) -> (f64, f64) {
    let lower = measure.value();
    (lower, measure.upper_value().unwrap_or(lower))
}

/// Drop floating-point noise (`119.99999999999999`). An amount keeps two more
/// digits than a price, so pricing it again lands on the same money.
fn tidy(value: f64, digits: usize) -> f64 {
    format!("{value:.*e}", digits - 1).parse().unwrap_or(value)
}

fn cent_bounds(money: &WAmount) -> Option<(f64, f64)> {
    let measure = priceable_measure(money)?;
    let cents = match measure.unit() {
        Unit::Dollar => 100.0,
        Unit::Cent => 1.0,
        _ => return None,
    };
    let (least, most) = bounds(&measure);
    Some((least * cents, most * cents))
}

/// Price many products in one crossing, each from its own prices and sizes.
/// Label and USDA nutrition join only an amount that is itself nutrition.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn quote_products(requests: WQuoteRequests) -> WProductQuotes {
    WProductQuotes(
        requests
            .0
            .iter()
            .map(|request| {
                let quoter = Quoter::new(&request.product);
                request
                    .amounts
                    .iter()
                    .map(|amount| {
                        let measure = priceable_measure(amount)?;
                        quoter
                            .rate(&Measure::new(&amount.unit, 1.0))?
                            .quote(bounds(&measure))
                    })
                    .collect()
            })
            .collect(),
    )
}

/// How much of each kind `money` buys, choosing the cheapest product for each
/// kind on its own. Money has no single answer when that product is, or may be,
/// free. The same amount sent back through [`quote_products`] costs `money`.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn spend_on_products(
    products: WProductDisplayInputs,
    money: WAmount,
    kinds: Vec<String>,
) -> WBoughtAmounts {
    let quoters: Vec<_> = products.0.iter().map(Quoter::new).collect();
    let buy = |kind: &str| {
        let (least, most) = cent_bounds(&money)?;
        let unit = MeasureKind::from_str(kind)
            .ok()?
            .unit()
            .to_str()
            .into_owned();
        let one = Measure::new(&unit, 1.0);
        let (id, rate) = quoters
            .iter()
            .filter_map(|quoter| Some((&quoter.product.id, quoter.rate(&one)?)))
            .min_by(|(a, left), (b, right)| {
                let cheaper = left.cents.0.total_cmp(&right.cents.0);
                cheaper.then_with(|| a.cmp(b))
            })?;
        let (cheapest, dearest) = rate.cents;
        if cheapest <= 0.0 {
            return None;
        }
        let (value, upper) = (tidy(least / dearest, 14), tidy(most / cheapest, 14));
        if !(value.is_finite() && upper.is_finite()) {
            return None;
        }
        Some(WBoughtAmount {
            product_id: id.clone(),
            amount: WAmount {
                unit: one.unit().to_str().into_owned(),
                value,
                upper_value: (upper > value).then_some(upper),
            },
            rate: rate.quote((1.0, 1.0))?,
        })
    };
    WBoughtAmounts(kinds.iter().map(|kind| buy(kind)).collect())
}
