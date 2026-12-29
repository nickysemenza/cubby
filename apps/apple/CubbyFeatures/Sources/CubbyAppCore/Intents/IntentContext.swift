import AppIntents
import CubbyKit
import Foundation

/// How an intent reaches the running app. Intents run in-process, so the client and navigator
/// are the app's own; `AppModel.active` is set once in `CubbyApp.init`.
package nonisolated enum IntentContext {
    package enum Failure: LocalizedError {
        case signedOut
        case notFound(String)

        package var errorDescription: String? {
            switch self {
            case .signedOut: "Sign in to Cubby first."
            case .notFound(let what): "Cubby has no \(what)."
            }
        }
    }

    package static func client() async throws -> CubbyClient {
        let client = await MainActor.run { () -> CubbyClient? in
            guard let model = AppModel.active, model.phase != .signedOut else { return nil }
            return model.client
        }
        guard let client else {
            throw Failure.signedOut
        }
        return client
    }

    @MainActor
    package static func open(_ link: CubbyLink) {
        AppModel.active?.navigator.open(link)
    }

    /// Opens the Search tab with `query` prefilled — an intent's fallback when a code or a name
    /// doesn't resolve to exactly one entity. `SearchView` takes the pending query once, so a
    /// relaunch does not repeat it.
    @MainActor
    package static func openSearch(prefilling query: String) {
        guard let navigator = AppModel.active?.navigator else { return }
        navigator.pendingSearchQuery = query
        navigator.open(.search)
    }
}

/// The last few entities an intent touched, so Shortcuts can offer them before the user types.
package nonisolated enum RecentEntities {
    private static let key = "cubby.intents.recent"
    package static let limit = 10

    package static func ids() -> [String] {
        UserDefaults.standard.stringArray(forKey: key) ?? []
    }

    package static func record(_ id: String) {
        var ids = ids().filter { $0 != id }
        ids.insert(id, at: 0)
        UserDefaults.standard.set(Array(ids.prefix(limit)), forKey: key)
    }
}
