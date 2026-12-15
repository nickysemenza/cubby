//! The JavaScript boundary. Objects cross as plain JSON-compatible values
//! (maps become objects, `None` becomes `null`), so the Chrome service worker
//! and the Cubby server read the same shapes the TypeScript types describe.

use crate::classify::{PageBundle, PageInspection, SettlementCues};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use wasm_bindgen::prelude::*;

#[wasm_bindgen(start)]
pub fn init() {
    console_error_panic_hook::set_once();
}

fn from_js<T: DeserializeOwned>(value: JsValue) -> Result<T, JsError> {
    serde_wasm_bindgen::from_value(value).map_err(|error| JsError::new(&error.to_string()))
}

fn to_js<T: Serialize>(value: &T) -> Result<JsValue, JsError> {
    value
        .serialize(&serde_wasm_bindgen::Serializer::json_compatible())
        .map_err(|error| JsError::new(&error.to_string()))
}

/// The receipt fingerprint of a page inspection, or `undefined` without an
/// order id.
#[wasm_bindgen(js_name = receipt_fingerprint)]
pub fn receipt_fingerprint_js(
    #[wasm_bindgen(unchecked_param_type = "PageInspection")] inspection: JsValue,
) -> Result<Option<String>, JsError> {
    let inspection: PageInspection = from_js(inspection)?;
    Ok(crate::receipt_fingerprint(&inspection))
}

/// The settlement cues of page text and its JSON-LD.
#[wasm_bindgen(js_name = detect_settlement_cues, unchecked_return_type = "SettlementCues")]
pub fn detect_settlement_cues_js(
    text: &str,
    #[wasm_bindgen(unchecked_param_type = "unknown[]")] json_ld: JsValue,
) -> Result<JsValue, JsError> {
    let json_ld: Vec<Value> = if json_ld.is_undefined() || json_ld.is_null() {
        Vec::new()
    } else {
        from_js(json_ld)?
    };
    let cues: SettlementCues = crate::detect_settlement_cues(text, &json_ld);
    to_js(&cues)
}

/// A page bundle ranked into one generic inspection.
#[wasm_bindgen(js_name = inspect_page_bundle, unchecked_return_type = "PageInspection")]
pub fn inspect_page_bundle_js(
    #[wasm_bindgen(unchecked_param_type = "PageBundle")] bundle: JsValue,
) -> Result<JsValue, JsError> {
    let bundle: PageBundle = from_js(bundle)?;
    to_js(&crate::inspect_page_bundle(&bundle))
}

/// Canonical JSON-LD allowlist schema tables for the Chrome page reader.
#[wasm_bindgen(js_name = json_ld_schema, unchecked_return_type = "JsonLdSchema")]
pub fn json_ld_schema_js() -> Result<JsValue, JsError> {
    to_js(&crate::json_ld_schema())
}

/// JSON-LD scripts scrubbed against the allowlist.
#[wasm_bindgen(js_name = scrub_json_ld, unchecked_return_type = "unknown[]")]
pub fn scrub_json_ld_js(
    #[wasm_bindgen(unchecked_param_type = "unknown[]")] values: JsValue,
    base_url: Option<String>,
) -> Result<JsValue, JsError> {
    let values: Vec<Value> = from_js(values)?;
    to_js(&crate::scrub_json_ld(&values, base_url.as_deref()))
}
