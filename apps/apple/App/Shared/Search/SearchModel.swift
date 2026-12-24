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

    struct RecentRow: Identifiable, Equatable {
        let key: EntityKey
        let row: EntityRow
        var id: String { row.id }
    }

    var query = "" {
        didSet {
            guard query != oldValue else { return }
            invalidateCurrentWork()
            debouncer.send(query)
        }
    }
    var scope: EntityKey? {
        didSet {
            guard scope != oldValue else { return }
            invalidateCurrentWork()
            debouncer.send(query)
        }
    }
    private(set) var phase: Phase = .idle
    private(set) var recents: [RecentRow] = []
    private(set) var expandedFoldedIDs: Set<String> = []
    var lookupOutcome: LookupOutcome?
    private(set) var lookupError: String?

    func toggleFoldedGroup(_ id: String) {
        if expandedFoldedIDs.remove(id) == nil {
            expandedFoldedIDs.insert(id)
        }
    }

    private let client: CubbyClient
    private let debouncer = SearchDebouncer()
    private var watchTask: Task<Void, Never>?
    /// The search in flight; `nil` once it publishes (tests await it).
    private(set) var searchTask: Task<Void, Never>?
    private var lookupTask: Task<LookupOutcome, Never>?
    private var searchGeneration = 0
    private var lookupGeneration = 0
    private var hasStarted = false

    init(client: CubbyClient) {
        self.client = client
    }

    isolated deinit {
        watchTask?.cancel()
        searchTask?.cancel()
        lookupTask?.cancel()
    }

    #if DEBUG
        init(
            client: CubbyClient,
            previewPhase: Phase,
            previewRecents: [RecentRow] = [],
            previewExpandedFoldedIDs: Set<String> = []
        ) {
            self.client = client
            self.phase = previewPhase
            self.recents = previewRecents
            self.expandedFoldedIDs = previewExpandedFoldedIDs
        }
    #endif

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
        searchTask?.cancel()
        searchTask = Task { [weak self] in
            await self?.runSearch(trimmed, scope: requestedScope, generation: generation)
        }
    }

    private func runSearch(_ text: String, scope: EntityKey?, generation: Int) async {
        let query = String(text.prefix(SearchHit.maxQueryLength))
        let includeMedia = scope == nil || scope == .image
        async let photos = mediaGroup(query, documents: false, enabled: includeMedia)
        async let documents = mediaGroup(query, documents: true, enabled: includeMedia)
        do {
            let response = try await client.searchGrouped(text, kinds: scope.map { [$0] }, limit: 30)
            try Task.checkCancellation()
            guard generation == searchGeneration else { return }
            var groups = Self.group(response.groups)
            if !groups.isEmpty { phase = .results(groups) }
            let supplementary = await [photos, documents].compactMap { $0 }
            try Task.checkCancellation()
            guard generation == searchGeneration else { return }
            groups.append(contentsOf: supplementary)
            phase = groups.isEmpty ? .empty : .results(groups)
            searchTask = nil
        } catch is CancellationError {
            // A later query or scope owns the visible result.
        } catch {
            guard generation == searchGeneration else { return }
            Diagnostics.report(error, context: "search.query")
            phase = .failed(error.userMessage)
            searchTask = nil
        }
    }

    private func mediaGroup(_ query: String, documents: Bool, enabled: Bool) async -> ResultGroup? {
        guard enabled else { return nil }
        do {
            let hits: [SearchHit]
            if documents {
                let response = try await client.searchDocuments(.init(query: query, limit: 6))
                hits = response.results.map { document in
                    SearchHit(
                        id: document.id, entityKind: "image", title: document.filename,
                        subtitle: document.snippet, typeHint: "PDF", imageUrl: nil, facts: [],
                        matchKind: .semantic, matchField: .body, matchReason: "Document text",
                        matchTerms: [])
                }
            } else {
                hits = try await client.searchPhotos(.init(query: query, limit: 6)).results
            }
            return hits.isEmpty
                ? nil : ResultGroup(key: .image, hits: hits, heading: documents ? "Documents" : "Photos")
        } catch {
            if !Task.isCancelled { Diagnostics.report(error, context: "search.media") }
            return nil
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
        phase = query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? .idle : .searching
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
        var rows: [RecentRow] = []
        for id in RecentEntities.ids().prefix(10) {
            guard let descriptor = EntityCatalog.descriptor(forShortcode: id) else { continue }
            if let row = try? await client.row(descriptor, id: id) {
                rows.append(RecentRow(key: descriptor.key, row: row))
            }
        }
        recents = rows
    }
}
