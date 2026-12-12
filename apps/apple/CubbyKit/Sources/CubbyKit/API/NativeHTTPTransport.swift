import Foundation
import HTTPTypes
import Synchronization

/// One query in a batched read. `input` is raw JSON; `nullInput` sends an explicit `null`.
public struct OperationBatchItem: Sendable, Hashable {
    public let operationID: String
    public let input: Data?
    public let nullInput: Bool

    public init(operationID: String, input: Data? = nil, nullInput: Bool = false) {
        self.operationID = operationID
        self.input = input
        self.nullInput = nullInput
    }
}

/// One settled batch item: the operation's JSON `data` bytes (`null` included) or its refusal.
public enum OperationBatchOutcome: Sendable {
    case success(Data)
    case failure(CubbyAPIError)
}

/// The shared HTTP implementation for typed native operations and dynamic commands.
struct NativeHTTPTransport: Sendable {
    let baseURL: URL
    let credentials: CredentialProvider
    let identity: ClientIdentity
    let session: URLSession
    let observer: (any RequestObserver)?

    func send(
        operationID: String,
        body: Data? = nil,
        nullInput: Bool = false,
        idempotencyKey: String? = nil
    ) async throws -> Data {
        let (data, status) = try await exchange(
            operationID: operationID, body: body, nullInput: nullInput, idempotencyKey: idempotencyKey)
        return try Self.payload(of: data, status: status, operationID: operationID)
    }

    /// `send` decoded in one pass: the envelope and its `data` straight from the response bytes
    /// with the shared decoder, instead of a JSONSerialization tree, a re-encode, and a second
    /// parse. A response that doesn't fit falls back to the two-step path, so a refusal or a
    /// malformed body throws exactly the error it always did.
    func send<Output: Decodable & Sendable>(
        operationID: String, body: Data? = nil, nullInput: Bool = false, decoding: Output.Type
    ) async throws -> Output {
        let (data, status) = try await exchange(
            operationID: operationID, body: body, nullInput: nullInput, idempotencyKey: nil)
        try Task.checkCancellation()
        if let envelope = try? Self.decoder.decode(SuccessEnvelope<Output>.self, from: data), envelope.ok {
            return envelope.data
        }
        let payload = try Self.payload(of: data, status: status, operationID: operationID)
        return try Self.decoder.decode(Output.self, from: payload)
    }

    private func exchange(
        operationID: String, body: Data?, nullInput: Bool, idempotencyKey: String?
    ) async throws -> (Data, Int) {
        try Task.checkCancellation()
        let requestBody = try JSONSerialization.data(
            withJSONObject: Self.envelope(operationID: operationID, body: body, nullInput: nullInput),
            options: [.fragmentsAllowed, .sortedKeys])
        return try await post(
            path: Self.encodedID(operationID), body: requestBody, accept: "application/json",
            operationName: operationID, idempotencyKey: idempotencyKey)
    }

    /// One wire decoder for every typed response; `JSONDecoder` is safe to share once configured.
    static let decoder = JSONDecoder.cubby()

    private struct SuccessEnvelope<Output: Decodable>: Decodable {
        let ok: Bool
        let data: Output
    }

    private static func payload(of data: Data, status: Int, operationID: String) throws -> Data {
        do {
            guard
                let envelope = try JSONSerialization.jsonObject(
                    with: data, options: [.fragmentsAllowed])
                    as? [String: Any],
                envelope["ok"] as? Bool == true,
                let value = envelope["data"]
            else {
                throw DecodingError.dataCorrupted(
                    .init(codingPath: [], debugDescription: "Expected a successful operation envelope"))
            }
            return try JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed])
        } catch {
            throw CubbyAPIError.decode(status: status, operationID: operationID, body: data)
        }
    }

    /// Sends up to `maxBatchSize` queries as one `batch~` request. Each item settles on its own:
    /// one refusal never fails its siblings, and `result[i]` answers `items[i]`.
    func sendBatch(_ items: [OperationBatchItem]) async throws -> [OperationBatchOutcome] {
        try Task.checkCancellation()
        guard (1...Self.maxBatchSize).contains(items.count) else {
            throw NativeRequestError.invalidBatchSize(items.count)
        }
        if let mutation = items.first(where: { !OperationCatalog.queries.contains($0.operationID) }) {
            throw NativeRequestError.notQuery(mutation.operationID)
        }
        let envelopes = try items.map {
            try Self.envelope(operationID: $0.operationID, body: $0.input, nullInput: $0.nullInput)
        }
        let requestBody = try JSONSerialization.data(
            withJSONObject: ["batch": envelopes], options: [.fragmentsAllowed, .sortedKeys])
        let path = try "batch~" + items.map { try Self.encodedID($0.operationID) }.joined(separator: ",")
        // Matches the server's diagnostic name for a batch request.
        let operationName = items.map(\.operationID).joined(separator: ", ")
        let (data, _) = try await post(
            path: path, body: requestBody, accept: "application/x-ndjson",
            operationName: operationName, idempotencyKey: nil)
        var outcomes = [OperationBatchOutcome?](repeating: nil, count: items.count)
        var sawMalformedLine = false
        let decoder = JSONDecoder()
        for line in data.split(separator: UInt8(ascii: "\n")) where !line.isEmpty {
            do {
                let lineData = Data(line)
                // Validate JSON types strictly with JSONDecoder first so Foundation's
                // NSNumber bridging cannot coerce `"i": true` to `1` or `"ok": 1` to `true`.
                let envelope = try decoder.decode(BatchLineEnvelope.self, from: lineData)
                guard outcomes.indices.contains(envelope.i), outcomes[envelope.i] == nil else {
                    sawMalformedLine = true
                    continue
                }
                guard
                    let rawEntry = try JSONSerialization.jsonObject(with: lineData) as? [String: Any],
                    let rawSettled = rawEntry["r"] as? [String: Any]
                else {
                    sawMalformedLine = true
                    continue
                }
                outcomes[envelope.i] = try Self.outcome(
                    envelope.r, rawSettled: rawSettled, operationID: items[envelope.i].operationID)
            } catch {
                sawMalformedLine = true
            }
        }
        return outcomes.enumerated().map { index, outcome in
            outcome
                ?? .failure(
                    Self.syntheticError(
                        operationID: items[index].operationID, code: "INVALID_TRANSPORT_RESPONSE",
                        message: sawMalformedLine
                            ? "\(items[index].operationID) returned an unreadable batch result"
                            : "\(items[index].operationID) has no result in the batch response"))
        }
    }

    /// The server's batch request limit (`batchBodySchema`).
    static let maxBatchSize = 20

    /// Validates an `Idempotency-Key` header before Foundation sees it: printable ASCII only (no
    /// CR/LF or control characters that `URLRequest` would silently drop), non-empty when trimmed,
    /// and at most 200 characters to match the server's limit.
    static func validatedIdempotencyKey(_ raw: String) throws -> String {
        guard raw.unicodeScalars.allSatisfy({ $0.value >= 0x20 && $0.value <= 0x7E }) else {
            throw NativeRequestError.invalidIdempotencyKey
        }
        let trimmed = raw.trimmingCharacters(in: CharacterSet(charactersIn: " "))
        guard !trimmed.isEmpty, trimmed.count <= 200 else {
            throw NativeRequestError.invalidIdempotencyKey
        }
        return trimmed
    }

    private static func encodedID(_ operationID: String) throws -> String {
        guard OperationCatalog.all.contains(operationID) else {
            throw NativeRequestError.unknownOperation(operationID)
        }
        guard let encoded = operationID.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed)
        else { throw URLError(.badURL) }
        return encoded
    }

    private static func envelope(operationID: String, body: Data?, nullInput: Bool) throws -> [String: Any] {
        guard OperationCatalog.all.contains(operationID) else {
            throw NativeRequestError.unknownOperation(operationID)
        }
        guard !nullInput || body == nil else {
            throw NativeRequestError.conflictingInput(operationID)
        }
        var envelope: [String: Any] = ["operation": operationID]
        if let body {
            envelope["input"] = try JSONSerialization.jsonObject(with: body, options: [.fragmentsAllowed])
        } else if nullInput {
            envelope["input"] = NSNull()
        }
        return envelope
    }

    private struct BatchLineEnvelope: Decodable {
        let i: Int
        let r: Settled

        struct Settled: Decodable {
            let ok: Bool
            let message: String?
            let value: ResultEnvelope?
        }

        struct ResultEnvelope: Decodable {
            let ok: Bool
        }
    }

    /// One `BatchResult<OperationResult>`: `{ok:true, value:{ok, data|error}}` or the item's
    /// thrown `{ok:false, message}`.
    private static func outcome(
        _ settled: BatchLineEnvelope.Settled, rawSettled: [String: Any], operationID: String
    ) throws -> OperationBatchOutcome {
        guard settled.ok else {
            guard let message = settled.message else {
                throw DecodingError.dataCorrupted(
                    .init(codingPath: [], debugDescription: "Expected a message"))
            }
            return .failure(
                syntheticError(operationID: operationID, code: "INTERNAL_SERVER_ERROR", message: message))
        }
        guard let result = settled.value, let rawResult = rawSettled["value"] as? [String: Any] else {
            throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "Expected a value"))
        }
        if result.ok, let value = rawResult["data"] {
            return .success(try JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed]))
        }
        guard !result.ok, let error = rawResult["error"] as? [String: Any] else {
            throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "Expected a result"))
        }
        let body = try JSONSerialization.data(withJSONObject: error, options: [.sortedKeys])
        return .failure(
            CubbyAPIError.decode(
                status: status(forCode: error["code"] as? String), operationID: operationID, body: body))
    }

    private static func syntheticError(operationID: String, code: String, message: String) -> CubbyAPIError {
        let body =
            (try? JSONSerialization.data(
                withJSONObject: ["code": code, "message": message], options: [.sortedKeys])) ?? Data()
        return CubbyAPIError.decode(status: status(forCode: code), operationID: operationID, body: body)
    }

    /// A batched refusal carries its code, not an HTTP status. This mirrors the server's
    /// `statusForCode` (http-status-codes names, else 500) for the codes it sends.
    private static func status(forCode code: String?) -> Int {
        switch code {
        case "BAD_REQUEST": 400
        case "UNAUTHORIZED": 401
        case "FORBIDDEN": 403
        case "NOT_FOUND": 404
        case "CONFLICT": 409
        case "UNPROCESSABLE_ENTITY": 422
        case "UPGRADE_REQUIRED": 426
        case "TOO_MANY_REQUESTS": 429
        case "SERVICE_UNAVAILABLE": 503
        default: 500
        }
    }

    /// One authenticated POST under `/api/operations/`. Credential rotation and the observer run
    /// once per HTTP request; a non-2xx status throws the bare `ApiError` body.
    private func post(
        path: String, body: Data, accept: String, operationName: String, idempotencyKey: String?
    ) async throws -> (Data, Int) {
        let url = baseURL.appending(path: "api/operations/\(path)")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue(accept, forHTTPHeaderField: "Accept")
        request.httpBody = body
        request.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
        if let idempotencyKey {
            let validated = try Self.validatedIdempotencyKey(idempotencyKey)
            request.setValue(validated, forHTTPHeaderField: "Idempotency-Key")
            guard request.value(forHTTPHeaderField: "Idempotency-Key") == validated else {
                throw NativeRequestError.invalidIdempotencyKey
            }
        }
        return try await sendRequest(request, operationName: operationName)
    }

    func capture(body: Data?) async throws -> Data {
        let path = body == nil ? "api/capture/grants" : "api/capture/retailer"
        var request = URLRequest(url: baseURL.appending(path: path))
        request.httpMethod = body == nil ? "GET" : "POST"
        request.httpBody = body
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        return try await sendRequest(request, operationName: "retailerCapture").0
    }

    private func sendRequest(_ input: URLRequest, operationName: String) async throws -> (Data, Int) {
        var request = input
        let url = request.url ?? baseURL
        let authentication = await credentials.requestState()
        var fields = HTTPFields()
        NativeRequestHeaders.apply(authentication, identity: identity, to: &fields)
        for field in fields {
            request.setValue(field.value, forHTTPHeaderField: field.name.rawName)
        }
        let start = Date()
        let delegate = NativeResponseDelegate { [credentials, observer] response in
            await credentials.processResponse(
                for: authentication,
                status: response.statusCode,
                setAuthToken: response.value(forHTTPHeaderField: "set-auth-token"),
                setCookieHeaders: Self.setCookieHeaders(response),
                responseURL: response.url ?? url)
            await observer?.record(
                operationID: operationName,
                ms: Date().timeIntervalSince(start) * 1000,
                status: response.statusCode)
        }
        let task = session.dataTask(with: request)
        task.delegate = delegate
        let (data, response) = try await normalizingTransportCancellation {
            try await withTaskCancellationHandler {
                try Task.checkCancellation()
                return try await delegate.collect(task)
            } onCancel: {
                task.cancel()
            }
        }
        try Task.checkCancellation()
        guard (200..<300).contains(response.statusCode) else {
            func header(_ field: String) -> String? {
                guard
                    let value = response.value(forHTTPHeaderField: field)?
                        .trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty
                else { return nil }
                return value
            }
            throw CubbyAPIError.decode(
                status: response.statusCode, operationID: operationName, body: data,
                responseRequestId: header("x-request-id"), responseCFRayId: header("cf-ray"))
        }
        return (data, response.statusCode)
    }

    private static func setCookieHeaders(_ response: HTTPURLResponse) -> [String] {
        response.allHeaderFields.flatMap { key, value -> [String] in
            guard String(describing: key).caseInsensitiveCompare("Set-Cookie") == .orderedSame else {
                return []
            }
            if let values = value as? [String] { return values }
            return [String(describing: value)]
        }
    }
}

extension CubbyClient {
    func request<Output: Decodable & Sendable>(_ operation: String) async throws -> Output {
        try await decodeResponse(operation: operation)
    }

    func request<Output: Decodable & Sendable>(
        _ operation: String, nullInput: Bool
    ) async throws -> Output {
        try await decodeResponse(operation: operation, nullInput: nullInput)
    }

    func request<Body: Encodable & Sendable, Output: Decodable & Sendable>(
        _ operation: String, body: Body
    ) async throws -> Output {
        try await decodeResponse(operation: operation, body: JSONEncoder.cubby().encode(body))
    }

    /// Nonisolated so decoding a large response runs off the client actor, concurrently with
    /// other requests, instead of queueing every response behind one serial executor.
    nonisolated private func decodeResponse<Output: Decodable & Sendable>(
        operation: String, body: Data? = nil, nullInput: Bool = false
    ) async throws -> Output {
        guard OperationCatalog.all.contains(operation) else {
            throw NativeRequestError.unknownOperation(operation)
        }
        return try await nativeTransport.send(
            operationID: operation, body: body, nullInput: nullInput, decoding: Output.self)
    }
}

enum NativeRequestError: Error, LocalizedError {
    case unknownOperation(String)
    case conflictingInput(String)
    case invalidBatchSize(Int)
    case notQuery(String)
    case invalidIdempotencyKey

    var errorDescription: String? {
        switch self {
        case .unknownOperation(let operation): "Undeclared native operation: \(operation)"
        case .conflictingInput(let operation):
            "Operation input cannot be both null and a JSON body: \(operation)"
        case .invalidBatchSize(let count):
            "A batch carries 1 to \(NativeHTTPTransport.maxBatchSize) queries, not \(count)"
        case .notQuery(let operation): "Only queries can be batched: \(operation)"
        case .invalidIdempotencyKey:
            "Idempotency-Key must be 1 to 200 printable ASCII characters with no control characters"
        }
    }
}

/// A task delegate keeps received-header policy separate from body completion.
private final class NativeResponseDelegate: NSObject, URLSessionDataDelegate, Sendable {
    private struct State {
        var data = Data()
        var response: HTTPURLResponse?
        var headers: Task<Void, Never>?
        var continuation: CheckedContinuation<(Data, HTTPURLResponse), any Error>?
        var result: Result<(Data, HTTPURLResponse), any Error>?
    }
    private let state = Mutex(State())
    let receive: @Sendable (HTTPURLResponse) async -> Void
    init(receive: @escaping @Sendable (HTTPURLResponse) async -> Void) { self.receive = receive }

    func collect(_ task: URLSessionDataTask) async throws -> (Data, HTTPURLResponse) {
        try await withCheckedThrowingContinuation { continuation in
            state.withLock { state in
                if let result = state.result {
                    continuation.resume(with: result)
                } else {
                    state.continuation = continuation
                }
            }
            task.delegate = self
            task.resume()
        }
    }

    func urlSession(
        _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
        completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void
    ) {
        guard let response = response as? HTTPURLResponse else { completionHandler(.cancel); return }
        state.withLock { state in
            state.response = response
            state.headers = Task {
                await receive(response); completionHandler(.allow)
            }
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        state.withLock { $0.data.append(data) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        let headers = state.withLock { $0.headers }
        Task {
            await headers?.value
            state.withLock { state in
                let result: Result<(Data, HTTPURLResponse), any Error>
                if let error {
                    result = .failure(error)
                } else if let response = state.response {
                    result = .success((state.data, response))
                } else {
                    result = .failure(URLError(.badServerResponse))
                }
                state.result = result
                state.continuation?.resume(with: result)
                state.continuation = nil
            }
        }
    }
}

extension CubbyClient {
    public struct CaptureAccount: Decodable, Identifiable, Sendable {
        public let vendorAccountId: String
        public let accountLabel: String
        public let retailer: String
        public var id: String { vendorAccountId }
    }

    public func orderCaptureAccounts() async throws -> [CaptureAccount] {
        struct Accounts: Decodable { let eligibleAccounts: [CaptureAccount] }
        let data = try await nativeTransport.capture(body: nil)
        return try JSONDecoder().decode(Accounts.self, from: data).eligibleAccounts
    }

    public func submitSharedOrder(_ body: Data) async throws -> String {
        struct Receipt: Decodable { let status: String }
        let data = try await nativeTransport.capture(body: body)
        return try JSONDecoder().decode(Receipt.self, from: data).status
    }
}
