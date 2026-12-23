//! Order-number keys and labeled order-number extraction.

use crate::{js, lazy_regex};
use std::sync::LazyLock;

/// `Order #501234`, `Order Number: SYN-1001`, `Order details #900000123456789`, `Confirmation #A1B2C3`.
pub(crate) static ORDER_LABEL_SOURCE: LazyLock<String> = LazyLock::new(|| {
    let ws = js::WS;
    format!(
        r"(?i)(?-u:\b)(?:order|confirmation)(?-u:\b)(?:[{ws}]+(?:details|summary)[{ws}]*[:#]|(?:[{ws}]+(?:number|no\.?|num|id|code))?[{ws}]*(?:#:|[:#]|is)?[{ws}]*#?)[{ws}]*([A-Z0-9](?:[A-Z0-9-]{{0,62}}[A-Z0-9])?)"
    )
});
lazy_regex!(ORDER_LABEL, *ORDER_LABEL_SOURCE);
// A bare quantity range in catalog copy is ambiguous. Keep explicit IDs
// such as "Order #10-15" and bare identifiers such as "Order SYN-123".
lazy_regex!(
    BARE_RANGE,
    format!(
        r"(?i)^(?:order|confirmation)[{}]+[0-9]{{1,2}}-[0-9]{{1,2}}$",
        js::WS
    )
);
lazy_regex!(UPS_TRACKING, r"(?i)^1Z[0-9A-Z]{16}$");
lazy_regex!(LONG_DIGITS, r"^[0-9]{20,}$");

/// An order number as Cubby keys it: trimmed, a leading `#` dropped,
/// upper-cased. Hyphens and suffixes stay, so `#SYN-1001` and `syn-1001`
/// compare equal while `SYN-1001` and `SYN1001` (or a split shipment's `-2`)
/// stay different orders. The server's `normalizeOrderKey` also drops a printed
/// label. This keeps it: it counts the orders a page names, where `Order #1`
/// and `Return #1` are two, and receipt fingerprints already stored hash it.
pub fn normalize_order_key(raw: &str) -> String {
    js::trim(raw)
        .trim_prefix('#')
        .trim_start_matches(js::is_space)
        .to_uppercase()
}

/// Whether `value` can be an order number rather than a word, a UPS tracking
/// number or a long carrier number: 3–64 characters with a digit.
pub fn plausible_order_id(value: &str) -> bool {
    let length = js::len16(value);
    (3..=64).contains(&length)
        && value.bytes().any(|byte| byte.is_ascii_digit())
        && !UPS_TRACKING.is_match(value)
        && !LONG_DIGITS.is_match(value)
}

/// Order numbers `text` labels as such (`Order #…`, `Confirmation number …`),
/// in reading order. A number nobody labels (a price, a phone number) is
/// never one.
pub fn extract_order_numbers(text: &str) -> Vec<String> {
    ORDER_LABEL
        .captures_iter(text)
        .filter(|captures| !BARE_RANGE.is_match(&captures[0]))
        .filter_map(|captures| captures.get(1))
        .map(|id| id.as_str())
        .filter(|id| plausible_order_id(id))
        .map(str::to_owned)
        .collect()
}

/// Adds `value` to `list` unless an equal order number is there already.
pub(crate) fn add_order_id(list: &mut Vec<String>, value: &str) {
    let key = normalize_order_key(value);
    if !list
        .iter()
        .any(|existing| normalize_order_key(existing) == key)
    {
        list.push(value.to_owned());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_keep_hyphens_and_suffixes() {
        assert_eq!(normalize_order_key("  #SYN-1001 "), "SYN-1001");
        assert_eq!(normalize_order_key("# syn-1001"), "SYN-1001");
        assert_ne!(
            normalize_order_key("SYN-1001"),
            normalize_order_key("SYN1001")
        );
        assert_ne!(normalize_order_key("A-100"), normalize_order_key("A-100-2"));
    }

    #[test]
    fn plausibility() {
        assert!(plausible_order_id("501234"));
        assert!(plausible_order_id("SYN-1001"));
        assert!(!plausible_order_id("ABC"));
        assert!(!plausible_order_id("12"));
        assert!(!plausible_order_id("1Z999AA10123456784"));
        assert!(!plausible_order_id("12345678901234567890"));
        assert!(plausible_order_id("1234567890123456789"));
    }

    #[test]
    fn extracts_labeled_numbers() {
        assert_eq!(extract_order_numbers("Order #501234 - Shop"), ["501234"]);
        assert_eq!(extract_order_numbers("Order #: SYN-1001"), ["SYN-1001"]);
        assert_eq!(
            extract_order_numbers("Order #: SYN-1001 from order #SYN-1002"),
            ["SYN-1001", "SYN-1002"]
        );
        assert_eq!(
            extract_order_numbers("Order Number: SYN-1001\nConfirmation #A1B2C3"),
            ["SYN-1001", "A1B2C3"]
        );
        assert_eq!(extract_order_numbers("order no. 77-ABC"), ["77-ABC"]);
        assert_eq!(extract_order_numbers("Your order is 9000123"), ["9000123"]);
        assert_eq!(
            extract_order_numbers("Order details #900000123456789"),
            ["900000123456789"]
        );
        assert_eq!(
            extract_order_numbers("Order summary: SYN-1001"),
            ["SYN-1001"]
        );
        assert!(extract_order_numbers("Pre-order 5-12 packs").is_empty());
        assert_eq!(extract_order_numbers("Order #10-15"), ["10-15"]);
        assert_eq!(extract_order_numbers("Order ID 10-15"), ["10-15"]);
        assert_eq!(extract_order_numbers("Order SYN-123"), ["SYN-123"]);
        assert_eq!(extract_order_numbers("Order 12345-2"), ["12345-2"]);
        // Words and unlabeled numbers are not order numbers.
        assert!(extract_order_numbers("Order status: Shipped").is_empty());
        assert!(extract_order_numbers("Order details 2026").is_empty());
        assert!(extract_order_numbers("Call 555-0100 for $12.50").is_empty());
        assert!(extract_order_numbers("Reorder 123456").is_empty());
    }
}
