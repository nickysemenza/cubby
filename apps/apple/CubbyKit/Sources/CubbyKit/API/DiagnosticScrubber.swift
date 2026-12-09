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
        // Fallback for containers holding non-JSON Foundation leaves (URL, Date, UUID, etc.)
        // so one non-JSON leaf can never leak sibling secrets in the same dictionary or array.
        if let object = value as? [String: Any] {
            return object.reduce(into: [String: Any]()) { result, entry in
                let key = entry.key.lowercased()
                    .replacingOccurrences(of: "_", with: "")
                    .replacingOccurrences(of: "-", with: "")
                if Self.shouldRedactKey(
                    key, inRequest: inRequest, preservingResponseFields: preservingResponseFields)
                {
                    result[entry.key] = "[REDACTED]"
                } else {
                    let isReq = key == "request" || key == "httprequest"
                    if isReq && entry.value is String {
                        result[entry.key] = "[REDACTED]"
                    } else {
                        result[entry.key] = scrubDiagnosticValue(
                            entry.value,
                            inRequest: inRequest || isReq,
                            preservingResponseFields: preservingResponseFields)
                    }
                }
            }
        }
        if let array = value as? [Any] {
            return array.map {
                scrubDiagnosticValue(
                    $0, inRequest: inRequest, preservingResponseFields: preservingResponseFields)
            }
        }
        if let url = value as? URL {
            return DiagnosticScrubberFFI.scrubText(
                url.absoluteString, preservingResponseFields: preservingResponseFields)
        }
        return value
    }

    private static let alwaysRedactedKeys: Set<String> = [
        "password", "passwd", "secret", "clientsecret", "codeverifier", "apikey", "token",
        "accesstoken", "refreshtoken", "idtoken", "sessiontoken", "authorization", "cookie",
        "setcookie", "setauthtoken", "credential", "credentials", "requestbody", "requestpayload",
        "jsonbody",
    ]
    private static let unpreservedRedactedKeys: Set<String> = [
        "input", "payload", "xapikey", "proxyauthorization",
    ]
    private static let inRequestRedactedKeys: Set<String> = [
        "body", "input", "payload", "headers",
    ]

    private static func shouldRedactKey(
        _ normalizedKey: String, inRequest: Bool, preservingResponseFields: Bool
    ) -> Bool {
        alwaysRedactedKeys.contains(normalizedKey)
            || (!preservingResponseFields && unpreservedRedactedKeys.contains(normalizedKey))
            || (inRequest && inRequestRedactedKeys.contains(normalizedKey))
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
