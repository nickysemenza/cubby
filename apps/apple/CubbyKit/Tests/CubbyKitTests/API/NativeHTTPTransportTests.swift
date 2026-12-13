import CubbyHTTP
import Foundation
import Network
import Synchronization
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitPhoto
@testable import CubbyKitWorkflows

private final class NativeTransportStub: URLProtocol, @unchecked Sendable {
    typealias Handler = @Sendable (URLRequest) async throws -> (Int, Data, [String: String])
    static let handler = Mutex<Handler?>(nil)
    private let loadingTask = Mutex<Task<Void, Never>?>(nil)
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let handler = Self.handler.withLock { $0 }
        let operation = Task { @Sendable [self] in
            do {
                guard let handler else { throw URLError(.badServerResponse) }
                let (status, data, headers) = try await handler(request)
                try Task.checkCancellation()
                let response = HTTPURLResponse(
                    url: request.url!, statusCode: status,
                    httpVersion: "HTTP/1.1", headerFields: headers)!
                client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: data)
                client?.urlProtocolDidFinishLoading(self)
            } catch {
                client?.urlProtocol(self, didFailWithError: error)
            }
        }
        loadingTask.withLock { $0 = operation }
    }
    override func stopLoading() { loadingTask.withLock { $0?.cancel() } }
    static func session() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [NativeTransportStub.self]
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        return URLSession(configuration: configuration)
    }
}

@Suite("Native HTTP transport", .serialized)
struct NativeHTTPTransportTests {
    private static func success(_ data: String = "null") -> Data {
        Data("{\"ok\":true,\"data\":\(data)}".utf8)
    }

    private func provider(with credential: CubbyCredential?) throws -> (
        CredentialProvider, InMemorySessionTokenStore
    ) {
        let store = InMemorySessionTokenStore()
        if let credential { try store.save(credential, for: "cubby.example") }
        return (CredentialProvider(host: "cubby.example", store: store), store)
    }

    private func transport(
        _ credentials: CredentialProvider, identity: ClientIdentity = .unknown,
        observer: (any RequestObserver)? = nil
    ) -> NativeHTTPTransport {
        NativeHTTPTransport(
            baseURL: URL(string: "https://cubby.example")!,
            credentials: credentials, identity: identity, session: NativeTransportStub.session(),
            observer: observer)
    }

    @Test func operationUsesPostEnvelopeWithJSONInput() async throws {
        let (credentials, _) = try provider(with: nil)
        let body = Data(#"{"q":"USB+C %","tag":["a+b","c"]}"#.utf8)
        NativeTransportStub.handler.withLock {
            $0 = { request in
                #expect(request.url?.path == "/api/operations/search.find")
                #expect(request.httpMethod == "POST")
                let envelope = try #require(
                    JSONSerialization.jsonObject(with: try StubNetworking.requestBody(request))
                        as? [String: Any])
                #expect(envelope["operation"] as? String == "search.find")
                let input = try #require(envelope["input"] as? [String: Any])
                #expect(input["q"] as? String == "USB+C %")
                #expect(input["tag"] as? [String] == ["a+b", "c"])
                return (200, Self.success(), [:])
            }
        }
        _ = try await transport(credentials).send(
            operationID: "search.find", body: body)
    }

    @Test func batchSendsOneRequestAndOrdersSettledResultsByIndex() async throws {
        let (credentials, _) = try provider(with: .bearer("synthetic-token"))
        NativeTransportStub.handler.withLock {
            $0 = { request in
                #expect(
                    request.url?.path
                        == "/api/operations/batch~entity.list,entity.detail,entity.list,entity.detail,entity.list"
                )
                #expect(request.value(forHTTPHeaderField: "Accept") == "application/x-ndjson")
                #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer synthetic-token")
                let body = try #require(
                    JSONSerialization.jsonObject(with: try StubNetworking.requestBody(request))
                        as? [String: Any])
                let batch = try #require(body["batch"] as? [[String: Any]])
                #expect(
                    batch.map { $0["operation"] as? String } == [
                        "entity.list", "entity.detail", "entity.list", "entity.detail", "entity.list",
                    ])
                #expect((batch[0]["input"] as? [String: Any])?["entity"] as? String == "product")
                #expect(batch[1]["input"] is NSNull)
                #expect(batch[2]["input"] == nil)
                // Settle order, not request order; index 4 never settles.
                let lines = [
                    #"{"i":2,"r":{"ok":true,"value":{"ok":false,"error":{"code":"NOT_FOUND","message":"Missing","reason":"GONE"}}}}"#,
                    #"{"i":0,"r":{"ok":true,"value":{"ok":true,"data":{"items":[]}}}}"#,
                    #"{"i":3,"r":{"ok":false,"message":"entity.detail is not a query"}}"#,
                    #"{"i":1,"r":{"ok":true,"value":{"ok":true,"data":null}}}"#,
                ]
                return (200, Data((lines.joined(separator: "\n") + "\n").utf8), [:])
            }
        }
        let outcomes = try await transport(credentials).sendBatch([
            OperationBatchItem(operationID: "entity.list", input: Data(#"{"entity":"product"}"#.utf8)),
            OperationBatchItem(operationID: "entity.detail", nullInput: true),
            OperationBatchItem(operationID: "entity.list"),
            OperationBatchItem(operationID: "entity.detail"),
            OperationBatchItem(operationID: "entity.list"),
        ])
        guard outcomes.count == 5,
            case .success(let list) = outcomes[0], case .success(let null) = outcomes[1],
            case .failure(let refused) = outcomes[2], case .failure(let rejected) = outcomes[3],
            case .failure(let missing) = outcomes[4]
        else {
            Issue.record("Unexpected outcomes: \(outcomes)")
            return
        }
        #expect(try JSONSerialization.jsonObject(with: list) as? [String: [Int]] == ["items": []])
        #expect(null == Data("null".utf8))
        #expect(refused.status == 404)
        #expect(refused.operationID == "entity.list")
        #expect(refused.detail?.code == "NOT_FOUND")
        #expect(refused.reason == "GONE")
        #expect(rejected.status == 500)
        #expect(rejected.detail?.message == "entity.detail is not a query")
        #expect(missing.detail?.code == "INVALID_TRANSPORT_RESPONSE")
    }

    @Test func batchRefusesMutationsAndIdempotencyKeyReachesSingleCalls() async throws {
        let (credentials, _) = try provider(with: nil)
        NativeTransportStub.handler.withLock {
            $0 = { request in
                #expect(request.url?.path == "/api/operations/entity.mutate")
                #expect(request.value(forHTTPHeaderField: "Idempotency-Key") == "synthetic-key-1")
                return (200, Self.success(), [:])
            }
        }
        let client = transport(credentials)
        await #expect(throws: NativeRequestError.self) {
            _ = try await client.sendBatch([OperationBatchItem(operationID: "entity.mutate")])
        }
        #expect(
            try await client.send(operationID: "entity.mutate", idempotencyKey: "synthetic-key-1")
                == Data("null".utf8))
        await #expect(throws: NativeRequestError.self) {
            _ = try await client.send(operationID: "entity.mutate", idempotencyKey: "bad\nkey")
        }
        await #expect(throws: NativeRequestError.self) {
            _ = try await client.send(operationID: "entity.mutate", idempotencyKey: "   ")
        }
        await #expect(throws: NativeRequestError.self) {
            _ = try await client.send(
                operationID: "entity.mutate", idempotencyKey: String(repeating: "a", count: 201))
        }
    }

    @Test func malformedBatchLineDoesNotLeakOrDisplaceSiblingResponses() async throws {
        let (credentials, _) = try provider(with: nil)
        let ndjson = """
            {"i":true,"r":{"ok":true,"value":{"ok":true,"data":{"spoofed":1}}}}
            {"i":1,"r":{"ok":1,"value":{"ok":true,"data":{"spoofed":2}}}}
            {"i":0,"r":{"ok":true,"value":{"ok":true,"data":{"note":"synthetic-sibling-secret"}}}}
            {"i":1,"r":{"ok":true,"value":{"ok":true,"data":{"real":true}}}}
            not valid json
            """
        NativeTransportStub.handler.withLock {
            $0 = { _ in (200, Data(ndjson.utf8), ["Content-Type": "application/x-ndjson"]) }
        }
        let outcomes = try await transport(credentials).sendBatch([
            OperationBatchItem(operationID: "entity.list"),
            OperationBatchItem(operationID: "search.find"),
            OperationBatchItem(operationID: "entity.detail"),
        ])
        #expect(outcomes.count == 3)
        if case .success(let data) = outcomes[0] {
            #expect(String(decoding: data, as: UTF8.self).contains("synthetic-sibling-secret"))
        } else {
            Issue.record("Expected valid index 0 outcome to survive")
        }
        if case .success(let data) = outcomes[1] {
            #expect(String(decoding: data, as: UTF8.self).contains(#""real":true"#))
        } else {
            Issue.record("Expected valid index 1 outcome not to be displaced by coerced lines")
        }
        if case .failure(let error) = outcomes[2] {
            #expect(error.detail?.code == "INVALID_TRANSPORT_RESPONSE")
            #expect(!(error.detail?.message.contains("synthetic-sibling-secret") ?? false))
        } else {
            Issue.record("Expected unresolved batch item failure")
        }
    }

    @Test func headersApplyEvenWhenResponseBodyFails() async throws {
        for status in [200, 401, 426] {
            let (credentials, _) = try provider(with: .bearer("before"))
            let trace = await RequestTrace()
            let gate = Gate()
            // Bound a regression where body collection prevents observation of received headers.
            let timeout = Task {
                try await Task.sleep(for: .seconds(1)); gate.open()  // clock-watchdog
            }
            defer { timeout.cancel() }
            let observer = HeaderObserver(trace: trace, gate: gate)
            let server = try await InterruptedHTTPServer.start(status: status, gate: gate)
            defer { server.listener.cancel() }
            let client = NativeHTTPTransport(
                baseURL: URL(string: "http://127.0.0.1:\(server.port)")!,
                credentials: credentials, identity: .unknown, session: URLSession(configuration: .ephemeral),
                observer: observer)
            do {
                _ = try await client.send(operationID: "entity.list")
                Issue.record("Expected interrupted body")
            } catch {}
            #expect(await trace.last?.status == status, "Partial HTTP status \(status)")
            #expect(await trace.clientUpdateRequired == (status == 426))
            #expect(await credentials.current() == (status == 401 ? nil : .bearer("after")))
        }
    }

    @Test func bearerAndIdentityHeadersReachTheRequest() async throws {
        let (credentials, _) = try provider(with: .bearer("synthetic-token"))
        let installation = UUID(uuidString: "11111111-1111-4111-8111-111111111111")!
        NativeTransportStub.handler.withLock {
            $0 = { request in
                #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer synthetic-token")
                #expect(request.value(forHTTPHeaderField: "x-api-key") == nil)
                #expect(
                    request.value(forHTTPHeaderField: "User-Agent")
                        == "cubby-apple/1.2.3 (ios; 11111111-1111-4111-8111-111111111111)")
                #expect(
                    request.value(forHTTPHeaderField: "x-cubby-device")
                        == installation.uuidString.lowercased())
                return (200, Self.success("{}"), [:])
            }
        }
        let client = transport(
            credentials,
            identity: ClientIdentity(
                product: "cubby-apple", version: "1.2.3", platform: "ios", installationID: installation))
        #expect(try await client.send(operationID: "entity.list") == Data("{}".utf8))
    }

    @Test func apiKeyAndCLIIdentityDoNotSendBearerOrDeviceHeaders() async throws {
        let (credentials, _) = try provider(with: .apiKey("synthetic-key"))
        NativeTransportStub.handler.withLock {
            $0 = { request in
                #expect(request.value(forHTTPHeaderField: "x-api-key") == "synthetic-key")
                #expect(request.value(forHTTPHeaderField: "Authorization") == nil)
                #expect(request.value(forHTTPHeaderField: "x-cubby-device") == nil)
                #expect(request.value(forHTTPHeaderField: "User-Agent") == "cubby-cli/0 (macos; none)")
                return (200, Self.success(), [:])
            }
        }
        _ = try await transport(
            credentials, identity: ClientIdentity(product: "cubby-cli", version: "0", platform: "macos")
        )
        .send(operationID: "entity.list")
    }

    @Test func rotationPersistsOnlySignedSessionDataCookies() async throws {
        let (credentials, _) = try provider(with: .bearer("before"))
        NativeTransportStub.handler.withLock {
            $0 = { _ in
                (
                    200, Self.success(),
                    [
                        "set-auth-token": "after",
                        "Set-Cookie": "better-auth.session_data=cache; Max-Age=300; Path=/",
                    ]
                )
            }
        }
        let client = transport(credentials)
        _ = try await client.send(operationID: "entity.list")
        #expect(await credentials.current() == .bearer("after"))
        #expect(await credentials.currentState()?.sessionDataCookies == ["better-auth.session_data": "cache"])
        NativeTransportStub.handler.withLock {
            $0 = { request in
                #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer after")
                #expect(request.value(forHTTPHeaderField: "Cookie") == "better-auth.session_data=cache")
                return (200, Self.success(), ["Set-Cookie": "better-auth.session_token=never-copy; Path=/"])
            }
        }
        _ = try await client.send(operationID: "entity.list")
        #expect(await credentials.currentState()?.sessionDataCookies == ["better-auth.session_data": "cache"])
    }

    @Test func lateUnauthorizedResponseCannotClearANewerLogin() async throws {
        let (credentials, _) = try provider(with: .bearer("old"))
        let gate = Gate()
        NativeTransportStub.handler.withLock {
            $0 = { _ in
                try await gate.pass()
                return (401, Data(#"{"code":"UNAUTHORIZED","message":"synthetic"}"#.utf8), [:])
            }
        }
        let client = transport(credentials)
        let pending = Task { try await client.send(operationID: "entity.list") }
        await gate.arrivals()
        try await credentials.set(.bearer("new"))
        gate.open()
        await #expect(throws: CubbyAPIError.self) { _ = try await pending.value }
        #expect(await credentials.current() == .bearer("new"))
    }

    @Test func unauthorizedInvalidatesCredentialAndKeepsErrorStatus() async throws {
        let (credentials, store) = try provider(with: .bearer("stale"))
        NativeTransportStub.handler.withLock {
            $0 = { _ in
                (
                    401,
                    Data(
                        #"{"code":"UNAUTHORIZED","message":"synthetic","requestId":"synthetic-request"}"#.utf8
                    ), [:]
                )
            }
        }
        do {
            _ = try await transport(credentials).send(operationID: "entity.list")
            Issue.record("Expected authentication failure")
        } catch let error as CubbyAPIError {
            #expect(error.status == 401)
            #expect(error.detail?.requestId == "synthetic-request")
        }
        #expect(await credentials.current() == nil)
        #expect(try store.load(for: "cubby.example") == nil)
    }

    @Test func updateRequiredIsRecordedBeforeTheErrorIsThrown() async throws {
        let (credentials, _) = try provider(with: .bearer("valid"))
        let trace = await RequestTrace()
        NativeTransportStub.handler.withLock { $0 = { _ in (426, Data(), [:]) } }
        do {
            _ = try await transport(credentials, observer: trace).send(
                operationID: "entity.mutate")
            Issue.record("Expected update requirement")
        } catch let error as CubbyAPIError {
            #expect(error.isClientUpdateRequired)
        }
        let last = await trace.last
        #expect(last?.operationID == "entity.mutate")
        #expect(last?.status == 426)
        #expect((last?.ms ?? -1) >= 0)
        #expect(await credentials.current() == .bearer("valid"))
    }

    @Test func nonJSONFailureRetainsRawDiagnosticsAndCredentials() async throws {
        let (credentials, _) = try provider(with: .bearer("valid"))
        let body = Data("Synthetic upstream failure".utf8)
        NativeTransportStub.handler.withLock { $0 = { _ in (502, body, [:]) } }
        do {
            _ = try await transport(credentials).send(operationID: "entity.list")
            Issue.record("Expected upstream failure")
        } catch let error as CubbyAPIError {
            #expect(error.status == 502)
            #expect(error.rawBody == body)
            #expect(error.userMessage.contains("Synthetic upstream failure"))
        }
        #expect(await credentials.current() == .bearer("valid"))
    }

    @Test func proxyFailurePreservesResponseIdentifiers() async throws {
        let (credentials, _) = try provider(with: nil)
        NativeTransportStub.handler.withLock {
            $0 = { _ in
                (502, Data("Bad gateway".utf8), ["CF-Ray": " test-ray ", "X-Request-Id": " test-request "])
            }
        }
        do {
            _ = try await transport(credentials).send(operationID: "entity.list")
            Issue.record("Expected proxy failure")
        } catch let error as CubbyAPIError {
            #expect(error.status == 502)
            #expect(error.detail == nil)
            #expect(error.responseCFRayId == "test-ray")
            #expect(error.responseRequestId == "test-request")
        }
    }

    @Test func cancellationKeepsItsIdentity() async throws {
        let (credentials, _) = try provider(with: nil)
        let gate = Gate()
        NativeTransportStub.handler.withLock {
            $0 = { _ in
                try await gate.pass()
                return (200, Self.success(), [:])
            }
        }
        let client = transport(credentials)
        let pending = Task { try await client.send(operationID: "entity.list") }
        await gate.arrivals()
        pending.cancel()
        do {
            _ = try await pending.value
            Issue.record("Expected cancellation")
        } catch {
            #expect(error is CancellationError)
        }
    }

    @Test func responseCookiesPreserveSignedChunksAndApplyDeletion() async throws {
        let (credentials, _) = try provider(with: .bearer("tok.sig"))
        let request = await credentials.requestState()
        let url = URL(string: "https://cubby.example")!

        await credentials.processResponse(
            for: request,
            status: 200,
            setAuthToken: nil,
            setCookieHeaders: [
                "better-auth.session_data.0=chunk-a; Max-Age=300; Path=/",
                "better-auth.session_data.1=chunk-b; Max-Age=300; Path=/",
                "better-auth.session_token=never-copy; Max-Age=300; Path=/",
            ],
            responseURL: url
        )
        let afterWrite = await credentials.requestState()
        #expect(
            afterWrite.sessionDataCookies == [
                "better-auth.session_data.0": "chunk-a",
                "better-auth.session_data.1": "chunk-b",
            ])

        await credentials.processResponse(
            for: afterWrite,
            status: 200,
            setAuthToken: nil,
            setCookieHeaders: [
                "better-auth.session_data.0=; Max-Age=0; Path=/"
            ],
            responseURL: url
        )
        #expect(
            await credentials.requestState().sessionDataCookies == [
                "better-auth.session_data.1": "chunk-b"
            ])
    }

    @Test func staleResponsesCannotRotateOrInvalidateNewerCredentials() async throws {
        let (credentials, _) = try provider(with: .bearer("old"))
        let request = await credentials.requestState()
        try await credentials.set(.bearer("new"))

        await credentials.processResponse(
            for: request,
            status: 200,
            setAuthToken: "rotated-old",
            setCookieHeaders: [
                "better-auth.session_data=old-cache; Max-Age=300; Path=/"
            ],
            responseURL: URL(string: "https://cubby.example")!
        )
        await credentials.processResponse(
            for: request,
            status: 401,
            setAuthToken: nil,
            setCookieHeaders: [],
            responseURL: URL(string: "https://cubby.example")!
        )

        #expect(await credentials.current() == .bearer("new"))
        #expect(await credentials.currentState()?.sessionDataCookies == [:])
    }

    @Test func staleSignInAndSignOutSnapshotsCannotOverwriteNewerAuthentication() async throws {
        let (credentials, _) = try provider(with: nil)
        let signInRequest = await credentials.requestState()
        await credentials.invalidate()

        let accepted = try await credentials.completeSignIn(
            .bearer("late"),
            for: signInRequest,
            setCookieHeaders: [],
            responseURL: URL(string: "https://cubby.example")!
        )
        #expect(!accepted)
        #expect(await credentials.current() == nil)

        try await credentials.set(.bearer("current"))
        let signOutRequest = await credentials.requestState()
        try await credentials.set(.bearer("new-login"))
        await credentials.invalidate(for: signOutRequest)

        #expect(await credentials.current() == .bearer("new-login"))
    }

    @Test func restRequestsCarryAuthWithoutAnOperationEnvelope() async throws {
        let (credentials, _) = try provider(with: .bearer("synthetic-token"))
        NativeTransportStub.handler.withLock {
            $0 = { request in
                #expect(request.url?.path == "/api/capture/settings")
                #expect(request.httpMethod == "PUT")
                #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer synthetic-token")
                let body = try #require(
                    JSONSerialization.jsonObject(with: try StubNetworking.requestBody(request))
                        as? [String: Any])
                #expect(body["operation"] == nil)
                #expect(body["macSignInNotifications"] as? Bool == true)
                return (200, Data(#"{"macSignInNotifications":true}"#.utf8), [:])
            }
        }
        let data = try await transport(credentials).sendREST(
            method: "PUT", path: "api/capture/settings", body: Data(#"{"macSignInNotifications":true}"#.utf8),
            operationName: "capture.settings.update")
        #expect(String(decoding: data, as: UTF8.self) == #"{"macSignInNotifications":true}"#)
    }

    @Test func restRefusalsDecodeAsAPIErrorsAndOperationPathsAreRefused() async throws {
        let (credentials, _) = try provider(with: .bearer("synthetic-token"))
        NativeTransportStub.handler.withLock {
            $0 = { request in
                #expect(request.httpMethod == "DELETE")
                #expect(request.httpBody == nil)
                return (404, Data(#"{"error":"not_found","message":"synthetic"}"#.utf8), [:])
            }
        }
        do {
            _ = try await transport(credentials).sendREST(
                method: "DELETE", path: "api/capture/grants/g1", body: nil,
                operationName: "capture.grants.revoke")
            Issue.record("Expected a refusal")
        } catch let error as CubbyAPIError {
            #expect(error.status == 404)
            #expect(error.operationID == "capture.grants.revoke")
            #expect(error.detail?.code == "not_found")
        }
        await #expect(throws: URLError.self) {
            _ = try await transport(credentials).sendREST(
                method: "POST", path: "api/operations/entity.list", body: nil, operationName: "x")
        }
    }

}

private struct HeaderObserver: RequestObserver {
    let trace: RequestTrace
    let gate: Gate
    func record(operationID: String, ms: Double, status: Int) async {
        await trace.record(operationID: operationID, ms: ms, status: status)
        gate.open()
    }
}

/// URLProtocol buffers response callbacks on some Foundation versions. A real partial HTTP
/// response exercises the received-headers boundary without relying on those stub semantics.
private struct InterruptedHTTPServer: Sendable {
    let listener: NWListener
    let port: UInt16

    static func start(status: Int, gate: Gate) async throws -> Self {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: parameters)
        let queue = DispatchQueue(label: "native-transport-partial-response")
        listener.newConnectionHandler = { connection in
            connection.start(queue: queue)
            connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { _, _, _, _ in
                let response =
                    Data(
                        "HTTP/1.1 \(status) Synthetic\r\nContent-Length: 100000\r\nset-auth-token: after\r\nConnection: close\r\n\r\n"
                            .utf8) + Data(repeating: 65, count: 4096)
                connection.send(
                    content: response,
                    completion: .contentProcessed { _ in
                        Task {
                            try? await gate.pass()
                            connection.forceCancel()
                        }
                    })
            }
        }
        let port = try await withCheckedThrowingContinuation {
            (continuation: CheckedContinuation<UInt16, any Error>) in
            let pending = Mutex<CheckedContinuation<UInt16, any Error>?>(continuation)
            listener.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    if let port = listener.port?.rawValue {
                        pending.withLock {
                            $0?.resume(returning: port); $0 = nil
                        }
                    }
                case .failed(let error):
                    pending.withLock {
                        $0?.resume(throwing: error); $0 = nil
                    }
                default: break
                }
            }
            listener.start(queue: queue)
        }
        return Self(listener: listener, port: port)
    }
}
