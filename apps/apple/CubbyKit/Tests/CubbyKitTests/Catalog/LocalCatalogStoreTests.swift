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

        #expect(p95Ms < 5.0, "Expected 5k FTS5 query p95 < 5.0 ms, measured \(p95Ms) ms")
    }

    // MARK: - Helpers

    static func makeDeltaOutput(
        resetRequired: Bool = false,
        schemaVersion: Int = 1,
        serverRevision: String,
        hasMore: Bool,
        nextCursor: String?,
        items: [[String: Any]]
    ) throws -> CatalogDeltaOutput {
        let data = try makeDeltaOutputData(
            resetRequired: resetRequired,
            schemaVersion: schemaVersion,
            serverRevision: serverRevision,
            hasMore: hasMore,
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
        nextCursor: String?,
        items: [[String: Any]]
    ) throws -> Data {
        let object: [String: Any] = [
            "resetRequired": resetRequired,
            "schemaVersion": schemaVersion,
            "serverRevision": serverRevision,
            "items": items,
            "hasMore": hasMore,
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
}
