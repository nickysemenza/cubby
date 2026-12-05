//! EPUB and page-stream cookbook extraction.
//!
//! Everything lives upstream in `cookbook::wasm`: `open_book(bytes, label)` /
//! `open_epub(bytes, label)` and `open_pages(pages, metadata)` return a `Book`
//! handle with `outline()`, `layout()`, `page_images()`, `section_summaries()`,
//! `estimate(options)`, `extract(options, send, on_progress)`,
//! `extract_with_decision(options, send, decide, on_progress)`,
//! `extract_structured(options, call_structured, decide, on_progress)`,
//! `cancel()`, `read_image(path)`, `image_mime(path)`, `cover()`, and
//! `sha256()`; plus `usage_from_response(model, body)` and
//! `gateway_call_usage(model, body)` for AI-usage accounting,
//! `default_ladder()`, and `model_catalog()`. Re-exported here so wasm-bindgen
//! emits them from this cdylib and tsify writes their types into the generated
//! `.d.ts`. Upstream compiles `cookbook::wasm` only for wasm32.

#[cfg(target_arch = "wasm32")]
pub use cookbook::wasm::*;

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen(start)]
pub fn init() {
    console_error_panic_hook::set_once();
}
