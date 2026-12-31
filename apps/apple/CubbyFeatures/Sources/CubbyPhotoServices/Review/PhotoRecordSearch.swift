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
        /// Each query's own hit for this row, keyed by `normalizedQuery`. A strong hit from one
        /// query never stands in for a weaker hit from another.
        package let hitsByQuery: [String: SearchHit]

        package init(
            key: EntityKey, row: EntityRow, hit: SearchHit,
            hitsByQuery: [String: SearchHit]
        ) {
            self.key = key
            self.row = row
            self.hit = hit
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
    private nonisolated static let maximumLineQueries = 6

    package static func page(
        query: String, descriptor: EntityDescriptor, client: CubbyClient, page: Int, pageSize: Int
    ) async throws -> ListPage<EntityRow> {
        let matches = try await matches(query: query, allowedSources: [descriptor.key], client: client)
        let start = max(0, (page - 1) * pageSize)
        let rows = matches.dropFirst(start).prefix(pageSize).map(\.row)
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

        let hitsByQuery = try await distinct.concurrentMap(limit: maximumConcurrentRequests) { query in
            try await client.search(query, kinds: sources, limit: SearchHit.maxLimit)
        }
        try Task.checkCancellation()

        var order: [String] = []
        var best: [String: (key: EntityKey, hit: SearchHit, perQuery: [String: SearchHit])] = [:]
        for (query, hits) in zip(distinct, hitsByQuery) {
            let normalized = normalizedQuery(query)
            for hit in hits {
                guard let key = hit.key, allowedSources.contains(key) else { continue }
                let id = "\(key.rawValue):\(hit.id)"
                if var existing = best[id] {
                    if existing.perQuery[normalized].map({ Self.strength(hit) > Self.strength($0) }) ?? true {
                        existing.perQuery[normalized] = hit
                    }
                    if Self.strength(hit) > Self.strength(existing.hit) { existing.hit = hit }
                    best[id] = existing
                } else {
                    order.append(id)
                    best[id] = (key, hit, [normalized: hit])
                }
            }
        }

        let missing = order.compactMap { id -> (key: EntityKey, id: String)? in
            guard let entry = best[id], hydrated[id] == nil else { return nil }
            return (entry.key, entry.hit.id)
        }
        // One list read per type, not one detail read per hit; only a type without batch reads
        // is still read row by row.
        let requests = Dictionary(grouping: missing, by: \.key)
            .sorted { $0.key.rawValue < $1.key.rawValue }
            .flatMap { key, hits -> [(EntityKey, [String])] in
                hits.map(\.id).chunked(into: EntityCatalog[key].readsRowsInBatches ? SearchHit.maxLimit : 1)
                    .map { (key, $0) }
            }
        let fetched = try await requests.concurrentMap(limit: maximumConcurrentRequests) { key, ids in
            let descriptor = EntityCatalog[key]
            let rows =
                descriptor.readsRowsInBatches
                ? try await client.rows(descriptor, ids: ids)
                : [try await client.row(descriptor, id: ids[0])].compactMap(\.self)
            return rows.map { ("\(key.rawValue):\($0.id)", $0) }
        }
        try Task.checkCancellation()
        var rows = hydrated
        for (id, row) in fetched.joined() { rows[id] = row }
        return order.compactMap { id in
            guard let entry = best[id], let row = rows[id] else { return nil }
            return Match(key: entry.key, row: row, hit: entry.hit, hitsByQuery: entry.perQuery)
        }
    }

    /// The hit's normalized server strength; ties keep the earlier query's hit.
    private static func strength(_ hit: SearchHit) -> Double {
        PhotoEvidenceScorer.ServerTextHit(matchKind: hit.matchKind, scores: hit.scores).normalized
    }

    /// Whole OCR snippets are searched before their individual lines. This preserves useful label
    /// phrases such as a product name while still allowing a precise shortcode to stand alone.
    /// Barcode payloads are searched as their own queries: an identifier hit is the strongest
    /// text evidence there is. A menu or a book page has dozens of lines, so only the clearest
    /// few are searched, printed shortcodes first.
    package static func queries(for analysis: PhotoLocalAnalysis) -> [String] {
        let text = analysis.recognizedText
            .sorted { lhs, rhs in
                lhs.confidence == rhs.confidence ? lhs.text < rhs.text : lhs.confidence > rhs.confidence
            }
            .map { $0.text.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { $0.count >= 3 }
        let barcodes = analysis.barcodes.filter { $0.count >= 6 }
        let combined = text.isEmpty ? [] : [text.prefix(4).joined(separator: " ")]
        let shortcodes = text.filter { EntityCatalog.descriptor(forShortcode: $0) != nil }
        let lines = (shortcodes + text.filter { !shortcodes.contains($0) }).prefix(maximumLineQueries)
        var seen = Set<String>()
        return (barcodes + combined + lines).filter { seen.insert($0.lowercased()).inserted }
    }
}
