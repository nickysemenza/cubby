import CubbyFFI

/// UniFFI bridge for linear-time credential and diagnostic redaction
/// (`crates/recipebridge/src/scrub.rs`). Kept inside `FFI/` so `API/` files never
/// import `CubbyFFI` directly.
enum DiagnosticScrubberFFI {
    static func bound(_ text: String) -> String {
        CubbyFFI.boundDiagnosticText(text: text)
    }

    static func scrubText(_ text: String, preservingResponseFields: Bool) -> String {
        CubbyFFI.scrubDiagnosticText(
            text: text, preservingResponseFields: preservingResponseFields)
    }

    static func formattedDetails(_ text: String) -> String {
        CubbyFFI.scrubDiagnosticFormattedDetails(text: text)
    }

    static func scrubJSON(
        _ json: String, inRequest: Bool, preservingResponseFields: Bool
    ) -> String? {
        CubbyFFI.scrubDiagnosticJson(
            json: json, inRequest: inRequest, preservingResponseFields: preservingResponseFields)
    }

    static func scrubErrorMessage(_ message: String) -> String {
        CubbyFFI.scrubErrorMessage(message: message)
    }
}
