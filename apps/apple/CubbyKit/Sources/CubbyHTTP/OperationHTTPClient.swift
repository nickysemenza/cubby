import Foundation
import HTTPTypes
import Synchronization

/// The wire mechanics of `/api/operations/`: request envelopes, the authenticated POST, and the
/// `batch~` NDJSON reply. A leaf below `CubbyKitCore`, so editing this file recompiles only this
/// module; Core supplies catalog and credential behavior and decodes refusals.
package struct OperationHTTPClient: Sendable {
    /// The headers one request carries, and the hook that runs once its response headers arrive
    /// (before the body completes).
    package struct Authorization: Sendable {
        package let headers: HTTPFields
        package let receive: @Sendable (HTTPURLResponse) async -> Void

        package init(headers: HTTPFields, receive: @escaping @Sendable (HTTPURLResponse) async -> Void) {
            self.headers = headers
            self.receive = receive
        }
    }

    /// One query in a batch.
    package typealias BatchItem = (operationID: String, input: Data?, nullInput: Bool)

    private let baseURL: URL
    private let session: URLSession
    private let isCancellation: @Sendable (any Error) -> Bool
    private let isDeclared: @Sendable (String) -> Bool
    private let isQuery: @Sendable (String) -> Bool
    private let authorize: @Sendable (_ operationName: String, _ url: URL) async -> Authorization

    package init(
        baseURL: URL, session: URLSession,
        isCancellation: @escaping @Sendable (any Error) -> Bool,
        isDeclared: @escaping @Sendable (String) -> Bool,
        isQuery: @escaping @Sendable (String) -> Bool,
        authorize: @escaping @Sendable (_ operationName: String, _ url: URL) async -> Authorization
    ) {
        self.baseURL = baseURL
        self.session = session
        self.isCancellation = isCancellation
        self.isDeclared = isDeclared
        self.isQuery = isQuery
        self.authorize = authorize
    }

    /// The operation's JSON `data` bytes (`null` included).
    package func send(
        operationID: String, body: Data?, nullInput: Bool, idempotencyKey: String?
    ) async throws -> Data {
        let (data, status) = try await exchange(
            operationID: operationID, body: body, nullInput: nullInput, idempotencyKey: idempotencyKey)
        return try Self.payload(of: data, status: status, operationID: operationID)
    }

    /// The raw response bytes and status of one 2xx operation request.
    package func exchange(
        operationID: String, body: Data?, nullInput: Bool, idempotencyKey: String?
    ) async throws -> (Data, Int) {
        try Task.checkCancellation()
        let requestBody = try JSONSerialization.data(
            withJSONObject: envelope(operationID: operationID, body: body, nullInput: nullInput),
            options: [.fragmentsAllowed, .sortedKeys])
        return try await post(
            path: encodedID(operationID), body: requestBody, accept: "application/json",
            operationName: operationID, idempotencyKey: idempotencyKey)
    }

    /// The `data` of a successful `{ok:true, data}` envelope, re-serialized.
    package static func payload(of data: Data, status: Int, operationID: String) throws -> Data {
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
            throw OperationHTTPFailure(status: status, operationName: operationID, body: data)
        }
    }

    /// Sends up to `maxBatchSize` queries as one `batch~` request. Each item settles on its own:
    /// one refusal never fails its siblings, and `result[i]` answers `items[i]`.
    package func sendBatch(_ items: [BatchItem]) async throws -> [Result<Data, OperationHTTPFailure>] {
        try Task.checkCancellation()
        guard (1...Self.maxBatchSize).contains(items.count) else {
            throw NativeRequestError.invalidBatchSize(items.count)
        }
        if let mutation = items.first(where: { !isQuery($0.operationID) }) {
            throw NativeRequestError.notQuery(mutation.operationID)
        }
        let envelopes = try items.map {
            try envelope(operationID: $0.operationID, body: $0.input, nullInput: $0.nullInput)
        }
        let requestBody = try JSONSerialization.data(
            withJSONObject: ["batch": envelopes], options: [.fragmentsAllowed, .sortedKeys])
        let path = try "batch~" + items.map { try encodedID($0.operationID) }.joined(separator: ",")
        // Matches the server's diagnostic name for a batch request.
        let operationName = items.map(\.operationID).joined(separator: ", ")
        let (data, _) = try await post(
            path: path, body: requestBody, accept: "application/x-ndjson",
            operationName: operationName, idempotencyKey: nil)
        var outcomes = [Result<Data, OperationHTTPFailure>?](repeating: nil, count: items.count)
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
                    Self.syntheticFailure(
                        operationID: items[index].operationID, code: "INVALID_TRANSPORT_RESPONSE",
                        message: sawMalformedLine
                            ? "\(items[index].operationID) returned an unreadable batch result"
                            : "\(items[index].operationID) has no result in the batch response"))
        }
    }

    /// The server's batch request limit (`batchBodySchema`).
    package static let maxBatchSize = 20

    /// Validates an `Idempotency-Key` header before Foundation sees it: printable ASCII only (no
    /// CR/LF or control characters that `URLRequest` would silently drop), non-empty when trimmed,
    /// and at most 200 characters to match the server's limit.
    package static func validatedIdempotencyKey(_ raw: String) throws -> String {
        guard raw.unicodeScalars.allSatisfy({ $0.value >= 0x20 && $0.value <= 0x7E }) else {
            throw NativeRequestError.invalidIdempotencyKey
        }
        let trimmed = raw.trimmingCharacters(in: CharacterSet(charactersIn: " "))
        guard !trimmed.isEmpty, trimmed.count <= 200 else {
            throw NativeRequestError.invalidIdempotencyKey
        }
        return trimmed
    }

    private func encodedID(_ operationID: String) throws -> String {
        guard isDeclared(operationID) else {
            throw NativeRequestError.unknownOperation(operationID)
        }
        guard let encoded = operationID.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed)
        else { throw URLError(.badURL) }
        return encoded
    }

    private func envelope(operationID: String, body: Data?, nullInput: Bool) throws -> [String: Any] {
        guard isDeclared(operationID) else {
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
    ) throws -> Result<Data, OperationHTTPFailure> {
        guard settled.ok else {
            guard let message = settled.message else {
                throw DecodingError.dataCorrupted(
                    .init(codingPath: [], debugDescription: "Expected a message"))
            }
            return .failure(
                syntheticFailure(operationID: operationID, code: "INTERNAL_SERVER_ERROR", message: message))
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
            OperationHTTPFailure(
                status: status(forCode: error["code"] as? String), operationName: operationID, body: body))
    }

    private static func syntheticFailure(
        operationID: String, code: String, message: String
    ) -> OperationHTTPFailure {
        let body =
            (try? JSONSerialization.data(
                withJSONObject: ["code": code, "message": message], options: [.sortedKeys])) ?? Data()
        return OperationHTTPFailure(status: status(forCode: code), operationName: operationID, body: body)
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

    /// One authenticated JSON request to a REST route outside `/api/operations/`, such as
    /// `api/capture/grants`. It carries the same credential, identity and response hooks as an
    /// operation; a non-2xx status throws the bare body as `OperationHTTPFailure`.
    package func exchangeREST(
        method: String, path: String, body: Data?, operationName: String
    ) async throws -> (Data, Int) {
        try Task.checkCancellation()
        guard path.hasPrefix("api/"), !path.hasPrefix("api/operations"), !path.contains("..") else {
            throw URLError(.badURL)
        }
        return try await perform(
            method: method, url: baseURL.appending(path: path), body: body, accept: "application/json",
            operationName: operationName, idempotencyKey: nil)
    }

    /// One authenticated POST under `/api/operations/`. `authorize` and its `receive` hook run
    /// once per HTTP request; a non-2xx status throws the bare `ApiError` body.
    private func post(
        path: String, body: Data, accept: String, operationName: String, idempotencyKey: String?
    ) async throws -> (Data, Int) {
        try await perform(
            method: "POST", url: baseURL.appending(path: "api/operations/\(path)"), body: body,
            accept: accept, operationName: operationName, idempotencyKey: idempotencyKey)
    }

    private func perform(
        method: String, url: URL, body: Data?, accept: String, operationName: String,
        idempotencyKey: String?
    ) async throws -> (Data, Int) {
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue(accept, forHTTPHeaderField: "Accept")
        if let body {
            request.httpBody = body
            request.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
        }
        if let idempotencyKey {
            let validated = try Self.validatedIdempotencyKey(idempotencyKey)
            request.setValue(validated, forHTTPHeaderField: "Idempotency-Key")
            guard request.value(forHTTPHeaderField: "Idempotency-Key") == validated else {
                throw NativeRequestError.invalidIdempotencyKey
            }
        }
        let authorization = await authorize(operationName, url)
        for field in authorization.headers {
            request.setValue(field.value, forHTTPHeaderField: field.name.rawName)
        }
        let delegate = NativeResponseDelegate(receive: authorization.receive)
        let task = session.dataTask(with: request)
        task.delegate = delegate
        let (data, response) = try await withTaskCancellationHandler {
            try Task.checkCancellation()
            do {
                return try await delegate.collect(task)
            } catch let error where Task.isCancelled || isCancellation(error) {
                throw CancellationError()
            }
        } onCancel: {
            task.cancel()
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
            throw OperationHTTPFailure(
                status: response.statusCode, operationName: operationName, body: data,
                requestID: header("x-request-id"), cfRayID: header("cf-ray"))
        }
        return (data, response.statusCode)
    }
}

/// A refused or unreadable operation response: the status and bare body `CubbyAPIError` decodes.
package struct OperationHTTPFailure: Error, Sendable {
    package let status: Int
    package let operationName: String
    package let body: Data
    package let requestID: String?
    package let cfRayID: String?

    package init(
        status: Int, operationName: String, body: Data, requestID: String? = nil, cfRayID: String? = nil
    ) {
        self.status = status
        self.operationName = operationName
        self.body = body
        self.requestID = requestID
        self.cfRayID = cfRayID
    }
}

package enum NativeRequestError: Error, LocalizedError {
    case unknownOperation(String)
    case conflictingInput(String)
    case invalidBatchSize(Int)
    case notQuery(String)
    case invalidIdempotencyKey

    package var errorDescription: String? {
        switch self {
        case .unknownOperation(let operation): "Undeclared native operation: \(operation)"
        case .conflictingInput(let operation):
            "Operation input cannot be both null and a JSON body: \(operation)"
        case .invalidBatchSize(let count):
            "A batch carries 1 to \(OperationHTTPClient.maxBatchSize) queries, not \(count)"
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
