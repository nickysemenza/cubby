//! cubby-media: Worker-only image inspection, render probing, and model-image
//! transcoding (`codecs` / `wasm`), plus native perceptual photo hashing and
//! Multi-Index Hashing linked by `cubby-ffi` (`photo_hash`).

#[cfg(feature = "codecs")]
mod garment_swatch;
#[cfg(feature = "codecs")]
mod image_inspect;
#[cfg(feature = "codecs")]
mod model_image;
#[cfg(feature = "codecs")]
mod render_probe;

#[cfg(feature = "codecs")]
pub use garment_swatch::*;
#[cfg(feature = "codecs")]
pub use image_inspect::*;
#[cfg(feature = "codecs")]
pub use model_image::*;
#[cfg(feature = "codecs")]
pub use render_probe::*;

cfg_select! {
    feature = "wasm" => {
        #[wasm_bindgen::prelude::wasm_bindgen(start)]
        pub fn init() {
            console_error_panic_hook::set_once();
        }
    }
    _ => {
        mod photo_hash;
        pub use photo_hash::*;
    }
}
