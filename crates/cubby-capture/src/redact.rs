//! Strict percent-decoding and URL sanitizing (`compact-bundle.ts`
//! `decodeStrict`, `secretValue`, `safeUrl`), so the service worker and Cubby
//! keep clean, bounded `https:` links without tracking or session parameters.

use crate::{js, lazy_regex};
use url::Url;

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
            let Some(value) = values.last() else { continue };
            if values.iter().any(|form| form.contains('@')) {
                kept.append_pair(name, "[email]");
                any = true;
                continue;
            }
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
        // An email in an allowlisted query param redacts to [email], even double-encoded.
        assert_eq!(
            sanitize_url(
                "https://shop.example/p?orderId=alice@example.com&sku=a%2540b.co",
                None,
                false
            )
            .as_deref(),
            Some("https://shop.example/p?orderId=%5Bemail%5D&sku=%5Bemail%5D")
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
