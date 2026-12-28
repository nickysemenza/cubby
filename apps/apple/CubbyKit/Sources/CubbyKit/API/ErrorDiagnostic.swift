import Foundation

public enum CubbyObservability {
    public static let cloudflareObservabilityURL = URL(
        string: "https://dash.cloudflare.com/?to=/:account/workers-and-pages/observability")!

    public static func sentryEventURL(for eventId: String) -> URL? {
        let id = eventId.trimmingCharacters(in: .whitespacesAndNewlines)
        let unreserved = CharacterSet(
            charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~")
        guard !id.isEmpty, let query = id.addingPercentEncoding(withAllowedCharacters: unreserved) else {
            return nil
        }
        return URL(string: "https://nicky-semenza.sentry.io/issues/?query=\(query)")
    }

    public static func extractedSentryEventId(from text: String) -> String? {
        text.firstMatch(of: /(?:^|\n)Sentry event: ([a-f0-9]{32})(?:\n|$)/.ignoresCase()).map { String($0.1) }
    }

    public static func validatedSentryURL(_ raw: String?) -> URL? {
        guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
            raw.hasPrefix("https://nicky-semenza.sentry.io/issues/?query="),
            let url = URL(string: raw),
            let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
            components.scheme == "https",
            components.host == "nicky-semenza.sentry.io",
            components.path == "/issues/",
            let query = components.queryItems?.first(where: { $0.name == "query" })?.value,
            !query.isEmpty
        else { return nil }
        return url
    }

    public static func validatedCloudflareURL(_ raw: String?) -> URL? {
        guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
            raw == cloudflareObservabilityURL.absoluteString
        else { return nil }
        return cloudflareObservabilityURL
    }
}

/// A scrubbed snapshot suitable for presentation, clipboard export, and subsequent event attribution.
public struct ErrorDiagnostic: Sendable, Equatable, Identifiable {
    public typealias Cause = CubbyAPIError.Diagnostics.Cause

    public let id: UUID
    public let timestamp: Date
    public let title: String
    public let summary: String
    public let code: String?
    public let reason: String?
    public let httpStatus: Int?
    public let operation: String?
    public let entity: String?
    public let module: String?
    public let stage: String?
    public let context: String?
    public let failingURL: String?
    public let requestId: String?
    public let serverSentryEventId: String?
    public let serverSentryURL: URL?
    public let clientSentryEventId: String?
    public let clientSentryURL: URL?
    public let cfRayId: String?
    public let cloudflareURL: URL?
    public let validationIssues: [CubbyAPIError.ValidationIssue]
    public let causes: [Cause]
    public let truncatedCauses: Bool
    public let httpFailure: CubbyAPIError.Diagnostics.HTTPFailure?
    public let errorType: String?
    public let rawDetails: String?

    public var hasTechnicalDetails: Bool {
        [operation, context, requestId, serverSentryEventId, clientSentryEventId, cfRayId, failingURL]
            .contains { $0 != nil }
            || !validationIssues.isEmpty || !causes.isEmpty || httpFailure != nil
            || (rawDetails != nil && rawDetails != summary)
    }

    public var copyableReport: String {
        var lines = [title, summary, "Timestamp: \(timestamp.ISO8601Format())"]
        func field(_ label: String, _ value: String?) {
            if let value { lines.append("\(label): \(value)") }
        }
        field("Context", context)
        field("Operation", operation)
        field("Entity", entity)
        field("Module", module)
        field("Stage", stage)
        field("HTTP status", httpStatus.map(String.init))
        field("Code", code)
        field("Reason", reason)
        field("Error type", errorType)
        field("Failing URL", failingURL)
        field("Request ID", requestId)
        field("Server Sentry event", serverSentryEventId)
        field("Server Sentry URL", serverSentryURL?.absoluteString)
        field("Client Sentry event", clientSentryEventId)
        field("Client Sentry URL", clientSentryURL?.absoluteString)
        field("Cloudflare Ray ID", cfRayId)
        field("Cloudflare URL", cloudflareURL?.absoluteString)
        if !validationIssues.isEmpty { lines.append("\nValidation issues") }
        for issue in validationIssues {
            lines.append("\(issue.path.joined(separator: ".")) [\(issue.code)]: \(issue.message)")
        }
        if !causes.isEmpty { lines.append("\nCauses") }
        for cause in causes {
            field(cause.name, cause.message)
            field("Code", cause.code)
            field("Status", cause.status.map(String.init))
            field("Stack", cause.stack)
        }
        if truncatedCauses { lines.append("Additional causes were omitted by the server.") }
        if let httpFailure {
            lines.append("\nUpstream HTTP failure")
            field("URL", httpFailure.url)
            field("Status", httpFailure.status.map(String.init))
            field("Status text", httpFailure.statusText)
            field("Content type", httpFailure.contentType)
            field("Elapsed (ms)", String(httpFailure.elapsedMs))
            field("Body", httpFailure.body)
        }
        if let rawDetails, rawDetails != summary { lines.append("\nDetails\n\(rawDetails)") }
        return lines.joined(separator: "\n")
    }
}

extension ErrorDiagnostic {
    public init(
        error: any Error, context: String? = nil, clientSentryEventId: String? = nil,
        timestamp: Date = .now, id: UUID = UUID()
    ) {
        let api = error as? CubbyAPIError
        self.init(
            error: error, message: nil, detail: api?.detail, title: nil, context: context,
            clientEvent: clientSentryEventId, timestamp: timestamp, id: id)
    }

    public static func from(
        message: String, title: String? = nil, context: String? = nil,
        clientSentryEventId: String? = nil, timestamp: Date = .now
    ) -> Self {
        let detail = try? JSONDecoder().decode(CubbyAPIError.ErrorDetail.self, from: Data(message.utf8))
        return Self(
            error: nil, message: message, detail: detail, title: title, context: context,
            clientEvent: clientSentryEventId, timestamp: timestamp, id: UUID())
    }

    public func attachingClientSentry(eventId: String?) -> Self {
        guard let event = Self.clean(eventId) else { return self }
        return Self(
            id: id, timestamp: timestamp, title: title, summary: summary, code: code, reason: reason,
            httpStatus: httpStatus, operation: operation, entity: entity, module: module, stage: stage,
            context: context, failingURL: failingURL, requestId: requestId,
            serverSentryEventId: serverSentryEventId,
            serverSentryURL: serverSentryURL, clientSentryEventId: event,
            clientSentryURL: CubbyObservability.sentryEventURL(for: event), cfRayId: cfRayId,
            cloudflareURL: cloudflareURL, validationIssues: validationIssues, causes: causes,
            truncatedCauses: truncatedCauses, httpFailure: httpFailure, errorType: errorType,
            rawDetails: rawDetails)
    }

    private init(
        error: (any Error)?, message: String?, detail: CubbyAPIError.ErrorDetail?, title override: String?,
        context: String?, clientEvent: String?, timestamp: Date, id: UUID
    ) {
        let api = error as? CubbyAPIError
        let slotFailure = error as? ReportSlotFailure
        let nsError = error.map { $0 as NSError }
        let diagnostics = detail?.diagnostics
        let savedNetworkError = message?.firstMatch(
            of: /^Error Domain=NSURLErrorDomain Code=(-?\d+)(?: "([^"\n]*)")?/)
        let networkCode =
            (error as? URLError)?.code
            ?? savedNetworkError.flatMap { Int($0.1) }.flatMap(URLError.Code.init(rawValue:))
        let status = api?.status
        let fallback: String
        let headline: String
        var details: String?
        if api != nil || detail != nil {
            switch status ?? 0 {
            case 426: headline = "Update required"
            case 401: headline = "Sign in required"
            case 400 where detail?.validationIssues?.isEmpty == false: headline = "Validation failed"
            case 409: headline = "Conflict"
            case 429: headline = "Rate limited"
            case 404: headline = "Not found"
            case 500...599: headline = "Server error"
            default: headline = "Request failed"
            }
            fallback =
                detail?.message
                ?? "Cubby could not complete this request\(status.map { " (HTTP \($0))" } ?? "")."
            details =
                message
                ?? api.flatMap { $0.rawBody.isEmpty ? nil : String(decoding: $0.rawBody, as: UTF8.self) }
        } else if let networkCode {
            switch networkCode {
            case .notConnectedToInternet, .networkConnectionLost, .dataNotAllowed: headline = "Offline"
            case .timedOut: headline = "Request timed out"
            case .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed: headline = "Couldn't reach server"
            default: headline = "Network error"
            }
            fallback =
                savedNetworkError?.2.map(String.init) ?? (error as? URLError)?.localizedDescription
                ?? URLError(networkCode).localizedDescription
            details = message
        } else if let decoding = error as? DecodingError {
            headline = "Unexpected response"
            fallback = decoding.diagnosticMessage
            switch decoding {
            case .keyNotFound(_, let ctx), .typeMismatch(_, let ctx), .valueNotFound(_, let ctx),
                .dataCorrupted(let ctx):
                details = "\(fallback)\n\(ctx.debugDescription)"
            @unknown default: break
            }
        } else if let auth = error as? AuthError {
            headline = "Sign-in failed"
            if case .http(let status, let body) = auth {
                fallback = "Sign-in failed (HTTP \(status))."
                details = body
            } else {
                fallback = auth.message
            }
        } else {
            headline = "Something went wrong"
            fallback =
                message ?? (error as? LocalizedError)?.errorDescription ?? nsError?.localizedDescription
                ?? headline
            details = message
        }

        self.id = id
        self.timestamp = timestamp
        title = Self.clean(override) ?? headline
        summary = Self.concise(fallback, fallback: title)
        code = Self.clean(detail?.code) ?? networkCode.map { String($0.rawValue) }
        reason = Self.clean(detail?.reason)
        httpStatus = status
        operation = Self.clean(diagnostics?.operation ?? api?.operationID)
        entity = Self.clean(diagnostics?.entity)
        module = Self.clean(diagnostics?.module)
        stage = Self.clean(diagnostics?.stage)
        self.context = Self.clean(context)
        failingURL = Self.clean((error as? URLError)?.failingURL?.absoluteString)
        requestId = Self.clean(api?.resolvedRequestId ?? detail?.requestId)
        serverSentryEventId =
            Self.clean(diagnostics?.sentryEventId)
            ?? Self.clean(slotFailure?.sentryEventId)
            ?? (detail?.message ?? message).flatMap(CubbyObservability.extractedSentryEventId(from:))
        serverSentryURL =
            CubbyObservability.validatedSentryURL(diagnostics?.sentryUrl)
            ?? serverSentryEventId.flatMap(CubbyObservability.sentryEventURL(for:))
        clientSentryEventId = Self.clean(clientEvent)
        clientSentryURL = clientSentryEventId.flatMap(CubbyObservability.sentryEventURL(for:))
        cfRayId = Self.clean(api?.resolvedCFRayId ?? diagnostics?.cfRayId)
        cloudflareURL =
            CubbyObservability.validatedCloudflareURL(diagnostics?.cloudflareUrl)
            ?? cfRayId.map { _ in CubbyObservability.cloudflareObservabilityURL }
        validationIssues = (detail?.validationIssues ?? []).map {
            .init(code: $0.code, path: $0.path, message: $0.message)
        }
        if let diagnostics {
            causes = diagnostics.causes.map {
                Cause(
                    name: $0.name, message: $0.message, stack: Self.clean($0.stack),
                    code: Self.clean($0.code), status: $0.status)
            }
        } else {
            causes = (error?.underlyingDiagnosticErrors ?? []).map {
                let cause = $0 as NSError
                return Cause(
                    name: cause.domain, message: cause.localizedDescription,
                    stack: nil, code: String(cause.code), status: nil)
            }
        }
        truncatedCauses = diagnostics?.truncated ?? false
        httpFailure = diagnostics?.http.map {
            .init(
                url: $0.url, status: $0.status, statusText: Self.clean($0.statusText),
                contentType: Self.clean($0.contentType), body: $0.body,
                elapsedMs: $0.elapsedMs)
        }
        errorType =
            error.map { String(describing: type(of: $0)) }
            ?? (savedNetworkError == nil ? nil : "URLError")
        if details == nil, api == nil, let nsError {
            details = [
                "Domain: \(nsError.domain)", "Code: \(nsError.code)", nsError.localizedDescription,
                nsError.localizedFailureReason, nsError.localizedRecoverySuggestion,
            ].compactMap { $0 }.joined(separator: "\n")
        }
        rawDetails = details.map(Self.formattedDetails)
    }

    private static func formattedDetails(_ text: String) -> String {
        if let object = try? JSONSerialization.jsonObject(
            with: Data(text.utf8), options: [.fragmentsAllowed]),
            JSONSerialization.isValidJSONObject(object),
            let pretty = try? JSONSerialization.data(
                withJSONObject: object, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
        {
            return String(decoding: pretty, as: UTF8.self)
        }
        return text
    }

    private static func clean(_ text: String?) -> String? {
        guard let text = text?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else {
            return nil
        }
        return text
    }

    private static func concise(_ message: String, fallback: String) -> String {
        let prefix = message.components(separatedBy: "UserInfo=").first ?? message
        let lines = prefix.split(whereSeparator: \.isNewline).filter {
            !$0.lowercased().hasPrefix("sentry event: ")
        }
        guard let first = lines.first, !first.hasPrefix("Error Domain=") else { return fallback }
        let text = lines.prefix(2).joined(separator: "\n")
        guard !text.contains("{"),
            !text.trimmingCharacters(in: .whitespaces).hasPrefix("["),
            !text.hasPrefix("<")
        else { return fallback }
        guard let cleaned = clean(text) else { return fallback }
        return cleaned.count > 300 ? String(cleaned.prefix(299)) + "…" : cleaned
    }
}
