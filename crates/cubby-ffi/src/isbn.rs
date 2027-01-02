pub type NormalizedIsbn = recipebridge::NormalizedIsbn;
/// Mirrors `recipebridge::NormalizedIsbn` (`isbn13`, `isbn10`, `gtin14`) at the
/// UniFFI boundary.
#[uniffi::remote(Record)]
pub struct NormalizedIsbn {
    pub isbn13: String,
    pub isbn10: Option<String>,
    pub gtin14: String,
}

/// Validate either ISBN encoding and return the single identity Cubby
/// stores, or `None` when `value` is neither a valid ISBN-10 nor ISBN-13.
#[uniffi::export]
pub fn normalize_isbn(value: String) -> Option<NormalizedIsbn> {
    recipebridge::normalize_isbn(&value)
}

/// Recognize an ISBN from canonical storage using recipebridge's validated rule.
#[uniffi::export]
pub fn isbn_from_gtin(value: String) -> Option<NormalizedIsbn> {
    recipebridge::isbn_from_gtin(&value)
}

/// Classify a raw scanner code as a GTIN-14 (ISBN check-digit match, or a
/// plausible-length all-digit barcode zero-padded to 14). `None` when
/// neither applies. See `recipebridge::scan_code_gtin14` for the exact rule.
#[uniffi::export]
pub fn scan_code_gtin14(raw: String) -> Option<String> {
    recipebridge::scan_code_gtin14(&raw)
}

/// Search spellings for a stored product or book barcode (canonical GTIN-14 first).
#[uniffi::export]
pub fn product_code_search_terms(value: String) -> Vec<String> {
    recipebridge::product_code_search_terms(&value)
}
