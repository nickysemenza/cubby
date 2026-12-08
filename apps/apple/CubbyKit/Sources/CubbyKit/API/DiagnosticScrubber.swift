import Foundation

/// Redacts secrets before response diagnostics are displayed or shared.
public enum DiagnosticScrubber {
    static func formattedDetails(_ text: String) -> String {
        guard
            let value = try? JSONSerialization.jsonObject(
                with: Data(text.utf8), options: [.fragmentsAllowed]),
            let data = try? JSONSerialization.data(
                withJSONObject: scrubDiagnosticValue(value),
                options: [.fragmentsAllowed, .prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
        else { return scrubDiagnosticText(text) }
        return String(decoding: data, as: UTF8.self)
    }

    public static func scrubDiagnosticValue(
        _ value: Any, inRequest: Bool = false, preservingResponseFields: Bool = false
    ) -> Any {
        if let object = value as? [String: Any] {
            return object.reduce(into: [String: Any]()) { result, entry in
                let key = entry.key.lowercased().replacingOccurrences(of: "_", with: "")
                    .replacingOccurrences(of: "-", with: "")
                if [
                    "password", "passwd", "secret", "clientsecret", "codeverifier", "apikey", "token",
                    "accesstoken", "refreshtoken", "idtoken", "sessiontoken", "authorization", "cookie",
                    "setcookie", "setauthtoken", "credential", "credentials", "requestbody", "requestpayload",
                    "jsonbody",
                ].contains(key)
                    || (!preservingResponseFields
                        && ["input", "payload", "xapikey", "proxyauthorization"].contains(key))
                    || (inRequest && ["body", "input", "payload", "headers"].contains(key))
                {
                    result[entry.key] = "[REDACTED]"
                } else {
                    // CLI output retains upstream response fields, but never an echoed request.
                    let request = inRequest || ["request", "httprequest"].contains(key)
                    if ["request", "httprequest"].contains(key) && entry.value is String {
                        result[entry.key] = "[REDACTED]"
                    } else {
                        result[entry.key] = scrubDiagnosticValue(
                            entry.value, inRequest: request,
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
        if let text = value as? String {
            return scrubDiagnosticText(text, preservingResponseFields: preservingResponseFields)
        }
        return value
    }

    /// The longest text the pattern pass reads. A server error can be a megabyte HTML page; the
    /// patterns are linear but run a dozen times, once more per embedded JSON string, and this
    /// runs on the main thread when an error is shown (CUBBY-APPLE-AF). The remainder is
    /// dropped, never shown unscrubbed.
    static let patternInputLimit = 16_384
    /// How deep a JSON string embedded in a JSON string is decoded and scrubbed again.
    private static let embeddedDepthLimit = 2

    public static func scrubDiagnosticText(_ text: String, preservingResponseFields: Bool = false) -> String {
        scrubDiagnosticText(text, preservingResponseFields: preservingResponseFields, depth: 0)
    }

    /// Cuts at the last whitespace before the limit, so a credential is never split into a
    /// fragment too short for its pattern to recognise.
    static func bounded(_ text: String) -> String {
        guard text.utf8.count > patternInputLimit else { return text }
        var head = String(decoding: text.utf8.prefix(patternInputLimit), as: UTF8.self)
        if let space = head.lastIndex(where: \.isWhitespace) { head = String(head[..<space]) }
        let dropped = text.utf8.count - head.utf8.count
        return head + "\n… [\(dropped) more bytes not shown]"
    }

    private static func scrubDiagnosticText(
        _ text: String, preservingResponseFields: Bool, depth: Int
    ) -> String {
        // Decode complete and embedded JSON strings before matching credentials, including
        // escaped property names and strings containing another JSON-encoded diagnostic.
        if let parsed = try? JSONSerialization.jsonObject(with: Data(text.utf8)),
            let original = try? JSONSerialization.data(withJSONObject: parsed, options: [.sortedKeys]),
            let scrubbed = try? JSONSerialization.data(
                withJSONObject: scrubDiagnosticValue(
                    parsed, preservingResponseFields: preservingResponseFields), options: [.sortedKeys]),
            original != scrubbed || !preservingResponseFields
        {
            return String(decoding: scrubbed, as: UTF8.self)
        }
        let text = bounded(text)
        let decoded =
            depth >= embeddedDepthLimit
            ? text
            : replacingDiagnosticMatches(text, regex: Patterns.quotedString) { encoded in
                guard let value = try? JSONDecoder().decode(String.self, from: Data(encoded.utf8))
                else { return encoded }
                let scrubbed = scrubDiagnosticText(
                    value, preservingResponseFields: preservingResponseFields, depth: depth + 1)
                guard scrubbed != value, let data = try? JSONEncoder().encode(scrubbed) else {
                    return encoded
                }
                return String(decoding: data, as: UTF8.self)
            }
        let fields = preservingResponseFields ? decoded : redactEchoedFields(decoded)
        // URL query names may themselves be percent-encoded.
        let query =
            preservingResponseFields
            ? fields
            : replacingDiagnosticMatches(fields, regex: Patterns.queryField) { field in
                guard let equal = field.firstIndex(of: "=") else { return field }
                let encoded = String(field[field.index(after: field.startIndex)..<equal])
                let name = (encoded.removingPercentEncoding ?? encoded).lowercased().filter(\.isLetter)
                guard
                    [
                        "token", "key", "secret", "password", "passwd", "signature", "credential", "cookie",
                        "sig",
                    ].contains(where: name.hasSuffix)
                else { return field }
                return String(field[...equal]) + "[REDACTED]"
            }
        let replacements =
            preservingResponseFields
            ? Patterns.credentials : Patterns.credentials + Patterns.unpreservedCredentials
        let scrubbed = replacements.reduce(query) { result, replacement in
            replacement.regex.stringByReplacingMatches(
                in: result, range: NSRange(result.startIndex..., in: result),
                withTemplate: replacement.template)
        }
        // "Basic" also occurs in ordinary diagnostic prose; a Basic credential decodes to user:password.
        guard let basic = Patterns.basicCredential else { return scrubbed }
        return basic.matches(in: scrubbed, range: NSRange(scrubbed.startIndex..., in: scrubbed))
            .reversed().reduce(scrubbed) { result, match in
                let value = (scrubbed as NSString).substring(with: match.range(at: 1))
                guard let bytes = Data(base64Encoded: value),
                    String(decoding: bytes, as: UTF8.self).contains(":"),
                    let range = Range(match.range(at: 1), in: result)
                else { return result }
                return result.replacingCharacters(in: range, with: "[REDACTED]")
            }
    }

    /// Every pattern compiled once per process. Building a dozen `NSRegularExpression`s per call
    /// (ICU case-folding included) was most of a scrub's cost, and an error view scrubs while
    /// SwiftUI evaluates its body on the main thread (CUBBY-APPLE-AF).
    private enum Patterns {
        struct Replacement: Sendable {
            let regex: NSRegularExpression
            let template: String
        }

        // Possessive quantifiers: an unterminated quote in a long body otherwise backtracks
        // through every later character at every quote.
        static let quotedString = compile(#""(?:[^"\\]++|\\[\s\S])*+""#)
        static let queryField = compile(#"[?&][^=&\s"'<>#{}]+=[^&#\s"'<>{}]*"#)
        static let basicCredential = compile(#"(?i)\bBasic\s+([A-Za-z0-9+/]{4,}={0,2})"#)

        // Keep these credential families aligned with worker-tracing/scrub-error-message.ts.
        private static let paginationToken =
            #"[\w-]*(?:page|next|prev|previous|continuation|pagination|sync|cursor)[_-]?token"#
        private static let labels =
            #"(?:password|passwd|secret|client[-_]?secret|code[-_]?verifier|api_?key|token|access[-_]?token|refresh[-_]?token|id[-_]?token|session[-_]?token|authorization|cookie|set-cookie)"#
        private static let value = #"[^\s,;}&"'<>]"#

        static let credentials: [Replacement] = replacements([
            (
                #"(?im)(\bauthorization\s*:\s*)(?:Bearer|Token|OAuth|Negotiate)\s+[^\s;,"']+"#,
                "$1[REDACTED]"
            ),
            (#"(?im)\b(?:set-)?cookie\s*:\s*[^\s=;]+=[^\r\n]+"#, "[REDACTED]"),
            (#"(?i)\b(Bearer)\s+[A-Za-z0-9.+/=_-]{16,}"#, "$1 [REDACTED]"),
            (#"(?i)([a-z][a-z0-9+.-]{0,30}://)[^\s/@]+:[^\s/@]+@"#, "$1[REDACTED]@"),
            (
                #"(?i)([?&](?!"# + paginationToken
                    + #"=)(?:key|sig|(?:[\w.-]*[_-])?(?:api_?key|token|secret|password|signature|credential))=)[^\s&#"'<>]*"#,
                "$1[REDACTED]"
            ),
            (
                #"\b(?:sk-(?:[A-Za-z\d]{20,}|(?:ant|proj)-[\w-]{20,})|[sr]k_(?:live|test)_[A-Za-z\d]{16,}|gh[pousr]_[A-Za-z\d]{30,}|github_pat_\w{30,}|AKIA[\dA-Z]{16}(?![\w-])|AIza[\w-]{35}(?![\w-])|xox[abprs]-[A-Za-z\d-]{10,}|eyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]+)"#,
                "[REDACTED]"
            ),
            (
                #"(?i)(?<![\w-])("# + labels
                    + #"["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\]++)*+"|'(?:\\.|[^'\\]++)*+')"#,
                "$1[REDACTED]"
            ),
            (
                #"(?i)(?<![\w-])("# + labels + #"["']?\s*=\s*)(?!\$\d+\b)"# + value + "+",
                "$1[REDACTED]"
            ),
            (
                #"(?i)(?<![\w-])((?:password|passwd)["']?\s*:\s*)(?!\$\d+\b)"# + value + "+",
                "$1[REDACTED]"
            ),
            (
                #"(?i)(?<![\w-])("# + labels + #"["']?\s*:\s*)(?!\$\d+\b)(?="# + value + #"*[\d_.+/=-])"#
                    + value + "{6,}",
                "$1[REDACTED]"
            ),
            (#"(?im)\b(request\s+(?:body|payload)\s*[:=]\s*)[^\r\n]+"#, "$1[REDACTED]"),
        ])

        /// Applied after `credentials` unless response fields are preserved for CLI output.
        static let unpreservedCredentials: [Replacement] = replacements([
            (#"(?i)(\bBearer\s+)[^\s,;"'<>]+"#, "$1[REDACTED]"),
            (#"(?im)(\b(?:x[-_])?api[-_]?key\s*[:=]\s*)[^\s,;}&"'<>]+"#, "$1[REDACTED]"),
            (
                #"(?im)(\b(?:access[-_]?token|refresh[-_]?token|id[-_]?token|session[-_]?token|client[-_]?secret|code[-_]?verifier|set-auth-token)\s*[:=]\s*)[^\s,;}&"'<>]+"#,
                "$1[REDACTED]"
            ),
        ])

        private static func compile(_ pattern: String) -> NSRegularExpression? {
            try? NSRegularExpression(pattern: pattern)
        }

        private static func replacements(_ pairs: [(String, String)]) -> [Replacement] {
            pairs.compactMap { pattern, template in
                compile(pattern).map { Replacement(regex: $0, template: template) }
            }
        }
    }

    /// Plain text can embed a multiline JSON request next to unrelated diagnostic evidence.
    /// Consume just that field value, honoring quoted braces, escapes, and nested containers.
    private static func redactEchoedFields(_ text: String) -> String {
        let labels = /(?i)\b(?:input|payload)["']?[ \t]*[:=]\s*/
        var output = ""
        var remainder = text[...]
        while let match = remainder.firstMatch(of: labels) {
            output += remainder[..<match.range.upperBound] + "[REDACTED]"
            remainder = remainder[match.range.upperBound...]
            guard let start = remainder.first else { break }
            guard "{[(\"'".contains(start) else {
                remainder = remainder.drop(while: { !$0.isNewline })
                continue
            }
            var depth = 0
            var quote: Character?
            var escaped = false
            while let char = remainder.popFirst() {
                if escaped {
                    escaped = false
                } else if let delimiter = quote {
                    if char == "\\" { escaped = true }
                    if char == delimiter { quote = nil }
                } else if char == "\"" || char == "'" {
                    quote = char
                } else if "{[(".contains(char) {
                    depth += 1
                } else if "}])".contains(char) {
                    depth -= 1
                }
                if depth == 0 && quote == nil { break }
            }
        }
        return output + remainder
    }

    private static func replacingDiagnosticMatches(
        _ text: String, regex: NSRegularExpression?, transform: (String) -> String
    ) -> String {
        guard let regex else { return text }
        return regex.matches(in: text, range: NSRange(text.startIndex..., in: text))
            .reversed().reduce(text) { result, match in
                guard let range = Range(match.range, in: result) else { return result }
                return result.replacingCharacters(
                    in: range, with: transform((text as NSString).substring(with: match.range)))
            }
    }
}
