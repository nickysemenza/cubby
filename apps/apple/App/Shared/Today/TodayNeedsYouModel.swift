import CubbyKit
import Foundation
import Network
import Observation

/// Today's Needs you: the server's `today.needsYou` report, shown in its order. The model pages
/// and filters by kind; it never reorders, merges or counts rows itself. A refresh failure keeps
/// the loaded rows.
@MainActor
@Observable
final class TodayNeedsYouModel {
    private(set) var rows: TodaySectionState<[TodayRow]> = .loading
    /// Per-kind totals after member filtering, before the kind filter; drives the filter menu.
    private(set) var counts: [String: Int] = [:]
    private(set) var nextCursor: String?
    private(set) var kind: TodayKind?
    private(set) var isLoading = false
    private(set) var isLoadingMore = false
    private(set) var refreshError: String?
    private(set) var actionError: String?
    private(set) var busyRowID: String?

    private let client: CubbyClient?
    private var generation = 0
    private var request: Task<Void, Never>?

    init(client: CubbyClient) {
        self.client = client
    }

    /// A fixed report for previews; every request is inert.
    init(
        preview output: OutputTodayNeedsYouPage?, failure: String? = nil, actionError: String? = nil,
        kind: TodayKind? = nil
    ) {
        client = nil
        self.kind = kind
        self.actionError = actionError
        if let output {
            rows = .loaded(output.rows)
            counts = output.counts
            nextCursor = output.nextCursor
            refreshError = failure
        } else if let failure {
            rows = .failed(failure)
        }
    }

    /// The kinds the filter menu offers: those with rows, in the contract's order.
    var kinds: [(kind: TodayKind, count: Int)] {
        TodayKind.allCases.compactMap { kind in
            guard let count = counts[kind.rawValue], count > 0 else { return nil }
            return (kind, count)
        }
    }

    var total: Int { counts.values.reduce(0, +) }

    /// Reloads from the first page, covering as many rows as are showing (within one page's cap).
    func refresh() async {
        guard let client else { return }
        request?.cancel()
        generation += 1
        let generation = generation
        isLoading = true
        refreshError = nil
        let retained = loadedRows
        let kind = kind
        let limit = retained.map { min(50, max(30, $0.count)) }
        let request = Task { [weak self] in
            do {
                let page = try await client.todayNeedsYou(kind: kind, limit: limit)
                try Task.checkCancellation()
                guard let self, generation == self.generation else { return }
                self.rows = .loaded(page.rows)
                self.counts = page.counts
                self.nextCursor = page.nextCursor
            } catch is CancellationError {
                // A newer refresh owns the report.
            } catch {
                guard let self, generation == self.generation else { return }
                let message = error.userMessage
                if let retained {
                    self.refreshError = message
                    self.rows = .loaded(retained)
                } else {
                    self.rows = .failed(message)
                }
                Diagnostics.report(error, context: "today.needsYou")
            }
        }
        self.request = request
        await request.value
        guard generation == self.generation else { return }
        self.request = nil
        isLoading = false
    }

    func loadMore() async {
        guard let client, let cursor = nextCursor, let loaded = loadedRows, !isLoadingMore, !isLoading
        else { return }
        let generation = generation
        isLoadingMore = true
        defer { isLoadingMore = false }
        do {
            let page = try await client.todayNeedsYou(kind: kind, cursor: cursor)
            guard generation == self.generation else { return }
            let known = Set(loaded.map(\.id))
            rows = .loaded(loaded + page.rows.filter { !known.contains($0.id) })
            counts = page.counts
            nextCursor = page.nextCursor
        } catch {
            guard generation == self.generation else { return }
            refreshError = error.userMessage
            Diagnostics.report(error, context: "today.needsYou.more")
        }
    }

    func show(_ kind: TodayKind?) async {
        guard kind != self.kind else { return }
        self.kind = kind
        rows = .loading
        nextCursor = nil
        await refresh()
    }

    /// Runs a row's write. On success the row leaves at once and the changed entity kinds come
    /// back for the caller to announce; nil means the write was refused (`actionError`) and the
    /// report has been reloaded.
    func perform(_ write: TodayRowWrite, on row: TodayRow) async -> Set<EntityKey>? {
        guard let client, busyRowID == nil else { return nil }
        busyRowID = row.id
        actionError = nil
        defer { busyRowID = nil }
        do {
            let changed = try await client.perform(write)
            if let loaded = loadedRows { rows = .loaded(loaded.filter { $0.id != row.id }) }
            return changed
        } catch {
            actionError = error.userMessage
            Diagnostics.report(error, context: "today.needsYou.write")
            await refresh()
            return nil
        }
    }

    /// Runs `action` each time the network returns after an outage, until cancelled.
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

    private var loadedRows: [TodayRow]? {
        if case .loaded(let value) = rows { return value }
        return nil
    }
}
