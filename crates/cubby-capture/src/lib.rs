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
    BundleLine, BundleOrderRow, BundlePassiveContext, BundleTable, InspectedLine, PageBundle,
    PageInspection, PassiveDecision, QueryOrderId, SettlementCues, detect_settlement_cues,
    inspect_page_bundle,
};
pub use fingerprint::{FingerprintInput, receipt_fingerprint};
pub use jsonld::{JsonLdSchema, json_ld_schema, scrub_json_ld, scrub_open_graph};
pub use order_id::{extract_order_numbers, normalize_order_key, plausible_order_id};
pub use redact::{decode_strict, sanitize_url, secret_value};

/// A compiled constant pattern that degrades to matching nothing instead of
/// panicking across the wasm boundary. Every constant pattern is checked by
/// unit tests, so the `None` branch is never reached in practice.
pub(crate) struct StaticRegex(Option<regex::Regex>);

impl StaticRegex {
    pub(crate) fn new(source: &str) -> Self {
        Self(regex::Regex::new(source).ok())
    }

    pub(crate) fn is_match(&self, haystack: &str) -> bool {
        self.0.as_ref().is_some_and(|re| re.is_match(haystack))
    }

    pub(crate) fn captures<'h>(&self, haystack: &'h str) -> Option<regex::Captures<'h>> {
        self.0.as_ref().and_then(|re| re.captures(haystack))
    }

    pub(crate) fn captures_iter<'r, 'h>(
        &'r self,
        haystack: &'h str,
    ) -> impl Iterator<Item = regex::Captures<'h>> + 'r
    where
        'h: 'r,
    {
        self.0
            .as_ref()
            .into_iter()
            .flat_map(move |re| re.captures_iter(haystack))
    }

    pub(crate) fn replace<'h>(&self, haystack: &'h str, rep: &str) -> std::borrow::Cow<'h, str> {
        match &self.0 {
            Some(re) => re.replace(haystack, rep),
            None => std::borrow::Cow::Borrowed(haystack),
        }
    }

    pub(crate) fn replace_all<'h>(
        &self,
        haystack: &'h str,
        rep: &str,
    ) -> std::borrow::Cow<'h, str> {
        match &self.0 {
            Some(re) => re.replace_all(haystack, rep),
            None => std::borrow::Cow::Borrowed(haystack),
        }
    }
}

/// Compiles a constant pattern into a non-panicking [`StaticRegex`].
pub(crate) fn pattern(source: &str) -> StaticRegex {
    StaticRegex::new(source)
}

/// A lazily compiled constant pattern.
macro_rules! lazy_regex {
    ($name:ident, $source:expr) => {
        static $name: std::sync::LazyLock<$crate::StaticRegex> =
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
            crate::order_id::ORDER_LABEL_SOURCE.as_str(),
            crate::classify::STATUS_CUE_SOURCE,
            crate::classify::BOILERPLATE_CONFLICT_SOURCE,
            crate::classify::PAGE_CONFLICT_SOURCE,
            crate::classify::TOTAL_LINE_SOURCE.as_str(),
            crate::classify::TOTAL_LABEL_ONLY_SOURCE,
            crate::classify::MONEY_ONLY_SOURCE,
        ] {
            assert!(regex::Regex::new(source).is_ok(), "{source}");
        }
    }
}
