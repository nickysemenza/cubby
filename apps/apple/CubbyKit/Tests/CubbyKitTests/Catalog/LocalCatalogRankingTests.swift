import CubbyAPI
import Foundation
import Testing

@testable import CubbyKit

@Suite("LocalCatalogRanking golden vectors")
struct LocalCatalogRankingTests {
    private struct Vectors: Decodable {
        struct ShortcodeCase: Decodable {
            let input: String
            let expected: Bool
        }
        struct QueryTokenCase: Decodable {
            let query: String
            let tokens: [String]
        }
        struct DiacriticCase: Decodable {
            let input: String
            let folded: String
            let tokens: [String]
        }
        struct CatalogEntry: Decodable {
            let entityId: String
            let entityKind: String
            let shortcode: String
            let title: String
            let subtitle: String?
            let aliases: [String]?
            let keywords: [String]?
            let notesPreview: String?
        }
        struct RankingCase: Decodable {
            let name: String
            let query: String
            let expectedIds: [String]?
            let expectedIdsSet: [String]?
            let firstMatchKind: String?
            let firstMatchField: String?
        }

        let shortcodes: [ShortcodeCase]
        let queryTokens: [QueryTokenCase]
        let diacriticFolding: [DiacriticCase]
        let catalog: [CatalogEntry]
        let rankingCases: [RankingCase]
    }

    @Test func pinsShortcodeDetectionQueryTokensDiacriticsAndCoreRanking() async throws {
        let vectors = try GoldenVectors.decode(Vectors.self, named: "local-catalog-search")

        for item in vectors.shortcodes {
            let normalized = LocalCatalogRanking.normalize(item.input)
            #expect(
                LocalCatalogRanking.isShortcodeCandidate(normalized) == item.expected,
                "shortcode \(item.input)"
            )
        }

        for item in vectors.queryTokens {
            #expect(
                LocalCatalogRanking.queryTokens(for: item.query) == item.tokens,
                "queryTokens \(item.query)"
            )
        }

        for item in vectors.diacriticFolding {
            #expect(
                LocalCatalogRanking.normalize(item.input) == item.folded,
                "folded \(item.input)"
            )
            #expect(
                LocalCatalogRanking.tokens(in: item.input) == item.tokens,
                "tokens \(item.input)"
            )
        }

        // Verify stopwords were generated from `SEARCH_STOPWORDS`.
        #expect(SharedConstants.searchStopwords.contains("of"))
        #expect(SharedConstants.searchStopwords.contains("and"))
        #expect(SharedConstants.searchStopwords.contains("the"))
        #expect(!SharedConstants.searchStopwords.contains("olive"))

        let scope = LocalCatalogScope(
            hostKey: "https://cubby.test.invalid",
            memberKey: "account:LPY-GOLD1",
            schemaVersion: LocalCatalogStore.currentSchemaVersion
        )
        let store = try LocalCatalogStore.make(scope: scope, inMemory: true)
        let upserts: [[String: Any]] = vectors.catalog.map { entry in
            [
                "op": "upsert",
                "entityKind": entry.entityKind,
                "entityId": entry.entityId,
                "id": entry.shortcode,
                "title": entry.title,
                "subtitle": entry.subtitle ?? NSNull(),
                "typeHint": NSNull(),
                "aliases": entry.aliases ?? [],
                "keywords": entry.keywords ?? [],
                "notesPreview": entry.notesPreview ?? "",
                "emoji": NSNull(),
                "coverImageKey": NSNull(),
                "facts": [] as [String],
                "revision": "1",
            ]
        }
        let payload: [String: Any] = [
            "schemaVersion": 1,
            "resetRequired": false,
            "serverRevision": "1",
            "hasMore": false,
            "hasPendingCommits": false,
            "nextCursor": "cur-1",
            "items": upserts,
        ]
        let data = try JSONSerialization.data(withJSONObject: payload)
        let delta = try JSONDecoder().decode(CatalogDeltaOutput.self, from: data)
        try await store.applyDelta(delta)

        for scenario in vectors.rankingCases {
            let hits = try store.search(scenario.query)
            let ids = hits.map(\.hit.id)
            if let expectedIds = scenario.expectedIds {
                #expect(ids == expectedIds, "\(scenario.name)")
            }
            if let expectedIdsSet = scenario.expectedIdsSet {
                #expect(ids.sorted() == expectedIdsSet.sorted(), "\(scenario.name)")
            }
            if let firstMatchKind = scenario.firstMatchKind {
                #expect(hits.first?.hit.matchKind.rawValue == firstMatchKind, "\(scenario.name)")
            }
            if let firstMatchField = scenario.firstMatchField {
                #expect(hits.first?.hit.matchField.rawValue == firstMatchField, "\(scenario.name)")
            }
        }
    }
}
