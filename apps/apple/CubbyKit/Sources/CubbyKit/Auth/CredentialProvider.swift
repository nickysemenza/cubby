import Foundation
import OSLog

/// The single owner of "which credential goes on the next request" for one base URL.
///
/// Reads through to the `SessionTokenStore` once, then serves the cached value; `set` and
/// `invalidate` write through. Each outbound request captures a state snapshot, and a response
/// may affect authentication only while that snapshot remains current.
public actor CredentialProvider {
    public let host: String
    private let store: any SessionTokenStore
    private var cached: CubbyAuthState??
    private var hasUnpersistedState = false
    private static let logger = Logger(subsystem: "Cubby", category: "CredentialProvider")
    private var revision = 0
    /// Counts sign-ins and clears. A rotated bearer is still the same login, unlike `revision`.
    private var login = 0
    /// The revision left behind each time the server refuses the current credential. A consumer
    /// acts on one only while `authenticationRevision()` still matches, so a late refusal never
    /// ends a newer login. Single consumer.
    public nonisolated let expirations: AsyncStream<Int>
    private let expired: AsyncStream<Int>.Continuation

    /// - Parameter host: the Keychain key. Use `CubbyBaseURL.host(of:)` so dev and prod tokens
    ///   never collide.
    public init(host: String, store: any SessionTokenStore) {
        self.host = host
        self.store = store
        (expirations, expired) = AsyncStream.makeStream(bufferingPolicy: .bufferingNewest(1))
    }

    deinit { expired.finish() }

    /// One consistent read of the login: what is stored and the revision it was read at.
    public struct Login: Sendable {
        public let credential: CubbyCredential
        public let accountID: String?
        public let revision: Int
        /// Which sign-in this is. Unlike `revision`, a rotated bearer keeps it.
        public let number: Int
    }

    public func currentLogin() -> Login? {
        currentState().map {
            Login(credential: $0.credential, accountID: $0.accountID, revision: revision, number: login)
        }
    }

    public func current() -> CubbyCredential? {
        currentState()?.credential
    }

    /// Detects account changes even when sign-in reuses the same bearer token.
    public func authenticationRevision() -> Int {
        _ = currentState()
        return revision
    }

    /// The session token the hand-built socket and browser-bridge requests carry; an API key
    /// cannot open them.
    package func bearerToken() throws -> String {
        guard case .bearer(let token) = current(), !token.isEmpty else {
            throw URLError(.userAuthenticationRequired)
        }
        return token
    }

    /// A replayable snapshot captured immediately before a request leaves the client.
    /// A response may change stored authentication only while this snapshot is current.
    public struct RequestState: Sendable {
        package let credential: CubbyCredential?
        package let sessionDataCookies: [String: String]
        fileprivate let revision: Int
        fileprivate let login: Int
    }

    func currentState() -> CubbyAuthState? {
        if let cached {
            if hasUnpersistedState { retryPersistence() }
            return cached
        }
        do {
            let loaded = try store.loadState(for: host)
            cached = .some(loaded)
            return loaded
        } catch {
            // Temporary store failures (such as a locked Keychain) must not cache signed-out.
            Self.logger.error("Could not read the local credential store")
            return nil
        }
    }

    public func requestState() -> RequestState {
        let state = currentState()
        return RequestState(
            credential: state?.credential,
            sessionDataCookies: state?.sessionDataCookies ?? [:],
            revision: revision,
            login: login
        )
    }

    public func set(_ credential: CubbyCredential) throws {
        let state = CubbyAuthState(credential: credential)
        try store.saveState(state, for: host)
        cached = .some(state)
        hasUnpersistedState = false
        revision += 1
        login += 1
    }

    /// Stores a successful interactive sign-in only if nothing changed while it
    /// was in flight. A late sign-in response must not restore a signed-out or
    /// switched account.
    func completeSignIn(
        _ credential: CubbyCredential,
        for request: RequestState,
        setCookieHeaders: [String],
        responseURL: URL
    ) throws -> Bool {
        guard isCurrent(request) else { return false }
        var state = CubbyAuthState(credential: credential)
        Self.applySessionDataCookies(
            setCookieHeaders,
            responseURL: responseURL,
            to: &state
        )
        try store.saveState(state, for: host)
        cached = .some(state)
        hasUnpersistedState = false
        revision += 1
        login += 1
        return true
    }

    /// Atomically applies one response to the credential that sent its request.
    /// Token rotation, signed session-data cookies, and 401 invalidation share
    /// this conditional so an older response cannot overwrite newer auth state.
    func processResponse(
        for request: RequestState,
        status: Int,
        setAuthToken: String?,
        setCookieHeaders: [String],
        responseURL: URL
    ) {
        guard isCurrent(request) else { return }
        if status == 401 {
            // A signed-out request's 401 ends no login, and must not supersede a sign-in in flight.
            guard request.credential != nil else { return }
            endCurrentLogin()
            retryPersistence()
            expired.yield(revision)
            return
        }
        guard var state = currentState(), case .bearer = state.credential else { return }
        let previous = state

        if let setAuthToken, !setAuthToken.isEmpty {
            state.credential = .bearer(setAuthToken)
            if state.credential != previous.credential {
                state.sessionDataCookies = [:]
            }
        }
        Self.applySessionDataCookies(
            setCookieHeaders,
            responseURL: responseURL,
            to: &state
        )
        guard state != previous else { return }
        cached = .some(state)
        hasUnpersistedState = true
        if state.credential != previous.credential { revision += 1 }
        retryPersistence()
    }

    /// Sign-out owns its explicit clear, but only for the request's account.
    func invalidate(for request: RequestState) throws {
        guard isSameLogin(as: request) else { return }
        endCurrentLogin()
        try persistCachedState()
    }

    /// Ends the login read at `revision` after a refusal seen outside the operation transport, such
    /// as a hosted page. Does nothing once the login has changed.
    public func expire(revision: Int) {
        guard self.revision == revision, currentState() != nil else { return }
        endCurrentLogin()
        retryPersistence()
        expired.yield(self.revision)
    }

    /// Whether the login that produced `request` is still signed in, through any token rotation.
    func isSameLogin(as request: RequestState) -> Bool {
        login == request.login && currentState() != nil
    }

    /// Keeps the account a session read named, if that login is still signed in.
    func recordAccount(_ id: String, for request: RequestState) throws {
        guard isSameLogin(as: request), var state = currentState() else { return }
        if state.accountID != id {
            state.accountID = id
            cached = .some(state)
            hasUnpersistedState = true
        }
        try persistCachedState()
    }

    private func isCurrent(_ request: RequestState) -> Bool {
        revision == request.revision && currentState()?.credential == request.credential
    }

    private func endCurrentLogin() {
        cached = .some(nil)
        hasUnpersistedState = true
        revision += 1
        login += 1
    }

    private func persistCachedState() throws {
        guard hasUnpersistedState, let cached else { return }
        if let cached {
            try store.saveState(cached, for: host)
        } else {
            try store.clear(for: host)
        }
        hasUnpersistedState = false
    }

    private func retryPersistence() {
        do {
            try persistCachedState()
        } catch {
            // A request may already have succeeded. Keep using the current login and retry the
            // local write independently, without asking callers to replay the server operation.
            Self.logger.error("Could not persist a local credential change")
        }
    }

    private static func applySessionDataCookies(
        _ headers: [String],
        responseURL: URL,
        to state: inout CubbyAuthState
    ) {
        let now = Date()
        for header in headers {
            let parsed = HTTPCookie.cookies(
                withResponseHeaderFields: ["Set-Cookie": header],
                for: responseURL
            )
            for cookie in parsed where isSessionDataCookieName(cookie.name) {
                if isDeletion(cookie, now: now) {
                    state.sessionDataCookies.removeValue(forKey: cookie.name)
                } else {
                    state.sessionDataCookies[cookie.name] = cookie.value
                }
            }
        }
    }

    private static func isSessionDataCookieName(_ name: String) -> Bool {
        let normalized = name.hasPrefix("__Secure-") ? String(name.dropFirst(9)) : name
        let base = "better-auth.session_data"
        guard normalized == base || normalized.hasPrefix("\(base).") else { return false }
        guard normalized.count > base.count else { return true }
        return normalized.dropFirst(base.count + 1).allSatisfy(\.isNumber)
    }

    private static func isDeletion(_ cookie: HTTPCookie, now: Date) -> Bool {
        if cookie.value.isEmpty { return true }
        if let maximumAge = cookie.properties?[.maximumAge],
            (Int(String(describing: maximumAge)) ?? 1) <= 0
        {
            return true
        }
        return cookie.expiresDate.map { $0 <= now } ?? false
    }

    public func invalidate() {
        endCurrentLogin()
        retryPersistence()
    }
}

public enum CubbyBaseURL {
    /// `host:port` for a non-default port, so `localhost:3000` and `localhost:8787` stay distinct.
    /// The scheme's default port is omitted, so one origin has one token however it is spelled.
    public static func host(of url: URL) -> String {
        let host = url.host() ?? "unknown"
        guard let port = url.port, port != defaultPort(forScheme: url.scheme) else { return host }
        return "\(host):\(port)"
    }

    /// The port a URL without an explicit port uses for `scheme`.
    public static func defaultPort(forScheme scheme: String?) -> Int? {
        switch scheme?.lowercased() {
        case "https": 443
        case "http": 80
        default: nil
        }
    }
}
