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

    /// Matches web's `TYPING_PAUSE_MS = 120` (#6279) so list search feels responsive without
    /// firing on every keystroke.
    public static let defaultDebounceNanoseconds: UInt64 = 120_000_000

    public typealias PageLoader =
        @Sendable (_ query: String, _ page: Int) async throws
        -> ListPage<EntityRow>
    public typealias Sleeper = @Sendable (_ nanoseconds: UInt64) async throws -> Void

    public private(set) var query = "" {
        didSet {
            if query.isEmpty, !oldValue.isEmpty { onSearchCleared?() }
        }
    }
    /// The query whose rows are currently held in `rows`, or `nil` when empty.
    public private(set) var loadedQuery: String?
    public private(set) var rows: [EntityRow] = []
    public private(set) var meta: ListPageMeta?
    private(set) var nativePresentation: NativeListPresentation?
    public private(set) var page = 1
    public private(set) var phase: Phase = .idle {
        didSet { changes.settle() }
    }
    public private(set) var refreshError: String?
    public private(set) var nextPageError: String?

    /// True while `rows` still belong to an older query as a newer search debounces or loads.
    /// Views keep these rows visible (dimmed and non-interactive) instead of blanking the list.
    public var isShowingPreviousRows: Bool {
        !rows.isEmpty && loadedQuery != query && (phase == .debouncing || phase == .loading)
    }

    public var hasMore: Bool {
        guard let meta else { return false }
        return meta.hasNextPage
    }

    /// The last loaded totals, held through a reload of the same query; see
    /// `GenericEntityListModel.summaryMeta`. Never totals an older query's rows.
    public var summaryMeta: ListPageMeta? {
        if case .failed = phase { return nil }
        if isShowingPreviousRows { return nil }
        return refreshError == nil ? meta : nil
    }

    private let debounceNanoseconds: UInt64
    private var loader: PageLoader
    private let sleeper: Sleeper
    private var requestTask: Task<Void, Never>?
    private var requestGeneration = 0
    @ObservationIgnored var onSearchCleared: (() -> Void)?
    @ObservationIgnored private let changes = RowChangeRereader()

    var hasActiveReread: Bool { changes.isRunning }

    public init(
        debounceNanoseconds: UInt64 = defaultDebounceNanoseconds,
        sleeper: @escaping Sleeper = { nanoseconds in
            try await Task.sleep(nanoseconds: nanoseconds)
        },
        loader: @escaping PageLoader
    ) {
        self.debounceNanoseconds = debounceNanoseconds
        self.sleeper = sleeper
        self.loader = loader
        changes.bind(
            isReady: { [weak self] in
                guard let self else { return false }
                return !self.query.isEmpty && self.phase == .loaded
            },
            rows: { [weak self] in self?.rows ?? [] },
            reload: { [weak self] in await self?.refresh() }
        )
    }

    /// Evaluates a row change against the active search, or holds it while a read is in flight.
    public func receiveChange(_ change: RowChange) {
        guard !query.isEmpty else { return }
        changes.receive(change)
    }

    /// Starts a debounced search. A newer value cancels the old debounce/request; the generation
    /// guard still protects against loaders that do not promptly observe cancellation.
    public func setQuery(_ rawQuery: String) {
        let normalized = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard normalized != query else { return }

        requestTask?.cancel()
        requestTask = nil
        requestGeneration += 1
        changes.reset()
        query = normalized
        refreshError = nil
        nextPageError = nil

        guard !normalized.isEmpty else {
            rows = []
            nativePresentation = nil
            loadedQuery = nil
            meta = nil
            page = 1
            phase = .idle
            return
        }

        // Keep previous rows on screen while the newer query debounces and loads (#6279);
        // `isShowingPreviousRows` lets surfaces dim and disable stale rows until new ones land.
        meta = nil
        page = 1
        startSearch(query: normalized)
    }

    /// Retries the current query after an initial request error. This is intentionally separate
    /// from `setQuery` so a retry button can recover without requiring a meaningless text edit.
    public func retry() {
        guard !query.isEmpty else { return }
        requestTask?.cancel()
        requestGeneration += 1
        changes.reset()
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
        requestGeneration += 1
        changes.reset()
        if discardingRows {
            rows = []
            nativePresentation = nil
            loadedQuery = nil
        }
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
            do {
                try await sleeper(delay)
                try Task.checkCancellation()
                guard let self else { return }
                await self.loadFirstPage(query: query, generation: generation)
            } catch is CancellationError {
                // Leave superseded queries alone, but never leave an active query stuck debouncing.
                guard let self, self.requestGeneration == generation else { return }
                self.restoreOrClearAfterCancellation()
            } catch {
                guard let self else { return }
                self.failInitial(error, generation: generation)
            }
        }
    }

    /// Returns once the debounced request and any live-change reread have finished or been superseded.
    func settled() async {
        while !Task.isCancelled, let requestTask {
            await requestTask.waitUnlessCancelled()
            if self.requestTask == requestTask { break }
        }
        await changes.settled()
    }

    /// Clears the query and all search results. The owning list keeps its unsearched projection,
    /// so clearing can restore the prior shelf/timeline state without another request.
    public func clear() {
        setQuery("")
    }

    /// Reloads page one for the visible query without clearing the rows already on screen. A
    /// failed refresh keeps those rows available and exposes a retryable error beside them.
    public func refresh() async {
        guard !query.isEmpty else { return }
        requestTask?.cancel()
        requestTask = nil
        requestGeneration += 1
        let generation = requestGeneration
        refreshError = nil
        nextPageError = nil
        phase = .loading
        do {
            // Every page on screen is reread, so a scrolled list keeps its place.
            let pages = try await ListPage.range(from: 1, through: page) { [loader, query] page in
                try await loader(query, page)
            }
            try Task.checkCancellation()
            guard generation == requestGeneration else { return }
            rows = pages.uniqueRows
            loadedQuery = query
            nativePresentation = pages.first?.nativePresentation
            meta = pages.last?.meta.preservingTotals(from: pages.first?.meta)
            page = pages.count
            phase = .loaded
        } catch is CancellationError {
            guard generation == requestGeneration else { return }
            restoreOrClearAfterCancellation()
        } catch {
            failInitial(error, generation: generation)
        }
    }

    /// Pages the active query. A failed page leaves the already loaded rows and page untouched.
    public func loadNextPage() async {
        guard !query.isEmpty, phase == .loaded, hasMore else { return }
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
                return
            }
            var ids = Set(rows.map(\.id))
            rows.append(contentsOf: result.items.filter { ids.insert($0.id).inserted })
            page = nextPage
            if nativePresentation == nil { nativePresentation = result.nativePresentation }
            meta = result.meta.preservingTotals(from: meta)
            phase = .loaded
        } catch is CancellationError {
            guard generation == requestGeneration else { return }
            phase = .loaded
        } catch {
            guard generation == requestGeneration else { return }
            nextPageError = error.userMessage
            phase = .loaded
        }
    }

    private func loadFirstPage(query: String, generation: Int) async {
        guard generation == requestGeneration else { return }
        phase = .loading
        do {
            let result = try await loader(query, 1)
            try Task.checkCancellation()
            guard generation == requestGeneration else { return }
            rows = result.items
            loadedQuery = query
            nativePresentation = result.nativePresentation
            meta = result.meta
            page = 1
            phase = .loaded
        } catch is CancellationError {
            guard generation == requestGeneration else { return }
            restoreOrClearAfterCancellation()
        } catch {
            failInitial(error, generation: generation)
        }
    }

    private func restoreOrClearAfterCancellation() {
        if loadedQuery == query, !rows.isEmpty {
            phase = .loaded
        } else {
            rows = []
            nativePresentation = nil
            loadedQuery = nil
            phase = .idle
        }
    }

    private func failInitial(_ error: Error, generation: Int) {
        guard generation == requestGeneration else { return }
        if loadedQuery == query, !rows.isEmpty {
            // A refresh or filter replay kept this query's rows, so they stay usable beside the error.
            refreshError = error.userMessage
            phase = .loaded
            return
        }
        rows = []
        loadedQuery = nil
        phase = .failed(error.userMessage)
    }
}
