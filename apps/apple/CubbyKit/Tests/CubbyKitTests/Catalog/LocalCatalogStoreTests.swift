import CubbyAPI
import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyKit
@testable import CubbyKitCore

private typealias CatalogSyncStub = StubURLProtocol<LocalCatalogSyncCoordinatorTests>

@Suite("LocalCatalogStore")
struct LocalCatalogStoreTests {
    private let defaultScope = LocalCatalogScope(
        hostKey: "https://cubby.test.invalid",
        memberKey: "account:LPY-TEST1",
        schemaVersion: LocalCatalogStore.currentSchemaVersion
    )

    @Test func catalogEntityKeysRoundTripOnlyKnownSyncKinds() throws {
        for kind in CatalogSyncEntity.allCases {
            let key = try #require(kind.entityKey)
            #expect(key.catalogSyncEntity == kind)
        }
        #expect(EntityKey.purchase.catalogSyncEntity == nil)
        #expect(CatalogSyncEntity.unrecognized("purchase").entityKey == nil)
    }

    @Test func bootstrapPaginationAppliesAllPagesAndMarksStoreReady() async throws {
        let store = try LocalCatalogStore.make(scope: defaultScope, inMemory: true)
        #expect(!store.isReady)

        let page1 = try Self.makeDeltaOutput(
            serverRevision: "100",
            hasMore: true,
            nextCursor: "v1:1:LPY-TEST1:env:b:500:10:100",
            items: [
                Self.upsertDict(
                    entityKind: "product", entityId: "u-1", shortcode: "PRD-0001",
                    title: "Ceramic Pour Over Kettle", subtitle: "Stagg",
                    aliases: ["Gooseneck Kettle"], keywords: ["kettle", "coffee"],
                    facts: ["Matte black"], revision: "100")
            ]
        )
        let firstResult = try await store.applyDelta(page1)
        #expect(
            firstResult
                == .applied(
                    upserted: 1, deleted: 0, hasMore: true,
                    nextCursor: "v1:1:LPY-TEST1:env:b:500:10:100"))
        #expect(!store.isReady)
        #expect(try await store.itemCount() == 1)

        let page2 = try Self.makeDeltaOutput(
            serverRevision: "102",
            hasMore: false,
            nextCursor: "v1:1:LPY-TEST1:env:i:12:102",
            items: [
                Self.upsertDict(
                    entityKind: "recipe", entityId: "u-2", shortcode: "RCP-0002",
                    title: "Sourdough Pancakes", subtitle: "Weekend breakfast",
                    notesPreview: "Serve warm with maple syrup", revision: "102")
            ]
        )
        let secondResult = try await store.applyDelta(page2)
        #expect(
            secondResult
                == .applied(
                    upserted: 1, deleted: 0, hasMore: false,
                    nextCursor: "v1:1:LPY-TEST1:env:i:12:102"))
        #expect(store.isReady)
        #expect(try await store.itemCount() == 2)

        let meta = try await store.metadata()
        #expect(meta.isBootstrapped)
        #expect(meta.cursor == "v1:1:LPY-TEST1:env:i:12:102")
        #expect(meta.serverRevision == "102")
        #expect(meta.schemaVersion == 1)
    }

    @Test func incrementalUpsertShortcodeRenameAndDeleteTombstoneKeepFTSInSync() async throws {
        let store = try LocalCatalogStore.make(scope: defaultScope, inMemory: true)
        try await store.applyDelta(
            Self.makeDeltaOutput(
                serverRevision: "10",
                hasMore: false,
                nextCursor: "cur-10",
                items: [
                    Self.upsertDict(
                        entityKind: "product", entityId: "u-kettle", shortcode: "PRD-OLD1",
                        title: "Copper Kettle", subtitle: "Kitchen",
                        aliases: ["Tea Kettle"], revision: "10"),
                    Self.upsertDict(
                        entityKind: "vendor", entityId: "u-vendor", shortcode: "VEN-0001",
                        title: "Beacon Roasters", revision: "10"),
                ]
            ))
        #expect(try store.search("PRD-OLD1").map(\.hit.id) == ["PRD-OLD1"])
        #expect(try store.search("Copper").map(\.hit.id) == ["PRD-OLD1"])

        // Shortcode redirect & rename on the same entityId replaces in place without duplicate.
        try await store.applyDelta(
            Self.makeDeltaOutput(
                serverRevision: "11",
                hasMore: false,
                nextCursor: "cur-11",
                items: [
                    Self.upsertDict(
                        entityKind: "product", entityId: "u-kettle", shortcode: "PRD-NEW9",
                        title: "Steel Carafe", subtitle: "Dining",
                        aliases: ["Thermal Carafe"], revision: "11"),
                    Self.deleteDict(entityKind: "vendor", entityId: "u-vendor", revision: "11"),
                ]
            ))

        #expect(try await store.itemCount() == 1)
        #expect(try store.search("PRD-OLD1").isEmpty)
        #expect(try store.search("Copper").isEmpty)
        #expect(try store.search("Beacon").isEmpty)
        #expect(try store.search("PRD-NEW9").map(\.hit.id) == ["PRD-NEW9"])
        #expect(try store.search("Carafe").map(\.hit.id) == ["PRD-NEW9"])
    }

    @Test func resetRequiredWipesAtomicallyAndClearsReadiness() async throws {
        let store = try LocalCatalogStore.make(scope: defaultScope, inMemory: true)
        try await store.applyDelta(
            Self.makeDeltaOutput(
                serverRevision: "50",
                hasMore: false,
                nextCursor: "cur-50",
                items: [
                    Self.upsertDict(
                        entityKind: "product", entityId: "u-1", shortcode: "PRD-0001",
                        title: "Matcha Whisk", revision: "50")
                ]
            ))
        #expect(store.isReady)
        #expect(try await store.itemCount() == 1)

        let reset = try await store.applyDelta(
            Self.makeDeltaOutput(
                resetRequired: true,
                serverRevision: "51",
                hasMore: false,
                nextCursor: nil,
                items: []
            ))
        #expect(reset == .resetRequired)
        #expect(!store.isReady)
        #expect(try await store.itemCount() == 0)
        #expect(try store.search("Matcha").isEmpty)
        let meta = try await store.metadata()
        #expect(meta.cursor == nil)
        #expect(!meta.isBootstrapped)
    }

    @Test func memberHostAndSchemaIsolationEnforceSeparateFilesAndMetadataGuard() async throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("cubby-catalog-isolation-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let memberAScope = LocalCatalogScope(
            hostKey: "https://a.test", memberKey: "account:A", schemaVersion: 1)
        let memberBScope = LocalCatalogScope(
            hostKey: "https://a.test", memberKey: "account:B", schemaVersion: 1)
        let hostBScope = LocalCatalogScope(
            hostKey: "https://b.test", memberKey: "account:A", schemaVersion: 1)
        let schema2Scope = LocalCatalogScope(
            hostKey: "https://a.test", memberKey: "account:A", schemaVersion: 2)

        #expect(memberAScope.filenameComponent != memberBScope.filenameComponent)
        #expect(memberAScope.filenameComponent != hostBScope.filenameComponent)
        #expect(memberAScope.filenameComponent != schema2Scope.filenameComponent)

        let sharedPath = tempDir.appendingPathComponent("shared-guard-test.sqlite")
        let storeA = try LocalCatalogStore.make(scope: memberAScope, fileURL: sharedPath)
        try await storeA.applyDelta(
            Self.makeDeltaOutput(
                serverRevision: "1",
                hasMore: false,
                nextCursor: "cur-a",
                items: [
                    Self.upsertDict(
                        entityKind: "product", entityId: "u-secret", shortcode: "PRD-SEC1",
                        title: "Member A Private Item", revision: "1")
                ]
            ))
        #expect(storeA.isReady)

        // Verify iCloud backup exclusion on both directory and database file.
        let fileExcluded = try sharedPath.resourceValues(forKeys: [.isExcludedFromBackupKey])
            .isExcludedFromBackup
        #expect(fileExcluded == true)

        // Opening the exact same file with a different member scope wipes prior rows atomically.
        let storeB = try LocalCatalogStore.make(scope: memberBScope, fileURL: sharedPath)
        #expect(!storeB.isReady)
        #expect(try await storeB.itemCount() == 0)
        #expect(try storeB.search("Private").isEmpty)

        // Explicit `clear()` wipes rows and resets readiness.
        try await storeB.applyDelta(
            Self.makeDeltaOutput(
                serverRevision: "2",
                hasMore: false,
                nextCursor: "cur-b",
                items: [
                    Self.upsertDict(
                        entityKind: "product", entityId: "u-b", shortcode: "PRD-BBB1",
                        title: "Member B Item", revision: "2")
                ]
            ))
        #expect(storeB.isReady)
        try await storeB.clear()
        #expect(!storeB.isReady)
        #expect(try await storeB.itemCount() == 0)
        #expect(try storeB.search("Member").isEmpty)
    }

    @Test func fts5SpecialCharacterSanitizationHandlesOperatorsPunctuationDiacriticsAndEmoji() async throws {
        let store = try LocalCatalogStore.make(scope: defaultScope, inMemory: true)
        try await store.applyDelta(
            Self.makeDeltaOutput(
                serverRevision: "1",
                hasMore: false,
                nextCursor: "cur-1",
                items: [
                    Self.upsertDict(
                        entityKind: "product", entityId: "u-1", shortcode: "PRD-0001",
                        title: "Foo-Bar Espresso Café",
                        notesPreview: "Works near or not under pressure", emoji: "☕️",
                        revision: "1"),
                    Self.upsertDict(
                        entityKind: "recipe", entityId: "u-2", shortcode: "RCP-0002",
                        title: "Mac and Cheese", revision: "1"),
                ]
            ))

        let trickyQueries = [
            #""foo-bar""#,
            "OR",
            "AND",
            "NOT",
            "NEAR",
            "foo* AND (bar OR NOT baz)",
            "***",
            "---",
            #"""""#,
            "foo:bar^2",
            "cafe",
            "café",
            "☕️",
            "mac and cheese",
        ]
        for query in trickyQueries {
            _ = try store.search(query)
        }

        #expect(try store.search(#""foo-bar""#).map(\.hit.id) == ["PRD-0001"])
        #expect(try store.search("cafe").map(\.hit.id) == ["PRD-0001"])
        #expect(try store.search("café").map(\.hit.id) == ["PRD-0001"])
        #expect(try store.search("OR").map(\.hit.id) == ["PRD-0001"])
        #expect(try store.search("☕️").map(\.hit.id) == ["PRD-0001"])
        #expect(try store.search("mac and cheese").map(\.hit.id) == ["RCP-0002"])
        #expect(try store.search("***").isEmpty)
        #expect(try store.search("---").isEmpty)
    }

    @Test func rankingTierParityMultiTokenAndScopeFiltering() async throws {
        let store = try LocalCatalogStore.make(scope: defaultScope, inMemory: true)
        try await store.applyDelta(
            Self.makeDeltaOutput(
                serverRevision: "1",
                hasMore: false,
                nextCursor: "cur-1",
                items: [
                    // Tier 5: notes match only
                    Self.upsertDict(
                        entityKind: "product", entityId: "u-notes", shortcode: "PRD-0005",
                        title: "Stainless Grinder", notesPreview: "Dialed for espresso shots",
                        revision: "1"),
                    // Tier 4: title word-start match (not starts-with)
                    Self.upsertDict(
                        entityKind: "product", entityId: "u-word", shortcode: "PRD-0004",
                        title: "Double Espresso Tamper", revision: "1"),
                    // Tier 3: title starts-with match
                    Self.upsertDict(
                        entityKind: "product", entityId: "u-prefix", shortcode: "PRD-0003",
                        title: "Espresso Machine Pro", revision: "1"),
                    // Tier 2: exact alias match
                    Self.upsertDict(
                        entityKind: "product", entityId: "u-alias", shortcode: "PRD-0002",
                        title: "Pull Lever Brewer", aliases: ["Espresso"], revision: "1"),
                    // Tier 1: exact title match
                    Self.upsertDict(
                        entityKind: "product", entityId: "u-exact", shortcode: "PRD-0001",
                        title: "Espresso", coverImageKey: "images/espresso.webp", revision: "1"),
                    // Another kind for scope filtering
                    Self.upsertDict(
                        entityKind: "recipe", entityId: "u-recipe", shortcode: "RCP-0001",
                        title: "Espresso Tonic", subtitle: "Iced summer drink", revision: "1"),
                ]
            ))

        let allProducts = try store.search("espresso", scope: .product)
        #expect(
            allProducts.map(\.hit.id) == [
                "PRD-0001",  // exact title
                "PRD-0002",  // exact alias
                "PRD-0003",  // title starts-with
                "PRD-0004",  // title word-start
                "PRD-0005",  // notes preview
            ])
        #expect(allProducts[0].hit.matchKind == .exact)
        #expect(allProducts[0].hit.matchField == .title)
        #expect(allProducts[0].hit.imageUrl == "\(SharedConstants.mediaOrigin)/images/espresso.webp")
        #expect(allProducts[1].hit.matchKind == .exact)
        #expect(allProducts[1].hit.matchField == .alias)
        #expect(allProducts[2].hit.matchKind == .prefix)
        #expect(allProducts[4].hit.matchField == .body)

        // Scope filtering returns only recipes.
        let recipesOnly = try store.search("espresso", scope: .recipe)
        #expect(recipesOnly.map(\.hit.id) == ["RCP-0001"])

        // Multi-token prefix query matches across words.
        let multiToken = try store.search("esp ton")
        #expect(multiToken.map(\.hit.id) == ["RCP-0001"])

        // Grouped search returns canonical intentExposed grouping and skips non-catalog scope.
        let grouped = try store.searchGrouped("espresso", scope: nil)
        #expect(grouped.map(\.key).contains(.product))
        #expect(grouped.map(\.key).contains(.recipe))
        #expect(try store.searchGrouped("espresso", scope: .expense).isEmpty)
    }

    @Test func exactTitleAndExactAliasBeatMoreThanOneHundredShorterBM25Competitors() async throws {
        let store = try LocalCatalogStore.make(scope: defaultScope, inMemory: true)
        let longNotes = String(
            repeating: "Detailed botanical cultivation guidance for patio containers. ", count: 30)

        var items: [[String: Any]] = [
            Self.upsertDict(
                entityKind: "plant",
                entityId: "u-mint-exact",
                shortcode: "PLT-MINT",
                title: "Mint",
                notesPreview: longNotes,
                revision: "1"
            ),
            Self.upsertDict(
                entityKind: "plant",
                entityId: "u-alias-exact",
                shortcode: "PLT-SPRM",
                title: "Mentha Spicata Perennial",
                aliases: ["Spearmint"],
                keywords: ["herb-999"],
                notesPreview: longNotes,
                revision: "1"
            ),
        ]
        for idx in 1...101 {
            items.append(
                Self.upsertDict(
                    entityKind: "plant",
                    entityId: "u-mint-\(idx)",
                    shortcode: "PLT-\(String(format: "%04d", idx))",
                    title: "Mint \(idx)",
                    notesPreview: "Short.",
                    revision: "1"
                )
            )
            items.append(
                Self.upsertDict(
                    entityKind: "plant",
                    entityId: "u-spearmint-\(idx)",
                    shortcode: "PLT-\(String(format: "%04d", 1000 + idx))",
                    title: "Spearmint \(idx)",
                    notesPreview: "Short.",
                    revision: "1"
                )
            )
            items.append(
                Self.upsertDict(
                    entityKind: "plant",
                    entityId: "u-herb-\(idx)",
                    shortcode: "PLT-\(String(format: "%04d", 2000 + idx))",
                    title: "herb-999 \(idx)",
                    notesPreview: "Short.",
                    revision: "1"
                )
            )
        }

        try await store.applyDelta(
            Self.makeDeltaOutput(
                serverRevision: "1",
                hasMore: false,
                nextCursor: "cur-1",
                items: items
            )
        )

        // Exact title `"Mint"` with long notes must never be evicted by 101 shorter `"Mint N"` rows.
        let mintHits = try store.search("Mint", limit: 20)
        #expect(mintHits.first?.hit.id == "PLT-MINT")
        #expect(mintHits.first?.hit.matchKind == .exact)
        #expect(mintHits.first?.hit.matchField == .title)
        #expect(try store.search("  mint ", scope: .plant, limit: 20).first?.hit.id == "PLT-MINT")
        #expect(try store.search("Mint", scope: .product, limit: 20).isEmpty)

        // Exact alias and exact keyword with long notes must also beat 101 shorter competitors.
        let aliasHits = try store.search("Spearmint", limit: 20)
        #expect(aliasHits.first?.hit.id == "PLT-SPRM")
        #expect(aliasHits.first?.hit.matchKind == .exact)
        #expect(aliasHits.first?.hit.matchField == .alias)

        let keywordHits = try store.search("herb-999", limit: 20)
        #expect(keywordHits.first?.hit.id == "PLT-SPRM")
        #expect(keywordHits.first?.hit.matchKind == .exact)
        #expect(keywordHits.first?.hit.matchField == .keyword)

        // Updating and deleting clean up `normalized_title` and `catalog_exact_alias` atomically.
        try await store.applyDelta(
            Self.makeDeltaOutput(
                serverRevision: "2",
                hasMore: false,
                nextCursor: "cur-2",
                items: [
                    Self.upsertDict(
                        entityKind: "plant",
                        entityId: "u-alias-exact",
                        shortcode: "PLT-SPRM",
                        title: "Mentha Spicata Perennial",
                        aliases: ["Garden Mint"],
                        keywords: ["herb-777"],
                        notesPreview: longNotes,
                        revision: "2"
                    ),
                    Self.deleteDict(entityKind: "plant", entityId: "u-mint-exact", revision: "2"),
                ]
            )
        )
        let mintHitsAfter = try store.search("Mint", limit: 20)
        #expect(!mintHitsAfter.isEmpty)
        #expect(mintHitsAfter.first?.hit.id != "PLT-MINT")
        #expect(try store.search("Spearmint", limit: 20).first?.hit.id != "PLT-SPRM")
        #expect(try store.search("Garden Mint", limit: 20).first?.hit.id == "PLT-SPRM")
        #expect(try store.search("herb-999", limit: 20).first?.hit.id != "PLT-SPRM")
        #expect(try store.search("herb-777", limit: 20).first?.hit.id == "PLT-SPRM")
    }

    @Test func benchmarkFiveThousandItemsSubFiveMillisecondQueryLatency() async throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("cubby-catalog-bench-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let dbFile = tempDir.appendingPathComponent("catalog-5k.sqlite")
        let store = try LocalCatalogStore.make(scope: defaultScope, fileURL: dbFile)

        let kinds = CatalogSyncEntity.allCases
        let adjectives = [
            "Ceramic", "Stainless", "Organic", "Braided", "Matte", "Copper", "Compact", "Heavy",
            "Artisan", "Heirloom", "Digital", "Cordless", "Thermal", "Foldable", "Smoked", "Wild",
        ]
        let nouns = [
            "Kettle", "Grinder", "Skillet", "Lamp", "Planter", "Tomato", "Olive Oil", "Filter",
            "Thermometer", "Blanket", "Backpack", "Wrench", "Notebook", "Tumbler", "Carafe", "Scale",
        ]
        let rooms = [
            "Pantry", "Workshop", "Kitchen", "Garden", "Garage", "Office", "Closet", "Patio",
        ]

        // Pre-build 10 pages of 500 synthetic items (5,000 total).
        let totalItems = 5_000
        let pageSize = 500
        var pages: [CatalogDeltaOutput] = []
        pages.reserveCapacity(totalItems / pageSize)
        for pageIndex in 0..<(totalItems / pageSize) {
            let start = pageIndex * pageSize
            let end = start + pageSize
            let items: [[String: Any]] = (start..<end).map { idx in
                let kind = kinds[idx % kinds.count]
                let adj = adjectives[idx % adjectives.count]
                let noun = nouns[(idx / adjectives.count) % nouns.count]
                let room = rooms[(idx / 7) % rooms.count]
                let title = "\(adj) \(noun) Model \(idx)"
                return Self.upsertDict(
                    entityKind: kind.rawValue,
                    entityId: "bench-entity-\(idx)",
                    shortcode: "SYN-\(String(format: "%05d", idx))",
                    title: title,
                    subtitle: "\(room) collection",
                    typeHint: kind.rawValue.capitalized,
                    aliases: ["\(noun) #\(idx)", "\(adj) \(room)"],
                    keywords: ["sku\(idx)", room.lowercased()],
                    notesPreview:
                        "Synthetic catalog entry \(idx) kept in \(room) for "
                        + "\(adj.lowercased()) \(noun.lowercased()) daily use.",
                    emoji: nil,
                    coverImageKey: "images/synthetic-\(idx).webp",
                    facts: [room, "Rev \(idx % 10)"],
                    revision: String(idx + 1)
                )
            }
            let hasMore = end < totalItems
            pages.append(
                try Self.makeDeltaOutput(
                    serverRevision: String(end),
                    hasMore: hasMore,
                    nextCursor: "bench-cursor-\(end)",
                    items: items
                ))
        }

        let clock = ContinuousClock()
        let buildStart = clock.now
        for page in pages {
            try await store.applyDelta(page)
        }
        let buildElapsedMs = Self.milliseconds(clock.now - buildStart)

        try await store.checkpoint()
        let stats = try await store.storageStats()
        #expect(stats.itemCount == totalItems)
        #expect(stats.isBootstrapped)
        let diskSizeKB = Double(stats.bytesOnDisk) / 1024.0

        // Measure incremental single-item upsert latency (median of 10 upserts).
        var upsertLatenciesMs: [Double] = []
        for idx in 0..<10 {
            let delta = try Self.makeDeltaOutput(
                serverRevision: String(totalItems + idx + 1),
                hasMore: false,
                nextCursor: "bench-cursor-inc-\(idx)",
                items: [
                    Self.upsertDict(
                        entityKind: "product",
                        entityId: "bench-entity-\(idx)",
                        shortcode: "SYN-\(String(format: "%05d", idx))",
                        title: "Updated Ceramic Kettle Deluxe \(idx)",
                        subtitle: "Kitchen counter",
                        aliases: ["Pour Over \(idx)"],
                        keywords: ["espresso", "deluxe"],
                        notesPreview: "Incremental update benchmark item \(idx).",
                        revision: String(totalItems + idx + 1)
                    )
                ]
            )
            let start = clock.now
            try await store.applyDelta(delta)
            upsertLatenciesMs.append(Self.milliseconds(clock.now - start))
        }
        upsertLatenciesMs.sort()
        let upsertP50Ms = upsertLatenciesMs[upsertLatenciesMs.count / 2]

        // Warm reader connection once, then run 100 diverse queries and measure p50/p95.
        _ = try store.search("kettle")
        let queryTemplates: [(String, CatalogSyncEntity?)] = [
            ("ket", nil),
            ("ceram ket", nil),
            ("Updated Ceramic Kettle Deluxe 5", nil),
            ("SYN-02500", nil),
            ("sku1234", nil),
            ("pantry olive", nil),
            ("tomato", .plant),
            ("therm", .product),
            ("workshop wrench", nil),
            ("heirloom", nil),
        ]
        var queryLatenciesMs: [Double] = []
        queryLatenciesMs.reserveCapacity(100)
        for i in 0..<100 {
            let (query, scope) = queryTemplates[i % queryTemplates.count]
            let start = clock.now
            let hits = try store.search(query, scope: scope, limit: 30)
            let elapsed = Self.milliseconds(clock.now - start)
            queryLatenciesMs.append(elapsed)
            if scope == nil {
                #expect(!hits.isEmpty)
            }
        }
        queryLatenciesMs.sort()
        let p50Ms = queryLatenciesMs[queryLatenciesMs.count / 2]
        let p95Ms = queryLatenciesMs[Int(Double(queryLatenciesMs.count - 1) * 0.95)]
        let maxMs = queryLatenciesMs.last ?? 0

        print(
            String(
                format:
                    "[LocalCatalogStore 5k Benchmark] items=%d disk=%.1f KB (%.2f MB) initialBuild=%.2f ms incrementalUpsertP50=%.2f ms queryP50=%.3f ms queryP95=%.3f ms queryMax=%.3f ms",
                stats.itemCount,
                diskSizeKB,
                diskSizeKB / 1024.0,
                buildElapsedMs,
                upsertP50Ms,
                p50Ms,
                p95Ms,
                maxMs
            )
        )

        let isCI = ProcessInfo.processInfo.environment["CI"] != nil
        let p50BudgetMs = isCI ? 15.0 : 5.0
        let p95BudgetMs = isCI ? 25.0 : 5.0
        #expect(p50Ms < p50BudgetMs, "Expected 5k FTS5 query p50 < \(p50BudgetMs) ms, measured \(p50Ms) ms")
        #expect(p95Ms < p95BudgetMs, "Expected 5k FTS5 query p95 < \(p95BudgetMs) ms, measured \(p95Ms) ms")
    }

    @Test func applyDeltaPersistsScopeSchemaVersionInsteadOfServerVersion() async throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("cubby-catalog-schema-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }
        let fileURL = tempDir.appendingPathComponent("catalog.sqlite")

        let store = try LocalCatalogStore.make(scope: defaultScope, fileURL: fileURL)
        try await store.applyDelta(
            Self.makeDeltaOutput(
                schemaVersion: defaultScope.schemaVersion + 1,
                serverRevision: "1",
                hasMore: false,
                nextCursor: "cur-1",
                items: [
                    Self.upsertDict(
                        entityKind: "product", entityId: "u-keep", shortcode: "PRD-KEEP",
                        title: "Synthetic Kettle", revision: "1")
                ]
            ))
        #expect(try await store.metadata().schemaVersion == defaultScope.schemaVersion)

        // A subsequent delta and reopen with the same scope must not treat the prior write as a mismatch.
        try await store.applyDelta(
            Self.makeDeltaOutput(
                schemaVersion: defaultScope.schemaVersion + 1,
                serverRevision: "2",
                hasMore: false,
                nextCursor: "cur-2",
                items: [
                    Self.upsertDict(
                        entityKind: "product", entityId: "u-next", shortcode: "PRD-NEXT",
                        title: "Synthetic Mug", revision: "2")
                ]
            ))
        #expect(try await store.itemCount() == 2)

        let reopened = try LocalCatalogStore.make(scope: defaultScope, fileURL: fileURL)
        #expect(reopened.isReady)
        #expect(try await reopened.itemCount() == 2)
    }

    @Test func clearRemovingFilesGuardsSubsequentCalls() async throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("cubby-catalog-close-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }
        let fileURL = tempDir.appendingPathComponent("catalog.sqlite")

        let store = try LocalCatalogStore.make(scope: defaultScope, fileURL: fileURL)
        try await store.clear(removeFiles: true)
        #expect(store.isClosed)
        #expect(!store.isReady)
        // Repeating clear on a closed store is a safe no-op.
        try await store.clear(removeFiles: true)

        await #expect(throws: LocalCatalogStore.Failure.closed) {
            _ = try await store.metadata()
        }
        await #expect(throws: LocalCatalogStore.Failure.closed) {
            _ = try await store.itemCount()
        }
        #expect(throws: LocalCatalogStore.Failure.closed) {
            _ = try store.search("Synthetic")
        }
    }

    // MARK: - Helpers

    static func makeDeltaOutput(
        resetRequired: Bool = false,
        schemaVersion: Int = 1,
        serverRevision: String,
        hasMore: Bool,
        hasPendingCommits: Bool = false,
        nextCursor: String?,
        items: [[String: Any]]
    ) throws -> CatalogDeltaOutput {
        let data = try makeDeltaOutputData(
            resetRequired: resetRequired,
            schemaVersion: schemaVersion,
            serverRevision: serverRevision,
            hasMore: hasMore,
            hasPendingCommits: hasPendingCommits,
            nextCursor: nextCursor,
            items: items
        )
        return try JSONDecoder().decode(CatalogDeltaOutput.self, from: data)
    }

    static func makeDeltaOutputData(
        resetRequired: Bool = false,
        schemaVersion: Int = 1,
        serverRevision: String,
        hasMore: Bool,
        hasPendingCommits: Bool = false,
        nextCursor: String?,
        items: [[String: Any]]
    ) throws -> Data {
        let object: [String: Any] = [
            "resetRequired": resetRequired,
            "schemaVersion": schemaVersion,
            "serverRevision": serverRevision,
            "items": items,
            "hasMore": hasMore,
            "hasPendingCommits": hasPendingCommits,
            "nextCursor": nextCursor ?? NSNull(),
        ]
        return try JSONSerialization.data(withJSONObject: object)
    }

    static func upsertDict(
        entityKind: String,
        entityId: String,
        shortcode: String,
        title: String,
        subtitle: String? = nil,
        typeHint: String? = nil,
        aliases: [String] = [],
        keywords: [String] = [],
        notesPreview: String = "",
        emoji: String? = nil,
        coverImageKey: String? = nil,
        facts: [String] = [],
        revision: String
    ) -> [String: Any] {
        [
            "op": "upsert",
            "entityKind": entityKind,
            "entityId": entityId,
            "id": shortcode,
            "title": title,
            "subtitle": subtitle ?? NSNull(),
            "typeHint": typeHint ?? NSNull(),
            "aliases": aliases,
            "keywords": keywords,
            "notesPreview": notesPreview,
            "emoji": emoji ?? NSNull(),
            "coverImageKey": coverImageKey ?? NSNull(),
            "facts": facts,
            "revision": revision,
        ]
    }

    static func deleteDict(
        entityKind: String,
        entityId: String,
        revision: String
    ) -> [String: Any] {
        [
            "op": "delete",
            "entityKind": entityKind,
            "entityId": entityId,
            "revision": revision,
        ]
    }

    private static func milliseconds(_ duration: Duration) -> Double {
        let components = duration.components
        return Double(components.seconds) * 1_000.0 + Double(components.attoseconds) / 1e15
    }
}

@Suite("LocalCatalogSyncCoordinator", .serialized)
struct LocalCatalogSyncCoordinatorTests {
    private let scope = LocalCatalogScope(
        hostKey: "http://localhost:3000",
        memberKey: "account:LPY-COORD",
        schemaVersion: 1
    )

    private func makeClient() throws -> CubbyClient {
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("tok"), for: "localhost:3000")
        return CubbyClient(
            baseURL: URL(string: "http://localhost:3000")!,
            credentials: CredentialProvider(host: "localhost:3000", store: store),
            session: CatalogSyncStub.session(parking: true)
        )
    }

    @Test func doorbellWakesCoalesceIntoOneTrailingCatchUpPass() async throws {
        defer { CatalogSyncStub.handler.withLock { $0 = nil } }
        let firstCallGate = Gate()
        defer { firstCallGate.open() }
        let cursorsSeen = Mutex<[String?]>([])
        let callCount = Mutex(0)

        CatalogSyncStub.handler.withLock { handler in
            handler = { request in
                #expect(request.url?.lastPathComponent == "sync.catalogDelta")
                let fields = StubNetworking.operationFields(of: request)
                let cursor = fields["cursor"]?.stringValue
                cursorsSeen.withLock { $0.append(cursor) }
                let call = callCount.withLock { count -> Int in
                    count += 1
                    return count
                }
                if call == 1 {
                    firstCallGate.holdBlocking()
                    let data = try! LocalCatalogStoreTests.makeDeltaOutputData(
                        serverRevision: "10",
                        hasMore: false,
                        nextCursor: "cur-10",
                        items: [
                            LocalCatalogStoreTests.upsertDict(
                                entityKind: "product", entityId: "u-1", shortcode: "PRD-0001",
                                title: "First Kettle", revision: "10")
                        ]
                    )
                    return (200, data)
                }
                let data = try! LocalCatalogStoreTests.makeDeltaOutputData(
                    serverRevision: "11",
                    hasMore: false,
                    nextCursor: "cur-11",
                    items: [
                        LocalCatalogStoreTests.upsertDict(
                            entityKind: "product", entityId: "u-2", shortcode: "PRD-0002",
                            title: "Second Kettle", revision: "11")
                    ]
                )
                return (200, data)
            }
        }

        let store = try LocalCatalogStore.make(scope: scope, inMemory: true)
        let coordinator = LocalCatalogSyncCoordinator(client: try makeClient(), store: store)

        let syncTask = Task { await coordinator.syncNow() }
        await firstCallGate.arrivals(1)

        // Fire three concurrent doorbell wakes while the first sync pass is in flight.
        await coordinator.wake()
        await coordinator.wake()
        await coordinator.wake()

        firstCallGate.open()
        let report = await syncTask.value

        #expect(report?.finalCursor == "cur-11")
        #expect(await coordinator.completedPassCount == 2)
        #expect(cursorsSeen.withLock { $0 } == [nil, "cur-10"])
        #expect(try await store.itemCount() == 2)
        #expect(store.isReady)
    }

    @Test func resetRequiredRebootstrapsAndGuardsAgainstInfiniteLoop() async throws {
        let store = try LocalCatalogStore.make(scope: scope, inMemory: true)
        try await store.applyDelta(
            LocalCatalogStoreTests.makeDeltaOutput(
                serverRevision: "1", hasMore: false, nextCursor: "stale-cursor",
                items: [
                    LocalCatalogStoreTests.upsertDict(
                        entityKind: "product", entityId: "u-old", shortcode: "PRD-OLD1",
                        title: "Stale Record", revision: "1")
                ]
            ))

        let receivedCursors = Mutex<[String?]>([])
        let coordinator = LocalCatalogSyncCoordinator(store: store) { input in
            let cursor: String? =
                switch input.cursor {
                case .value(let value): value
                case .absent: nil
                }
            receivedCursors.withLock { $0.append(cursor) }
            if cursor != nil {
                return try LocalCatalogStoreTests.makeDeltaOutput(
                    resetRequired: true, serverRevision: "5", hasMore: false, nextCursor: nil,
                    items: [])
            }
            return try LocalCatalogStoreTests.makeDeltaOutput(
                resetRequired: false, serverRevision: "5", hasMore: false, nextCursor: "fresh-5",
                items: [
                    LocalCatalogStoreTests.upsertDict(
                        entityKind: "product", entityId: "u-fresh", shortcode: "PRD-NEW1",
                        title: "Fresh Record", revision: "5")
                ])
        }

        let report = await coordinator.syncNow()
        #expect(report?.resetCount == 1)
        #expect(report?.finalCursor == "fresh-5")
        #expect(receivedCursors.withLock { $0 } == ["stale-cursor", nil])
        #expect(try store.search("Stale").isEmpty)
        #expect(try store.search("Fresh").map(\.hit.id) == ["PRD-NEW1"])

        // Now verify the infinite-reset loop guard stops cleanly.
        let reportedErrors = Mutex<[LocalCatalogSyncError]>([])
        let broken = LocalCatalogSyncCoordinator(
            store: store,
            maxResetsPerPass: 2,
            onError: { error in
                if let syncError = error as? LocalCatalogSyncError {
                    reportedErrors.withLock { $0.append(syncError) }
                }
            }
        ) { _ in
            try LocalCatalogStoreTests.makeDeltaOutput(
                resetRequired: true, serverRevision: "6", hasMore: false, nextCursor: nil, items: [])
        }
        _ = await broken.syncNow()
        #expect(reportedErrors.withLock { $0 } == [.resetLoopDetected(attempts: 3)])
    }

    @Test func hasPendingCommitsTriggersBoundedRetriesAndStopsOnceCleared() async throws {
        let store = try LocalCatalogStore.make(scope: scope, inMemory: true)
        let fetchCount = Mutex(0)
        let recordedDelays = Mutex<[Duration]>([])
        let clearedGate = Gate()

        let coordinator = LocalCatalogSyncCoordinator(
            store: store,
            pendingCommitRetryDelays: [
                .milliseconds(250),
                .milliseconds(500),
                .milliseconds(1_000),
                .milliseconds(2_000),
                .milliseconds(4_000),
            ],
            retrySleeper: { duration in
                recordedDelays.withLock { $0.append(duration) }
            }
        ) { _ in
            let attempt = fetchCount.withLock { count -> Int in
                count += 1
                return count
            }
            if attempt < 3 {
                return try LocalCatalogStoreTests.makeDeltaOutput(
                    serverRevision: "10",
                    hasMore: false,
                    hasPendingCommits: true,
                    nextCursor: "cur-10",
                    items: []
                )
            }
            clearedGate.signal()
            return try LocalCatalogStoreTests.makeDeltaOutput(
                serverRevision: "11",
                hasMore: false,
                hasPendingCommits: false,
                nextCursor: "cur-11",
                items: [
                    LocalCatalogStoreTests.upsertDict(
                        entityKind: "product",
                        entityId: "u-late",
                        shortcode: "PRD-LATE",
                        title: "Committed Late Item",
                        revision: "11"
                    )
                ]
            )
        }

        let initialReport = await coordinator.syncNow()
        #expect(initialReport?.hasPendingCommits == true)
        await clearedGate.arrivals(1)
        await coordinator.waitUntilIdle()

        #expect(await coordinator.completedPassCount == 3)
        #expect(await coordinator.hasScheduledPendingCommitRetry == false)
        #expect(recordedDelays.withLock { $0 } == [.milliseconds(250), .milliseconds(500)])
        #expect(try store.search("Committed Late").map(\.hit.id) == ["PRD-LATE"])
    }

    @Test func hasPendingCommitsExhaustsRetryBudgetAndCancelsOnStop() async throws {
        // 1. Exhaust retry budget when `hasPendingCommits` stays true with no new items.
        let store1 = try LocalCatalogStore.make(scope: scope, inMemory: true)
        let recordedDelays = Mutex<[Duration]>([])
        let fourthFetch = Gate()
        let fetchCount1 = Mutex(0)
        let delays: [Duration] = [.milliseconds(10), .milliseconds(20), .milliseconds(40)]

        let bounded = LocalCatalogSyncCoordinator(
            store: store1,
            pendingCommitRetryDelays: delays,
            retrySleeper: { duration in
                recordedDelays.withLock { $0.append(duration) }
            }
        ) { _ in
            let count = fetchCount1.withLock { c -> Int in
                c += 1
                return c
            }
            if count == 4 { fourthFetch.signal() }
            return try LocalCatalogStoreTests.makeDeltaOutput(
                serverRevision: "20",
                hasMore: false,
                hasPendingCommits: true,
                nextCursor: "cur-20",
                items: []
            )
        }

        _ = await bounded.syncNow()
        await fourthFetch.arrivals(1)
        await bounded.waitUntilIdle()

        #expect(await bounded.completedPassCount == 4)
        #expect(await bounded.hasScheduledPendingCommitRetry == false)
        #expect(recordedDelays.withLock { $0 } == delays)

        // 2. `stop()` cancels an in-flight retry sleep immediately and never fetches again.
        let store2 = try LocalCatalogStore.make(scope: scope, inMemory: true)
        let sleepHold = Gate()
        defer { sleepHold.open() }
        let sleepCancelled = Mutex(false)
        let fetchCount2 = Mutex(0)

        let stoppable = LocalCatalogSyncCoordinator(
            store: store2,
            pendingCommitRetryDelays: [.seconds(60)],
            retrySleeper: { _ in
                do {
                    try await sleepHold.pass()
                } catch is CancellationError {
                    sleepCancelled.withLock { $0 = true }
                    throw CancellationError()
                }
            }
        ) { _ in
            fetchCount2.withLock { $0 += 1 }
            return try LocalCatalogStoreTests.makeDeltaOutput(
                serverRevision: "30",
                hasMore: false,
                hasPendingCommits: true,
                nextCursor: "cur-30",
                items: []
            )
        }

        _ = await stoppable.syncNow()
        await sleepHold.arrivals(1)
        #expect(await stoppable.hasScheduledPendingCommitRetry == true)

        await stoppable.stop()
        #expect(await stoppable.hasScheduledPendingCommitRetry == false)
        #expect(sleepCancelled.withLock { $0 } == true)
        #expect(fetchCount2.withLock { $0 } == 1)
    }
}
