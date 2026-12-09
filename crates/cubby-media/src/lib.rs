//! cubby-media: Worker-only image inspection, render probing, and model-image
//! transcoding (`codecs` / `wasm`), plus native perceptual photo hashing and
//! Multi-Index Hashing linked by `cubby-ffi` (`photo_hash`).

#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used, clippy::panic))]

#[cfg(feature = "codecs")]
mod image_inspect;
#[cfg(feature = "codecs")]
mod model_image;
#[cfg(not(feature = "wasm"))]
mod photo_hash;
#[cfg(feature = "codecs")]
mod render_probe;

#[cfg(feature = "codecs")]
pub use image_inspect::*;
#[cfg(feature = "codecs")]
pub use model_image::*;
#[cfg(not(feature = "wasm"))]
pub use photo_hash::*;
#[cfg(feature = "codecs")]
pub use render_probe::*;

#[cfg(feature = "wasm")]
#[wasm_bindgen::prelude::wasm_bindgen(start)]
pub fn init() {
    console_error_panic_hook::set_once();
}
