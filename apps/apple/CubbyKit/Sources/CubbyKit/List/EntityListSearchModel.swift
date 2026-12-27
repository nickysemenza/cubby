import Foundation
import Observation

/// The state machine shared by every native entity-list search surface.
///
/// This model deliberately knows nothing about an entity, its filters, or its row projection.
/// Callers provide one loader that composes those concerns on the server. Keeping the loader at
/// this boundary also makes debounce, cancellation, and stale-result behavior testable without a
/// network client or a clock that actually waits.
@MainActor
@Observable
public final class EntityListSearchModel {
    public enum Phase: Equatable, Sendable {
        case idle
        case debouncing
        case loading
        case loaded
        case failed(String)
    }

    public typealias PageLoader =
        @Sendable (_ query: String, _ page: Int) async throws
        -> ListPage<EntityRow>
    public typealias Sleeper = @Sendable (_ nanoseconds: UInt64) async throws -> Void

    public private(set) var query = ""
    private var coreRows: [EntityRow] = []
    public var rows: [EntityRow] { coreRows }
    public private(set) var meta: ListPageMeta?
    public private(set) var page = 1
    public private(set) var phase: Phase = .idle
    public private(set) var refreshError: String?
    public private(set) var nextPageError: String?

    public var hasMore: Bool {
        guard let meta else { return false }
        return meta.hasNextPage
    }

    /// The last loaded totals, held through a reload of the same query; see
    /// `GenericEntityListModel.summaryMeta`.
    public var summaryMeta: ListPageMeta? {
        if case .failed = phase { return nil }
        return refreshError == nil ? meta : nil
    }

    private let debounceNanoseconds: UInt64
    private var loader: PageLoader
    private let sleeper: Sleeper
    private var requestTask: Task<Void, Never>?
    private var requestGeneration = 0
    @ObservationIgnored var onSearchCleared: (() -> Void)?
    @ObservationIgnored private var pendingChange: RowChange?
    @ObservationIgnored private var rereadTask: Task<Void, Never>?
    @ObservationIgnored private var isRefreshing = false

    var hasActiveReread: Bool { rereadTask != nil }

    public init(
        debounceNanoseconds: UInt64 = 250_000_000,
        sleeper: @escaping Sleeper = { nanoseconds in
            try await Task.sleep(nanoseconds: nanoseconds)
        },
        loader: @escaping PageLoader
    ) {
        self.debounceNanoseconds = debounceNanoseconds
        self.sleeper = sleeper
        self.loader = loader
    }

    /// Starts a debounced search. A newer value cancels the old debounce/request; the generation
    /// guard still protects against loaders that do not promptly observe cancellation.
    public func setQuery(_ rawQuery: String) {
        let normalized = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard normalized != query else { return }

        requestTask?.cancel()
        requestTask = nil
        rereadTask?.cancel()
        rereadTask = nil
        isRefreshing = false
        requestGeneration += 1
        pendingChange = nil
        coreRows = rows
        query = normalized
        refreshError = nil
        nextPageError = nil

        guard !normalized.isEmpty else {
            coreRows = []
            meta = nil
            page = 1
            phase = .idle
            onSearchCleared?()
            return
        }

        // The screen identifies the visible list as this query's result. Do not leave an older
        // query's rows visible during debounce/loading, especially for chooser flows where a tap
        // has a side effect.
        coreRows = []
        meta = nil
        page = 1
        startSearch(query: normalized)
    }

    /// Retries the current query after an initial request error. This is intentionally separate
    /// from `setQuery` so a retry button can recover without requiring a meaningless text edit.
    public func retry() {
        guard !query.isEmpty else { return }
        requestTask?.cancel()
        requestTask = nil
        rereadTask?.cancel()
        rereadTask = nil
        isRefreshing = false
        requestGeneration += 1
        pendingChange = nil
        coreRows = rows
        refreshError = nil
        nextPageError = nil
        startSearch(query: query)
    }

    /// Rebinds the request to a changed relationship/date/status scope. The active query is
    /// replayed against the new scope; an idle search stays idle until the next query. A filtered
    /// Browse list keeps the previous rows visible while replaying; a chooser whose candidate set
    /// changed passes `discardingRows` so no row from the old scope stays tappable.
    public func setLoader(_ loader: @escaping PageLoader, discardingRows: Bool = false) {
        self.loader = loader
        meta = nil
        guard !query.isEmpty else { return }
        requestTask?.cancel()
        requestTask = nil
        rereadTask?.cancel()
        rereadTask = nil
        isRefreshing = false
        requestGeneration += 1
        pendingChange = nil
        coreRows = discardingRows ? [] : rows
        refreshError = nil
        nextPageError = nil
        startSearch(query: query)
    }

    private func startSearch(query: String) {
        let generation = requestGeneration
        phase = .debouncing
        let sleeper = sleeper
        let delay = debounceNanoseconds
        requestTask = Task { [weak self] in
            defer {
                if let self, self.requestGeneration == generation {
                    self.requestTask = nil
                }
            }
            do {
                try await sleeper(delay)
                try Task.checkCancellation()
                guard let self else { return }
                await self.loadFirstPage(query: query, generation: generation)
            } catch is CancellationError {
                // A newer query owns the visible state.
                if let self, self.requestGeneration == generation {
                    self.pendingChange = nil
                }
            } catch {
                guard let self else { return }
                self.failInitial(error, generation: generation)
            }
        }
    }

    /// Returns once any debounced search or live-change reread has applied its result or been superseded.
    func settled() async {
        while !Task.isCancelled {
            if let requestTask {
                await requestTask.waitUnlessCancelled()
                continue
            }
            if let rereadTask {
                await rereadTask.waitUnlessCancelled()
                continue
            }
            return
        }
    }

    /// Evaluates a row change against the active search, or holds it while a read is in flight.
    public func receiveChange(_ change: RowChange) {
        guard !query.isEmpty else { return }
        if isRefreshing || rereadTask != nil || phase == .loading {
            mergePending(change)
            return
        }
        guard phase == .loaded else { return }
        guard change.matches(coreRows) else { return }
        startReread()
    }

    /// Clears the query and all search results. The owning list keeps its unsearched projection,
    /// so clearing can restore the prior shelf/timeline state without another request.
    public func clear() {
        setQuery("")
    }

    /// Reloads every loaded page for the visible query without clearing the rows already on screen.
    /// A failed refresh keeps those rows available and exposes a retryable error beside them.
    public func refresh() async {
        guard !query.isEmpty else { return }
        requestTask?.cancel()
        requestTask = nil
        rereadTask?.cancel()
        rereadTask = nil
        pendingChange = nil
        let generation = requestGeneration + 1
        let succeeded = await performRefresh(generation: generation, updatingPhase: true)
        guard generation == requestGeneration else { return }
        if succeeded {
            drainPendingChange()
        } else {
            pendingChange = nil
        }
    }

    /// Pages the active query. A failed page leaves the already loaded rows and page untouched.
    public func loadNextPage() async {
        let activeQuery = query
        if let rereadTask { await rereadTask.value }
        guard !query.isEmpty, query == activeQuery, phase == .loaded, !isRefreshing, hasMore else {
            return
        }
        let generation = requestGeneration
        let nextPage = page + 1
        refreshError = nil
        nextPageError = nil
        phase = .loading
        do {
            let result = try await loader(query, nextPage)
            guard generation == requestGeneration else { return }
            if Task.isCancelled {
                phase = .loaded
                drainPendingChange()
                return
            }
            var ids = Set(rows.map(\.id))
            coreRows.append(contentsOf: result.items.filter { ids.insert($0.id).inserted })
            page = nextPage
            meta = result.meta
            phase = .loaded
            drainPendingChange()
        } catch is CancellationError {
            guard generation == requestGeneration else { return }
            phase = .loaded
            drainPendingChange()
        } catch {
            guard generation == requestGeneration else { return }
            nextPageError = error.userMessage
            phase = .loaded
            pendingChange = nil
        }
    }

    private func loadFirstPage(query: String, generation: Int) async {
        guard generation == requestGeneration, self.query == query else { return }
        phase = .loading
        do {
            let result = try await loader(query, 1)
            guard generation == requestGeneration, self.query == query, !Task.isCancelled else {
                if generation == requestGeneration { pendingChange = nil }
                return
            }
            coreRows = result.items
            meta = result.meta
            page = 1
            phase = .loaded
            drainPendingChange()
        } catch is CancellationError {
            // A newer query owns the visible state.
            if generation == requestGeneration { pendingChange = nil }
        } catch {
            failInitial(error, generation: generation)
        }
    }

    private func failInitial(_ error: Error, generation: Int) {
        guard generation == requestGeneration else { return }
        pendingChange = nil
        phase = .failed(error.userMessage)
    }

    private func mergePending(_ change: RowChange) {
        if pendingChange == nil {
            pendingChange = change
        } else {
            pendingChange?.merge(change)
        }
    }

    private func drainPendingChange() {
        guard !query.isEmpty, phase == .loaded, !isRefreshing, rereadTask == nil,
            let change = pendingChange
        else {
            if query.isEmpty { pendingChange = nil }
            return
        }
        pendingChange = nil
        guard change.matches(coreRows) else { return }
        startReread()
    }

    private func startReread() {
        guard !query.isEmpty, rereadTask == nil else { return }
        rereadTask = Task { [weak self] in
            guard let self else { return }
            defer { self.rereadTask = nil }
            while !Task.isCancelled, !self.query.isEmpty {
                let generation = self.requestGeneration + 1
                let succeeded = await self.performRefresh(generation: generation, updatingPhase: false)
                guard !Task.isCancelled, self.requestGeneration == generation else { return }
                guard succeeded else {
                    self.pendingChange = nil
                    return
                }
                guard let next = self.pendingChange else { return }
                self.pendingChange = nil
                guard next.matches(self.coreRows) else { return }
            }
        }
    }

    private func performRefresh(generation: Int, updatingPhase: Bool) async -> Bool {
        requestGeneration = generation
        coreRows = rows
        refreshError = nil
        nextPageError = nil
        if updatingPhase { phase = .loading }
        isRefreshing = true
        defer { if generation == requestGeneration { isRefreshing = false } }
        do {
            // Every page on screen is reread, so a scrolled list keeps its place.
            let pages = try await ListPage.range(from: 1, through: page) { [loader, query] page in
                try await loader(query, page)
            }
            try Task.checkCancellation()
            guard generation == requestGeneration else { return false }
            coreRows = pages.uniqueRows
            meta = pages.last?.meta
            page = pages.count
            phase = .loaded
            return true
        } catch is CancellationError {
            guard generation == requestGeneration else { return false }
            if updatingPhase { phase = rows.isEmpty ? .idle : .loaded }
            return false
        } catch {
            guard generation == requestGeneration else { return false }
            if rows.isEmpty, updatingPhase {
                failInitial(error, generation: generation)
            } else {
                refreshError = error.userMessage
                phase = .loaded
            }
            return false
        }
    }
}
