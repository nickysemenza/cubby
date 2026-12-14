//! Redaction and strict URL sanitizing, as the extension's page reader does
//! them (`compact-bundle.ts` `redact`, `decodeStrict`, `secretValue`,
//! `safeUrl`), so the service worker and Cubby can re-apply them to whatever
//! a page reader sent.

use crate::{js, lazy_regex};
use url::Url;

/// An email address (`[\w.+-]+@[\w-]+\.[\w.-]+`).
pub(crate) const EMAIL_SOURCE: &str = r"[A-Za-z0-9_.+-]+@[A-Za-z0-9_-]+\.[A-Za-z0-9_.-]+";
lazy_regex!(EMAIL, EMAIL_SOURCE);
// A 13–19 digit card or account number, spaced or dashed.
lazy_regex!(CARD, r"(?-u:\b)(?:[0-9][ -]?){13,19}(?-u:\b)");
// A long token-like run: a session, signature or key.
lazy_regex!(TOKEN, r"(?-u:\b)[A-Za-z0-9_\-+/=]{32,}(?-u:\b)");
lazy_regex!(SECRET_RUN, r"[A-Za-z0-9_\-+/=.~%]{24,}");
lazy_regex!(STILL_ENCODED, r"(?i)%[0-9a-f]{2}");

/// Query parameters a sanitized link may keep: an order, SKU or variant.
const QUERY_ALLOWLIST: [&str; 9] = [
    "orderID",
    "orderId",
    "order_id",
    "orderNumber",
    "order_number",
    "sku",
    "variant",
    "id",
    "v",
];

/// Text with email addresses, 13–19 digit card or account numbers and 32+
/// character tokens replaced by `[email]`, `[number]` and `[token]`.
/// Redacting redacted text changes nothing.
pub fn redact_text(text: &str) -> String {
    let text = EMAIL.replace_all(text, "[email]");
    let text = CARD.replace_all(&text, "[number]");
    TOKEN.replace_all(&text, "[token]").into_owned()
}

/// Text with emails and tokens redacted but digit runs kept: identifier
/// fields (GTINs, order numbers) whose long digit runs are not cards.
pub fn redact_identifier(text: &str) -> String {
    let text = EMAIL.replace_all(text, "[email]");
    TOKEN.replace_all(&text, "[token]").into_owned()
}

/// `decodeURIComponent` once: `None` for a malformed escape or invalid UTF-8.
fn decode_component(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let hex = bytes.get(index + 1..index + 3)?;
            let high = char::from(hex[0]).to_digit(16)?;
            let low = char::from(hex[1]).to_digit(16)?;
            out.push(u8::try_from(high * 16 + low).ok()?);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Every form of `value` from raw to decoded, percent-decoding at most twice.
/// `None` when an escape is malformed, an escape still remains after two
/// rounds (triple encoding), or any form carries a control character.
pub fn decode_strict(value: &str) -> Option<Vec<String>> {
    let mut forms = vec![value.to_owned()];
    let mut current = value.to_owned();
    for _ in 0..2 {
        if !current.contains('%') {
            break;
        }
        current = decode_component(&current)?;
        forms.push(current.clone());
    }
    if STILL_ENCODED.is_match(&current) {
        return None;
    }
    let control = |c: char| c < '\u{20}' || c == '\u{7F}';
    if forms.iter().any(|form| form.chars().any(control)) {
        return None;
    }
    Some(forms)
}

/// Whether a query value is a secret rather than an identifier: a run of 24
/// or more token characters (a session, signature or one-time code) or a
/// value longer than 40 characters.
pub fn secret_value(value: &str) -> bool {
    SECRET_RUN.is_match(value) || js::len16(value) > 40
}

/// Resolves `raw` against `base_url` the way `new URL(raw, base)` does.
pub(crate) fn resolve(raw: &str, base_url: Option<&str>) -> Option<Url> {
    match base_url.and_then(|base| Url::parse(base).ok()) {
        Some(base) => base.join(raw).ok(),
        None => Url::parse(raw).ok(),
    }
}

/// `raw` as a safe `https:` link, resolved against `base_url`, or `None`.
///
/// Credentials, other schemes and unparsable links are refused, and the
/// fragment always goes. Unless `keep_query`, a path that decodes (up to
/// twice) to anything with `@` is refused, and the query keeps only the
/// allowlisted order, SKU and variant parameters: a parameter whose name or
/// value is malformed, triple-encoded or carries a control character is
/// dropped, one whose value decodes to an `@` keeps only `[email]`, and a
/// secret-looking value is dropped.
pub fn sanitize_url(raw: &str, base_url: Option<&str>, keep_query: bool) -> Option<String> {
    if raw.is_empty() {
        return None;
    }
    let mut url = resolve(raw, base_url)?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    if !keep_query {
        let path = decode_strict(url.path())?;
        if path.iter().any(|form| form.contains('@')) {
            return None;
        }
    }
    url.set_fragment(None);
    if !keep_query {
        let raw_query = url.query().unwrap_or_default().to_owned();
        let mut kept = url::form_urlencoded::Serializer::new(String::new());
        let mut any = false;
        for pair in raw_query.split('&').filter(|pair| !pair.is_empty()) {
            let (raw_name, raw_value) = pair.split_once('=').unwrap_or((pair, ""));
            let (Some(names), Some(values)) = (
                decode_strict(&raw_name.replace('+', " ")),
                decode_strict(&raw_value.replace('+', " ")),
            ) else {
                continue;
            };
            let Some(name) = names.last() else { continue };
            if !QUERY_ALLOWLIST.contains(&name.as_str()) {
                continue;
            }
            if values.iter().any(|form| form.contains('@')) {
                kept.append_pair(name, "[email]");
                any = true;
                continue;
            }
            let Some(value) = values.last() else { continue };
            if secret_value(value) {
                continue;
            }
            kept.append_pair(name, value);
            any = true;
        }
        let query = kept.finish();
        url.set_query(if any { Some(&query) } else { None });
    }
    Some(url.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_emails_cards_and_tokens() {
        assert_eq!(
            redact_text("Mail jane.doe+shop@example.com about it"),
            "Mail [email] about it"
        );
        assert_eq!(redact_text("Card 4111 1111 1111 1111."), "Card [number].");
        // As in JavaScript, a trailing separator goes with the number.
        assert_eq!(redact_text("4111 1111 1111 1111 ok"), "[number]ok");
        assert_eq!(redact_text("acct 4111-1111-1111-1"), "acct [number]");
        assert_eq!(
            redact_text("session abcdefghijklmnopqrstuvwxyz0123456789 end"),
            "session [token] end"
        );
        // Order numbers and amounts stay.
        assert_eq!(
            redact_text("Order #SYN-1001 total $12.50"),
            "Order #SYN-1001 total $12.50"
        );
        assert_eq!(redact_text("Order 123456789012"), "Order 123456789012");
    }

    #[test]
    fn redaction_is_idempotent() {
        let once = redact_text("a@b.co 4111111111111111 ".to_owned().as_str());
        assert_eq!(redact_text(&once), once);
    }

    #[test]
    fn identifier_redaction_keeps_long_digits() {
        assert_eq!(redact_identifier("0012345678905"), "0012345678905");
        assert_eq!(redact_identifier("x@y.co"), "[email]");
    }

    #[test]
    fn decodes_at_most_twice() {
        assert_eq!(
            decode_strict("a%2540b").unwrap(),
            ["a%2540b", "a%40b", "a@b"]
        );
        assert_eq!(decode_strict("plain").unwrap(), ["plain"]);
        // Triple encoding leaves an escape behind.
        assert!(decode_strict("a%252540b").is_none());
        // Malformed escapes and invalid UTF-8.
        assert!(decode_strict("%zz").is_none());
        assert!(decode_strict("%FF").is_none());
        assert!(decode_strict("%").is_none());
        // Control characters at any stage.
        assert!(decode_strict("a%0Ab").is_none());
        assert!(decode_strict("a%7Fb").is_none());
        assert_eq!(decode_strict("caf%C3%A9").unwrap()[1], "café");
    }

    #[test]
    fn secrets_are_long_opaque_runs() {
        assert!(secret_value("abcdefghijklmnopqrstuvwx"));
        assert!(!secret_value("SYN-1001"));
        assert!(secret_value(&"a b ".repeat(11)));
    }

    #[test]
    fn sanitizes_links() {
        let base = Some("https://shop.example/orders/");
        assert_eq!(
            sanitize_url("/p/widget?sku=W-1&utm_source=x#top", base, false).as_deref(),
            Some("https://shop.example/p/widget?sku=W-1")
        );
        assert_eq!(
            sanitize_url("detail?orderId=SYN-1001", base, false).as_deref(),
            Some("https://shop.example/orders/detail?orderId=SYN-1001")
        );
        // Only https, never credentials.
        assert!(sanitize_url("http://shop.example/p", None, false).is_none());
        assert!(sanitize_url("https://u:p@shop.example/p", None, false).is_none());
        assert!(sanitize_url("/relative", None, false).is_none());
        // An email in the path, even double-encoded.
        assert!(sanitize_url("https://shop.example/u/a%2540b.co", None, false).is_none());
        // An email value keeps only its name.
        assert_eq!(
            sanitize_url("https://shop.example/p?id=a%40b.co", None, false).as_deref(),
            Some("https://shop.example/p?id=%5Bemail%5D")
        );
        // Secrets, malformed and triple-encoded values drop.
        assert_eq!(
            sanitize_url(
                "https://shop.example/p?id=abcdefghijklmnopqrstuvwxyz&v=%FF&sku=%252541&variant=7",
                None,
                false
            )
            .as_deref(),
            Some("https://shop.example/p?variant=7")
        );
        // No kept parameter leaves no `?`.
        assert_eq!(
            sanitize_url("https://shop.example/p?ref=x", None, false).as_deref(),
            Some("https://shop.example/p")
        );
        // keep_query keeps everything but the fragment.
        assert_eq!(
            sanitize_url("https://shop.example/p?ref=x#f", None, true).as_deref(),
            Some("https://shop.example/p?ref=x")
        );
    }
}
