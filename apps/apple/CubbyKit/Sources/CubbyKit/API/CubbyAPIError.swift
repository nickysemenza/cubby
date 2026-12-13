import Foundation

/// The error CubbyKit throws for any HTTP response with status >= 400.
///
/// Every failed operation carries one bare `ApiError` body — there is no `{ok:false}` envelope.
/// `detail` is `nil` whenever the body isn't that shape (a 502 from an intermediary
/// proxy, for example, is usually an HTML error page).
public struct CubbyAPIError: Error, LocalizedError, Sendable {
    public let status: Int
    public let operationID: String
    public let detail: ErrorDetail?
    public let rawBody: Data

    public let responseRequestId: String?
    public let responseCFRayId: String?

    public init(
        status: Int, operationID: String, detail: ErrorDetail?, rawBody: Data = Data(),
        responseRequestId: String? = nil, responseCFRayId: String? = nil
    ) {
        self.status = status
        self.operationID = operationID
        self.detail = detail
        self.rawBody = rawBody
        self.responseRequestId = responseRequestId
        self.responseCFRayId = responseCFRayId
    }

    /// `true` for a 401 response — callers use this to drop the stored credential and return to
    /// LoginView.
    public var isUnauthorized: Bool {
        status == 401
    }

    /// `inventory.reconcileSession` refused because the bin changed since it was read: 409 with
    /// `reason == "INVENTORY_STALE"` (the `code` is the generic `CONFLICT`).
    public var isStaleInventory: Bool {
        status == 409 && detail?.reason == "INVENTORY_STALE"
    }

    /// The server's version gate (`apple-client-gate.ts`) refused this build: 426 before any
    /// operation ran. Status alone decides it so a proxy that drops the body still shows the
    /// update instruction.
    public var isClientUpdateRequired: Bool {
        status == Self.clientUpdateRequiredStatus
    }

    public static let clientUpdateRequiredStatus = 426

    /// The server asked for the unchanged operation again later: 503 `SERVICE_UNAVAILABLE` is a
    /// busy write lock or a database timeout (`error-utils.ts`), and the Worker reports its cause.
    /// A proxy's bare 503 carries no body and does not count.
    public var isServerAdvisedRetry: Bool {
        status == 503 && detail?.code == "SERVICE_UNAVAILABLE"
    }

    /// The body's `reason`, when the server sent one.
    public var reason: String? { detail?.reason }

    /// User-facing text from Cubby's canonical API error body. Falling back to the HTTP status
    /// keeps SwiftUI from rendering the opaque `CubbyKit.CubbyAPIError error 1` description when
    /// an intermediary returned HTML or an empty body.
    public var errorDescription: String? {
        if let message = detail?.message { return message }
        if !rawBody.isEmpty { return "HTTP \(status): \(String(decoding: rawBody, as: UTF8.self))" }
        return "Cubby could not complete this request (HTTP \(status))."
    }

    public var resolvedRequestId: String? { detail?.requestId ?? responseRequestId }
    public var resolvedCFRayId: String? { detail?.diagnostics?.cfRayId ?? responseCFRayId }
    public var resolvedSentryEventId: String? { detail?.diagnostics?.sentryEventId }

    public var resolvedCloudflareURL: URL? {
        CubbyObservability.validatedCloudflareURL(detail?.diagnostics?.cloudflareUrl)
            ?? resolvedCFRayId.map { _ in CubbyObservability.cloudflareObservabilityURL }
    }

    public var resolvedSentryURL: URL? {
        CubbyObservability.validatedSentryURL(detail?.diagnostics?.sentryUrl)
            ?? resolvedSentryEventId.flatMap(CubbyObservability.sentryEventURL(for:))
    }

    public var failureReason: String? {
        resolvedRequestId.map { "Request \($0)" } ?? operationID
    }

    public var recoverySuggestion: String? {
        switch status {
        case 401:
            "Sign in again, then retry."
        case Self.clientUpdateRequiredStatus:
            "Update Cubby from TestFlight."
        case 409:
            "Refresh the record, review the latest values, and retry."
        case 429:
            "Wait a moment, then retry."
        case 500...599:
            "Try again. If this continues, contact support."
        default:
            nil
        }
    }

    /// One entry of `ApiError.validationIssues`. The wire path mixes object keys and array
    /// indices, so both arrive here spelled as strings.
    public struct ValidationIssue: Decodable, Sendable, Hashable {
        public let code: String
        public let path: [String]
        public let message: String

        public init(code: String, path: [String], message: String) {
            self.code = code
            self.path = path
            self.message = message
        }

        private enum CodingKeys: String, CodingKey { case code, path, message }

        public init(from decoder: any Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            code = try container.decode(String.self, forKey: .code)
            message = try container.decode(String.self, forKey: .message)
            var elements = try container.nestedUnkeyedContainer(forKey: .path)
            var path: [String] = []
            while !elements.isAtEnd {
                if let key = try? elements.decode(String.self) {
                    path.append(key)
                } else {
                    path.append(String(Int(try elements.decode(Double.self))))
                }
            }
            self.path = path
        }
    }

    public struct Diagnostics: Decodable, Sendable {
        public struct Cause: Decodable, Sendable, Equatable {
            public let name: String
            public let message: String
            public let stack: String?
            public let code: String?
            public let status: Int?
        }

        public struct HTTPFailure: Decodable, Sendable, Equatable {
            public let url: String
            public let status: Int?
            public let statusText: String?
            public let contentType: String?
            public let body: String?
            public let elapsedMs: Double
        }

        public let http: HTTPFailure?
        public let origin: String
        public let operation: String
        public let entity: String?
        public let module: String?
        public let stage: String
        public let causes: [Cause]
        public let truncated: Bool?
        public let batchIndex: Int?
        public let sentryEventId: String?
        public let sentryUrl: String?
        public let cfRayId: String?
        public let cloudflareUrl: String?

        private enum CodingKeys: String, CodingKey {
            case origin, operation, entity, module, stage, causes, truncated, batchIndex, sentryEventId,
                sentryUrl, cfRayId, cloudflareUrl, http
        }

        public init(from decoder: any Decoder) throws {
            let values = try decoder.container(keyedBy: CodingKeys.self)
            origin = try values.decode(String.self, forKey: .origin)
            operation = try values.decode(String.self, forKey: .operation)
            stage = try values.decode(String.self, forKey: .stage)
            causes = try values.decode([Cause].self, forKey: .causes)
            entity = try values.decodeIfPresent(String.self, forKey: .entity)
            module = try values.decodeIfPresent(String.self, forKey: .module)
            truncated = try values.decodeIfPresent(Bool.self, forKey: .truncated)
            batchIndex = try values.decodeIfPresent(Int.self, forKey: .batchIndex)
            sentryEventId = try values.decodeIfPresent(String.self, forKey: .sentryEventId)
            sentryUrl = try values.decodeIfPresent(String.self, forKey: .sentryUrl)
            cfRayId = try values.decodeIfPresent(String.self, forKey: .cfRayId)
            cloudflareUrl = try values.decodeIfPresent(String.self, forKey: .cloudflareUrl)
            // Older responses with an unfamiliar HTTP extension still carry usable causes and IDs.
            http = try? values.decode(HTTPFailure.self, forKey: .http)
        }
    }

    /// The `ApiError` body, hand-decoded so a body that is merely *shaped* like JSON still
    /// degrades to `detail == nil` instead of throwing out of an error path.
    public struct ErrorDetail: Decodable, Sendable {
        public let code: String
        public let message: String
        public let reason: String?
        public let requestId: String?
        public let diagnostics: Diagnostics?
        public let validationIssues: [ValidationIssue]?

        public init(
            code: String,
            message: String,
            reason: String? = nil,
            requestId: String? = nil,
            diagnostics: Diagnostics? = nil,
            validationIssues: [ValidationIssue]? = nil
        ) {
            self.code = code
            self.message = message
            self.reason = reason
            self.requestId = requestId
            self.diagnostics = diagnostics
            self.validationIssues = validationIssues
        }

        private enum CodingKeys: String, CodingKey {
            case code, error, message, reason, requestId, diagnostics, validationIssues
        }

        public init(from decoder: any Decoder) throws {
            let values = try decoder.container(keyedBy: CodingKeys.self)
            // `/api/capture/*` refusals name their code `error` (`{"error":"not_found",...}`).
            code =
                try values.decodeIfPresent(String.self, forKey: .code)
                ?? values.decode(String.self, forKey: .error)
            message = try values.decode(String.self, forKey: .message)
            reason = try values.decodeIfPresent(String.self, forKey: .reason)
            requestId = try values.decodeIfPresent(String.self, forKey: .requestId)
            validationIssues = try values.decodeIfPresent([ValidationIssue].self, forKey: .validationIssues)
            // An optional diagnostic extension must not discard a usable API error.
            diagnostics = try? values.decodeIfPresent(Diagnostics.self, forKey: .diagnostics)
        }
    }

    /// Decodes a raw response body into a `CubbyAPIError`. A body that isn't an `ApiError`
    /// object (an HTML error page, an empty body, plain text) decodes to `detail == nil` rather
    /// than throwing.
    public static func decode(
        status: Int, operationID: String, body: Data, responseRequestId: String? = nil,
        responseCFRayId: String? = nil
    ) -> CubbyAPIError {
        let detail = try? JSONDecoder().decode(ErrorDetail.self, from: body)
        return CubbyAPIError(
            status: status, operationID: operationID, detail: detail, rawBody: body,
            responseRequestId: responseRequestId, responseCFRayId: responseCFRayId)
    }

}

extension Error {
    /// The one raw-diagnostic message every error surface shows (the trusted household sees
    /// server codes and bodies unsoftened). API diagnostics retain the complete raw body; other
    /// API errors read `CODE: message`. Other errors use `LocalizedError`, then `String(describing:)`.
    public var userMessage: String {
        if let api = self as? CubbyAPIError {
            // Keep nested server causes, SQLSTATEs and upstream bodies verbatim.
            if api.detail?.diagnostics != nil, !api.rawBody.isEmpty {
                return String(decoding: api.rawBody, as: UTF8.self)
            }
            let code = api.detail?.code ?? "HTTP_\(api.status)"
            return "\(code): \(api.errorDescription ?? "Request failed")"
        }
        if let auth = self as? AuthError { return auth.message }
        if let urlError = self as? URLError {
            return "\(urlError.localizedDescription) (URLError \(urlError.code.rawValue))"
        }
        if let decoding = self as? DecodingError {
            // Some readers carry the field path and rejected value only in debugDescription.
            if case .dataCorrupted(let context) = decoding,
                let line = DiagnosticScrubber.scrubDiagnosticText(context.debugDescription)
                    .split(whereSeparator: \.isNewline).first
            {
                return "\(decoding.diagnosticMessage) \(line.prefix(240))"
            }
            return decoding.diagnosticMessage
        }
        if let localized = (self as? LocalizedError)?.errorDescription { return localized }
        return String(describing: self)
    }
}

extension Error {
    public var isCancellation: Bool {
        func cancelled(_ error: any Error) -> Bool {
            if error is CancellationError || (error as? AuthError) == .cancelled { return true }
            let nsError = error as NSError
            return nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled
        }
        return cancelled(self) || underlyingDiagnosticErrors.contains(where: cancelled)
    }

    /// Foundation errors can share underlying causes, or even point back to an ancestor.
    var underlyingDiagnosticErrors: [any Error] {
        let root = self as NSError
        var seen = [ObjectIdentifier(root): root]
        var result: [any Error] = []
        var pending = Array(root.underlyingErrors.reversed())
        while let next = pending.popLast() {
            let nsError = next as NSError
            guard seen.updateValue(nsError, forKey: ObjectIdentifier(nsError)) == nil else { continue }
            result.append(next)
            pending.append(contentsOf: nsError.underlyingErrors.reversed())
        }
        return result
    }
}

/// URLSession may report cancellation through either the Swift task or its NSError.
package func normalizingTransportCancellation<T: Sendable>(
    isolation: isolated (any Actor)? = #isolation, _ operation: () async throws -> T
) async throws -> T {
    do {
        return try await operation()
    } catch let error where Task.isCancelled || error.isCancellation {
        throw CancellationError()
    }
}

extension DecodingError {
    var diagnosticMessage: String {
        let context: Context
        var missingKey: (any CodingKey)?
        let problem: String
        switch self {
        case .keyNotFound(let key, let detail):
            context = detail
            missingKey = key
            problem = "Missing key"
        case .valueNotFound(let type, let detail):
            context = detail
            problem = "Missing value (expected \(type))"
        case .typeMismatch(let type, let detail):
            context = detail
            problem = "Type mismatch (expected \(type))"
        case .dataCorrupted(let detail):
            context = detail
            problem = "Invalid data"
        @unknown default:
            return "The response could not be decoded."
        }
        let path = (context.codingPath + [missingKey].compactMap { $0 }).reduce(into: "") { path, key in
            if let index = key.intValue {
                path += "[\(index)]"
            } else {
                path += (path.isEmpty ? "" : ".") + key.stringValue
            }
        }
        return "\(problem) at \(path.isEmpty ? "response root" : path)."
    }
}
