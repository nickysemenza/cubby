//! cubby-html: Worker-only HTML traversal, email HTML compaction/footer
//! stripping, structured recipe scraping, and readable Markdown extraction.

mod email;
mod html;
mod scrape;

pub use email::*;
pub use scrape::*;

#[cfg(feature = "wasm")]
#[wasm_bindgen::prelude::wasm_bindgen(start)]
pub fn init() {
    console_error_panic_hook::set_once();
}
