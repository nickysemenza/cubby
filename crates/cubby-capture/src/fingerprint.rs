//! The receipt fingerprint: one SHA-256 over the facts a receipt is made of,
//! the same in the service worker and on the Cubby server.

use crate::classify::PageInspection;
use crate::js;
use crate::order_id::normalize_order_key;
use serde_json::Value;
use sha2::{Digest, Sha256};

/// What the fingerprint reads: a [`PageInspection`] (any other fields of it
/// are ignored).
pub type FingerprintInput = PageInspection;

/// A deterministic SHA-256 hex digest of the receipt facts: the store host,
/// normalized order number, each line's title, quantity, amount, product link
/// and photo (origin and path), the total, every refund, return,
/// cancellation, adjustment or status line, and every JSON-LD Order's status,
/// payment and price facts. The same receipt read twice gives the same
/// fingerprint; another store, a changed line or photo, a new refund or a new
/// status (printed or only in JSON-LD) does not. `None` without an order id.
///
/// The digested text is exactly the extension's former
/// `JSON.stringify({host, order, lines, total, status, orders})`, so
/// fingerprints stay stable across the move to Rust.
pub fn receipt_fingerprint(input: &FingerprintInput) -> Option<String> {
    let order_id = input.order_id.as_deref()?;
    let optional_string =
        |value: Option<&str>| value.map_or(Value::Null, |text| Value::String(text.to_owned()));
    let optional_number = |value: Option<f64>| {
        value
            .and_then(serde_json::Number::from_f64)
            .map_or(Value::Null, Value::Number)
    };
    let lines: Vec<Value> = input
        .line_evidence
        .iter()
        .map(|line| {
            let mut row = vec![
                Value::String(js::collapse(&line.title.to_lowercase())),
                optional_number(line.quantity),
                optional_number(line.amount),
                optional_string(line.product_url.as_deref()),
                optional_string(line.image_url.as_deref()),
            ];
            if line.unit_price.is_some() {
                row.push(optional_number(line.unit_price));
            }
            Value::Array(row)
        })
        .collect();
    let mut facts = String::from("{\"host\":");
    facts.push_str(&js::stringify(&optional_string(
        input.store_host.as_deref(),
    )));
    facts.push_str(",\"order\":");
    js::write_string(&normalize_order_key(order_id), &mut facts);
    facts.push_str(",\"lines\":");
    facts.push_str(&js::stringify(&Value::Array(lines)));
    facts.push_str(",\"total\":");
    facts.push_str(&js::stringify(&optional_number(input.total)));
    facts.push_str(",\"status\":");
    facts.push_str(&js::stringify(&Value::Array(
        input
            .status_cues
            .iter()
            .cloned()
            .map(Value::String)
            .collect(),
    )));
    facts.push_str(",\"orders\":");
    facts.push_str(&js::stringify(&Value::Array(input.order_facts.clone())));
    facts.push('}');
    let digest = Sha256::digest(facts.as_bytes());
    Some(digest.iter().map(|byte| format!("{byte:02x}")).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn inspection(value: Value) -> PageInspection {
        serde_json::from_value(value).unwrap()
    }

    fn base() -> Value {
        json!({
            "kind": "order",
            "orderId": "#syn-1001",
            "storeHost": "shop.example",
            "lineEvidence": [{"title": "Widget  Deluxe", "quantity": 2, "amount": 21.25, "imageSrc": "ignored"}],
            "total": 42.5,
            "statusCues": ["delivered"],
            "orderFacts": [[["@type", "order"]]]
        })
    }

    #[test]
    fn matches_the_extension_digest() {
        // sha256 of the exact text JavaScript's JSON.stringify produced:
        // {"host":"shop.example","order":"SYN-1001","lines":[["widget deluxe",2,21.25,null,null]],"total":42.5,"status":["delivered"],"orders":[[["@type","order"]]]}
        let expected: String = Sha256::digest(
            br#"{"host":"shop.example","order":"SYN-1001","lines":[["widget deluxe",2,21.25,null,null]],"total":42.5,"status":["delivered"],"orders":[[["@type","order"]]]}"#,
        )
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
        assert_eq!(
            receipt_fingerprint(&inspection(base())).as_deref(),
            Some(expected.as_str())
        );
    }

    #[test]
    fn unit_price_reallocation_changes_fingerprint() {
        let mut first = base();
        first["lineEvidence"] = json!([
            {"title": "Item A", "quantity": 2, "unitPrice": 2.0},
            {"title": "Item B", "quantity": 2, "unitPrice": 4.0}
        ]);
        first["total"] = json!(12.0);
        let mut second = first.clone();
        second["lineEvidence"] = json!([
            {"title": "Item A", "quantity": 2, "unitPrice": 3.0},
            {"title": "Item B", "quantity": 2, "unitPrice": 3.0}
        ]);
        assert_ne!(
            receipt_fingerprint(&inspection(first)),
            receipt_fingerprint(&inspection(second))
        );
    }

    #[test]
    fn stable_and_sensitive() {
        let first = receipt_fingerprint(&inspection(base())).unwrap();
        assert_eq!(first.len(), 64);
        assert_eq!(receipt_fingerprint(&inspection(base())).unwrap(), first);
        // The same order number, keyed, gives the same digest.
        let mut same = base();
        same["orderId"] = json!("SYN-1001");
        assert_eq!(receipt_fingerprint(&inspection(same)).unwrap(), first);
        for (field, value) in [
            ("storeHost", json!("other.example")),
            ("total", json!(40)),
            ("statusCues", json!(["delivered", "refunded"])),
            ("orderFacts", json!([[["orderStatus", "ordercancelled"]]])),
        ] {
            let mut changed = base();
            changed[field] = value;
            assert_ne!(
                receipt_fingerprint(&inspection(changed)).unwrap(),
                first,
                "{field}"
            );
        }
        let mut photo = base();
        photo["lineEvidence"][0]["imageUrl"] = json!("https://cdn.shop.example/w.jpg");
        assert_ne!(receipt_fingerprint(&inspection(photo)).unwrap(), first);
    }

    #[test]
    fn none_without_an_order() {
        let mut none = base();
        none["orderId"] = Value::Null;
        assert_eq!(receipt_fingerprint(&inspection(none)), None);
    }
}
