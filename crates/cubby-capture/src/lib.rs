//! cubby-capture: the pure, post-DOM half of Browser Companion capture.
//!
//! The Chrome extension reads a page in the page's own world
//! (`compact-bundle.ts`, plain JavaScript, since `chrome.scripting` serializes
//! it into the tab). Everything after that, in the service worker and again on
//! the Cubby server, runs here so both sides agree byte for byte:
//!
//! - [`redact`]: text redaction, strict percent-decoding and URL sanitizing;
//! - [`order_id`]: order-number keys and labeled order-number extraction;
//! - [`classify`]: page inspection (kind, ranked order ids, lines, total) and
//!   settlement cues;
//! - [`fingerprint`]: the deterministic receipt fingerprint;
//! - [`jsonld`]: the strict JSON-LD and OpenGraph allowlists.
//!
//! The semantics follow the extension's JavaScript exactly, including
//! JavaScript's ASCII `\d`/`\w`/`\b`, its whitespace set, its UTF-16 string
//! lengths and its `JSON.stringify` number format (see [`js`]).

#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used, clippy::panic))]

pub mod classify;
pub mod fingerprint;
pub mod js;
pub mod jsonld;
pub mod order_id;
pub mod redact;

#[cfg(feature = "wasm")]
mod wasm;

pub use classify::{
    BundleLine, BundleOrderRow, BundleTable, InspectedLine, PageBundle, PageInspection,
    QueryOrderId, SettlementCues, detect_settlement_cues, inspect_page_bundle,
};
pub use fingerprint::{FingerprintInput, receipt_fingerprint};
pub use jsonld::{scrub_json_ld, scrub_open_graph};
pub use order_id::{extract_order_numbers, normalize_order_key, plausible_order_id};
pub use redact::{decode_strict, redact_text, sanitize_url, secret_value};

/// Compiles a pattern that is a constant of this crate. Every pattern is
/// covered by unit tests, so the fallback (a regex matching nothing) is never
/// reached; it exists so a typo can never panic across the wasm boundary.
pub(crate) fn pattern(source: &str) -> regex::Regex {
    match regex::Regex::new(source) {
        Ok(compiled) => compiled,
        Err(_) => matches_nothing(),
    }
}

#[allow(clippy::unwrap_used)]
fn matches_nothing() -> regex::Regex {
    regex::Regex::new(r"\z.").unwrap()
}

/// A lazily compiled constant pattern.
macro_rules! lazy_regex {
    ($name:ident, $source:expr) => {
        static $name: std::sync::LazyLock<regex::Regex> =
            std::sync::LazyLock::new(|| $crate::pattern(&$source));
    };
}
pub(crate) use lazy_regex;

#[cfg(test)]
mod pattern_tests {
    /// Every constant pattern compiles (the fallback never runs).
    #[test]
    fn all_patterns_compile() {
        for source in [
            crate::redact::EMAIL_SOURCE,
            crate::order_id::ORDER_LABEL_SOURCE.as_str(),
            crate::classify::STATUS_CUE_SOURCE,
            crate::classify::PAGE_CONFLICT_SOURCE,
            crate::classify::TOTAL_LINE_SOURCE.as_str(),
        ] {
            assert!(regex::Regex::new(source).is_ok(), "{source}");
        }
    }
}
