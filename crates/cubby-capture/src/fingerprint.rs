//! The receipt fingerprint: one SHA-256 over the facts a receipt is made of,
//! computed from normalized priced-group evidence without positional IDs.

use crate::classify::PageInspection;
use crate::js;
use crate::order_id::normalize_order_key;
use serde_json::Value;
use sha2::{Digest, Sha256};

/// What the fingerprint reads: a [`PageInspection`] (any other fields of it
/// are ignored).
pub type FingerprintInput = PageInspection;

/// A deterministic SHA-256 hex digest of the receipt facts: the store host,
/// normalized order number, each priced item group's normalized text, product
/// links and bare image URLs (in page order, never hashing positional `b#`/`g#`/`L#`/`I#`
/// IDs), the total, every refund, return, cancellation, adjustment or status
/// line, and every JSON-LD Order's status, payment and price facts.
/// `None` without an order id.
pub fn receipt_fingerprint(input: &FingerprintInput) -> Option<String> {
    let order_id = input.order_id.as_deref()?;
    let optional_string =
        |value: Option<&str>| value.map_or(Value::Null, |text| Value::String(text.to_owned()));
    let optional_number = |value: Option<f64>| {
        value
            .and_then(serde_json::Number::from_f64)
            .map_or(Value::Null, Value::Number)
    };
    let items: Vec<Value> = input
        .item_facts
        .iter()
        .map(|item| {
            Value::Array(vec![
                Value::String(js::collapse(&item.text.to_lowercase())),
                Value::Array(
                    item.links
                        .iter()
                        .cloned()
                        .map(Value::String)
                        .collect(),
                ),
                Value::Array(
                    item.images
                        .iter()
                        .cloned()
                        .map(Value::String)
                        .collect(),
                ),
            ])
        })
        .collect();
    let mut facts = String::from("{\"v\":3,\"host\":");
    facts.push_str(&js::stringify(&optional_string(
        input.store_host.as_deref(),
    )));
    facts.push_str(",\"order\":");
    js::write_string(&normalize_order_key(order_id), &mut facts);
    facts.push_str(",\"items\":");
    facts.push_str(&js::stringify(&Value::Array(items)));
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
    use crate::classify::{PageBundle, inspect_page_bundle};
    use serde_json::json;

    fn inspection(value: Value) -> PageInspection {
        serde_json::from_value(value).unwrap()
    }

    fn base() -> Value {
        json!({
            "kind": "order",
            "orderId": "#syn-1001",
            "storeHost": "shop.example",
            "itemFacts": [{
                "text": "widget deluxe qty 2 $21.25",
                "links": ["https://shop.example/p/widget"],
                "images": []
            }],
            "total": 42.5,
            "statusCues": ["delivered"],
            "orderFacts": [[["@type", "order"]]]
        })
    }

    #[test]
    fn price_reallocation_changes_fingerprint() {
        let mut first = base();
        first["itemFacts"] = json!([
            {"text": "item a qty 2 $2.00 each", "links": [], "images": []},
            {"text": "item b qty 2 $4.00 each", "links": [], "images": []}
        ]);
        first["total"] = json!(12.0);
        let mut second = first.clone();
        second["itemFacts"] = json!([
            {"text": "item a qty 2 $3.00 each", "links": [], "images": []},
            {"text": "item b qty 2 $3.00 each", "links": [], "images": []}
        ]);
        assert_ne!(
            receipt_fingerprint(&inspection(first)),
            receipt_fingerprint(&inspection(second))
        );
    }

    #[test]
    fn renumbering_block_ids_and_adding_banner_keeps_fingerprint_stable() {
        let clean_bundle: PageBundle = serde_json::from_value(json!({
            "pageUrl": "https://shop.example/orders/SYN-1001",
            "title": "Order #SYN-1001",
            "lines": ["Order #SYN-1001", "Total: $21.25"],
            "hasItemRow": true,
            "evidenceDoc": {
                "blocks": [{
                    "text": "Widget Deluxe $21.25 Delivered 2 hours ago",
                    "groupId": "g1",
                    "linkIds": ["L1"],
                    "imageIds": ["I1"],
                    "priced": true
                }],
                "links": [{"id": "L1", "href": "https://shop.example/p/10001", "groupId": "g1"}],
                "images": [{"id": "I1", "url": "https://cdn.shop.example/w.jpg", "groupId": "g1"}]
            }
        }))
        .unwrap();
        let shifted_bundle: PageBundle = serde_json::from_value(json!({
            "pageUrl": "https://shop.example/orders/SYN-1001",
            "title": "Order #SYN-1001",
            "lines": ["Order #SYN-1001", "Total: $21.25"],
            "hasItemRow": true,
            "evidenceDoc": {
                "blocks": [
                    {"text": "Holiday banner save 10%", "groupId": "g1", "priced": false},
                    {
                        "text": "Widget Deluxe $21.25 Delivered 5 hours ago",
                        "groupId": "g9",
                        "linkIds": ["L9"],
                        "imageIds": ["I9"],
                        "priced": true
                    }
                ],
                "links": [{"id": "L9", "href": "https://shop.example/p/10001", "groupId": "g9"}],
                "images": [{"id": "I9", "url": "https://cdn.shop.example/w.jpg", "groupId": "g9"}]
            }
        }))
        .unwrap();
        let a = inspect_page_bundle(&clean_bundle);
        let b = inspect_page_bundle(&shifted_bundle);
        assert_eq!(a, b);
        assert_eq!(receipt_fingerprint(&a), receipt_fingerprint(&b));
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
        photo["itemFacts"][0]["images"] = json!(["https://cdn.shop.example/w.jpg"]);
        assert_ne!(receipt_fingerprint(&inspection(photo)).unwrap(), first);
        let mut link = base();
        link["itemFacts"][0]["links"] = json!(["https://shop.example/p/other"]);
        assert_ne!(receipt_fingerprint(&inspection(link)).unwrap(), first);
    }

    #[test]
    fn none_without_an_order() {
        let mut none = base();
        none["orderId"] = Value::Null;
        assert_eq!(receipt_fingerprint(&inspection(none)), None);
    }
}
