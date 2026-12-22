import CryptoKit
import CubbyAppServices
import CubbyKit
import Foundation
import WebKit

/// A hosted web workspace (`HostedWorkspaceHost`) that sign-out and a server switch stop.
@MainActor
package protocol HostedWorkspaceSession: AnyObject {
    func stop()
    /// Something outside this workspace wrote `keys`.
    func entitiesChanged(_ keys: Set<EntityKey>)
}

/// Owns what every hosted workspace shares: the one browser session, and the reset that ends it.
@MainActor
@Observable
package final class NativeWorkspaceContext {
    /// One bootstrapped browser session. A host that gets a 401 hands its lease back, so of several
    /// hosts holding the same dead session only the first forces a new one.
    package struct Lease: Equatable {
        private let id = UUID()
        package init() {}
    }

    package typealias Bootstrap =
        @MainActor (
            _ baseURL: URL, _ credentials: CredentialProvider, _ observer: (any RequestObserver)?,
            _ revision: Int
        ) async throws -> [HTTPCookie]

    /// Whose cookies the browser holds.
    private struct Identity: Equatable {
        let baseURL: URL
        let credentials: CredentialProvider
        let revision: Int

        static func == (lhs: Self, rhs: Self) -> Bool {
            lhs.baseURL == rhs.baseURL && lhs.credentials === rhs.credentials && lhs.revision == rhs.revision
        }
    }

    /// Bumped by every reset, so a workspace still on screen knows to open again.
    package private(set) var identityGeneration = 0
    /// `AppModel.preview` replaces this so previews and tests never touch real browser data.
    @ObservationIgnored package var browser = NativeWorkspaceBrowser.live
    @ObservationIgnored package var bootstrap: Bootstrap = { baseURL, credentials, observer, revision in
        try await NativeWorkspaceSession.bootstrap(
            baseURL: baseURL, credentials: credentials,
            identity: ClientIdentity.currentApp(
                product: "cubby-apple", installationID: AppInstallationID.current),
            observer: observer, expectedRevision: revision)
    }
    @ObservationIgnored private var hosts: [ObjectIdentifier: any HostedWorkspaceSession] = [:]
    @ObservationIgnored private var installed: Identity?
    @ObservationIgnored private var valid: (lease: Lease, expires: Date)?
    @ObservationIgnored private var flight: (identity: Identity, task: Task<Lease, any Error>)?
    @ObservationIgnored private var forgetting: Task<Void, Never>?

    package init() {}

    package func register(_ host: any HostedWorkspaceSession) { hosts[ObjectIdentifier(host)] = host }
    package func release(_ host: any HostedWorkspaceSession) { hosts[ObjectIdentifier(host)] = nil }

    package func entitiesChanged(_ keys: Set<EntityKey>, from origin: (any HostedWorkspaceSession)?) {
        for host in Array(hosts.values) where host !== origin { host.entitiesChanged(keys) }
    }

    /// The browser session for this account, bootstrapped once and shared. Reused until it expires,
    /// a host reports it dead, or the credential changes; concurrent callers join one request.
    package func session(
        baseURL: URL, credentials: CredentialProvider, observer: (any RequestObserver)?
    ) async throws -> Lease {
        let identity = Identity(
            baseURL: baseURL, credentials: credentials,
            revision: await credentials.authenticationRevision())
        // The previous account's cookies and storage must go before this one's arrive.
        if let installed, installed != identity { reset() }
        while let current = forgetting {
            await current.value
            if forgetting == current { forgetting = nil }
        }
        try Task.checkCancellation()
        guard await credentials.authenticationRevision() == identity.revision else {
            throw CancellationError()
        }
        if installed == identity, let valid, valid.expires > Date.now.addingTimeInterval(60) {
            return valid.lease
        }
        if let flight, flight.identity == identity { return try await flight.task.value }
        let superseded = flight?.task
        superseded?.cancel()
        let task = Task {
            _ = await superseded?.result
            return try await establish(identity, observer: observer)
        }
        flight = (identity, task)
        defer { if flight?.task == task { flight = nil } }
        return try await task.value
    }

    /// The server refused this lease's cookies.
    package func invalidate(_ lease: Lease) {
        if valid?.lease == lease { valid = nil }
    }

    private func establish(_ identity: Identity, observer: (any RequestObserver)?) async throws -> Lease {
        // Cookies an earlier launch left behind. Renewing a session keeps them, because another
        // workspace may be mid-request; the new ones overwrite them by name.
        if installed == nil { await browser.clearCookies(identity.baseURL) }
        do {
            let cookies = try await bootstrap(
                identity.baseURL, identity.credentials, observer, identity.revision)
            for cookie in cookies {
                try await requireCurrent(identity)
                installed = identity
                await browser.setCookie(cookie, identity.baseURL)
            }
            try await requireCurrent(identity)
            let lease = Lease()
            valid = (lease, cookies.compactMap(\.expiresDate).min() ?? .distantFuture)
            return lease
        } catch {
            // `reset` cancels this and then clears the browser itself, after it ends.
            try Task.checkCancellation()
            if error is CancellationError { reset() }
            throw error
        }
    }

    /// A late response may not revive a signed-out account.
    private func requireCurrent(_ identity: Identity) async throws {
        let revision = await identity.credentials.authenticationRevision()
        try Task.checkCancellation()
        guard revision == identity.revision else { throw CancellationError() }
    }

    /// Sign-out, a server switch and a changed credential: stop every workspace and drop the
    /// signed-in identity (cookies and page storage) from every persistent workspace store, keeping
    /// only the code caches that make the next open fast. The next `session` waits for this.
    package func reset() {
        let active = Array(hosts.values)
        hosts.removeAll()
        for host in active { host.stop() }
        let pending = flight?.task
        pending?.cancel()
        flight = nil
        valid = nil
        installed = nil
        let earlier = forgetting
        forgetting = Task { [browser] in
            await earlier?.value
            _ = await pending?.result
            await browser.forgetIdentity()
        }
        identityGeneration += 1
    }
}

/// The browser-data writes a session makes.
package struct NativeWorkspaceBrowser {
    package var clearCookies: @MainActor (URL) async -> Void
    package var setCookie: @MainActor (HTTPCookie, URL) async -> Void
    package var forgetIdentity: @MainActor () async -> Void

    package init(
        clearCookies: @escaping @MainActor (URL) async -> Void,
        setCookie: @escaping @MainActor (HTTPCookie, URL) async -> Void,
        forgetIdentity: @escaping @MainActor () async -> Void
    ) {
        self.clearCookies = clearCookies
        self.setCookie = setCookie
        self.forgetIdentity = forgetIdentity
    }

    package static let live = Self(
        clearCookies: {
            await NativeWorkspaceBrowserData.store(for: $0)
                .removeData(ofTypes: [WKWebsiteDataTypeCookies], modifiedSince: .distantPast)
        },
        setCookie: { cookie, baseURL in
            await NativeWorkspaceBrowserData.store(for: baseURL).httpCookieStore.setCookie(cookie)
        },
        forgetIdentity: { await NativeWorkspaceBrowserData.forgetIdentity() })
    package static let inert = Self(clearCookies: { _ in }, setCookie: { _, _ in }, forgetIdentity: {})
}

/// One persistent `WKWebsiteDataStore` per Cubby host. A non-persistent store cold-booted Work and
/// Graph on every open (6–9s re-downloading and compiling the web bundle); the persistent one
/// keeps the HTTP, fetch and service-worker caches. Closing a workspace removes nothing from it,
/// because other workspaces share it. Identity never carries over: `NativeWorkspaceContext.reset()`
/// (sign-out, server switch, changed credential) clears cookies and page storage from every store.
@MainActor
package enum NativeWorkspaceBrowserData {
    private static var stores: [UUID: WKWebsiteDataStore] = [:]

    /// The signed-in identity and page data, removed on sign-out; caches of the web bundle stay.
    package static let identityTypes: Set<String> = WKWebsiteDataStore.allWebsiteDataTypes().subtracting([
        WKWebsiteDataTypeDiskCache, WKWebsiteDataTypeMemoryCache, WKWebsiteDataTypeFetchCache,
        WKWebsiteDataTypeServiceWorkerRegistrations,
    ])

    package static func store(for baseURL: URL) -> WKWebsiteDataStore {
        let id = identifier(host: CubbyBaseURL.host(of: baseURL))
        if let store = stores[id] { return store }
        let store = WKWebsiteDataStore(forIdentifier: id)
        stores[id] = store
        return store
    }

    /// A stable, name-based UUID (version 5 layout over SHA-256) for a host.
    package static func identifier(host: String) -> UUID {
        var bytes = Array(SHA256.hash(data: Data("cubby.workspace|\(host)".utf8)).prefix(16))
        bytes[6] = (bytes[6] & 0x0F) | 0x50
        bytes[8] = (bytes[8] & 0x3F) | 0x80
        return UUID(
            uuid: (
                bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
                bytes[8], bytes[9], bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]
            ))
    }

    package static func forgetIdentity() async {
        // On a cold sign-out, enumerating identifiers before WebKit initializes its main run
        // loop crashes in WebsiteDataStoreIO. Initialize it without clearing the default store.
        _ = WKWebsiteDataStore.default()
        for id in await WKWebsiteDataStore.allDataStoreIdentifiers {
            let store = stores[id] ?? WKWebsiteDataStore(forIdentifier: id)
            await store.removeData(ofTypes: identityTypes, modifiedSince: .distantPast)
        }
    }
}
