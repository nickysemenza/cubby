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

    private(set) var digest: NeedsYouListResponse?
    private(set) var groups: [NeedsYouListResponseGroupsItem] = []
    private(set) var error: String?
    private(set) var isRefreshing = false
    private(set) var nextOffset = 0
    private(set) var hasMore = false
    private var loadingMore = false
    private var revision = 0
    private let client: CubbyClient
    private let scope: Scope
    private static let pageSize = 50

    init(client: CubbyClient, scope: Scope = .today) {
        self.client = client
        self.scope = scope
    }

    /// Open alerts: the only count a badge (Today heading, Work tab, Mac sidebar) may show.
    /// Missing facts stay quiet and never raise it.
    var badgeCount: Int? { digest?.badgeCount }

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

    func refresh() async {
        isRefreshing = true
        revision += 1
        let activeRevision = revision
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
                let prefixCount = max(Self.pageSize, nextOffset)
                var page = try await client.needsYouGroups(limit: Self.pageSize, offset: 0)
                var prefix = page.groups
                while prefix.count < prefixCount, Self.hasNextPage(page, offset: prefix.count) {
                    try Task.checkCancellation()
                    guard revision == activeRevision else { return }
                    page = try await client.needsYouGroups(limit: Self.pageSize, offset: prefix.count)
                    prefix.append(contentsOf: page.groups)
                }
                try Task.checkCancellation()
                guard revision == activeRevision else { return }
                digest = page
                groups = Self.uniqueGroups(prefix)
                nextOffset = prefix.count
                hasMore = Self.hasNextPage(page, offset: nextOffset)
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
            let page = try await client.needsYouGroups(limit: Self.pageSize, offset: nextOffset)
            try Task.checkCancellation()
            guard revision == activeRevision else { return }
            digest = page
            groups = Self.uniqueGroups(groups + page.groups)
            nextOffset += page.groups.count
            hasMore = Self.hasNextPage(page, offset: nextOffset)
        } catch is CancellationError {
            return
        } catch {
            guard revision == activeRevision else { return }
            report(error)
        }
    }

    private static func hasNextPage(_ page: NeedsYouListResponse, offset: Int) -> Bool {
        page.groups.count == pageSize && offset < page.clusterCount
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
