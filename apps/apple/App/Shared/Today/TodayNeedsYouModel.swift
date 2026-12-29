import CubbyAppCore
import CubbyAppServices
import CubbyKit
import Foundation
import Network
import Observation

@MainActor
@Observable
final class TodayNeedsYouModel {
    enum Scope { case today, work }

    private(set) var digest: NeedsYouListResponse? {
        didSet { if domain == nil, let digest { householdBadgeCount = digest.badgeCount } }
    }
    private(set) var groups: [NeedsYouListResponseGroupsItem] = []
    /// The one domain Work's queue is narrowed to; every count then covers only that domain.
    private(set) var domain: NeedsYouDomainFilter?
    private(set) var error: String?
    private(set) var isRefreshing = false
    /// Where the next page starts, always whole pages on: the server drops a group it can't show
    /// from its page, so a short page doesn't mean the last one.
    private(set) var nextOffset = 0
    private(set) var hasMore = false
    private var loadingMore = false
    @ObservationIgnored private(set) var revision = 0
    private let client: CubbyClient
    private let scope: Scope
    private static let pageSize = 50

    init(client: CubbyClient, scope: Scope = .today) {
        self.client = client
        self.scope = scope
    }

    /// Open alerts in the shown domain: the only count a heading badge may show. Missing facts
    /// stay quiet and never raise it.
    var badgeCount: Int? { digest?.badgeCount }
    /// Alerts across every domain, for the Work tab and Mac sidebar. While one domain is shown,
    /// each refresh reads it separately, so the app badge never takes the narrowed count.
    private(set) var householdBadgeCount: Int?

    var showsAlertsOrStatus: Bool { digest == nil || error != nil || (badgeCount ?? 0) > 0 }
    var hasMissingFacts: Bool { (digest?.missingFactCount ?? 0) > 0 }

    func apply(_ result: Result<NeedsYouListResponse, any Error>) {
        revision += 1
        isRefreshing = false
        loadingMore = false
        switch result {
        case .success(let page):
            digest = page
            groups = page.groups
            error = nil
        case .failure(let error):
            guard !error.isCancellation else { return }
            report(error)
        }
    }

    func show(_ domain: NeedsYouDomainFilter?) async {
        guard domain != self.domain else { return }
        self.domain = domain
        digest = nil
        groups = []
        nextOffset = 0
        hasMore = false
        error = nil
        await refresh()
    }

    func refresh() async {
        revision += 1
        let activeRevision = revision
        await refreshQueue(activeRevision)
        guard domain != nil, revision == activeRevision else { return }
        do {
            let household = try await client.todayNeedsYou()
            guard revision == activeRevision else { return }
            householdBadgeCount = household.badgeCount
        } catch {
            // The queue on screen is unaffected; the badge keeps its last household count.
            guard !error.isCancellation else { return }
            Diagnostics.report(error, context: "machinery.needsYou.householdBadge")
        }
    }

    private func refreshQueue(_ activeRevision: Int) async {
        isRefreshing = true
        loadingMore = false
        defer { if revision == activeRevision { isRefreshing = false } }
        do {
            if scope == .today {
                let page = try await client.todayNeedsYou()
                try Task.checkCancellation()
                guard revision == activeRevision else { return }
                digest = page
                groups = page.groups
            } else {
                // Start at zero after an answer. Removing an earlier group shifts all later offsets.
                let prefixEnd = max(Self.pageSize, nextOffset)
                var offset = Self.pageSize
                var page = try await client.needsYouGroups(
                    limit: Self.pageSize, offset: 0, domain: domain)
                var prefix = page.groups
                while offset < prefixEnd, offset < page.clusterCount {
                    try Task.checkCancellation()
                    guard revision == activeRevision else { return }
                    page = try await client.needsYouGroups(
                        limit: Self.pageSize, offset: offset, domain: domain)
                    prefix.append(contentsOf: page.groups)
                    offset += Self.pageSize
                }
                try Task.checkCancellation()
                guard revision == activeRevision else { return }
                digest = page
                groups = Self.uniqueGroups(prefix)
                nextOffset = offset
                hasMore = nextOffset < page.clusterCount
            }
            error = nil
        } catch is CancellationError {
            return
        } catch {
            guard revision == activeRevision else { return }
            report(error)
        }
    }

    func loadMore() async {
        guard hasMore, !isRefreshing, !loadingMore, error == nil else { return }
        let activeRevision = revision
        loadingMore = true
        defer { if revision == activeRevision { loadingMore = false } }
        do {
            let page = try await client.needsYouGroups(
                limit: Self.pageSize, offset: nextOffset, domain: domain)
            try Task.checkCancellation()
            guard revision == activeRevision else { return }
            digest = page
            groups = Self.uniqueGroups(groups + page.groups)
            nextOffset += Self.pageSize
            hasMore = nextOffset < page.clusterCount
        } catch is CancellationError {
            return
        } catch {
            guard revision == activeRevision else { return }
            report(error)
        }
    }

    private static func uniqueGroups(_ groups: [NeedsYouListResponseGroupsItem])
        -> [NeedsYouListResponseGroupsItem]
    {
        var seen = Set<String>()
        return groups.filter { seen.insert($0.clusterKey).inserted }
    }

    private func report(_ error: any Error) {
        self.error = error.userMessage
        Diagnostics.report(error, context: "machinery.needsYou")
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
