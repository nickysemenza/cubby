//! cubby-receipt: the one implementation of retailer receipt parsing that both
//! the Chrome extension's service worker and the Cloudflare Worker run.
//!
//! A page function can only read the DOM; it cannot call WebAssembly. Whatever
//! does not need the DOM lives here instead: printed USD amounts ([`parse_usd`]),
//! product and image URL normalization ([`product_url`], [`image_url`]), and the
//! arithmetic that decides whether a read receipt may be recorded ([`verdict`]).

#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used, clippy::panic))]

mod date;
mod money;
mod receipt;
mod text;
mod url;

pub use money::parse_usd;
pub use receipt::{Refusal, verdict};
pub use url::{image_url, product_url};

#[cfg(feature = "wasm")]
mod boundary {
    use wasm_bindgen::prelude::*;

    /// The Worker loader starts every module; this one keeps no state.
    #[wasm_bindgen(start)]
    pub fn init() {}

    /// `""` when the order may be recorded, otherwise the refusal reason.
    #[wasm_bindgen]
    #[must_use]
    pub fn receipt_verdict(order_json: &str) -> String {
        crate::verdict(order_json)
            .err()
            .map_or_else(String::new, |refusal| refusal.code().to_owned())
    }

    /// Signed whole cents of one printed USD amount, or `NaN`.
    #[wasm_bindgen]
    #[must_use]
    pub fn receipt_parse_usd(text: &str) -> f64 {
        // Within ±(2^53 − 1), so the conversion is exact.
        crate::parse_usd(text).map_or(f64::NAN, |cents| cents as f64)
    }

    /// The canonical product page for a retailer product link.
    #[wasm_bindgen]
    #[must_use]
    pub fn receipt_product_url(url: &str) -> Option<String> {
        crate::product_url(url)
    }

    /// The canonical first-party product image, without query or fragment.
    #[wasm_bindgen]
    #[must_use]
    pub fn receipt_image_url(url: &str) -> Option<String> {
        crate::image_url(url)
    }
}
