//! What an amount of one product costs, and what an amount of money buys of it.
//!
//! Each product answers from its own prices and sizes only. Both directions read
//! one rate, so a price and its inverse cannot disagree.

use std::str::FromStr;

use ingredient::unit::{Measure, MeasureKind, Unit};
use serde::{Deserialize, Serialize};
#[cfg(feature = "wasm")]
use tsify_next::Tsify;
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

use crate::costing::{ProductGraphs, ResolvedConversion};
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

fn is_nutrition(kind: &MeasureKind) -> bool {
    matches!(kind, MeasureKind::Calories | MeasureKind::Nutrient(_))
}

struct Quoter<'a> {
    product: &'a WProductInput,
    graphs: ProductGraphs,
    /// Built on demand and used only when the amount itself is nutrition.
    nutrition: std::cell::OnceCell<Option<ProductGraphs>>,
}

impl<'a> Quoter<'a> {
    fn new(product: &'a WProductInput) -> Self {
        Self {
            product,
            graphs: ProductGraphs::new([product]),
            nutrition: std::cell::OnceCell::new(),
        }
    }

    fn price(&self, amount: &Measure) -> Option<(ResolvedConversion, Option<WAveragedPrices>)> {
        let graphs = if is_nutrition(&amount.kind()) {
            self.nutrition
                .get_or_init(|| ProductGraphs::with_nutrition(self.product))
                .as_ref()?
        } else {
            &self.graphs
        };
        let money = graphs.product_money(
            0,
            self.product.price,
            std::slice::from_ref(amount),
            None,
            true,
        )?;
        let averaged = WAveragedPrices::of(&money);
        let price = &money.resolved.measure;
        (price.value().is_finite() && price.upper_value().is_none_or(f64::is_finite))
            .then_some((money.resolved, averaged))
    }
}

impl WPriceQuote {
    fn new((resolved, averaged): (ResolvedConversion, Option<WAveragedPrices>)) -> Self {
        Self {
            price: WAmount::from(resolved.measure),
            averaged,
            steps: resolved
                .steps
                .into_iter()
                .map(WConversionStep::from)
                .collect(),
        }
    }

    /// Lowest and highest price in dollars. The engine rounds a converted price
    /// to six figures, too coarse to divide by, so a point price is taken from
    /// its unrounded steps, which end in cents.
    fn bounds(&self) -> (f64, f64) {
        match self.price.upper_value {
            Some(upper) => (self.price.value, upper),
            None if self.price.value > 0.0 => {
                let cents: f64 = self.steps.iter().map(|step| step.factor).product();
                (cents / 100.0, cents / 100.0)
            }
            None => (self.price.value, self.price.value),
        }
    }
}

/// Drop floating-point noise (`119.99999999999999`) and nothing coarser.
fn tidy(value: f64) -> f64 {
    format!("{value:.11e}").parse().unwrap_or(value)
}

fn dollar_bounds(money: &WAmount) -> Option<(f64, f64)> {
    let measure = priceable_measure(money)?;
    let per_dollar = match measure.unit() {
        Unit::Dollar => 1.0,
        Unit::Cent => 100.0,
        _ => return None,
    };
    let lower = measure.value();
    Some((
        lower / per_dollar,
        measure.upper_value().unwrap_or(lower) / per_dollar,
    ))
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
                        quoter
                            .price(&priceable_measure(amount)?)
                            .map(WPriceQuote::new)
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
        let kind = MeasureKind::from_str(kind).ok()?;
        if kind == MeasureKind::Money {
            return None;
        }
        let (least, most) = dollar_bounds(&money)?;
        let one = Measure::new(&kind.unit().to_str(), 1.0);
        let (id, rate) = quoters
            .iter()
            .filter_map(|quoter| Some((&quoter.product.id, quoter.price(&one)?)))
            .map(|(id, price)| (id, WPriceQuote::new(price)))
            .min_by(|(a, left), (b, right)| {
                left.price
                    .value
                    .total_cmp(&right.price.value)
                    .then_with(|| a.cmp(b))
            })?;
        let (cheapest, dearest) = rate.bounds();
        if cheapest <= 0.0 {
            return None;
        }
        let (value, upper) = (tidy(least / dearest), tidy(most / cheapest));
        (value.is_finite() && upper.is_finite()).then(|| WBoughtAmount {
            product_id: id.clone(),
            amount: WAmount {
                unit: one.unit().to_str().into_owned(),
                value,
                upper_value: (upper > value).then_some(upper),
            },
            rate,
        })
    };
    WBoughtAmounts(kinds.iter().map(|kind| buy(kind)).collect())
}
