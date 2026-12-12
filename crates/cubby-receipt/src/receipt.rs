//! Whether a read receipt may be recorded.
//!
//! A page function reads an order into the intake's payload: lines, charges,
//! a printed total and any gift card tender. It cannot call WebAssembly, so
//! the checks that need no DOM run here, once, for both hosts: amounts in whole
//! cents, addresses in their canonical spelling, and the arithmetic that ties
//! the lines and charges to the printed total.

use serde::Deserialize;
use serde::de::{Deserializer, IgnoredAny};

use crate::date::is_calendar_day;
use crate::money::whole_cents;
use crate::text::{folded, has_word};
use crate::url::{OrderPage, image_url, is_order_number, order_page, product_url};

/// Why a receipt is held back. The codes are the extension's existing
/// capture reasons, so a refusal here reads the same as one from the page.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    /// Not the payload a page function produces: a missing or extra field, an
    /// amount that is not whole cents, or an address in another spelling.
    Invalid,
    /// A receipt that must balance is not in US dollars.
    Currency,
    /// Tender that cannot be reconciled exactly against the printed total.
    Payment,
    /// A store receipt whose lines and charges do not add up to its total.
    Incomplete,
}

impl Refusal {
    #[must_use]
    pub const fn code(self) -> &'static str {
        match self {
            Self::Invalid => "invalid_receipt",
            Self::Currency => "unsupported_currency",
            Self::Payment => "unsupported_payment",
            Self::Incomplete => "incomplete_receipt",
        }
    }
}

/// A key that must be present and may be `null`.
fn nullable<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::deserialize(deserializer)
}

/// A key that may be absent and may not be `null`. Pair with `default`.
fn present<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

// Unknown keys are refused: a page function returns the intake's fields and
// nothing else it could see. Text fields that no rule here reads are accepted
// unread; their length and content are the intake schema's to judge.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Order {
    retailer: String,
    order_id: String,
    page_url: String,
    #[serde(deserialize_with = "nullable")]
    ordered_at: Option<String>,
    currency: String,
    #[serde(deserialize_with = "nullable")]
    grand_total: Option<f64>,
    #[serde(default, deserialize_with = "present")]
    gift_card_applied: Option<f64>,
    #[serde(default, deserialize_with = "present")]
    gift_card_refunds: Option<Vec<Refund>>,
    lines: Vec<Line>,
    #[serde(default)]
    charges: Vec<Charge>,
    #[serde(default, rename = "cardLastFour")]
    _card_last_four: Option<IgnoredAny>,
    #[serde(rename = "extractorVersion")]
    _extractor_version: IgnoredAny,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Line {
    #[serde(rename = "title")]
    _title: IgnoredAny,
    quantity: f64,
    #[serde(default, deserialize_with = "present")]
    unit: Option<String>,
    #[serde(deserialize_with = "nullable")]
    amount: Option<f64>,
    #[serde(default, deserialize_with = "present")]
    product_url: Option<String>,
    #[serde(default, deserialize_with = "present")]
    image_url: Option<String>,
    #[serde(default, rename = "seller")]
    _seller: Option<IgnoredAny>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Charge {
    kind: String,
    label: String,
    amount: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Refund {
    reference: String,
    amount: f64,
    credited_at: String,
}

/// A payload amount in dollars, with its whole cents.
#[derive(Clone, Copy)]
struct Money {
    dollars: f64,
    cents: f64,
}

fn money(dollars: f64) -> Result<Money, Refusal> {
    whole_cents(dollars)
        .map(|cents| Money { dollars, cents })
        .ok_or(Refusal::Invalid)
}

/// The most a single line, charge, tender or refund may be, in dollars.
const MAX_AMOUNT: f64 = 1_000_000.0;
/// The most an order with tender may total, in cents.
const MAX_GROSS_CENTS: f64 = 100_000_000.0;

fn hold(refuse: bool, refusal: Refusal) -> Result<(), Refusal> {
    if refuse { Err(refusal) } else { Ok(()) }
}

/// Decides whether the order in `order_json` may be recorded.
///
/// The payload is the intake's order: the JSON a page function returns and the
/// server receives. An order page for a marketplace order may leave a total or
/// a line amount unknown (`null`) and is not required to balance. A Fresh or
/// Whole Foods receipt, and any order that carries gift card tender or
/// refunds, must be complete and add up to the cent.
///
/// # Errors
///
/// The [`Refusal`] that holds the receipt back.
pub fn verdict(order_json: &str) -> Result<(), Refusal> {
    let order: Order = serde_json::from_str(order_json).map_err(|_| Refusal::Invalid)?;
    hold(
        order.retailer != "amazon" || !is_order_number(&order.order_id),
        Refusal::Invalid,
    )?;
    let page = order_page(&order.page_url, &order.order_id).ok_or(Refusal::Invalid)?;
    let ordered_at = order.ordered_at.as_deref();
    hold(
        ordered_at.is_some_and(|day| !is_calendar_day(day)),
        Refusal::Invalid,
    )?;
    let total = order.grand_total.map(money).transpose()?;

    hold(order.lines.is_empty(), Refusal::Invalid)?;
    let mut lines = Vec::with_capacity(order.lines.len());
    for line in &order.lines {
        let canonical = |address: &Option<String>, normalize: fn(&str) -> Option<String>| {
            address
                .as_deref()
                .is_none_or(|address| normalize(address).as_deref() == Some(address))
        };
        hold(
            !(line.quantity > 0.0 && line.quantity.is_finite())
                || line.unit.as_deref().is_some_and(|unit| unit != "lb")
                || !canonical(&line.product_url, product_url)
                || !canonical(&line.image_url, image_url),
            Refusal::Invalid,
        )?;
        lines.push(line.amount.map(money).transpose()?);
    }
    let mut charges = Vec::with_capacity(order.charges.len());
    for charge in &order.charges {
        hold(
            !["shipping", "tax", "discount", "fee", "tip"].contains(&charge.kind.as_str()),
            Refusal::Invalid,
        )?;
        charges.push((charge, money(charge.amount)?, folded(&charge.label)));
    }
    let tender_amount = |dollars: f64| {
        let amount = money(dollars)?;
        hold(
            !(amount.dollars > 0.0 && amount.dollars <= MAX_AMOUNT),
            Refusal::Invalid,
        )?;
        Ok(amount)
    };
    let applied = order.gift_card_applied.map(tender_amount).transpose()?;
    let refunds = order
        .gift_card_refunds
        .as_ref()
        .map(|refunds| {
            hold(refunds.is_empty(), Refusal::Invalid)?;
            refunds
                .iter()
                .map(|refund| {
                    hold(!is_calendar_day(&refund.credited_at), Refusal::Invalid)?;
                    Ok((refund, tender_amount(refund.amount)?))
                })
                .collect::<Result<Vec<_>, Refusal>>()
        })
        .transpose()?;

    // The same additions, in the same order, as the JavaScript this replaces.
    let net = lines
        .iter()
        .map(|amount| amount.map_or(0.0, |amount| amount.cents))
        .chain(charges.iter().map(|(_, amount, _)| amount.cents))
        .fold(0.0, |sum, cents| sum + cents);
    let usd = order.currency == "USD";

    // Tender and refunds are never order charges, however a page labels them.
    hold(
        charges.iter().any(|(_, _, label)| {
            [
                "giftcard",
                "gift card",
                "gift-card",
                "refund",
                "payment applied",
                "reward points",
                "shop with points",
                "balance applied",
            ]
            .iter()
            .any(|tender| label.contains(tender))
        }),
        Refusal::Payment,
    )?;

    // The printed total is what remains due after stored value. With gift card
    // tender or refunds in play, the goods must reconcile exactly at gross.
    if applied.is_some() || refunds.is_some() {
        hold(!usd, Refusal::Currency)?;
        let gross =
            total.map_or(0.0, |total| total.cents) + applied.map_or(0.0, |applied| applied.cents);
        let refunds = refunds.as_deref().unwrap_or_default();
        // At most fifty refunds reach the server; no need for a hash set.
        let repeated = refunds.iter().enumerate().any(|(index, (refund, _))| {
            refunds[..index]
                .iter()
                .any(|(earlier, _)| earlier.reference == refund.reference)
        });
        let refunded = refunds
            .iter()
            .fold(0.0, |sum, (_, amount)| sum + amount.cents);
        hold(
            page != OrderPage::Standard
                || ordered_at.is_none()
                || !total.is_some_and(|total| total.dollars >= 0.0)
                || gross <= 0.0
                || gross > MAX_GROSS_CENTS
                || lines.iter().any(|amount| {
                    !amount.is_some_and(|amount| (0.0..=MAX_AMOUNT).contains(&amount.dollars))
                })
                || charges.iter().any(|(charge, amount, label)| {
                    amount.dollars.abs() > MAX_AMOUNT
                        || if charge.kind == "discount" {
                            amount.dollars > 0.0
                        } else {
                            amount.dollars < 0.0
                        }
                        || has_word(label, "payment")
                })
                || net != gross
                || repeated
                || refunds
                    .iter()
                    .any(|(refund, _)| Some(refund.credited_at.as_str()) < ordered_at)
                || refunded > gross,
            Refusal::Payment,
        )?;
    }

    // A weight is a store receipt's; anything else is counted in whole units.
    hold(
        order.lines.iter().any(|line| match line.unit {
            Some(_) => page == OrderPage::Standard,
            None => line.quantity.fract() != 0.0,
        }),
        Refusal::Incomplete,
    )?;

    // Promotions are already inside a store receipt's printed line totals, so
    // its lines and its few known charges are the whole of the total.
    if page != OrderPage::Standard {
        hold(!usd, Refusal::Currency)?;
        let charge_kinds: &[&str] = match page {
            OrderPage::Fresh => &["tax", "shipping", "tip", "fee"],
            _ => &["tax"],
        };
        hold(
            ordered_at.is_none()
                || lines
                    .iter()
                    .any(|amount| !amount.is_some_and(|amount| amount.dollars >= 0.0))
                || charges.iter().any(|(charge, amount, _)| {
                    !charge_kinds.contains(&charge.kind.as_str()) || amount.dollars < 0.0
                })
                || total.is_none_or(|total| net != total.cents),
            Refusal::Incomplete,
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use serde::Deserialize;
    use serde_json::{Map, Value};

    use super::verdict;
    use crate::{image_url, parse_usd, product_url};

    /// The vectors every host checks: this crate natively, and the same binary
    /// inside the extension's service worker and the Worker.
    #[derive(Deserialize)]
    struct Golden {
        usd: Vec<(String, Option<i64>)>,
        product_urls: Vec<(String, Option<String>)>,
        image_urls: Vec<(String, Option<String>)>,
        orders: Value,
        receipts: Vec<Receipt>,
    }

    #[derive(Deserialize)]
    struct Receipt {
        name: String,
        refusal: Option<String>,
        base: String,
        #[serde(default)]
        set: Map<String, Value>,
        #[serde(default)]
        unset: Vec<String>,
    }

    impl Receipt {
        /// The base order after this case's changes, as the payload text.
        fn payload(&self, orders: &Value) -> String {
            let mut order = orders[&self.base].clone();
            for (pointer, value) in &self.set {
                let (parent, key) = pointer.rsplit_once('/').unwrap();
                match order.pointer_mut(parent).unwrap() {
                    Value::Array(items) if key == "-" => items.push(value.clone()),
                    Value::Array(items) => items[key.parse::<usize>().unwrap()] = value.clone(),
                    Value::Object(fields) => drop(fields.insert(key.to_owned(), value.clone())),
                    other => panic!("{pointer} is inside {other}"),
                }
            }
            for pointer in &self.unset {
                let (parent, key) = pointer.rsplit_once('/').unwrap();
                let fields = order.pointer_mut(parent).unwrap().as_object_mut().unwrap();
                assert!(fields.remove(key).is_some(), "{pointer}");
            }
            order.to_string()
        }
    }

    fn golden() -> Golden {
        serde_json::from_str(include_str!("../fixtures/receipts.json")).unwrap()
    }

    #[test]
    fn golden_receipts_get_their_verdict() {
        let golden = golden();
        assert!(golden.receipts.iter().any(|case| case.refusal.is_none()));
        for case in &golden.receipts {
            let refusal = verdict(&case.payload(&golden.orders))
                .err()
                .map(|refusal| refusal.code().to_owned());
            assert_eq!(refusal, case.refusal, "{}", case.name);
        }
    }

    #[test]
    fn golden_usd_amounts_parse_to_their_cents() {
        for (text, cents) in golden().usd {
            assert_eq!(parse_usd(&text), cents, "{text:?}");
        }
    }

    #[test]
    fn golden_urls_normalize() {
        let golden = golden();
        for (url, canonical) in golden.product_urls {
            assert_eq!(product_url(&url), canonical, "{url}");
        }
        for (url, canonical) in golden.image_urls {
            assert_eq!(image_url(&url), canonical, "{url}");
        }
    }

    #[test]
    fn refuses_what_is_not_a_payload() {
        for payload in ["", "null", "[]", "{}", "{\"retailer\":\"amazon\"}"] {
            assert_eq!(
                verdict(payload).map_err(super::Refusal::code),
                Err("invalid_receipt"),
                "{payload}"
            );
        }
    }
}
