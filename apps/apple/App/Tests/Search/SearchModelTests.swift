import CubbyAPI
import CubbyKit
import Foundation
import Observation
import Synchronization
import Testing

@testable import Cubby

private typealias SearchModelStub = StubURLProtocol<SearchModelTests>

@MainActor
@Suite("SearchModel", .timeLimit(.minutes(1)), .serialized)
struct SearchModelTests {
    @Test
    func laterQueryPublishesWithoutWaitingForOrAcceptingTheEarlierResponse() async throws {
        defer { SearchModelStub.handler.withLock { $0 = nil } }
        let requestedQueries = Mutex<[String]>([])
        let first = Gate()
        defer { first.open() }
        SearchModelStub.handler.withLock { handler in
            handler = { request in
                guard request.url?.lastPathComponent == "search.grouped" else {
                    return (200, Self.emptyMediaBatchPayload())
                }
                let query = StubNetworking.operationFields(of: request)["query"]?.stringValue ?? ""
                requestedQueries.withLock { $0.append(query) }
                if query == "first" { first.holdBlocking() }
                return (200, Self.searchPayload(title: query))
            }
        }
        let model = SearchModel(client: try makeClient(), extraGroupsDelay: .zero)

        model.query = "first"
        model.retry()
        let firstTask = model.searchTask
        await first.arrivals(1)
        model.query = "second"
        model.retry()
        // The earlier response is still held while the later one publishes.
        await model.searchTask?.waitUnlessCancelled()

        #expect(Self.resultTitle(in: model.phase) == "second")
        first.open()
        await firstTask?.waitUnlessCancelled()
        #expect(Self.resultTitle(in: model.phase) == "second")
        #expect(requestedQueries.withLock { $0 } == ["first", "second"])
    }

    @Test
    func changingScopeInvalidatesVisibleResultsImmediatelyAndUsesTheLatestScope() async throws {
        defer { SearchModelStub.handler.withLock { $0 = nil } }
        let entityKinds = Mutex<[String]>([])
        SearchModelStub.handler.withLock { handler in
            handler = { request in
                entityKinds.withLock { values in
                    values =
                        StubNetworking.operationFields(of: request)["entityKinds"]?.arrayValue?.compactMap(
                            \.stringValue)
                        ?? []
                }
                return (200, Self.searchPayload(title: "scoped"))
            }
        }
        let model = SearchModel(client: try makeClient())
        model.query = "hammer"
        model.scope = .product

        #expect(model.phase == .searching)
        model.retry()
        await model.searchTask?.waitUnlessCancelled()

        #expect(Self.resultTitle(in: model.phase) == "scoped")
        #expect(entityKinds.withLock { $0 } == ["product"])
    }

    @Test
    func editingTheQueryClearsPublishedResultsBeforeTheNextRequest() async throws {
        defer { SearchModelStub.handler.withLock { $0 = nil } }
        SearchModelStub.handler.withLock { handler in
            handler = { _ in (200, Self.searchPayload(title: "hammer")) }
        }
        let model = SearchModel(client: try makeClient())
        model.query = "hammer"
        model.retry()
        await model.searchTask?.waitUnlessCancelled()
        #expect(Self.resultTitle(in: model.phase) == "hammer")

        model.query = "drill"
        #expect(model.phase == .searching)
        #expect(model.searchTask == nil)

        model.query = " "
        #expect(model.phase == .idle)
    }

    @Test
    func queryChangeCancelsAStaleSubmittedCodeLookup() async throws {
        defer { SearchModelStub.handler.withLock { $0 = nil } }
        let lookup = Gate()
        defer { lookup.open() }
        SearchModelStub.handler.withLock { handler in
            handler = { _ in
                lookup.holdBlocking()
                return (500, Data(#"{"code":"TEST","message":"cancelled"}"#.utf8))
            }
        }
        let model = SearchModel(client: try makeClient())
        model.query = "012345678905"
        let submitted = Task { await model.submit() }
        await lookup.arrivals(1)

        model.query = "new words"
        let outcome = await submitted.value

        #expect(outcome == .text("new words"))
        #expect(model.lookupOutcome == nil)
        #expect(model.lookupError == nil)
        #expect(model.phase == .searching)
    }

    @Test
    func submittedLookupFailureIsVisibleUntilTheQueryChanges() async throws {
        defer { SearchModelStub.handler.withLock { $0 = nil } }
        SearchModelStub.handler.withLock { handler in
            handler = { _ in
                (503, Data(#"{"code":"UPSTREAM","message":"Synthetic lookup unavailable"}"#.utf8))
            }
        }
        let model = SearchModel(client: try makeClient())
        model.query = "012345678905"
        _ = await model.submit()
        #expect(model.lookupError == "UPSTREAM: Synthetic lookup unavailable")

        model.query = "new query"
        #expect(model.lookupError == nil)
    }

    @Test
    func watcherDoesNotKeepADiscardedSearchModelAlive() async throws {
        let defaults = UserDefaults.standard
        let recentsKey = "cubby.intents.recent"
        let savedRecents = defaults.object(forKey: recentsKey)
        defaults.removeObject(forKey: recentsKey)
        defer {
            if let savedRecents {
                defaults.set(savedRecents, forKey: recentsKey)
            } else {
                defaults.removeObject(forKey: recentsKey)
            }
        }

        var model: SearchModel? = SearchModel(client: try makeClient())
        await model?.start()
        #if compiler(>=6.4)
            weak let discarded = model
        #else
            weak var discarded = model
        #endif
        model = nil
        await Task.yield()

        #expect(discarded == nil)
    }

    @Test
    func groupedSearchPreservesFoldedSiblingsAndResetsExpansionOnQueryChange() async throws {
        defer { SearchModelStub.handler.withLock { $0 = nil } }
        SearchModelStub.handler.withLock { handler in
            handler = { _ in (200, Self.foldedSearchPayload()) }
        }
        let model = SearchModel(client: try makeClient())
        model.query = "coupling"
        model.retry()
        await model.searchTask?.waitUnlessCancelled()

        guard case .results(let groups) = model.phase else {
            Issue.record("Expected search results")
            return
        }
        let products = try #require(groups.first { $0.key == .product })
        #expect(products.entries.count == 1)
        let leader = try #require(products.entries.first)
        #expect(leader.hit.id == "PRD-2D01")
        #expect(leader.foldLabel == "2 sizes")
        #expect(leader.foldedSiblings.map(\.id) == ["PRD-2D02"])
        #expect(leader.foldedSiblings.first?.factSummary == "3/4 in")
        // Unfolded hits include both leader and sibling for flat consumers (Command Palette).
        #expect(products.hits.map(\.id) == ["PRD-2D01", "PRD-2D02"])

        model.toggleFoldedGroup(leader.id)
        #expect(model.expandedFoldedIDs == ["PRD-2D01"])

        // Editing the query resets expanded folded groups.
        model.query = "elbow"
        #expect(model.expandedFoldedIDs.isEmpty)
    }

    @Test
    func groupedSearchSurfacesMatchedActivityUnderOwnEntityKindsWithoutDuplicates() async throws {
        defer { SearchModelStub.handler.withLock { $0 = nil } }
        SearchModelStub.handler.withLock { handler in
            handler = { request in
                if request.url?.path.contains("search.grouped") == true {
                    return (200, Self.activitySearchPayload())
                }
                return (200, Data("{\"results\":[]}".utf8))
            }
        }
        let model = SearchModel(client: try makeClient())
        model.query = "coupling"
        model.retry()
        await model.searchTask?.waitUnlessCancelled()

        guard case .results(let groups) = model.phase else {
            Issue.record("Expected grouped results with activity hits")
            return
        }

        let products = try #require(groups.first { $0.key == .product })
        #expect(products.entries.map(\.id) == ["PRD-2D01"])

        let expenses = try #require(groups.first { $0.key == .expense })
        #expect(expenses.entries.map(\.id) == ["EXP-2D10"])
        #expect(expenses.hits.map(\.id) == ["EXP-2D10"])

        let inventory = try #require(groups.first { $0.key == .inventory })
        #expect(inventory.entries.map(\.id) == ["INV-2D20"])
        #expect(inventory.hits.map(\.id) == ["INV-2D20"])
    }

    nonisolated private static func activitySearchPayload() -> Data {
        let leaderDest: [String: Any] = [
            "id": "PRD-2D01", "entityKind": "product", "title": "Alder 1/2 in Coupling",
            "subtitle": "Alder", "typeHint": "Pipe fittings", "imageUrl": NSNull(), "facts": [],
        ]
        let leaderHit: [String: Any] = [
            "id": "PRD-2D01", "entityKind": "product", "title": "Alder 1/2 in Coupling",
            "subtitle": "Alder", "typeHint": "Pipe fittings", "imageUrl": NSNull(), "matchKind": "text",
            "matchField": "title", "matchReason": "Title", "matchTerms": ["coupling"], "facts": [],
        ]
        let expenseHit: [String: Any] = [
            "id": "EXP-2D10", "entityKind": "expense", "title": "Alder Coupling Order",
            "subtitle": "$8.40", "typeHint": "Expense", "imageUrl": NSNull(), "matchKind": "text",
            "matchField": "title", "matchReason": "Title", "matchTerms": ["coupling"], "facts": [],
        ]
        let inventoryHit: [String: Any] = [
            "id": "INV-2D20", "entityKind": "inventory", "title": "Alder 1/2 in Coupling",
            "subtitle": "Workshop Bin B", "typeHint": "Inventory", "imageUrl": NSNull(),
            "matchKind": "text", "matchField": "title", "matchReason": "Title",
            "matchTerms": ["coupling"], "facts": [],
        ]
        let object: [String: Any] = [
            "groups": [
                [
                    "kind": "product",
                    "key": "product:PRD-2D01",
                    "primary": leaderDest,
                    "bestMatch": leaderHit,
                    "placementCount": 1,
                    "componentPlacementCount": 0,
                    "locationPaths": ["Workshop / Bin B"],
                    "placements": [],
                    "componentPlacements": [],
                    "matchedActivity": [expenseHit, inventoryHit],
                ],
                [
                    "kind": "entity",
                    "key": "expense:EXP-2D10",
                    "primary": expenseHit,
                    "linkedProduct": NSNull(),
                ],
            ],
            "countsByKind": ["product": 1, "expense": 1, "inventory": 1],
            "cappedKinds": [String](),
            "diagnostics": [
                "totalMs": 2.0,
                "readPolicy": "cached",
                "returnedCount": 3,
                "stages": [],
            ],
        ]
        return try! JSONSerialization.data(withJSONObject: object)
    }

    private func makeClient() throws -> CubbyClient {
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("tok"), for: "localhost:3000")
        return CubbyClient(
            baseURL: URL(string: "http://localhost:3000")!,
            credentials: CredentialProvider(host: "localhost:3000", store: store),
            session: SearchModelStub.session(parking: true)
        )
    }

    nonisolated private static func searchPayload(title: String) -> Data {
        let hit: [String: Any] = [
            "id": "PRD-2345", "entityKind": "product", "title": title,
            "subtitle": NSNull(), "typeHint": NSNull(), "imageUrl": NSNull(), "matchKind": "prefix",
            "matchField": "title", "matchReason": "", "matchTerms": [title], "facts": [],
        ]
        let object: [String: Any] = [
            "groups": [
                [
                    "kind": "entity",
                    "key": "product:PRD-2345",
                    "primary": hit,
                    "linkedProduct": NSNull(),
                ]
            ],
            "countsByKind": ["product": 1],
            "cappedKinds": [String](),
            "diagnostics": [
                "totalMs": 1.0,
                "readPolicy": "cached",
                "returnedCount": 1,
                "stages": [],
            ],
        ]
        return try! JSONSerialization.data(withJSONObject: object)
    }

    nonisolated private static func foldedSearchPayload() -> Data {
        let leaderDest: [String: Any] = [
            "id": "PRD-2D01", "entityKind": "product", "title": "Alder 1/2 in Coupling",
            "subtitle": "Alder", "typeHint": "Pipe fittings", "imageUrl": NSNull(), "facts": [],
        ]
        let leaderHit: [String: Any] = [
            "id": "PRD-2D01", "entityKind": "product", "title": "Alder 1/2 in Coupling",
            "subtitle": "Alder", "typeHint": "Pipe fittings", "imageUrl": NSNull(), "matchKind": "text",
            "matchField": "title", "matchReason": "Title", "matchTerms": ["coupling"], "facts": [],
        ]
        let siblingDest: [String: Any] = [
            "id": "PRD-2D02", "entityKind": "product", "title": "Alder 3/4 in Coupling",
            "subtitle": "Alder", "typeHint": "Pipe fittings", "imageUrl": NSNull(), "facts": [],
        ]
        let siblingHit: [String: Any] = [
            "id": "PRD-2D02", "entityKind": "product", "title": "Alder 3/4 in Coupling",
            "subtitle": "Alder", "typeHint": "Pipe fittings", "imageUrl": NSNull(), "matchKind": "text",
            "matchField": "title", "matchReason": "Title", "matchTerms": ["coupling"], "facts": [],
        ]
        let object: [String: Any] = [
            "groups": [
                [
                    "kind": "product",
                    "key": "product:PRD-2D01",
                    "primary": leaderDest,
                    "bestMatch": leaderHit,
                    "placementCount": 0,
                    "componentPlacementCount": 0,
                    "locationPaths": [],
                    "placements": [],
                    "componentPlacements": [],
                    "matchedActivity": [],
                    "foldedKind": "sizes",
                    "foldedSiblings": [
                        [
                            "primary": siblingDest,
                            "bestMatch": siblingHit,
                            "factSummary": "3/4 in",
                        ]
                    ],
                ]
            ],
            "countsByKind": ["product": 1],
            "cappedKinds": [String](),
            "diagnostics": [
                "totalMs": 2.0,
                "readPolicy": "cached",
                "returnedCount": 1,
                "stages": [],
            ],
        ]
        return try! JSONSerialization.data(withJSONObject: object)
    }

    @Test
    func loadRecentsBatchesUpToTenRecordsInOneRequestPreservingOrderAndSkippingMissing() async throws {
        defer { SearchModelStub.handler.withLock { $0 = nil } }
        let requests = Mutex<[String]>([])
        let batchSizes = Mutex<[Int]>([])
        SearchModelStub.handler.withLock { handler in
            handler = { request in
                let path = request.url?.lastPathComponent ?? ""
                requests.withLock { $0.append(path) }
                let body = (try? StubNetworking.requestBody(request)) ?? Data()
                let json = (try? JSONSerialization.jsonObject(with: body) as? [String: Any]) ?? [:]
                let batch = (json["batch"] as? [[String: Any]]) ?? []
                batchSizes.withLock { $0.append(batch.count) }
                var lines: [String] = []
                for (index, entry) in batch.enumerated() {
                    let input = entry["input"] as? [String: Any]
                    let shortcode = input?["shortcode"] as? String ?? ""
                    if shortcode == "PRD-GONE" {
                        lines.append(
                            #"{"i":\#(index),"r":{"ok":true,"value":{"ok":false,"error":{"code":"NOT_FOUND","message":"Gone"}}}}"#
                        )
                    } else if shortcode == "PRD-NULL" {
                        lines.append(#"{"i":\#(index),"r":{"ok":true,"value":{"ok":true,"data":null}}}"#)
                    } else {
                        lines.append(
                            #"{"i":\#(index),"r":{"ok":true,"value":{"ok":true,"data":{"id":"\#(shortcode)","name":"Item \#(shortcode)"}}}}"#
                        )
                    }
                }
                return (200, Data((lines.joined(separator: "\n") + "\n").utf8))
            }
        }
        let ids = [
            "PRD-0001", "PRD-GONE", "LOC-0002", "PRD-NULL", "VEN-0003",
            "PRD-0004", "PRD-0005", "PRD-0006", "PRD-0007", "PRD-0008",
            "PRD-0009", "PRD-0010",
        ]
        let model = SearchModel(client: try makeClient(), extraGroupsDelay: .zero, recentIDs: { ids })
        await model.refreshRecents()

        #expect(requests.withLock { $0 }.count == 1)
        #expect(requests.withLock { $0 }.first?.hasPrefix("batch~entity.detail") == true)
        #expect(batchSizes.withLock { $0 } == [10])
        #expect(
            model.recents.map(\.id) == [
                "PRD-0001", "LOC-0002", "VEN-0003", "PRD-0004",
                "PRD-0005", "PRD-0006", "PRD-0007", "PRD-0008",
            ])
        #expect(model.recents.first?.key == .product)
        #expect(model.recents[1].key == .location)
        #expect(model.recents[2].key == .vendor)
    }

    @Test
    func extraGroupsBatchPhotosAndKeywordDocumentsAfterStagger() async throws {
        defer { SearchModelStub.handler.withLock { $0 = nil } }
        let paths = Mutex<[String]>([])
        let documentModes = Mutex<[String?]>([])
        let lexicalGate = Gate()
        let staggerGate = Gate()
        defer { staggerGate.open() }
        let recordedDelays = Mutex<[Duration]>([])

        SearchModelStub.handler.withLock { handler in
            handler = { request in
                let path = request.url?.lastPathComponent ?? ""
                paths.withLock { $0.append(path) }
                if path == "search.grouped" {
                    lexicalGate.signal()
                    return (200, Self.searchPayload(title: "espresso"))
                }
                let body = (try? StubNetworking.requestBody(request)) ?? Data()
                let json = (try? JSONSerialization.jsonObject(with: body) as? [String: Any]) ?? [:]
                let batch = (json["batch"] as? [[String: Any]]) ?? []
                for entry in batch where (entry["operation"] as? String) == "search.documents" {
                    let input = entry["input"] as? [String: Any]
                    documentModes.withLock { $0.append(input?["mode"] as? String) }
                }
                return (200, Self.populatedMediaBatchPayload())
            }
        }
        let model = SearchModel(
            client: try makeClient(),
            extraGroupsDelay: .milliseconds(350),
            extraGroupsSleeper: { duration in
                recordedDelays.withLock { $0.append(duration) }
                try await staggerGate.pass()
            }
        )
        model.query = "espresso"
        model.retry()
        await staggerGate.arrivals(1)
        await lexicalGate.arrivals(1)
        await awaitPhase(of: model) { Self.resultTitle(in: $0) == "espresso" }

        // Lexical results publish immediately while extra groups wait behind the stagger.
        #expect(Self.resultTitle(in: model.phase) == "espresso")
        #expect(paths.withLock { $0 } == ["search.grouped"])
        #expect(recordedDelays.withLock { $0 }.count == 1)

        staggerGate.open()
        await model.searchTask?.waitUnlessCancelled()

        #expect(paths.withLock { $0 } == ["search.grouped", "batch~search.photos,search.documents"])
        #expect(documentModes.withLock { $0 } == ["keyword"])
        guard case .results(let groups) = model.phase else {
            Issue.record("Expected combined lexical and media groups")
            return
        }
        #expect(groups.map { $0.heading ?? $0.key.rawValue } == ["product", "Photos", "Documents"])
    }

    @Test
    func extraGroupsSkippedForShortQueryAndEnoughLexicalMatchesButRunForImageScope() async throws {
        defer { SearchModelStub.handler.withLock { $0 = nil } }
        let paths = Mutex<[String]>([])
        let groupCount = Mutex(1)
        let staggerGate = Gate()
        defer { staggerGate.open() }
        SearchModelStub.handler.withLock { handler in
            handler = { request in
                let path = request.url?.lastPathComponent ?? ""
                paths.withLock { $0.append(path) }
                if path == "search.grouped" {
                    return (200, Self.multiGroupSearchPayload(count: groupCount.withLock { $0 }))
                }
                return (200, Self.emptyMediaBatchPayload())
            }
        }
        let model = SearchModel(
            client: try makeClient(),
            extraGroupsDelay: .milliseconds(350),
            extraGroupsSleeper: { _ in try await staggerGate.pass() }
        )

        // Query length < 3 skips extra groups.
        model.query = "ab"
        model.retry()
        await model.searchTask?.waitUnlessCancelled()
        #expect(paths.withLock { $0 } == ["search.grouped"])

        // Unscoped lexical search with >= 4 groups cancels the stagger and skips extra groups.
        paths.withLock { $0.removeAll() }
        groupCount.withLock { $0 = 4 }
        model.query = "milk"
        model.retry()
        await model.searchTask?.waitUnlessCancelled()
        #expect(paths.withLock { $0 } == ["search.grouped"])

        // Explicit `.image` scope runs batched extra groups immediately alongside lexical search
        // even with >= 4 lexical hits and without waiting on the stagger gate.
        paths.withLock { $0.removeAll() }
        model.scope = .image
        model.retry()
        await model.searchTask?.waitUnlessCancelled()
        #expect(
            Set(paths.withLock { $0 })
                == Set(["search.grouped", "batch~search.photos,search.documents"]))
    }

    @Test
    func slowLexicalDoesNotDelayMediaAndDocumentsAtStaggerDeadline() async throws {
        defer { SearchModelStub.handler.withLock { $0 = nil } }
        let lexicalGate = Gate()
        let staggerGate = Gate()
        let mediaArrived = Gate()
        defer {
            lexicalGate.open()
            staggerGate.open()
        }

        SearchModelStub.handler.withLock { handler in
            handler = { request in
                let path = request.url?.lastPathComponent ?? ""
                if path == "search.grouped" {
                    lexicalGate.holdBlocking()
                    return (200, Self.searchPayload(title: "espresso"))
                }
                mediaArrived.signal()
                return (200, Self.populatedMediaBatchPayload())
            }
        }

        let model = SearchModel(
            client: try makeClient(),
            extraGroupsDelay: .milliseconds(350),
            extraGroupsSleeper: { _ in try await staggerGate.pass() }
        )
        model.query = "espresso"
        model.retry()

        // Both lexical and the 350 ms stagger start concurrently.
        await lexicalGate.arrivals(1)
        await staggerGate.arrivals(1)

        // Open the 350 ms stagger while lexical is still blocked (>500 ms slow lexical).
        staggerGate.open()
        await mediaArrived.arrivals(1)
        await awaitPhase(of: model) {
            if case .results = $0 { return true }
            return false
        }

        guard case .results(let mediaOnly) = model.phase else {
            Issue.record("Expected media/documents results before slow lexical finished")
            return
        }
        #expect(mediaOnly.map { $0.heading ?? $0.key.rawValue } == ["Photos", "Documents"])

        // Once slow lexical finally finishes, lexical and media groups appear together.
        lexicalGate.open()
        await model.searchTask?.waitUnlessCancelled()
        guard case .results(let combined) = model.phase else {
            Issue.record("Expected combined results after slow lexical finished")
            return
        }
        #expect(combined.map { $0.heading ?? $0.key.rawValue } == ["product", "Photos", "Documents"])
    }

    @Test
    func failedLexicalStillDeliversMediaAndDocumentsWithoutWaitingForStagger() async throws {
        defer { SearchModelStub.handler.withLock { $0 = nil } }
        let mediaEmpty = Mutex(false)
        let staggerGate = Gate()
        defer { staggerGate.open() }

        SearchModelStub.handler.withLock { handler in
            handler = { request in
                if request.url?.lastPathComponent == "search.grouped" {
                    return (
                        503,
                        Data(#"{"code":"UNAVAILABLE","message":"Synthetic lexical outage"}"#.utf8)
                    )
                }
                return mediaEmpty.withLock({ $0 })
                    ? (200, Self.emptyMediaBatchPayload())
                    : (200, Self.populatedMediaBatchPayload())
            }
        }

        let model = SearchModel(
            client: try makeClient(),
            extraGroupsDelay: .milliseconds(350),
            extraGroupsSleeper: { _ in try await staggerGate.pass() }
        )

        // Lexical fails while staggerGate stays closed: lexical failure wakes extra groups right
        // away and delivers Photos + Documents instead of failing the screen.
        model.query = "espresso"
        model.retry()
        await model.searchTask?.waitUnlessCancelled()

        guard case .results(let groups) = model.phase else {
            Issue.record("Expected media/documents results despite lexical failure")
            return
        }
        #expect(groups.map { $0.heading ?? $0.key.rawValue } == ["Photos", "Documents"])
        #expect(model.partialFailures.map(\.lane) == [.records])

        // When lexical fails AND media/documents return empty, surface the lexical error.
        mediaEmpty.withLock { $0 = true }
        model.retry()
        await model.searchTask?.waitUnlessCancelled()
        #expect(model.phase == .failed("UNAVAILABLE: Synthetic lexical outage"))
        #expect(model.partialFailures.isEmpty)
    }

    @Test
    func partialMediaOrDocumentFailuresSurfaceInlineBesideLexicalResults() async throws {
        defer { SearchModelStub.handler.withLock { $0 = nil } }
        let mode = Mutex<String>("photoUnavailable")

        SearchModelStub.handler.withLock { handler in
            handler = { request in
                if request.url?.lastPathComponent == "search.grouped" {
                    return (200, Self.searchPayload(title: "espresso"))
                }
                switch mode.withLock({ $0 }) {
                case "photoUnavailable":
                    let lines = [
                        #"{"i":0,"r":{"ok":true,"value":{"ok":true,"data":{"status":"unavailable","detail":"Embeddings offline","results":[]}}}}"#,
                        #"{"i":1,"r":{"ok":true,"value":{"ok":true,"data":{"status":"ready","results":[{"id":"IMG-2002","filename":"espresso-manual.pdf","url":"https://example.test/manual.pdf","snippet":"descale steps","score":0.9,"owner":null}]}}}}"#,
                    ]
                    return (200, Data((lines.joined(separator: "\n") + "\n").utf8))
                case "batchError":
                    return (503, Data(#"{"code":"UNAVAILABLE","message":"Media batch down"}"#.utf8))
                default:
                    return (200, Self.emptyMediaBatchPayload())
                }
            }
        }

        let model = SearchModel(client: try makeClient(), extraGroupsDelay: .zero)
        model.query = "espresso"
        model.retry()
        await model.searchTask?.waitUnlessCancelled()

        guard case .results(let groups) = model.phase else {
            Issue.record("Expected lexical and document results when photos are unavailable")
            return
        }
        #expect(groups.map { $0.heading ?? $0.key.rawValue } == ["product", "Documents"])
        #expect(model.partialFailures.map(\.lane) == [.photos])
        #expect(model.partialFailures.first?.diagnostic.summary == "Embeddings offline")

        // Batch-level error surfaces `.photosAndDocuments` while preserving lexical results.
        mode.withLock { $0 = "batchError" }
        model.retry()
        await model.searchTask?.waitUnlessCancelled()
        guard case .results(let lexicalOnly) = model.phase else {
            Issue.record("Expected lexical results when media batch fails")
            return
        }
        #expect(lexicalOnly.map { $0.heading ?? $0.key.rawValue } == ["product"])
        #expect(model.partialFailures.map(\.lane) == [.photosAndDocuments])

        // A clean retry clears partial failures.
        mode.withLock { $0 = "clean" }
        model.retry()
        await model.searchTask?.waitUnlessCancelled()
        #expect(model.partialFailures.isEmpty)
    }

    @Test
    func imageScopeLaunchesMediaImmediatelyWithoutWaitingForLexicalOrStagger() async throws {
        defer { SearchModelStub.handler.withLock { $0 = nil } }
        let lexicalGate = Gate()
        let mediaArrived = Gate()
        let sleepCalls = Mutex(0)
        defer { lexicalGate.open() }

        SearchModelStub.handler.withLock { handler in
            handler = { request in
                if request.url?.lastPathComponent == "search.grouped" {
                    lexicalGate.holdBlocking()
                    return (200, Self.searchPayload(title: "espresso"))
                }
                mediaArrived.signal()
                return (200, Self.populatedMediaBatchPayload())
            }
        }

        let model = SearchModel(
            client: try makeClient(),
            extraGroupsDelay: .milliseconds(350),
            extraGroupsSleeper: { _ in sleepCalls.withLock { $0 += 1 } }
        )
        model.scope = .image
        model.query = "espresso"
        model.retry()

        await lexicalGate.arrivals(1)
        await mediaArrived.arrivals(1)
        await awaitPhase(of: model) {
            if case .results = $0 { return true }
            return false
        }

        // Scoped `.image` search must never sleep on the stagger and must publish while lexical is
        // still held.
        #expect(sleepCalls.withLock { $0 } == 0)
        guard case .results(let groups) = model.phase else {
            Issue.record("Expected scoped media results before lexical finished")
            return
        }
        #expect(groups.map { $0.heading ?? $0.key.rawValue } == ["Photos", "Documents"])

        lexicalGate.open()
        await model.searchTask?.waitUnlessCancelled()
    }

    nonisolated private static func populatedMediaBatchPayload() -> Data {
        let lines = [
            #"{"i":0,"r":{"ok":true,"value":{"ok":true,"data":{"status":"ready","results":[{"id":"IMG-1001","entityKind":"image","title":"Espresso shot","subtitle":null,"typeHint":null,"imageUrl":null,"matchKind":"semantic","matchField":"title","matchReason":"Photo","matchTerms":[],"facts":[]}]}}}}"#,
            #"{"i":1,"r":{"ok":true,"value":{"ok":true,"data":{"status":"ready","results":[{"id":"IMG-2002","filename":"espresso-manual.pdf","url":"https://example.test/manual.pdf","snippet":"descale steps","score":0.9,"owner":null}]}}}}"#,
        ]
        return Data((lines.joined(separator: "\n") + "\n").utf8)
    }

    @Test
    func typingDuringStaggerCancelsBeforeSendingExtraGroups() async throws {
        defer { SearchModelStub.handler.withLock { $0 = nil } }
        let paths = Mutex<[String]>([])
        let lexicalGate = Gate()
        let staggerGate = Gate()
        defer { staggerGate.open() }
        SearchModelStub.handler.withLock { handler in
            handler = { request in
                let path = request.url?.lastPathComponent ?? ""
                paths.withLock { $0.append(path) }
                if path == "search.grouped" {
                    lexicalGate.signal()
                    return (200, Self.searchPayload(title: "first"))
                }
                return (200, Self.emptyMediaBatchPayload())
            }
        }
        let model = SearchModel(
            client: try makeClient(),
            extraGroupsDelay: .milliseconds(350),
            extraGroupsSleeper: { _ in try await staggerGate.pass() }
        )
        model.query = "first"
        model.retry()
        let firstTask = model.searchTask
        await staggerGate.arrivals(1)
        await lexicalGate.arrivals(1)

        // Editing the query cancels the stagger before any media batch is issued.
        model.query = "second"
        staggerGate.open()
        await firstTask?.waitUnlessCancelled()
        #expect(paths.withLock { $0 } == ["search.grouped"])
    }

    nonisolated private static func emptyMediaBatchPayload() -> Data {
        let lines = [
            #"{"i":0,"r":{"ok":true,"value":{"ok":true,"data":{"status":"ready","results":[]}}}}"#,
            #"{"i":1,"r":{"ok":true,"value":{"ok":true,"data":{"status":"ready","results":[]}}}}"#,
        ]
        return Data((lines.joined(separator: "\n") + "\n").utf8)
    }

    nonisolated private static func multiGroupSearchPayload(count: Int) -> Data {
        let groups: [[String: Any]] = (1...count).map { index in
            let id = "PRD-000\(index)"
            let hit: [String: Any] = [
                "id": id, "entityKind": "product", "title": "Item \(index)",
                "subtitle": NSNull(), "typeHint": NSNull(), "imageUrl": NSNull(),
                "matchKind": "prefix", "matchField": "title", "matchReason": "",
                "matchTerms": ["milk"], "facts": [],
            ]
            return [
                "kind": "entity",
                "key": "product:\(id)",
                "primary": hit,
                "linkedProduct": NSNull(),
            ]
        }
        let object: [String: Any] = [
            "groups": groups,
            "countsByKind": ["product": count],
            "cappedKinds": [String](),
            "diagnostics": [
                "totalMs": 1.0,
                "readPolicy": "cached",
                "returnedCount": count,
                "stages": [],
            ],
        ]
        return try! JSONSerialization.data(withJSONObject: object)
    }

    @Test
    func instantLocalCatalogPublishesImmediatelyAndMergesServerWithoutDuplicates() async throws {
        defer { SearchModelStub.handler.withLock { $0 = nil } }
        let serverGate = Gate()
        defer { serverGate.open() }

        SearchModelStub.handler.withLock { handler in
            handler = { request in
                if request.url?.lastPathComponent == "search.grouped" {
                    serverGate.holdBlocking()
                    return (200, Self.foldedAndExpensePayload())
                }
                return (200, Self.emptyMediaBatchPayload())
            }
        }

        let catalog = try await Self.makeBootstrappedLocalCatalog([
            // Overlaps server folded leader PRD-2D01
            Self.catalogUpsert(
                kind: "product", entityId: "u-1", shortcode: "PRD-2D01",
                title: "Alder 1/2 in Coupling", subtitle: "Alder"),
            // Overlaps server folded sibling PRD-2D02
            Self.catalogUpsert(
                kind: "product", entityId: "u-2", shortcode: "PRD-2D02",
                title: "Alder 3/4 in Coupling", subtitle: "Alder"),
            // Local-only recipe hit
            Self.catalogUpsert(
                kind: "recipe", entityId: "u-3", shortcode: "RCP-2D03",
                title: "Coupling Sauce", subtitle: "Test"),
        ])

        let model = SearchModel(
            client: try makeClient(),
            extraGroupsDelay: .zero,
            localCatalog: { catalog }
        )

        // Setting query publishes local GRDB FTS5 results synchronously with zero debounce.
        model.query = "coupling"
        guard case .results(let instantGroups) = model.phase else {
            Issue.record("Expected instant local catalog results immediately on query change")
            return
        }
        #expect(instantGroups.map(\.key) == [.product, .recipe])
        #expect(instantGroups[0].entries.map(\.id) == ["PRD-2D01", "PRD-2D02"])

        // Trigger async server search while holding it behind a gate; local results stay visible.
        model.retry()
        await serverGate.arrivals(1)
        if case .results(let stillVisible) = model.phase {
            #expect(stillVisible.map(\.key) == [.product, .recipe])
        } else {
            Issue.record("Local results should stay visible while server search is in flight")
        }

        // Release server response: folded server leader + sibling win without duplicating PRD-2D02,
        // non-catalog expense merges in, and local-only recipe stays present.
        serverGate.open()
        await model.searchTask?.waitUnlessCancelled()

        guard case .results(let mergedGroups) = model.phase else {
            Issue.record("Expected merged server and local groups")
            return
        }
        let products = try #require(mergedGroups.first { $0.key == .product })
        #expect(products.entries.map(\.id) == ["PRD-2D01"])
        #expect(products.entries[0].foldedSiblings.map(\.id) == ["PRD-2D02"])
        #expect(products.hits.map(\.id) == ["PRD-2D01", "PRD-2D02"])

        let recipes = try #require(mergedGroups.first { $0.key == .recipe })
        #expect(recipes.entries.map(\.id) == ["RCP-2D03"])

        let expenses = try #require(mergedGroups.first { $0.key == .expense })
        #expect(expenses.entries.map(\.id) == ["EXP-2D99"])
    }

    @Test
    func offlineServerFailurePreservesInstantLocalCatalogResultsAndColdStartFallsBack() async throws {
        defer { SearchModelStub.handler.withLock { $0 = nil } }
        SearchModelStub.handler.withLock { handler in
            handler = { request in
                if request.url?.lastPathComponent == "search.grouped" {
                    return (
                        503,
                        Data(#"{"code":"OFFLINE","message":"Synthetic server offline"}"#.utf8)
                    )
                }
                return (200, Self.emptyMediaBatchPayload())
            }
        }

        // 1. Cold-start (unbootstrapped) store falls back to server without pretending to be ready.
        let unbootstrapped = try LocalCatalogStore.make(
            scope: LocalCatalogScope(hostKey: "http://localhost:3000", memberKey: "account:cold"),
            inMemory: true
        )
        let coldModel = SearchModel(
            client: try makeClient(),
            extraGroupsDelay: .zero,
            localCatalog: { unbootstrapped }
        )
        coldModel.query = "espresso"
        #expect(coldModel.phase == .searching)
        coldModel.retry()
        await coldModel.searchTask?.waitUnlessCancelled()
        #expect(coldModel.phase == .failed("OFFLINE: Synthetic server offline"))

        // 2. Bootstrapped store keeps local results visible even when the server returns 503.
        let readyCatalog = try await Self.makeBootstrappedLocalCatalog([
            Self.catalogUpsert(
                kind: "product", entityId: "u-esp", shortcode: "PRD-ESP1",
                title: "Espresso Grinder", subtitle: "Counter")
        ])
        let warmModel = SearchModel(
            client: try makeClient(),
            extraGroupsDelay: .zero,
            localCatalog: { readyCatalog }
        )
        warmModel.query = "espresso"
        #expect(Self.resultTitle(in: warmModel.phase) == "Espresso Grinder")
        warmModel.retry()
        await warmModel.searchTask?.waitUnlessCancelled()
        #expect(Self.resultTitle(in: warmModel.phase) == "Espresso Grinder")
    }

    private static func makeBootstrappedLocalCatalog(
        _ items: [[String: Any]]
    ) async throws -> LocalCatalogStore {
        let store = try LocalCatalogStore.make(
            scope: LocalCatalogScope(hostKey: "http://localhost:3000", memberKey: "account:test"),
            inMemory: true
        )
        let payload: [String: Any] = [
            "resetRequired": false,
            "schemaVersion": 1,
            "serverRevision": "1",
            "items": items,
            "hasMore": false,
            "hasPendingCommits": false,
            "nextCursor": "cur-1",
        ]
        let data = try JSONSerialization.data(withJSONObject: payload)
        let output = try JSONDecoder().decode(CatalogDeltaOutput.self, from: data)
        try await store.applyDelta(output)
        return store
    }

    nonisolated private static func catalogUpsert(
        kind: String, entityId: String, shortcode: String, title: String, subtitle: String? = nil
    ) -> [String: Any] {
        [
            "op": "upsert",
            "entityKind": kind,
            "entityId": entityId,
            "id": shortcode,
            "title": title,
            "subtitle": subtitle ?? NSNull(),
            "typeHint": NSNull(),
            "aliases": [String](),
            "keywords": [String](),
            "notesPreview": "",
            "emoji": NSNull(),
            "coverImageKey": NSNull(),
            "facts": [String](),
            "revision": "1",
        ]
    }

    nonisolated private static func foldedAndExpensePayload() -> Data {
        let leaderDest: [String: Any] = [
            "id": "PRD-2D01", "entityKind": "product", "title": "Alder 1/2 in Coupling",
            "subtitle": "Alder", "typeHint": "Pipe fittings", "imageUrl": NSNull(), "facts": [],
        ]
        let leaderHit: [String: Any] = [
            "id": "PRD-2D01", "entityKind": "product", "title": "Alder 1/2 in Coupling",
            "subtitle": "Alder", "typeHint": "Pipe fittings", "imageUrl": NSNull(), "matchKind": "text",
            "matchField": "title", "matchReason": "Title", "matchTerms": ["coupling"], "facts": [],
        ]
        let siblingDest: [String: Any] = [
            "id": "PRD-2D02", "entityKind": "product", "title": "Alder 3/4 in Coupling",
            "subtitle": "Alder", "typeHint": "Pipe fittings", "imageUrl": NSNull(), "facts": [],
        ]
        let siblingHit: [String: Any] = [
            "id": "PRD-2D02", "entityKind": "product", "title": "Alder 3/4 in Coupling",
            "subtitle": "Alder", "typeHint": "Pipe fittings", "imageUrl": NSNull(), "matchKind": "text",
            "matchField": "title", "matchReason": "Title", "matchTerms": ["coupling"], "facts": [],
        ]
        let expenseHit: [String: Any] = [
            "id": "EXP-2D99", "entityKind": "expense", "title": "Hardware Coupling Receipt",
            "subtitle": "$12.50", "typeHint": "Expense", "imageUrl": NSNull(), "matchKind": "text",
            "matchField": "title", "matchReason": "Title", "matchTerms": ["coupling"], "facts": [],
        ]
        let object: [String: Any] = [
            "groups": [
                [
                    "kind": "product",
                    "key": "product:PRD-2D01",
                    "primary": leaderDest,
                    "bestMatch": leaderHit,
                    "placementCount": 0,
                    "componentPlacementCount": 0,
                    "locationPaths": [],
                    "placements": [],
                    "componentPlacements": [],
                    "matchedActivity": [],
                    "foldedKind": "sizes",
                    "foldedSiblings": [
                        [
                            "primary": siblingDest,
                            "bestMatch": siblingHit,
                            "factSummary": "3/4 in",
                        ]
                    ],
                ],
                [
                    "kind": "entity",
                    "key": "expense:EXP-2D99",
                    "primary": expenseHit,
                    "linkedProduct": NSNull(),
                ],
            ],
            "countsByKind": ["product": 1, "expense": 1],
            "cappedKinds": [String](),
            "diagnostics": [
                "totalMs": 2.0,
                "readPolicy": "cached",
                "returnedCount": 2,
                "stages": [],
            ],
        ]
        return try! JSONSerialization.data(withJSONObject: object)
    }

    private func awaitPhase(
        of model: SearchModel, matching predicate: (SearchModel.Phase) -> Bool
    ) async {
        while !predicate(model.phase) {
            await withCheckedContinuation { continuation in
                withObservationTracking {
                    _ = model.phase
                } onChange: {
                    continuation.resume()
                }
            }
        }
    }

    private static func resultTitle(in phase: SearchModel.Phase) -> String? {
        guard case .results(let groups) = phase else { return nil }
        return groups.first?.entries.first?.hit.title
    }
}
