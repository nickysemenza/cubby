import CryptoKit
import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyKit
@testable import CubbyKitCore

/// `AuthFlow` reads a response header (`set-auth-token`) and the final URL of a redirect.
private enum AuthStub {
    typealias Handler = @Sendable (URLRequest) -> (Int, [String: String], Data)
    static let handler = Mutex<Handler?>(nil)
    static let responseURL = Mutex<URL?>(nil)
    static func session() -> URLSession {
        StubURLProtocol<AuthFlowTests>.session { request in
            guard let handler = handler.withLock({ $0 }) else { throw URLError(.badServerResponse) }
            let (status, headers, data) = handler(request)
            return StubResponse(
                status, data, headers: ["Content-Type": "application/json"].merging(headers) { $1 },
                url: responseURL.withLock { $0 })
        }
    }
}

@Suite("AuthFlow", .serialized, .timeLimit(.minutes(1)))
struct AuthFlowTests {
    private func makeFlow(
        baseURL: URL = URL(string: "http://localhost:3000")!,
        credential: CubbyCredential? = nil, appIdentity: AppleAppIdentity = .production
    ) throws -> (AuthFlow, CredentialProvider) {
        let store = InMemorySessionTokenStore()
        if let credential { try store.save(credential, for: "localhost:3000") }
        let credentials = CredentialProvider(host: "localhost:3000", store: store)
        let flow = AuthFlow(
            baseURL: baseURL,
            credentials: credentials,
            session: AuthStub.session(), appIdentity: appIdentity
        )
        return (flow, credentials)
    }

    private func resetHandlerAfterTest() {
        AuthStub.handler.withLock { $0 = nil }
        AuthStub.responseURL.withLock { $0 = nil }
    }

    #if DEBUG
        @Test func developmentSignInStoresOnlyTheSignedCredentialAndSessionCache() async throws {
            defer { resetHandlerAfterTest() }
            AuthStub.handler.withLock { handler in
                handler = { request in
                    #expect(request.httpMethod == "GET")
                    #expect(request.url?.path == "/__dev/login")
                    #expect(request.url?.query == "native=true")
                    #expect(request.value(forHTTPHeaderField: "Origin") == "cubby-mobile://")
                    return (
                        200,
                        [
                            "set-auth-token": "signed-development-session",
                            "Set-Cookie": "better-auth.session_data=development-cache; Path=/; HttpOnly",
                        ],
                        Data(#"{"token":"raw-development-session"}"#.utf8)
                    )
                }
            }
            let (flow, credentials) = try makeFlow()
            #expect(try await flow.signInForDevelopment() == .bearer("signed-development-session"))
            #expect(await credentials.current() == .bearer("signed-development-session"))
            #expect(
                await credentials.currentState()?.sessionDataCookies == [
                    "better-auth.session_data": "development-cache"
                ])
        }

        @Test(arguments: [
            "https://auth.example.test", "http://localhost.example.test:3000",
            "http://localhost@auth.example.test:3000", "http://localhost:3000/remote",
        ])
        func developmentSignInRejectsNonLoopbackServersBeforeAnyRequest(server: String) async throws {
            defer { resetHandlerAfterTest() }
            AuthStub.handler.withLock { handler in
                handler = { _ in
                    Issue.record("Development sign-in must reject this URL before sending a request")
                    return (200, ["set-auth-token": "unexpected"], Data("{}".utf8))
                }
            }
            let (flow, credentials) = try makeFlow(baseURL: try #require(URL(string: server)))
            await #expect(throws: AuthError.developmentServerRequired) {
                _ = try await flow.signInForDevelopment()
            }
            #expect(await credentials.current() == nil)
        }

        @Test func developmentSignInRejectsAResponseFromOutsideTheLoopbackOrigin() async throws {
            defer { resetHandlerAfterTest() }
            AuthStub.responseURL.withLock {
                $0 = URL(string: "https://auth.example.test/__dev/login?native=true")
            }
            AuthStub.handler.withLock { handler in
                handler = { _ in
                    (200, ["set-auth-token": "untrusted-development-session"], Data("{}".utf8))
                }
            }
            let (flow, credentials) = try makeFlow()
            await #expect(throws: AuthError.developmentServerRequired) {
                _ = try await flow.signInForDevelopment()
            }
            #expect(await credentials.current() == nil)
        }
    #endif

    private func googleCallback(identifier: String, state: String, scheme: String = "cubby") throws -> URL {
        let payload = try JSONSerialization.data(withJSONObject: [
            "identifier": identifier,
            "state": state,
        ])
        let token = payload.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        return try #require(URL(string: "\(scheme)://auth/callback#token=\(token)"))
    }

    @Test func signInStoresTheBearerToken() async throws {
        defer { resetHandlerAfterTest() }
        AuthStub.handler.withLock { handler in
            handler = { request in
                #expect(request.url?.path() == "/api/auth/sign-in/email")
                #expect(request.value(forHTTPHeaderField: "Origin") == "cubby-mobile://")
                return (200, ["set-auth-token": "session-token-abc"], Data("{}".utf8))
            }
        }
        let (flow, credentials) = try makeFlow()
        let credential = try await flow.signIn(email: "nicky@example.com", password: "hunter2")
        #expect(credential == .bearer("session-token-abc"))
        #expect(await credentials.current() == .bearer("session-token-abc"))
    }

    @Test func signInStoresTheSignedSessionDataCache() async throws {
        defer { resetHandlerAfterTest() }
        AuthStub.handler.withLock { handler in
            handler = { _ in
                (
                    200,
                    [
                        "set-auth-token": "session-token-abc",
                        "Set-Cookie": "better-auth.session_data=signed-cache; Path=/; HttpOnly",
                    ],
                    Data("{}".utf8)
                )
            }
        }
        let (flow, credentials) = try makeFlow()
        _ = try await flow.signIn(email: "nicky@example.com", password: "hunter2")

        #expect(
            await credentials.currentState()?.sessionDataCookies == [
                "better-auth.session_data": "signed-cache"
            ]
        )
    }

    /// 200 without the token header, then each rejected status. None stores a credential.
    @Test(arguments: [
        (200, AuthError.missingToken), (401, .invalidCredentials), (403, .originRejected),
        (429, .rateLimited),
    ])
    func signInFailureThrowsAndStoresNothing(status: Int, error: AuthError) async throws {
        defer { resetHandlerAfterTest() }
        AuthStub.handler.withLock { handler in
            handler = { _ in (status, [:], Data("{}".utf8)) }
        }
        let (flow, credentials) = try makeFlow()
        await #expect(throws: error) {
            _ = try await flow.signIn(email: "nicky@example.com", password: "hunter2")
        }
        #expect(await credentials.current() == nil)
    }

    @Test(arguments: [AppleAppIdentity.production, .development])
    func googleSignInExchangesPKCETransferForSignedBearer(appIdentity: AppleAppIdentity) async throws {
        defer { resetHandlerAfterTest() }
        let authorizationQuery = Mutex<[String: String]?>(nil)
        AuthStub.handler.withLock { handler in
            handler = { request in
                #expect(request.url?.path() == "/api/auth/electron/token")
                #expect(request.httpMethod == "POST")
                #expect(request.value(forHTTPHeaderField: "Origin") == "cubby-mobile://")

                let body = (try? StubNetworking.requestBody(request)).flatMap {
                    (try? JSONSerialization.jsonObject(with: $0)) as? [String: String]
                }
                #expect(body?["token"] == "transfer-identifier")
                let query = authorizationQuery.withLock { $0 }
                #expect(body?["state"] == query?["state"])
                let verifier = body?["code_verifier"] ?? ""
                #expect(!verifier.isEmpty)
                let challenge = Data(SHA256.hash(data: Data(verifier.utf8)))
                    .base64EncodedString()
                    .replacingOccurrences(of: "+", with: "-")
                    .replacingOccurrences(of: "/", with: "_")
                    .replacingOccurrences(of: "=", with: "")
                #expect(challenge == query?["code_challenge"])
                return (
                    200,
                    [
                        "set-auth-token": "signed-session-token",
                        "Set-Cookie": "better-auth.session_data=signed-cache; Path=/; HttpOnly",
                    ],
                    Data(#"{"token":"raw-session-token","user":{}}"#.utf8)
                )
            }
        }
        let (flow, credentials) = try makeFlow(appIdentity: appIdentity)

        let credential = try await flow.signInWithGoogle { url in
            let components = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false))
            #expect(components.path == "/auth/native")
            let query = Dictionary(
                uniqueKeysWithValues: (components.queryItems ?? []).compactMap { item in
                    item.value.map { (item.name, $0) }
                })
            authorizationQuery.withLock { $0 = query }
            #expect(query["code_challenge_method"] == "S256")
            #expect(query["callback_scheme"] == appIdentity.callbackScheme)
            return try googleCallback(
                identifier: "transfer-identifier", state: try #require(query["state"]),
                scheme: appIdentity.callbackScheme
            )
        }

        #expect(credential == .bearer("signed-session-token"))
        #expect(await credentials.current() == .bearer("signed-session-token"))
        #expect(
            await credentials.currentState()?.sessionDataCookies == [
                "better-auth.session_data": "signed-cache"
            ]
        )
    }

    @Test func developmentGoogleSignInRejectsProductionCallbackBeforeExchange() async throws {
        let (flow, credentials) = try makeFlow(appIdentity: .development)
        await #expect(throws: AuthError.invalidCallback) {
            _ = try await flow.signInWithGoogle { url in
                let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
                let state = try #require(query.first(where: { $0.name == "state" })?.value)
                return try googleCallback(identifier: "transfer-identifier", state: state)
            }
        }
        #expect(await credentials.current() == nil)
    }

    @Test func googleSignInRejectsMismatchedStateBeforeExchange() async throws {
        defer { resetHandlerAfterTest() }
        let (flow, credentials) = try makeFlow()

        await #expect(throws: AuthError.stateMismatch) {
            _ = try await flow.signInWithGoogle { _ in
                try googleCallback(identifier: "transfer-identifier", state: "wrong-state")
            }
        }

        #expect(await credentials.current() == nil)
    }

    @Test func googleSignInCancellationLeavesCredentialUntouched() async throws {
        defer { resetHandlerAfterTest() }
        let (flow, credentials) = try makeFlow(credential: .bearer("existing-token"))

        await #expect(throws: AuthError.cancelled) {
            _ = try await flow.signInWithGoogle { _ in throw AuthError.cancelled }
        }

        #expect(await credentials.current() == .bearer("existing-token"))
    }

    @Test func googleSignInDoesNotRestoreSupersededAuthentication() async throws {
        defer { resetHandlerAfterTest() }
        AuthStub.handler.withLock { handler in
            handler = { _ in
                (200, ["set-auth-token": "late-token"], Data(#"{"token":"raw"}"#.utf8))
            }
        }
        let (flow, credentials) = try makeFlow()

        await #expect(throws: AuthError.superseded) {
            _ = try await flow.signInWithGoogle { url in
                await credentials.invalidate()
                let components = try #require(
                    URLComponents(url: url, resolvingAgainstBaseURL: false))
                let state = try #require(
                    components.queryItems?.first(where: { $0.name == "state" })?.value)
                return try googleCallback(identifier: "transfer-identifier", state: state)
            }
        }

        #expect(await credentials.current() == nil)
    }

    @Test func googleSignInRejectsMalformedCallback() async throws {
        defer { resetHandlerAfterTest() }
        let (flow, credentials) = try makeFlow()

        await #expect(throws: AuthError.invalidCallback) {
            _ = try await flow.signInWithGoogle { _ in
                URL(string: "cubby://auth/callback#token=not-json")!
            }
        }

        #expect(await credentials.current() == nil)
    }

    @Test func signOutClearsTheCredentialOnSuccess() async throws {
        defer { resetHandlerAfterTest() }
        AuthStub.handler.withLock { handler in
            handler = { request in
                #expect(request.url?.path() == "/api/auth/sign-out")
                #expect(request.value(forHTTPHeaderField: "Origin") == "cubby-mobile://")
                #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer tok")
                return (200, [:], Data("{}".utf8))
            }
        }
        let (flow, credentials) = try makeFlow(credential: .bearer("tok"))
        try await flow.signOut()
        #expect(await credentials.current() == nil)
    }

    @Test func signOutClearsTheSameLoginAfterItsBearerRotates() async throws {
        let host = "cubby.example"
        let url = try #require(URL(string: "https://cubby.example"))
        let store = InMemorySessionTokenStore()
        let credentials = CredentialProvider(host: host, store: store)
        try await credentials.set(.bearer("first"))
        let rotation = await credentials.requestState()
        let gate = Gate()
        let session = StubURLProtocol<AuthFlowTests>.session { _ in
            try await gate.pass()
            return StubResponse(200, Data("{}".utf8))
        }
        let flow = AuthFlow(baseURL: url, credentials: credentials, session: session)

        let signOut = Task { try await flow.signOut() }
        await gate.arrivals()
        defer { gate.open() }
        await credentials.processResponse(
            for: rotation, status: 200, setAuthToken: "rotated", setCookieHeaders: [], responseURL: url)
        #expect(await credentials.current() == .bearer("rotated"))
        gate.open()
        try await signOut.value
        #expect(await credentials.current() == nil)
        #expect(try store.loadState(for: host) == nil)
    }

    @Test func signOutClearsTheCredentialEvenOnServerError() async throws {
        defer { resetHandlerAfterTest() }
        AuthStub.handler.withLock { handler in
            handler = { _ in (500, [:], Data("{}".utf8)) }
        }
        let (flow, credentials) = try makeFlow(credential: .bearer("tok"))
        await #expect(throws: AuthError.self) {
            try await flow.signOut()
        }
        #expect(await credentials.current() == nil)
    }

    /// A sign-out that was already under way must not sign out whoever signed in meanwhile.
    @Test func signOutLeavesALaterLoginAlone() async throws {
        defer { resetHandlerAfterTest() }
        AuthStub.handler.withLock { handler in
            handler = { _ in
                Issue.record("A superseded sign-out reached the server")
                return (200, [:], Data("{}".utf8))
            }
        }
        let (flow, credentials) = try makeFlow(credential: .bearer("tok"))
        let login = await credentials.requestState()
        try await credentials.set(.bearer("tok"))
        await #expect(throws: AuthError.superseded) { try await flow.signOut(login) }
        #expect(await credentials.current() == .bearer("tok"))
    }

    /// Only a refusal of the current credential ends the login: not one of an earlier login, and
    /// not one of a request that carried no credential.
    @Test func onlyTheCurrentCredentialsRefusalEndsTheLogin() async throws {
        let store = InMemorySessionTokenStore()
        let credentials = CredentialProvider(host: "refusal.invalid", store: store)
        let url = URL(string: "https://refusal.invalid")!
        func refuse(_ request: CredentialProvider.RequestState) async {
            await credentials.processResponse(
                for: request, status: 401, setAuthToken: nil, setCookieHeaders: [], responseURL: url)
        }
        let anonymous = await credentials.requestState()
        await refuse(anonymous)
        #expect(
            try await credentials.completeSignIn(
                .bearer("one"), for: anonymous, setCookieHeaders: [], responseURL: url))
        let first = await credentials.requestState()
        let hosted = await credentials.authenticationRevision()
        try await credentials.set(.bearer("two"))
        await refuse(first)
        await credentials.expire(revision: hosted)
        #expect(await credentials.current() == .bearer("two"))

        await refuse(await credentials.requestState())
        #expect(await credentials.current() == nil)
        var expirations = credentials.expirations.makeAsyncIterator()
        #expect(await expirations.next() == credentials.authenticationRevision())
    }

    /// A failed local save during bearer rotation preserves the rotated token in memory and retries
    /// persisting it once the store recovers, without losing the rotation across subsequent reads.
    @Test func rotationPreservesMemoryAndRetriesPersistenceAfterStoreFailure() async throws {
        let store = FlakySessionTokenStore()
        try store.save(.bearer("initial"), for: "cubby.example")
        let credentials = CredentialProvider(host: "cubby.example", store: store)
        let url = try #require(URL(string: "https://cubby.example"))
        let request = await credentials.requestState()

        store.failSave = true
        await credentials.processResponse(
            for: request, status: 200, setAuthToken: "rotated", setCookieHeaders: [], responseURL: url)
        #expect(await credentials.current() == .bearer("rotated"))
        #expect(try store.load(for: "cubby.example") == .bearer("initial"))

        store.failSave = false
        #expect(await credentials.current() == .bearer("rotated"))
        #expect(try store.load(for: "cubby.example") == .bearer("rotated"))
    }

    /// Explicit sign-out invalidation ends the in-memory login, surfaces a failing store clear, and
    /// retries clearing on subsequent reads; a 401 expiry also retries local clearing once the
    /// store recovers.
    @Test func failedStoreClearEndsMemoryPropagatesSignOutAndRetriesOnRecovery() async throws {
        let store = FlakySessionTokenStore()
        try store.save(.bearer("active"), for: "cubby.example")
        let credentials = CredentialProvider(host: "cubby.example", store: store)
        let login = await credentials.requestState()

        store.failClear = true
        await #expect(throws: FlakySessionTokenStore.StoreFailure.self) {
            try await credentials.invalidate(for: login)
        }
        #expect(await credentials.current() == nil)
        #expect(try store.load(for: "cubby.example") == .bearer("active"))

        store.failClear = false
        #expect(await credentials.current() == nil)
        #expect(try store.load(for: "cubby.example") == nil)

        try await credentials.set(.bearer("second"))
        let activeRequest = await credentials.requestState()
        let url = try #require(URL(string: "https://cubby.example"))
        store.failClear = true
        await credentials.processResponse(
            for: activeRequest, status: 401, setAuthToken: nil, setCookieHeaders: [], responseURL: url)
        #expect(await credentials.current() == nil)
        #expect(try store.load(for: "cubby.example") == .bearer("second"))

        store.failClear = false
        #expect(await credentials.current() == nil)
        #expect(try store.load(for: "cubby.example") == nil)
    }
}

private final class FlakySessionTokenStore: SessionTokenStore, Sendable {
    enum StoreFailure: Error { case unavailable }

    private struct State: Sendable {
        var states: [String: CubbyAuthState] = [:]
        var failSave = false
        var failClear = false
    }

    private let state = Mutex(State())

    var failSave: Bool {
        get { state.withLock { $0.failSave } }
        set { state.withLock { $0.failSave = newValue } }
    }

    var failClear: Bool {
        get { state.withLock { $0.failClear } }
        set { state.withLock { $0.failClear = newValue } }
    }

    func loadState(for host: String) throws -> CubbyAuthState? {
        state.withLock { $0.states[host] }
    }

    func saveState(_ authState: CubbyAuthState, for host: String) throws {
        try state.withLock { state in
            if state.failSave { throw StoreFailure.unavailable }
            state.states[host] = authState
        }
    }

    func clear(for host: String) throws {
        try state.withLock { state in
            if state.failClear { throw StoreFailure.unavailable }
            state.states.removeValue(forKey: host)
        }
    }
}
