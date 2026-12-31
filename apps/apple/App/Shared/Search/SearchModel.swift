import CubbyAPI
import CubbyAppCore
import CubbyAppServices
import CubbyKit
import CubbyRecords
import Foundation
import Observation

/// Screen state for Search: debounced text search grouped by entity kind (with server-folded
/// Product size/version groups from `search.grouped`), recents for the empty state, and the code
/// panel a submitted shortcode/barcode/link resolves into.
@MainActor
@Observable
final class SearchModel {
    struct FoldedSibling: Identifiable, Equatable {
        let id: String
        let title: String
        let subtitle: String?
        let imageURL: URL?
        let factSummary: String?
        let hit: SearchHit

        init(
            id: String,
            title: String,
            subtitle: String? = nil,
            imageURL: URL? = nil,
            factSummary: String? = nil,
            hit: SearchHit
        ) {
            self.id = id
            self.title = title
            self.subtitle = subtitle
            self.imageURL = imageURL
            self.factSummary = factSummary
            self.hit = hit
        }

        init(_ wire: SearchFoldedSibling) {
            let dest = wire.primary
            self.id = dest.id
            self.title = dest.title
            self.subtitle = dest.subtitle
            self.imageURL = dest.imageUrl.flatMap(URL.init(string:))
            self.factSummary = wire.factSummary
            self.hit = SearchModel.hit(from: dest, match: wire.bestMatch)
        }
    }

    struct ResultEntry: Identifiable, Equatable {
        let hit: SearchHit
        let foldedSiblings: [FoldedSibling]
        let foldedKind: SearchFoldedKind?

        var id: String { hit.id }

        var foldLabel: String? {
            guard !foldedSiblings.isEmpty else { return nil }
            let kind = foldedKind?.rawValue ?? "versions"
            return "\(foldedSiblings.count + 1) \(kind)"
        }

        init(
            hit: SearchHit,
            foldedSiblings: [FoldedSibling] = [],
            foldedKind: SearchFoldedKind? = nil
        ) {
            self.hit = hit
            self.foldedSiblings = foldedSiblings
            self.foldedKind = foldedKind
        }
    }

    struct ResultGroup: Identifiable, Equatable {
        let key: EntityKey
        let entries: [ResultEntry]
        var heading: String? = nil
        var id: String { heading ?? key.rawValue }

        /// Unfolded hits in rank order for flat consumers (Command Palette, Cards grid).
        var hits: [SearchHit] {
            entries.flatMap { [$0.hit] + $0.foldedSiblings.map(\.hit) }
        }

        init(key: EntityKey, entries: [ResultEntry], heading: String? = nil) {
            self.key = key
            self.entries = entries
            self.heading = heading
        }

        init(key: EntityKey, hits: [SearchHit], heading: String? = nil) {
            self.key = key
            self.entries = hits.map { ResultEntry(hit: $0) }
            self.heading = heading
        }
    }

    enum Phase: Equatable {
        case idle
        case searching
        case results([ResultGroup])
        case empty
        case failed(String)
    }

    /// One search lane that failed or reported itself unavailable while another lane still
    /// answered (or returned no matches). Shown inline with Retry so partial results are never
    /// mistaken for a complete answer.
    struct PartialFailure: Identifiable, Equatable {
        enum Lane: String, Hashable {
            case records
            case photos
            case documents
            case photosAndDocuments

            var title: String {
                switch self {
                case .records: "records"
                case .photos: "photos"
                case .documents: "documents"
                case .photosAndDocuments: "photos and documents"
                }
            }
        }

        let lane: Lane
        let diagnostic: ErrorDiagnostic

        var id: String { lane.rawValue }
    }

    struct RecentRow: Identifiable, Equatable {
        let key: EntityKey
        let row: EntityRow
        var id: String { row.id }
    }

    var query = "" {
        didSet {
            guard query != oldValue else { return }
            lastInputAt = .now
            invalidateCurrentWork()
            debouncer.send(query)
        }
    }
    var scope: EntityKey? {
        didSet {
            guard scope != oldValue else { return }
            lastInputAt = .now
            invalidateCurrentWork()
            debouncer.send(query)
        }
    }
    private(set) var phase: Phase = .idle
    private(set) var partialFailures: [PartialFailure] = []
    private(set) var recents: [RecentRow] = []
    private(set) var expandedFoldedIDs: Set<String> = []
    var lookupOutcome: LookupOutcome?
    private(set) var lookupError: String?

    func toggleFoldedGroup(_ id: String) {
        if expandedFoldedIDs.remove(id) == nil {
            expandedFoldedIDs.insert(id)
        }
    }

    /// Extra groups (`search.photos` + `search.documents`) wait this long after typing stops,
    /// matching web's `RELATED_FALLBACK_DEBOUNCE_MS = 350`.
    static let defaultExtraGroupsDelay: Duration = .milliseconds(350)
    /// Minimum trimmed query length before running extra media/document lookups.
    static let extraGroupsMinimumQueryLength = 3
    /// Skip extra lookups when unscoped lexical search already returned enough direct hits.
    static let extraGroupsSkipGroupThreshold = 4

    private let client: CubbyClient
    private let debouncer: SearchDebouncer
    private let extraGroupsDelay: Duration
    private let extraGroupsSleeper: @Sendable (Duration) async throws -> Void
    private let recentIDs: () -> [String]
    private let localCatalog: () -> LocalCatalogStore?
    private var currentLocalGroups: [ResultGroup] = []
    private var lastInputAt: ContinuousClock.Instant = .now
    private var watchTask: Task<Void, Never>?
    /// The search in flight; `nil` once it publishes (tests await it).
    private(set) var searchTask: Task<Void, Never>?
    private var lookupTask: Task<LookupOutcome, Never>?
    private var searchGeneration = 0
    private var lookupGeneration = 0
    private var hasStarted = false

    init(
        client: CubbyClient,
        debounceInterval: Duration = SearchDebouncer.defaultInterval,
        extraGroupsDelay: Duration = defaultExtraGroupsDelay,
        extraGroupsSleeper: (@Sendable (Duration) async throws -> Void)? = nil,
        recentIDs: @escaping () -> [String] = { RecentEntities.ids() },
        localCatalog: @escaping () -> LocalCatalogStore? = { nil }
    ) {
        self.client = client
        self.debouncer = SearchDebouncer(interval: debounceInterval)
        self.extraGroupsDelay = extraGroupsDelay
        self.extraGroupsSleeper = extraGroupsSleeper ?? { try await Task.sleep(for: $0) }
        self.recentIDs = recentIDs
        self.localCatalog = localCatalog
    }

    isolated deinit {
        watchTask?.cancel()
        searchTask?.cancel()
        lookupTask?.cancel()
    }

    /// Starts one watcher and loads recents once. Returning from detail therefore preserves the
    /// current query, scope, results, and scroll-driving row identity.
    func start() async {
        if watchTask == nil {
            let values = debouncer.values()
            watchTask = Task { [weak self] in
                for await text in values {
                    guard let self else { return }
                    self.scheduleSearch(text)
                }
            }
        }
        guard !hasStarted else { return }
        hasStarted = true
        await loadRecents()
    }

    func stop() {
        watchTask?.cancel()
        watchTask = nil
        searchTask?.cancel()
        searchTask = nil
        lookupTask?.cancel()
        lookupTask = nil
    }

    /// Retries the current query immediately instead of waiting for another edit/debounce cycle.
    func retry() {
        lastInputAt = .now
        invalidateSearch()
        scheduleSearch(query)
    }

    func refreshRecents() async {
        await loadRecents()
    }

    /// Resolves the current field as a Cubby link or barcode. Editing either query dimension
    /// cancels the lookup and prevents its late result from navigating or replacing the panel.
    func submit() async -> LookupOutcome {
        let raw = query
        lookupError = nil
        lookupTask?.cancel()
        lookupGeneration += 1
        let generation = lookupGeneration
        let client = client
        lookupTask = Task {
            do {
                return try await CodeLookup(service: client).resolve(raw)
            } catch is CancellationError {
                return .text(raw)
            } catch {
                guard generation == lookupGeneration, raw == query else { return .text(raw) }
                Diagnostics.report(error, context: "search.submit")
                lookupError = error.userMessage
                return .text(raw)
            }
        }

        let outcome = await lookupTask!.value
        guard generation == lookupGeneration, raw == query else { return .text(query) }
        lookupTask = nil
        switch outcome {
        case .products(let rows, _) where rows.count > 1:
            lookupOutcome = outcome
        case .unknownCode:
            lookupOutcome = outcome
        default:
            lookupOutcome = nil
        }
        return outcome
    }

    private func scheduleSearch(_ text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, text == query else { return }
        let requestedScope = scope
        let generation = searchGeneration
        let inputAt = lastInputAt
        searchTask?.cancel()
        searchTask = Task { [weak self] in
            await self?.runSearch(trimmed, scope: requestedScope, generation: generation, inputAt: inputAt)
        }
    }

    @MainActor
    private final class ConcurrentSearchState {
        enum Lexical {
            case pending
            case succeeded(rawGroupCount: Int, groups: [ResultGroup])
            case failed(any Error)
        }

        enum Extra {
            case pending
            case skipped
            case finished([ResultGroup], [PartialFailure])
        }

        var lexical: Lexical = .pending
        var extra: Extra = .pending
        var staggerSleepTask: Task<Void, Never>?
    }

    private func publishPhase(
        state: ConcurrentSearchState, localGroups: [ResultGroup], generation: Int
    ) {
        guard !Task.isCancelled, generation == searchGeneration else { return }
        switch (state.lexical, state.extra) {
        case (.pending, .pending), (.pending, .skipped), (.failed, .pending):
            if !localGroups.isEmpty { phase = .results(localGroups) }
        case (.pending, .finished(let extra, let extraFailures)):
            partialFailures = extraFailures
            let combined = localGroups + extra
            if !combined.isEmpty { phase = .results(combined) }
        case (.succeeded(_, let lex), .pending):
            partialFailures = []
            let merged = Self.merge(server: lex, local: localGroups)
            if !merged.isEmpty { phase = .results(merged) }
        case (.succeeded(_, let lex), .skipped):
            partialFailures = []
            let merged = Self.merge(server: lex, local: localGroups)
            phase = merged.isEmpty ? .empty : .results(merged)
        case (.succeeded(_, let lex), .finished(let extra, let extraFailures)):
            partialFailures = extraFailures
            let combined = Self.merge(server: lex, local: localGroups) + extra
            phase = combined.isEmpty ? .empty : .results(combined)
        case (.failed(let error), .skipped):
            partialFailures =
                localGroups.isEmpty
                ? []
                : [PartialFailure(lane: .records, diagnostic: ErrorDiagnostic(error: error))]
            phase = localGroups.isEmpty ? .failed(error.userMessage) : .results(localGroups)
        case (.failed(let error), .finished(let extra, let extraFailures)):
            let combined = localGroups + extra
            if combined.isEmpty {
                partialFailures = []
                phase = .failed(error.userMessage)
            } else {
                partialFailures =
                    [PartialFailure(lane: .records, diagnostic: ErrorDiagnostic(error: error))]
                    + extraFailures
                phase = .results(combined)
            }
        }
    }

    private func runSearch(
        _ text: String, scope: EntityKey?, generation: Int, inputAt: ContinuousClock.Instant
    ) async {
        let localGroups = currentLocalGroups
        let query = String(text.prefix(SearchHit.maxQueryLength))
        let includeMedia = scope == nil || scope == .image
        let canRunExtraGroups = includeMedia && query.count >= Self.extraGroupsMinimumQueryLength

        guard canRunExtraGroups else {
            do {
                let response = try await client.searchGrouped(
                    text, kinds: scope.map { [$0] }, limit: 30)
                try Task.checkCancellation()
                guard generation == searchGeneration else { return }
                let serverGroups = Self.group(response.groups)
                let merged = Self.merge(server: serverGroups, local: localGroups)
                phase = merged.isEmpty ? .empty : .results(merged)
                searchTask = nil
            } catch is CancellationError {
                // A later query or scope owns the visible result.
            } catch {
                guard generation == searchGeneration else { return }
                Diagnostics.report(error, context: "search.query")
                phase = localGroups.isEmpty ? .failed(error.userMessage) : .results(localGroups)
                searchTask = nil
            }
            return
        }

        let state = ConcurrentSearchState()

        // Launch lexical search and the 350 ms media/documents clock concurrently, matching web's
        // `useGlobalSearch`: slow or failed lexical search must never delay or block media/document
        // results, and explicitly scoped `.image` searches skip the stagger entirely.
        if scope == nil, extraGroupsDelay > .zero {
            let remaining = extraGroupsDelay - (ContinuousClock.now - inputAt)
            if remaining > .zero {
                let sleeper = extraGroupsSleeper
                state.staggerSleepTask = Task {
                    try? await sleeper(remaining)
                }
            }
        }

        await withDiscardingTaskGroup { group in
            group.addTask {
                await self.runLexicalLane(
                    text, scope: scope, localGroups: localGroups, generation: generation, state: state)
            }
            group.addTask {
                await self.runExtraMediaLane(
                    query, scope: scope, localGroups: localGroups, generation: generation, state: state)
            }
        }

        guard !Task.isCancelled, generation == searchGeneration else { return }
        searchTask = nil
    }

    private func runLexicalLane(
        _ text: String, scope: EntityKey?, localGroups: [ResultGroup], generation: Int,
        state: ConcurrentSearchState
    ) async {
        do {
            let response = try await client.searchGrouped(
                text, kinds: scope.map { [$0] }, limit: 30)
            try Task.checkCancellation()
            guard generation == searchGeneration else { return }
            let groups = Self.group(response.groups)
            state.lexical = .succeeded(rawGroupCount: response.groups.count, groups: groups)
            if scope == nil, response.groups.count >= Self.extraGroupsSkipGroupThreshold {
                state.staggerSleepTask?.cancel()
            }
            publishPhase(state: state, localGroups: localGroups, generation: generation)
        } catch is CancellationError {
            // A later query or scope owns the visible result.
        } catch {
            guard !Task.isCancelled, generation == searchGeneration else { return }
            Diagnostics.report(error, context: "search.query")
            state.lexical = .failed(error)
            // Don't hold media/documents behind the rest of the stagger once lexical fails.
            state.staggerSleepTask?.cancel()
            publishPhase(state: state, localGroups: localGroups, generation: generation)
        }
    }

    private func runExtraMediaLane(
        _ query: String, scope: EntityKey?, localGroups: [ResultGroup], generation: Int,
        state: ConcurrentSearchState
    ) async {
        if let sleepTask = state.staggerSleepTask {
            await withTaskCancellationHandler {
                await sleepTask.value
            } onCancel: {
                sleepTask.cancel()
            }
            guard !Task.isCancelled, generation == searchGeneration else { return }
        }
        let enoughMatches: Bool =
            if scope == nil, case .succeeded(let rawCount, _) = state.lexical {
                rawCount >= Self.extraGroupsSkipGroupThreshold
            } else {
                false
            }
        if enoughMatches {
            state.extra = .skipped
            publishPhase(state: state, localGroups: localGroups, generation: generation)
            return
        }
        let (supplementary, failures) = await mediaGroups(query)
        guard !Task.isCancelled, generation == searchGeneration else { return }
        state.extra = .finished(supplementary, failures)
        publishPhase(state: state, localGroups: localGroups, generation: generation)
    }

    private func mediaGroups(_ query: String) async -> ([ResultGroup], [PartialFailure]) {
        do {
            let items = [
                try CubbyClient.batchItem("search.photos", body: MediaSearchInput(query: query, limit: 6)),
                try CubbyClient.batchItem(
                    "search.documents",
                    body: DocumentSearchInput(query: query, limit: 6, mode: .keyword)
                ),
            ]
            let outcomes = try await client.sendBatch(items)
            try Task.checkCancellation()
            guard outcomes.count == 2 else {
                return (
                    [],
                    [
                        PartialFailure(
                            lane: .photosAndDocuments,
                            diagnostic: .from(message: "Incomplete media search response.")
                        )
                    ]
                )
            }
            var groups: [ResultGroup] = []
            var failures: [PartialFailure] = []
            switch CubbyClient.decodeBatchOutcome(outcomes[0], as: RelatedSearchOut.self) {
            case .success(let response):
                if response.status == .unavailable {
                    failures.append(
                        PartialFailure(
                            lane: .photos,
                            diagnostic: .from(
                                message: response.detail ?? "Photo search is temporarily unavailable.")
                        )
                    )
                } else if !response.results.isEmpty {
                    groups.append(ResultGroup(key: .image, hits: response.results, heading: "Photos"))
                }
            case .failure(let error):
                if !Task.isCancelled {
                    Diagnostics.report(error, context: "search.media")
                    failures.append(PartialFailure(lane: .photos, diagnostic: ErrorDiagnostic(error: error)))
                }
            }
            switch CubbyClient.decodeBatchOutcome(outcomes[1], as: DocumentSearchOut.self) {
            case .success(let response):
                if response.status == .unavailable {
                    failures.append(
                        PartialFailure(
                            lane: .documents,
                            diagnostic: .from(
                                message: response.detail ?? "Document search is temporarily unavailable.")
                        )
                    )
                } else {
                    let hits = response.results.map { document in
                        SearchHit(
                            id: document.id, entityKind: "image", title: document.filename,
                            subtitle: document.snippet, typeHint: "PDF", imageUrl: nil, facts: [],
                            matchKind: .semantic, matchField: .body, matchReason: "Document text",
                            matchTerms: [])
                    }
                    if !hits.isEmpty {
                        groups.append(ResultGroup(key: .image, hits: hits, heading: "Documents"))
                    }
                }
            case .failure(let error):
                if !Task.isCancelled {
                    Diagnostics.report(error, context: "search.media")
                    failures.append(
                        PartialFailure(lane: .documents, diagnostic: ErrorDiagnostic(error: error)))
                }
            }
            return (groups, failures)
        } catch {
            if !Task.isCancelled, !(error is CancellationError) {
                Diagnostics.report(error, context: "search.media")
                return (
                    [], [PartialFailure(lane: .photosAndDocuments, diagnostic: ErrorDiagnostic(error: error))]
                )
            }
            return ([], [])
        }
    }

    private func invalidateCurrentWork() {
        lookupError = nil
        lookupOutcome = nil
        lookupTask?.cancel()
        lookupTask = nil
        lookupGeneration += 1
        invalidateSearch()
    }

    private func invalidateSearch() {
        searchTask?.cancel()
        searchTask = nil
        searchGeneration += 1
        expandedFoldedIDs = []
        partialFailures = []
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            currentLocalGroups = []
            phase = .idle
            return
        }
        let localGroups = runImmediateLocalSearch(trimmed, scope: scope)
        currentLocalGroups = localGroups
        phase = localGroups.isEmpty ? .searching : .results(localGroups)
    }

    /// Queries the on-device GRDB FTS5 catalog synchronously (<5 ms, zero debounce) when ready and
    /// when the active scope is either unscoped (`nil`) or one of the 13 replicated catalog kinds.
    private func runImmediateLocalSearch(_ trimmed: String, scope: EntityKey?) -> [ResultGroup] {
        guard let store = localCatalog(), store.isReady else { return [] }
        if let scope, scope.catalogSyncEntity == nil { return [] }
        do {
            let grouped = try store.searchGrouped(trimmed, scope: scope)
            return grouped.map { ResultGroup(key: $0.key, hits: $0.hits) }
        } catch {
            Diagnostics.report(error, context: "search.localCatalog")
            return []
        }
    }

    /// Deterministically merges authoritative server groups with instant local catalog groups,
    /// deduplicating by `(entityKey, shortcode)` across both primary hits and folded siblings.
    static func merge(server: [ResultGroup], local: [ResultGroup]) -> [ResultGroup] {
        guard !local.isEmpty else { return server }
        guard !server.isEmpty else { return local }

        var entriesByKey: [EntityKey: [ResultEntry]] = [:]
        var seenIDsByKey: [EntityKey: Set<String>] = [:]
        var headingGroups: [ResultGroup] = []

        func appendEntry(_ entry: ResultEntry, to key: EntityKey) {
            guard seenIDsByKey[key, default: []].insert(entry.id).inserted else { return }
            let uniqueSiblings = entry.foldedSiblings.filter {
                seenIDsByKey[key, default: []].insert($0.id).inserted
            }
            entriesByKey[key, default: []].append(
                ResultEntry(
                    hit: entry.hit,
                    foldedSiblings: uniqueSiblings,
                    foldedKind: uniqueSiblings.isEmpty ? nil : entry.foldedKind
                )
            )
        }

        for group in server {
            if group.heading != nil {
                headingGroups.append(group)
                continue
            }
            for entry in group.entries {
                appendEntry(entry, to: group.key)
            }
        }

        for group in local {
            for entry in group.entries {
                appendEntry(entry, to: group.key)
            }
        }

        let ordered = EntityCatalog.intentExposed.compactMap { descriptor in
            entriesByKey[descriptor.key].map { ResultGroup(key: descriptor.key, entries: $0) }
        }
        return ordered + headingGroups
    }

    private static func hit(from destination: SearchDestination, match: SearchHit) -> SearchHit {
        SearchHit(
            id: destination.id,
            entityKind: destination.entityKind,
            title: destination.title,
            subtitle: destination.subtitle,
            emoji: destination.emoji,
            typeHint: destination.typeHint,
            imageUrl: destination.imageUrl,
            facts: destination.facts,
            fieldFacts: destination.fieldFacts,
            matchKind: match.matchKind,
            matchField: match.matchField,
            matchReason: match.matchReason,
            matchTerms: match.matchTerms
        )
    }

    private static func group(_ rawGroups: [SearchResultGroup]) -> [ResultGroup] {
        var entriesByKey: [EntityKey: [ResultEntry]] = [:]
        var seenIDsByKey: [EntityKey: Set<String>] = [:]

        func appendIfNew(key: EntityKey, entry: ResultEntry) {
            guard seenIDsByKey[key, default: []].insert(entry.id).inserted else { return }
            let uniqueSiblings = entry.foldedSiblings.filter {
                seenIDsByKey[key, default: []].insert($0.id).inserted
            }
            entriesByKey[key, default: []].append(
                ResultEntry(
                    hit: entry.hit,
                    foldedSiblings: uniqueSiblings,
                    foldedKind: uniqueSiblings.isEmpty ? nil : entry.foldedKind
                ))
        }

        for item in rawGroups {
            switch item {
            case .entity(let entityGroup):
                guard let key = entityGroup.primary.key else { continue }
                let entry = ResultEntry(
                    hit: entityGroup.primary,
                    foldedSiblings: (entityGroup.foldedSiblings ?? []).map(FoldedSibling.init),
                    foldedKind: entityGroup.foldedKind
                )
                appendIfNew(key: key, entry: entry)
            case .product(let productGroup):
                let primaryHit = Self.hit(from: productGroup.primary, match: productGroup.bestMatch)
                if let key = primaryHit.key {
                    let entry = ResultEntry(
                        hit: primaryHit,
                        foldedSiblings: (productGroup.foldedSiblings ?? []).map(FoldedSibling.init),
                        foldedKind: productGroup.foldedKind
                    )
                    appendIfNew(key: key, entry: entry)
                }
                // `search.grouped` moves matching activity hits (expenses, inventory, etc.) into
                // `matchedActivity` on their Product group; surface them under their own entity
                // kinds so Search, Mac selection, and Command Palette never lose hits.
                for activityHit in productGroup.matchedActivity {
                    guard let activityKey = activityHit.key else { continue }
                    appendIfNew(key: activityKey, entry: ResultEntry(hit: activityHit))
                }
            case .unrecognized:
                continue
            }
        }
        return EntityCatalog.intentExposed.compactMap { descriptor in
            entriesByKey[descriptor.key].map { ResultGroup(key: descriptor.key, entries: $0) }
        }
    }

    private func loadRecents() async {
        do {
            try Task.checkCancellation()
            let entries: [(descriptor: EntityDescriptor, id: String, item: OperationBatchItem)] =
                try recentIDs().prefix(10).compactMap { id in
                    guard let descriptor = EntityCatalog.descriptor(forShortcode: id),
                        descriptor.key.nativeReadKind == .kernel,
                        descriptor.key.httpActions.contains(.get)
                    else { return nil }
                    let body: JSONValue = [
                        "entity": .string(descriptor.key.rawValue),
                        "shortcode": .string(id),
                    ]
                    let item = try CubbyClient.batchItem("entity.detail", body: body)
                    return (descriptor, id, item)
                }
            guard !entries.isEmpty else {
                recents = []
                return
            }
            let outcomes = try await client.sendBatch(entries.map(\.item))
            try Task.checkCancellation()
            var rows: [RecentRow] = []
            for (entry, outcome) in zip(entries, outcomes) {
                switch CubbyClient.decodeBatchOutcome(outcome, as: JSONValue.self) {
                case .success(let raw):
                    if let row = entry.descriptor.row(from: raw) {
                        rows.append(RecentRow(key: entry.descriptor.key, row: row))
                    }
                case .failure(let error):
                    let missing = (error as? CubbyAPIError)?.status == 404
                    if !missing, !Task.isCancelled, !(error is CancellationError) {
                        Diagnostics.report(error, context: "search.recents")
                    }
                }
            }
            try Task.checkCancellation()
            recents = rows
        } catch {
            if !Task.isCancelled, !(error is CancellationError) {
                Diagnostics.report(error, context: "search.recents")
            }
        }
    }
}
