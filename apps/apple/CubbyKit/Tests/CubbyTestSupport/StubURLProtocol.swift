import CubbyKit
import Foundation
import Synchronization

/// A suite's network stub: `StubURLProtocol<MySuite>.session()` never touches the real network,
/// and `handler` answers every request made through it.
///
/// `Suite` keeps each suite's handler apart. Swift Testing runs suites concurrently even when each
/// is `.serialized`, so a shared handler would answer one suite's request with another's response.
///
/// ```swift
/// private typealias Stub = StubURLProtocol<MySuite>
/// Stub.handler.withLock { $0 = { request in (200, Data()) } }
/// ```
public nonisolated final class StubURLProtocol<Suite>: URLProtocol, @unchecked Sendable {
    public static var handler: StubHandler { StubHandler.of(Self.self) }

    /// A session answered by `handler`. `parking` runs it on a global queue instead of the
    /// session's loading thread, so a handler parked on a `Gate` (`holdBlocking()`) cannot stall
    /// the session's other requests.
    public static func session(parking: Bool = false) -> URLSession {
        handler.mode.withLock { $0 = parking ? .parking : .inline }
        return makeSession()
    }

    /// A session answered by `answer`, for a stub that waits, throws, or sets headers. Its bodies
    /// reach the client as written; `handler`'s are wrapped in the operation envelope.
    public static func session(_ answer: @escaping StubNetworking.Answer) -> URLSession {
        self.answer(answer)
        return makeSession()
    }

    /// Installs `answer` for a session the code under test makes from this class.
    public static func answer(_ answer: @escaping StubNetworking.Answer) {
        handler.mode.withLock { $0 = .answer(answer) }
    }

    private static func makeSession() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [self]
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        return URLSession(configuration: configuration)
    }

    private struct AnswerState: Sendable {
        var task: Task<Void, Never>?
        var stopped = false
    }

    private let answering = Mutex(AnswerState())

    private var isStopped: Bool { answering.withLock { $0.stopped } }

    override public class func canInit(with request: URLRequest) -> Bool { true }
    override public class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override public func stopLoading() {
        let task = answering.withLock { state -> Task<Void, Never>? in
            state.stopped = true
            let task = state.task
            state.task = nil
            return task
        }
        task?.cancel()
    }

    override public func startLoading() {
        let slot = Self.handler
        let request = request
        let mode = slot.mode.withLock { $0 }
        if case .answer(let answer) = mode {
            let task = Task { @Sendable in
                do {
                    let response = try await answer(request)
                    guard !self.isStopped else { return }
                    try Task.checkCancellation()
                    self.send(response)
                } catch {
                    guard !self.isStopped else { return }
                    self.client?.urlProtocol(self, didFailWithError: error)
                }
            }
            let alreadyStopped = answering.withLock { state -> Bool in
                if state.stopped { return true }
                state.task = task
                return false
            }
            if alreadyStopped { task.cancel() }
            return
        }
        guard let handler = slot.withLock({ $0 }) else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        if case .parking = mode {
            DispatchQueue.global().async { self.send(.operation(request, handler(request))) }
        } else {
            send(.operation(request, handler(request)))
        }
    }

    private func send(_ answer: StubResponse) {
        let response = HTTPURLResponse(
            url: answer.url ?? request.url!, statusCode: answer.status, httpVersion: "HTTP/1.1",
            headerFields: answer.headers)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: answer.body)
        client?.urlProtocolDidFinishLoading(self)
    }
}

/// One suite's answers. A generic type cannot store a static, so they live here by class.
public nonisolated final class StubHandler: Sendable {
    enum Mode: Sendable {
        case inline, parking
        case answer(StubNetworking.Answer)
    }

    private static let all = Mutex<[ObjectIdentifier: StubHandler]>([:])
    private let handler = Mutex<StubNetworking.Handler?>(nil)
    let mode = Mutex(Mode.inline)

    static func of(_ stub: AnyClass) -> StubHandler {
        all.withLock { all in
            let id = ObjectIdentifier(stub)
            if let known = all[id] { return known }
            let new = StubHandler()
            all[id] = new
            return new
        }
    }

    public func withLock<R: Sendable>(_ body: (inout StubNetworking.Handler?) throws -> R) rethrows -> R {
        try handler.withLock { try body(&$0) }
    }
}

public nonisolated struct StubResponse: Sendable {
    let status: Int
    let headers: [String: String]
    let body: Data
    let url: URL?

    /// `url` stands in for the final URL of a redirected request.
    public init(
        _ status: Int, _ body: Data = Data(),
        headers: [String: String] = ["Content-Type": "application/json"],
        url: URL? = nil
    ) {
        self.status = status
        self.headers = headers
        self.body = body
        self.url = url
    }

    /// A successful operation's `data` in the `{ ok, data }` envelope the server sends.
    public static func operation(_ request: URLRequest, _ answer: (status: Int, data: Data)) -> StubResponse {
        StubResponse(
            answer.status,
            StubNetworking.operationResponseData(request: request, status: answer.status, data: answer.data))
    }
}

public nonisolated enum StubNetworking {
    public typealias Handler = @Sendable (URLRequest) -> (Int, Data)
    public typealias Answer = @Sendable (URLRequest) async throws -> StubResponse

    public static func operationInput(of request: URLRequest) -> JSONValue? {
        guard request.url?.path.hasPrefix("/api/operations/") == true,
            let data = try? requestBody(request),
            let envelope = try? JSONDecoder().decode(JSONValue.self, from: data),
            envelope["operation"]?.stringValue == request.url?.lastPathComponent
        else { return nil }
        return envelope["input"]
    }

    public static func operationFields(of request: URLRequest) -> [String: JSONValue] {
        operationInput(of: request)?.objectValue ?? [:]
    }

    /// Malformed JSON passes through unchanged, so a test can send it to the transport.
    static func operationResponseData(request: URLRequest, status: Int, data: Data) -> Data {
        guard request.url?.path.hasPrefix("/api/operations/") == true,
            request.url?.lastPathComponent.hasPrefix("batch~") != true,
            (200..<300).contains(status)
        else { return data }
        let payload =
            data.isEmpty
            ? NSNull() : try? JSONSerialization.jsonObject(with: data, options: .fragmentsAllowed)
        guard let payload, (payload as? [String: Any])?["ok"] as? Bool == nil else { return data }
        return
            (try? JSONSerialization.data(
                withJSONObject: ["ok": true, "data": payload],
                options: [.fragmentsAllowed, .sortedKeys])) ?? data
    }

    public static func requestBody(_ request: URLRequest) throws -> Data {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { throw URLError(.cannotDecodeRawData) }
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while true {
            let count = stream.read(&buffer, maxLength: buffer.count)
            if count < 0 { throw stream.streamError ?? URLError(.cannotDecodeRawData) }
            if count == 0 { return data }
            data.append(contentsOf: buffer.prefix(count))
        }
    }
}
