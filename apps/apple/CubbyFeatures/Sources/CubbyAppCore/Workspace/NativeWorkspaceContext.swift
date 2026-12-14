import CryptoKit
import CubbyKit
import Foundation
import WebKit

/// A hosted web workspace (`HostedWorkspaceHost`) that sign-out and a server switch stop.
@MainActor
package protocol HostedWorkspaceSession: AnyObject {
    func stop()
}

@MainActor
package final class NativeWorkspaceContext {
    private var hosts: [ObjectIdentifier: any HostedWorkspaceSession] = [:]
    /// Drops the signed-in identity from the persistent WebKit stores. `AppModel.preview` replaces
    /// it so previews and tests never touch the app's real browser data.
    package var forgetBrowserIdentity: @MainActor () async -> Void = {
        await NativeWorkspaceBrowserData.forgetIdentity()
    }
    package func register(_ host: any HostedWorkspaceSession) { hosts[ObjectIdentifier(host)] = host }
    package func release(_ host: any HostedWorkspaceSession) { hosts[ObjectIdentifier(host)] = nil }
    /// Sign-out and a server switch: stop every workspace and drop the signed-in identity (cookies
    /// and page storage) from every persistent workspace store, keeping only the code caches that
    /// make the next open fast.
    package func reset() {
        let active = Array(hosts.values)
        hosts.removeAll()
        for host in active { host.stop() }
        Task { [forgetBrowserIdentity] in await forgetBrowserIdentity() }
    }
}

/// One persistent `WKWebsiteDataStore` per Cubby host. A non-persistent store cold-booted Work and
/// Graph on every open (6–9s re-downloading and compiling the web bundle); the persistent one
/// keeps the HTTP, fetch and service-worker caches. Identity never carries over: each bootstrap
/// clears the store's cookies before setting the current credential's, and `reset()` (sign-out,
/// server switch) clears cookies and page storage from every store.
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
