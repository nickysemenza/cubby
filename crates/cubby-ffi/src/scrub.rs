//! UniFFI bindings for linear-time credential & diagnostic secret scrubbing
//! (`recipebridge::scrub`), eliminating ICU regex backtracking on the Apple main thread.

/// Cut at the last whitespace before the 16 KiB pattern limit, dropping the tail
/// rather than showing it unscrubbed.
#[uniffi::export]
pub fn bound_diagnostic_text(text: String) -> String {
    recipebridge::bound_diagnostic_text(&text)
}

/// Redact credential-shaped values and echoed request payloads in diagnostic text.
#[uniffi::export]
pub fn scrub_diagnostic_text(text: String, preserving_response_fields: bool) -> String {
    recipebridge::scrub_diagnostic_text(&text, preserving_response_fields)
}

/// Pretty-print and redact JSON diagnostic details, or scrub as plain text.
#[uniffi::export]
pub fn scrub_diagnostic_formatted_details(text: String) -> String {
    recipebridge::scrub_diagnostic_formatted_details(&text)
}

/// Scrub a JSON payload string preserving valid JSON structure (`None` if not JSON).
#[uniffi::export]
pub fn scrub_diagnostic_json(
    json: String,
    in_request: bool,
    preserving_response_fields: bool,
) -> Option<String> {
    recipebridge::scrub_diagnostic_json(&json, in_request, preserving_response_fields)
}

/// Redact credential-shaped values using the shared Worker error-message scrubber.
#[uniffi::export]
pub fn scrub_error_message(message: String) -> String {
    recipebridge::scrub_error_message(&message)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diagnostic_scrubber_redacts_bearer_tokens_and_json_fields() {
        assert_eq!(
            scrub_diagnostic_text(
                "Authorization: Bearer tok_test_1234567890".to_string(),
                false
            ),
            "Authorization: [REDACTED]"
        );
        let Some(scrubbed) = scrub_diagnostic_json(
            r#"{"password":"secret","ok":true}"#.to_string(),
            false,
            false,
        ) else {
            unreachable!("valid JSON object");
        };
        assert!(scrubbed.contains("[REDACTED]"));
        assert!(!scrubbed.contains("secret"));
    }
}
