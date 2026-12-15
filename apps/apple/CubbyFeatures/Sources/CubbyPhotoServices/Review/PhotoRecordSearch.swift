import CubbyKit
import Foundation

/// Ranked Cubby record lookup for photo import. The server owns lexical relevance (including
/// shortcodes); this adapter only limits the result to routes that can actually receive photos and
/// hydrates each hit into the row needed by the manifest's storage routes. The hit's `matchKind`,
/// `matchReason` and `scores` always travel with the row, so ranking never loses the server's
/// own evidence.
@MainActor
package enum PhotoRecordSearch {
    package struct Match: Sendable {
        package let key: EntityKey
        package let row: EntityRow
        /// The strongest hit for this row across every query that found it. Only for a single
        /// query's own result list; per-photo evidence must use `serverText(forQuery:)`.
        package let hit: SearchHit
        /// Every query that found this row, in query order.
        package let queries: [String]
        /// Each query's own hit for this row, keyed by `normalizedQuery`. A strong hit from one
        /// query never stands in for a weaker hit from another.
        package let hitsByQuery: [String: SearchHit]

        package init(
            key: EntityKey, row: EntityRow, hit: SearchHit, queries: [String],
            hitsByQuery: [String: SearchHit]
        ) {
            self.key = key
            self.row = row
            self.hit = hit
            self.queries = queries
            self.hitsByQuery = hitsByQuery
        }

        package var serverText: PhotoEvidenceScorer.ServerTextHit {
            PhotoEvidenceScorer.ServerTextHit(matchKind: hit.matchKind, scores: hit.scores)
        }

        /// The hit `query` itself produced for this row, or nil when that query did not find it.
        package func serverText(forQuery query: String) -> PhotoEvidenceScorer.ServerTextHit? {
            hitsByQuery[PhotoRecordSearch.normalizedQuery(query)].map {
                PhotoEvidenceScorer.ServerTextHit(matchKind: $0.matchKind, scores: $0.scores)
            }
        }
    }

    /// The key queries are deduplicated and attributed by: trimmed and case-folded.
    package nonisolated static func normalizedQuery(_ query: String) -> String {
        query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    static let maximumConcurrentRequests = 4

    package static func page(
        query: String, descriptor: EntityDescriptor, client: CubbyClient, page: Int, pageSize: Int
    ) async throws -> ListPage<EntityRow> {
        let matches = try await matches(query: query, allowedSources: [descriptor.key], client: client)
        let start = max(0, (page - 1) * pageSize)
        let rows = start < matches.count ? Array(matches.dropFirst(start).prefix(pageSize)).map(\.row) : []
        return ListPage(
            items: rows,
            meta: ListPageMeta(
                pageIndex: page, pageSize: pageSize, totalCount: matches.count,
                hasNextPage: start + rows.count < matches.count))
    }

    package static func matches(
        query: String, allowedSources: Set<EntityKey>, client: CubbyClient
    ) async throws -> [Match] {
        try await matches(queries: [query], allowedSources: allowedSources, client: client)
    }

    /// Runs every distinct query in parallel (bounded), merges hits for the same record keeping
    /// the strongest one, and hydrates each record once — reusing `hydrated` rows the caller
    /// already holds. Results keep the first query's server order, then later queries' new rows.
    package static func matches(
        queries: [String], allowedSources: Set<EntityKey>, client: CubbyClient,
        hydrated: [String: EntityRow] = [:]
    ) async throws -> [Match] {
        var seenQueries = Set<String>()
        let distinct = queries.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty && seenQueries.insert(normalizedQuery($0)).inserted }
        guard !distinct.isEmpty, !allowedSources.isEmpty else { return [] }
        let sources = allowedSources.sorted { $0.rawValue < $1.rawValue }

        let hitsByQuery = try await boundedMap(distinct) { query in
            try await client.search(query, kinds: sources, limit: SearchHit.maxLimit)
        }
        try Task.checkCancellation()

        var order: [String] = []
        var best:
            [String: (key: EntityKey, hit: SearchHit, queries: [String], perQuery: [String: SearchHit])] =
                [:]
        for (query, hits) in zip(distinct, hitsByQuery) {
            let normalized = normalizedQuery(query)
            for hit in hits {
                guard let key = hit.key, allowedSources.contains(key) else { continue }
                let id = "\(key.rawValue):\(hit.id)"
                if var existing = best[id] {
                    if existing.perQuery[normalized] == nil { existing.queries.append(query) }
                    if existing.perQuery[normalized].map({ Self.strength(hit) > Self.strength($0) }) ?? true {
                        existing.perQuery[normalized] = hit
                    }
                    if Self.strength(hit) > Self.strength(existing.hit) { existing.hit = hit }
                    best[id] = existing
                } else {
                    order.append(id)
                    best[id] = (key, hit, [query], [normalized: hit])
                }
            }
        }

        let toHydrate = order.compactMap { id -> (String, EntityKey, String)? in
            guard let entry = best[id], hydrated[id] == nil else { return nil }
            return (id, entry.key, entry.hit.id)
        }
        let fetched = try await boundedMap(toHydrate) { id, key, rowID in
            (id, try await client.row(EntityCatalog[key], id: rowID))
        }
        var rows = hydrated
        for (id, row) in fetched { if let row { rows[id] = row } }
        return order.compactMap { id in
            guard let entry = best[id], let row = rows[id] else { return nil }
            return Match(
                key: entry.key, row: row, hit: entry.hit, queries: entry.queries, hitsByQuery: entry.perQuery)
        }
    }

    /// The hit's normalized server strength; ties keep the earlier query's hit.
    private static func strength(_ hit: SearchHit) -> Double {
        PhotoEvidenceScorer.ServerTextHit(matchKind: hit.matchKind, scores: hit.scores).normalized
    }

    /// Maps `inputs` with at most `maximumConcurrentRequests` in flight, preserving input order.
    private static func boundedMap<Input: Sendable, Output: Sendable>(
        _ inputs: [Input], _ transform: @escaping @Sendable (Input) async throws -> Output
    ) async throws -> [Output] {
        guard !inputs.isEmpty else { return [] }
        return try await withThrowingTaskGroup(of: (Int, Output).self, returning: [Output].self) { group in
            var next = 0
            var results = [Output?](repeating: nil, count: inputs.count)
            func enqueue() {
                guard next < inputs.count else { return }
                let index = next
                let input = inputs[index]
                next += 1
                group.addTask { (index, try await transform(input)) }
            }
            for _ in 0..<min(maximumConcurrentRequests, inputs.count) { enqueue() }
            for try await (index, output) in group {
                results[index] = output
                try Task.checkCancellation()
                enqueue()
            }
            return results.compactMap { $0 }
        }
    }

    /// Whole OCR snippets are searched before their individual lines. This preserves useful label
    /// phrases such as a product name while still allowing a precise shortcode to stand alone.
    /// Barcode payloads are searched as their own queries: an identifier hit is the strongest
    /// text evidence there is.
    package static func queries(for analysis: PhotoLocalAnalysis) -> [String] {
        let text = analysis.recognizedText
            .sorted { lhs, rhs in
                lhs.confidence == rhs.confidence ? lhs.text < rhs.text : lhs.confidence > rhs.confidence
            }
            .map { $0.text.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { $0.count >= 3 }
        let barcodes = analysis.barcodes.filter { $0.count >= 6 }
        // With nothing left after trimming, the joined query would be "" and
        // still be returned (Cubby-iOS-Tests caught this once CI ran it).
        guard !text.isEmpty || !barcodes.isEmpty else { return [] }
        let combined = text.isEmpty ? [] : [text.prefix(4).joined(separator: " ")]
        var seen = Set<String>()
        return (barcodes + combined + text).filter { seen.insert($0.lowercased()).inserted }
    }
}
