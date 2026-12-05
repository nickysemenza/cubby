import CubbyKit
import Foundation

extension CLI {
    /// Only response diagnostics enter this formatter; request bodies and credential snapshots
    /// must never be passed in. Preserve unknown diagnostic extensions when typed decoding fails.
    static func apiErrorMessage(_ error: CubbyAPIError) -> String {
        let code = error.detail?.code ?? "HTTP_ERROR"
        let rawText = String(decoding: error.rawBody, as: UTF8.self)
        let response = try? JSONSerialization.jsonObject(with: error.rawBody, options: [.fragmentsAllowed])
        let message =
            error.detail?.message ?? (rawText.isEmpty || response != nil ? "Request failed" : rawText)
        var lines = ["HTTP \(error.status) \(code): \(message)", "operation: \(error.operationID)"]
            .map(scrubDiagnosticText)
        var details: [String: Any] = [:]
        if let detail = error.detail {
            details["reason"] = detail.reason
            details["requestId"] = detail.requestId
            details["validationIssues"] = detail.validationIssues?.map {
                ["code": $0.code, "path": $0.path, "message": $0.message] as [String: Any]
            }
            if let diagnostic = detail.diagnostics {
                var fields: [String: Any] = [
                    "origin": diagnostic.origin, "operation": diagnostic.operation,
                    "stage": diagnostic.stage,
                    "causes": diagnostic.causes.map { cause -> [String: Any] in
                        var fields: [String: Any] = ["name": cause.name, "message": cause.message]
                        fields["stack"] = cause.stack
                        fields["code"] = cause.code
                        fields["status"] = cause.status
                        return fields
                    },
                ]
                fields["entity"] = diagnostic.entity
                fields["module"] = diagnostic.module
                fields["truncated"] = diagnostic.truncated
                fields["batchIndex"] = diagnostic.batchIndex
                fields["sentryEventId"] = diagnostic.sentryEventId
                fields["sentryUrl"] = diagnostic.sentryUrl
                fields["cfRayId"] = diagnostic.cfRayId
                fields["cloudflareUrl"] = diagnostic.cloudflareUrl
                details["diagnostics"] = fields
            }
        }
        if let object = response as? [String: Any] {
            // An error response may echo input alongside its diagnostics. Do not print that input.
            for (key, value) in object {
                details[key] = ["input", "payload"].contains(key.lowercased()) ? "[REDACTED]" : value
            }
        } else if let response {
            details["response"] = response
        }
        if !details.isEmpty,
            let data = try? JSONSerialization.data(
                withJSONObject: DiagnosticScrubber.scrubDiagnosticValue(
                    details, preservingResponseFields: true),
                options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
        {
            lines.append(String(decoding: data, as: UTF8.self))
        }
        return lines.joined(separator: "\n")
    }

    static func scrubDiagnosticText(_ text: String) -> String {
        DiagnosticScrubber.scrubDiagnosticText(text, preservingResponseFields: true)
    }
}
