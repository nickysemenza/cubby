import CubbyAppServices
import CubbyKit
import Foundation
import Observation

/// Row counts from `dashboard.counts`, loaded once per host. `nil` while loading or on
/// failure, so a Browse row shows nothing on the right rather than a stale or fabricated number.
@Observable
package final class BrowseCountsModel {
    package private(set) var counts: EntityCounts?
    private var requestedHost: String?

    package init() {}

    package func load(client: CubbyClient, host: String, force: Bool = false) async {
        guard force || requestedHost != host else { return }
        requestedHost = host
        do {
            let loaded = try await client.entityCounts()
            guard requestedHost == host else { return }
            counts = loaded
        } catch {
            guard requestedHost == host else { return }
            requestedHost = nil
            counts = nil
            Diagnostics.report(error, context: "browse.counts")
        }
    }

    package func count(for key: EntityKey) -> Int? {
        counts?.count(for: key)
    }
}
