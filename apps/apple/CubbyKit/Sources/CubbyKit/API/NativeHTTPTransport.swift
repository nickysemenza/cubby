import CubbyHTTP
import Foundation
import HTTPTypes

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

/// The shared HTTP path for typed native operations and dynamic commands. Wire mechanics live in
/// `CubbyHTTP.OperationHTTPClient`; this binds them to the operation catalog, the credential
/// provider and request observer, and turns wire refusals into `CubbyAPIError`.
struct NativeHTTPTransport: Sendable {
    private let http: OperationHTTPClient

    init(
        baseURL: URL, credentials: CredentialProvider, identity: ClientIdentity, session: URLSession,
        observer: (any RequestObserver)?
    ) {
        http = OperationHTTPClient(
            baseURL: baseURL, session: session,
            isCancellation: { $0.isCancellation },
            isDeclared: { OperationCatalog.all.contains($0) },
            isQuery: { OperationCatalog.queries.contains($0) },
            authorize: { operationName, url in
                let authentication = await credentials.requestState()
                var fields = HTTPFields()
                NativeRequestHeaders.apply(authentication, identity: identity, to: &fields)
                let start = Date()
                return OperationHTTPClient.Authorization(headers: fields) { response in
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
            })
    }

    func send(
        operationID: String,
        body: Data? = nil,
        nullInput: Bool = false,
        idempotencyKey: String? = nil
    ) async throws -> Data {
        try await mappingHTTPFailure {
            try await http.send(
                operationID: operationID, body: body, nullInput: nullInput, idempotencyKey: idempotencyKey)
        }
    }

    /// `send` decoded in one pass: the envelope and its `data` straight from the response bytes
    /// with the shared decoder, instead of a JSONSerialization tree, a re-encode, and a second
    /// parse. A response that doesn't fit falls back to the two-step path, so a refusal or a
    /// malformed body throws exactly the error it always did.
    func send<Output: Decodable & Sendable>(
        operationID: String, body: Data? = nil, nullInput: Bool = false, decoding: Output.Type
    ) async throws -> Output {
        let (data, status) = try await mappingHTTPFailure {
            try await http.exchange(
                operationID: operationID, body: body, nullInput: nullInput, idempotencyKey: nil)
        }
        try Task.checkCancellation()
        if let envelope = try? Self.decoder.decode(SuccessEnvelope<Output>.self, from: data), envelope.ok {
            return envelope.data
        }
        let payload: Data
        do {
            payload = try OperationHTTPClient.payload(of: data, status: status, operationID: operationID)
        } catch let failure as OperationHTTPFailure {
            throw Self.apiError(failure)
        }
        return try Self.decoder.decode(Output.self, from: payload)
    }

    /// One authenticated REST request outside the operation envelope (`api/capture/…`). The
    /// response is the raw body; a refusal decodes into `CubbyAPIError` named `operationName`.
    func sendREST(method: String, path: String, body: Data?, operationName: String) async throws -> Data {
        let (data, _) = try await mappingHTTPFailure {
            try await http.exchangeREST(method: method, path: path, body: body, operationName: operationName)
        }
        try Task.checkCancellation()
        return data
    }

    /// One wire decoder for every typed response; `JSONDecoder` is safe to share once configured.
    static let decoder = JSONDecoder.cubby()

    private struct SuccessEnvelope<Output: Decodable>: Decodable {
        let ok: Bool
        let data: Output
    }

    /// Sends up to `maxBatchSize` queries as one `batch~` request. Each item settles on its own:
    /// one refusal never fails its siblings, and `result[i]` answers `items[i]`.
    func sendBatch(_ items: [OperationBatchItem]) async throws -> [OperationBatchOutcome] {
        let results = try await mappingHTTPFailure {
            try await http.sendBatch(items.map { ($0.operationID, $0.input, $0.nullInput) })
        }
        return results.map { result in
            switch result {
            case .success(let data): .success(data)
            case .failure(let failure): .failure(Self.apiError(failure))
            }
        }
    }

    /// Decode a refused response using the same error mapping as batch items.
    private func mappingHTTPFailure<T: Sendable>(_ operation: () async throws -> T) async throws -> T {
        do {
            return try await operation()
        } catch let failure as OperationHTTPFailure {
            throw Self.apiError(failure)
        }
    }

    private static func apiError(_ failure: OperationHTTPFailure) -> CubbyAPIError {
        CubbyAPIError.decode(
            status: failure.status, operationID: failure.operationName, body: failure.body,
            responseRequestId: failure.requestID, responseCFRayId: failure.cfRayID)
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
