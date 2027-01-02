//! UniFFI boundary exposing `recipebridge` to Swift on iOS and macOS. Same Rust
//! source as the wasm builds the web app uses, compiled without recipebridge's
//! `wasm` feature; this crate only translates its types into UniFFI records at
//! the boundary. A type Swift receives whole is a `#[uniffi::remote]` definition
//! over an alias to the real one, so a field or variant added upstream fails this
//! crate to compile instead of silently dropping data. Modules mirror the
//! recipebridge modules they wrap:
//! - [`display`] — currency, FX, micro-dollar cost, number, amount, and estimate labels
//! - [`food`] — food/ingredient lookup and nutrition helpers
//! - [`food_estimate`] — heuristic voice/text food estimate parsing and macro kcal
//! - [`ingredient`] — ingredient-line parsing, quantities, rich text, and `Amount`
//! - [`isbn`] — ISBN normalization, scan-code GTIN-14 identity, and search terms
//! - [`measured_amount`] — `MeasuredAmount` interval arithmetic and goal progress
//! - [`photo_hash`] — separable 2D DCT perceptual hashing and exact MIH lookup
//! - [`portion_plan`] — dividing a cooked batch between diners
//! - [`recipe_portion`] — per-serving recipe portion calculation
//! - [`scaling`] — scale-factor anchors, per-amount/batched scaling, scaled counts
//! - [`servings`] — serving-size parsing and conversion

uniffi::setup_scaffolding!();

mod display;
mod food;
mod food_estimate;
mod ingredient;
mod isbn;
mod measured_amount;
mod photo_hash;
mod portion_plan;
mod recipe_portion;
mod scaling;
mod servings;

pub use display::*;
pub use food::*;
pub use food_estimate::*;
pub use ingredient::*;
pub use isbn::*;
pub use measured_amount::*;
pub use photo_hash::*;
pub use portion_plan::*;
pub use recipe_portion::*;
pub use scaling::*;
pub use servings::*;
