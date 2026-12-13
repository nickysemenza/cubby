import CubbyAppCore
import CubbyAppServices
import CubbyKit
import Foundation
import Network
import Observation

@MainActor
@Observable
final class TodayNeedsYouModel {
    private(set) var digest: NeedsYouListResponse?
    private(set) var error: String?
    private var loading = false
    private let client: CubbyClient

    init(client: CubbyClient) { self.client = client }

    /// Open alerts: the only count a badge (Today heading, Work tab, Mac sidebar) may show.
    /// Missing facts stay quiet and never raise it.
    var badgeCount: Int? { digest?.badgeCount }

    var showsAlertsOrStatus: Bool { digest == nil || error != nil || (badgeCount ?? 0) > 0 }
    var hasMissingFacts: Bool { digest?.missingFactGroups.isEmpty == false }

    func refresh() async {
        guard !loading else { return }
        loading = true
        defer { loading = false }
        do {
            digest = try await client.todayNeedsYou()
            error = nil
        } catch is CancellationError {
            return
        } catch {
            self.error = error.localizedDescription
            Diagnostics.report(error, context: "machinery.needsYou")
        }
    }

    /// Runs `action` each time the network comes back after an outage. The caller scopes
    /// this to an active scene; cancelling the task stops the monitor.
    static func onReconnect(_ action: () async -> Void) async {
        var offline = false
        for await path in NWPathMonitor() {
            if path.status != .satisfied {
                offline = true
            } else if offline {
                offline = false
                await action()
            }
        }
    }
}
