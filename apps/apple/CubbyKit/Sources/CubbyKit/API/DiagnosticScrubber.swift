import Foundation

/// Redacts secrets before response diagnostics are displayed or shared.
/// Backed by Rust (`crates/recipebridge/src/scrub.rs`) through UniFFI so patterns run in
/// linear time without ICU backtracking and stay aligned with `@cubby/worker-tracing`.
public enum DiagnosticScrubber {
    /// The longest text the pattern pass reads (16 KiB). The remainder is dropped, never shown
    /// unscrubbed (CUBBY-APPLE-AF).
    static let patternInputLimit = 16_384

    static func formattedDetails(_ text: String) -> String {
        DiagnosticScrubberFFI.formattedDetails(text)
    }

    public static func scrubDiagnosticValue(
        _ value: Any, inRequest: Bool = false, preservingResponseFields: Bool = false
    ) -> Any {
        if let text = value as? String {
            return DiagnosticScrubberFFI.scrubText(
                text, preservingResponseFields: preservingResponseFields)
        }
        if JSONSerialization.isValidJSONObject(value),
            let data = try? JSONSerialization.data(withJSONObject: value, options: []),
            let raw = String(data: data, encoding: .utf8),
            let scrubbed = DiagnosticScrubberFFI.scrubJSON(
                raw, inRequest: inRequest, preservingResponseFields: preservingResponseFields),
            let parsed = try? JSONSerialization.jsonObject(
                with: Data(scrubbed.utf8), options: [.fragmentsAllowed])
        {
            return parsed
        }
        return value
    }

    public static func scrubDiagnosticText(_ text: String, preservingResponseFields: Bool = false) -> String {
        DiagnosticScrubberFFI.scrubText(text, preservingResponseFields: preservingResponseFields)
    }

    /// Cuts at the last whitespace before the limit, so a credential is never split into a
    /// fragment too short for its pattern to recognise.
    static func bounded(_ text: String) -> String {
        DiagnosticScrubberFFI.bound(text)
    }
}
