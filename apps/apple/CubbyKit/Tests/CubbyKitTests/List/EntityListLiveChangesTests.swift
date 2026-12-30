import CubbyTestSupport
import Foundation
import Observation
import Synchronization
import Testing

@testable import CubbyKit
@testable import CubbyKitCore

private typealias LiveStub = StubURLProtocol<EntityListLiveChangesTests>

@Suite("EntityListLiveChanges", .timeLimit(.minutes(1)), .serialized)
@MainActor
struct EntityListLiveChangesTests {
    private func makeClient() throws -> CubbyClient {
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("tok"), for: "localhost:3000")
        return CubbyClient(
            baseURL: URL(string: "http://localhost:3000")!,
            credentials: CredentialProvider(host: "localhost:3000", store: store),
            session: LiveStub.session(parking: true))
    }

    private nonisolated static func requestInput(_ request: URLRequest) -> JSONValue {
        guard let data = try? StubNetworking.requestBody(request),
            let envelope = try? JSONDecoder().decode(JSONValue.self, from: data)
        else { return .null }
        return envelope["input"] ?? .null
    }

    private nonisolated static func pageNumber(of input: JSONValue) -> Int {
        Int(input["pagination"]?["pageIndex"]?.doubleValue ?? 0) + 1
    }

    private nonisolated static func encodePage(
        items: [JSONValue], page: Int, pageSize: Int = 1, total: Int? = nil, more: Bool? = nil
    ) -> Data {
        let totalCount = total ?? items.count
        let hasMore = more ?? (page * pageSize < totalCount)
        let meta: JSONValue = [
            "pageIndex": .number(Double(page - 1)),
            "pageSize": .number(Double(pageSize)),
            "totalCount": .number(Double(totalCount)),
            "hasNextPage": .bool(hasMore),
        ]
        return try! JSONEncoder().encode(JSONValue.object(["items": .array(items), "meta": meta]))
    }

    private nonisolated static func imageItem(_ id: String, status: String) -> JSONValue {
        ["id": .string(id), "filename": .string(id), "status": .string(status)]
    }

    private nonisolated static func productItem(
        _ id: String, name: String, imageID: String? = nil, cutout: String? = nil,
        foldCount: Int? = nil, groupDiff: String? = nil
    ) -> JSONValue {
        var fields: [String: JSONValue] = ["id": .string(id), "name": .string(name)]
        if let imageID { fields["imageIds"] = .array([.string(imageID)]) }
        if let cutout { fields["cutout"] = .string(cutout) }
        if let foldCount {
            fields["groupFold"] = .object(["count": .number(Double(foldCount)), "kind": "sizes"])
        }
        if let groupDiff { fields["groupDiff"] = .string(groupDiff) }
        return .object(fields)
    }

    private nonisolated static func categoryItem(
        _ id: String, name: String, children: Int = 0, imageID: String? = nil, cutout: String? = nil
    ) -> JSONValue {
        var fields: [String: JSONValue] = [
            "id": .string(id), "name": .string(name), "childCount": .number(Double(children)),
        ]
        if let imageID { fields["imageIds"] = .array([.string(imageID)]) }
        if let cutout { fields["cutout"] = .string(cutout) }
        return .object(fields)
    }

    private static func idChange(_ ids: Set<String>) -> RowChange {
        RowChange { rows in rows.contains { ids.contains($0.id) } }
    }

    private static func rawImageChange(_ ids: Set<String>) -> RowChange {
        RowChange { rows in
            rows.contains { row in Self.jsonContains(row.raw, anyOf: ids) }
        }
    }

    private nonisolated static func jsonContains(_ value: JSONValue, anyOf ids: Set<String>) -> Bool {
        switch value {
        case .string(let text): ids.contains(text)
        case .array(let values): values.contains { jsonContains($0, anyOf: ids) }
        case .object(let fields): fields.values.contains { jsonContains($0, anyOf: ids) }
        case .null, .bool, .number: false
        }
    }

    // MARK: - 1. Changes arriving during in-flight reads per projection

    @Test("Search page two change arriving while page two is in flight rereads search afterwards")
    func searchPageTwoChangeRereadsAfterStalePageLands() async throws {
        defer { LiveStub.handler.withLock { $0 = nil } }
        let searchKey = try #require(EntityCatalog[.image].primarySearch?.key)
        let pageTwoGate = Gate()
        defer { pageTwoGate.open() }
        let searchPageTwoCalls = Mutex(0)
        let baseCalls = Mutex(0)

        LiveStub.handler.withLock { handler in
            handler = { request in
                let input = Self.requestInput(request)
                let page = Self.pageNumber(of: input)
                guard input["filters"]?[searchKey] == "mug" else {
                    baseCalls.withLock { $0 += 1 }
                    return (
                        200,
                        Self.encodePage(
                            items: [Self.imageItem("IMG-2A00", status: "ready")], page: 1, total: 1)
                    )
                }
                if page == 1 {
                    return (
                        200,
                        Self.encodePage(
                            items: [Self.imageItem("IMG-2A01", status: "ready")], page: 1, total: 2)
                    )
                }
                let call = searchPageTwoCalls.withLock { value -> Int in
                    value += 1
                    return value
                }
                if call == 1 {
                    pageTwoGate.holdBlocking()
                    return (
                        200,
                        Self.encodePage(
                            items: [Self.imageItem("IMG-2A02", status: "pending")], page: 2, total: 2)
                    )
                }
                return (
                    200,
                    Self.encodePage(
                        items: [Self.imageItem("IMG-2A02", status: "ready")], page: 2, total: 2)
                )
            }
        }

        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.image], client: try makeClient(), pageSize: 1,
            searchDebounceNanoseconds: 0)
        await model.loadInitial()
        #expect(baseCalls.withLock { $0 } == 1)

        let searchModel = try #require(model.searchModel)
        model.setSearchQuery("mug")
        await searchModel.settled()
        #expect(searchModel.rows.map(\.id) == ["IMG-2A01"])

        let loadMore = Task { await searchModel.loadNextPage() }
        await pageTwoGate.arrivals(1)
        // Status change for IMG-2A02 arrives while stale page 2 is still in flight.
        model.receiveChange(Self.idChange(["IMG-2A02"]))
        pageTwoGate.open()
        await loadMore.value
        await model.rereadsSettled()

        #expect(searchPageTwoCalls.withLock { $0 } == 2)
        #expect(searchModel.page == 2)
        #expect(searchModel.rows.map(\.id) == ["IMG-2A01", "IMG-2A02"])
        #expect(searchModel.rows.last?.raw["status"] == .string("ready"))
        #expect(baseCalls.withLock { $0 } == 1)
    }

    @Test("Expanding folded group catches a change that arrived while its members were loading")
    func expandingFoldedGroupRereadsInPlaceAfterStaleMembersLand() async throws {
        defer { LiveStub.handler.withLock { $0 = nil } }
        let expandGate = Gate()
        let rereadGate = Gate()
        defer {
            expandGate.open()
            rereadGate.open()
        }
        let baseCalls = Mutex(0)
        let memberCalls = Mutex(0)

        LiveStub.handler.withLock { handler in
            handler = { request in
                let input = Self.requestInput(request)
                if input["foldGroupLeaderId"] == "PRD-2B10" {
                    let call = memberCalls.withLock { value -> Int in
                        value += 1
                        return value
                    }
                    if call == 1 {
                        expandGate.holdBlocking()
                        return (
                            200,
                            Self.encodePage(
                                items: [
                                    Self.productItem(
                                        "PRD-2B10", name: "Lamp Oil 16 oz", groupDiff: "16 oz"),
                                    Self.productItem(
                                        "PRD-2B11", name: "Lamp Oil 32 oz", imageID: "IMG-2B99",
                                        cutout: "stale", groupDiff: "32 oz"),
                                ], page: 1, pageSize: 100, total: 2)
                        )
                    }
                    rereadGate.holdBlocking()
                    return (
                        200,
                        Self.encodePage(
                            items: [
                                Self.productItem(
                                    "PRD-2B10", name: "Lamp Oil 16 oz", groupDiff: "16 oz"),
                                Self.productItem(
                                    "PRD-2B11", name: "Lamp Oil 32 oz", imageID: "IMG-2B99",
                                    cutout: "fresh", groupDiff: "32 oz"),
                            ], page: 1, pageSize: 100, total: 2)
                    )
                }
                baseCalls.withLock { $0 += 1 }
                return (
                    200,
                    Self.encodePage(
                        items: [Self.productItem("PRD-2B10", name: "Lamp Oil", foldCount: 2)],
                        page: 1, pageSize: 50, total: 1)
                )
            }
        }

        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient(), view: .table)
        await model.loadInitial()
        #expect(baseCalls.withLock { $0 } == 1)

        let expand = Task { await model.toggleFoldedGroup(leaderID: "PRD-2B10") }
        await expandGate.arrivals(1)
        model.receiveChange(Self.rawImageChange(["IMG-2B99"]))
        expandGate.open()
        await expand.value

        try #require(model.hasActiveRereads)
        await rereadGate.arrivals(1)
        // Members stay visible in place while rereading (never blanked back to `.loading`).
        #expect(model.expandedMembers(for: "PRD-2B10").map(\.id) == ["PRD-2B10", "PRD-2B11"])
        rereadGate.open()
        await model.rereadsSettled()

        #expect(memberCalls.withLock { $0 } == 2)
        #expect(baseCalls.withLock { $0 } == 2)
        #expect(model.expandedMembers(for: "PRD-2B10").last?.raw["cutout"] == .string("fresh"))
    }

    @Test("Expanding tree branch catches a change that arrived while its children were loading")
    func expandingTreeBranchRereadsAfterStaleChildrenLand() async throws {
        defer { LiveStub.handler.withLock { $0 = nil } }
        let branchGate = Gate()
        defer { branchGate.open() }
        let rootCalls = Mutex(0)
        let branchCalls = Mutex(0)

        LiveStub.handler.withLock { handler in
            handler = { request in
                let input = Self.requestInput(request)
                guard input["nesting"]?["scope"] == "children" else {
                    rootCalls.withLock { $0 += 1 }
                    return (
                        200,
                        Self.encodePage(
                            items: [Self.categoryItem("PCT-2C01", name: "Hardware", children: 1)],
                            page: 1, pageSize: 50, total: 1)
                    )
                }
                let call = branchCalls.withLock { value -> Int in
                    value += 1
                    return value
                }
                if call == 1 {
                    branchGate.holdBlocking()
                    return (
                        200,
                        Self.encodePage(
                            items: [
                                Self.categoryItem(
                                    "PCT-2C02", name: "Fasteners", imageID: "IMG-2C99",
                                    cutout: "stale")
                            ], page: 1, pageSize: 50, total: 1)
                    )
                }
                return (
                    200,
                    Self.encodePage(
                        items: [
                            Self.categoryItem(
                                "PCT-2C02", name: "Fasteners", imageID: "IMG-2C99",
                                cutout: "fresh")
                        ], page: 1, pageSize: 50, total: 1)
                )
            }
        }

        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.productCategory], client: try makeClient(), view: .table)
        try #require(model.nests)
        await model.loadInitial()
        #expect(rootCalls.withLock { $0 } == 1)

        let expand = Task { await model.toggle(node: "PCT-2C01") }
        await branchGate.arrivals(1)
        model.receiveChange(Self.rawImageChange(["IMG-2C99"]))
        branchGate.open()
        await expand.value
        await model.rereadsSettled()

        #expect(branchCalls.withLock { $0 } == 2)
        #expect(rootCalls.withLock { $0 } == 2)
        let child = model.treeNodes(roots: model.rows, batches: []).first { $0.id == "PCT-2C02" }
        guard case .record(let row) = child?.content else {
            Issue.record("Expected expanded child row PCT-2C02")
            return
        }
        #expect(row.raw["cutout"] == .string("fresh"))
    }

    @Test("Base-list paging catches a change that arrived while page two was in flight")
    func baseListPagingRereadsAllLoadedPagesAfterStalePageTwoLands() async throws {
        defer { LiveStub.handler.withLock { $0 = nil } }
        let pageTwoGate = Gate()
        defer { pageTwoGate.open() }
        let pageTwoCalls = Mutex(0)

        LiveStub.handler.withLock { handler in
            handler = { request in
                let page = Self.pageNumber(of: Self.requestInput(request))
                if page == 1 {
                    return (
                        200,
                        Self.encodePage(
                            items: [Self.imageItem("IMG-2D01", status: "ready")], page: 1, total: 2)
                    )
                }
                let call = pageTwoCalls.withLock { value -> Int in
                    value += 1
                    return value
                }
                if call == 1 {
                    pageTwoGate.holdBlocking()
                    return (
                        200,
                        Self.encodePage(
                            items: [Self.imageItem("IMG-2D02", status: "pending")], page: 2, total: 2)
                    )
                }
                return (
                    200,
                    Self.encodePage(
                        items: [Self.imageItem("IMG-2D02", status: "ready")], page: 2, total: 2)
                )
            }
        }

        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.image], client: try makeClient(), pageSize: 1)
        await model.loadInitial()
        #expect(model.rows.map(\.id) == ["IMG-2D01"])

        let loadMore = Task { await model.loadNextPage() }
        await pageTwoGate.arrivals(1)
        model.receiveChange(Self.idChange(["IMG-2D02"]))
        pageTwoGate.open()
        await loadMore.value
        await model.rereadsSettled()

        #expect(pageTwoCalls.withLock { $0 } == 2)
        #expect(model.page == 2)
        #expect(model.rows.map(\.id) == ["IMG-2D01", "IMG-2D02"])
        #expect(model.rows.last?.raw["status"] == .string("ready"))
    }

    // MARK: - 2. Base hidden behind search vs search isolation

    @Test("Base change behind search waits for search to clear; search change leaves base alone")
    func searchAndBaseProjectionsStayIsolated() async throws {
        defer { LiveStub.handler.withLock { $0 = nil } }
        let searchKey = try #require(EntityCatalog[.product].primarySearch?.key)
        let baseRequests = Mutex<[JSONValue]>([])
        let searchCalls = Mutex(0)

        LiveStub.handler.withLock { handler in
            handler = { request in
                let input = Self.requestInput(request)
                if input["filters"]?[searchKey] == "bolt" {
                    let call = searchCalls.withLock { value -> Int in
                        value += 1
                        return value
                    }
                    return (
                        200,
                        Self.encodePage(
                            items: [
                                Self.productItem(
                                    "PRD-2E02", name: "Bolt", imageID: "IMG-2E02",
                                    cutout: call == 1 ? "stale" : "fresh")
                            ], page: 1, pageSize: 50, total: 1)
                    )
                }
                let call = baseRequests.withLock { list -> Int in
                    list.append(input)
                    return list.count
                }
                return (
                    200,
                    Self.encodePage(
                        items: [
                            Self.productItem(
                                "PRD-2E01", name: "Coupling", imageID: "IMG-2E01",
                                cutout: call == 1 ? "stale" : "fresh", foldCount: 2)
                        ], page: 1, pageSize: 50, total: 1)
                )
            }
        }

        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient(), view: .table,
            searchDebounceNanoseconds: 0)
        await model.loadInitial()
        #expect(model.foldsProductGroups)
        #expect(baseRequests.withLock { $0.count } == 1)

        let searchModel = try #require(model.searchModel)
        model.setSearchQuery("bolt")
        await searchModel.settled()
        #expect(searchCalls.withLock { $0 } == 1)
        #expect(!model.foldsProductGroups)

        // Change concerning ONLY the hidden base list: never touches search, never rereads base yet.
        model.receiveChange(Self.rawImageChange(["IMG-2E01"]))
        await model.rereadsSettled()
        #expect(searchCalls.withLock { $0 } == 1)
        #expect(baseRequests.withLock { $0.count } == 1)

        // Clear search: base rereads now with foldGroups restored (not flattened).
        model.clearSearch()
        await model.rereadsSettled()
        #expect(baseRequests.withLock { $0.count } == 2)
        #expect(baseRequests.withLock { $0.last?["foldGroups"] } == .bool(true))
        #expect(model.rows.first?.raw["cutout"] == .string("fresh"))

        // Search again, deliver a change concerning ONLY search, then clear search: base stays untouched.
        model.setSearchQuery("bolt")
        await searchModel.settled()
        let searchCountBefore = searchCalls.withLock { $0 }
        model.receiveChange(Self.rawImageChange(["IMG-2E02"]))
        await model.rereadsSettled()
        #expect(searchCalls.withLock { $0 } == searchCountBefore + 1)
        #expect(baseRequests.withLock { $0.count } == 2)

        model.setSearchQuery("")
        await model.rereadsSettled()
        #expect(baseRequests.withLock { $0.count } == 2)
    }

    // MARK: - 3. Unrelated change never rereads, discards a loading page, or notifies observers

    @Test("Unrelated change never rereads, discards a loading page, or mutates observable state")
    func unrelatedChangeIsNoOp() async throws {
        defer { LiveStub.handler.withLock { $0 = nil } }
        let searchKey = try #require(EntityCatalog[.image].primarySearch?.key)
        let pageTwoGate = Gate()
        defer { pageTwoGate.open() }
        let totalCalls = Mutex(0)

        LiveStub.handler.withLock { handler in
            handler = { request in
                totalCalls.withLock { $0 += 1 }
                let input = Self.requestInput(request)
                let page = Self.pageNumber(of: input)
                guard input["filters"]?[searchKey] == "cup" else {
                    return (
                        200,
                        Self.encodePage(
                            items: [Self.imageItem("IMG-2F00", status: "ready")], page: 1, total: 1)
                    )
                }
                if page == 2 { pageTwoGate.holdBlocking() }
                return (
                    200,
                    Self.encodePage(
                        items: [Self.imageItem(page == 1 ? "IMG-2F01" : "IMG-2F02", status: "ready")],
                        page: page, total: 2)
                )
            }
        }

        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.image], client: try makeClient(), pageSize: 1,
            searchDebounceNanoseconds: 0)
        await model.loadInitial()
        let searchModel = try #require(model.searchModel)
        model.setSearchQuery("cup")
        await searchModel.settled()

        let loadMore = Task { await searchModel.loadNextPage() }
        await pageTwoGate.arrivals(1)
        model.receiveChange(Self.idChange(["IMG-9Z99"]))
        pageTwoGate.open()
        await loadMore.value
        await model.rereadsSettled()

        // Base (1) + search p1 (1) + search p2 (1) = 3; no reread and page 2 landed.
        #expect(totalCalls.withLock { $0 } == 3)
        #expect(searchModel.rows.map(\.id) == ["IMG-2F01", "IMG-2F02"])

        // When idle, an unrelated change must not mutate any observable property.
        let observedChange = Mutex(false)
        withObservationTracking {
            _ = model.rows
            _ = model.phase
            _ = model.activity
            _ = searchModel.rows
            _ = searchModel.phase
        } onChange: {
            observedChange.withLock { $0 = true }
        }
        model.receiveChange(Self.idChange(["IMG-9Z99"]))
        await model.rereadsSettled()
        #expect(!observedChange.withLock { $0 })
        #expect(totalCalls.withLock { $0 } == 3)
    }

    // MARK: - 4. Failed, cancelled, superseded reads and merged reread changes

    @Test("Failed or cancelled reads never leave a change stuck or block later changes")
    func failedAndCancelledReadsNeverBlockLaterChanges() async throws {
        defer { LiveStub.handler.withLock { $0 = nil } }
        let searchKey = try #require(EntityCatalog[.image].primarySearch?.key)
        let pageTwoGate = Gate()
        defer { pageTwoGate.open() }
        let failPageTwo = Mutex(true)
        let pageOneCalls = Mutex(0)

        LiveStub.handler.withLock { handler in
            handler = { request in
                let input = Self.requestInput(request)
                let page = Self.pageNumber(of: input)
                guard input["filters"]?[searchKey] == "jar" else {
                    return (
                        200,
                        Self.encodePage(
                            items: [Self.imageItem("IMG-2G00", status: "ready")], page: 1, total: 1)
                    )
                }
                if page == 2 {
                    pageTwoGate.holdBlocking()
                    if failPageTwo.withLock({ $0 }) {
                        return (500, Data(#"{"message":"temporary"}"#.utf8))
                    }
                    return (
                        200,
                        Self.encodePage(
                            items: [Self.imageItem("IMG-2G02", status: "ready")], page: 2, total: 2)
                    )
                }
                let call = pageOneCalls.withLock { value -> Int in
                    value += 1
                    return value
                }
                return (
                    200,
                    Self.encodePage(
                        items: [Self.imageItem("IMG-2G01", status: call == 1 ? "pending" : "ready")],
                        page: 1, total: 2)
                )
            }
        }

        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.image], client: try makeClient(), pageSize: 1,
            searchDebounceNanoseconds: 0)
        await model.loadInitial()
        let searchModel = try #require(model.searchModel)
        model.setSearchQuery("jar")
        await searchModel.settled()
        #expect(pageOneCalls.withLock { $0 } == 1)

        // Failed page 2 with a pending change drops it cleanly without blocking later changes.
        let failedPage = Task { await searchModel.loadNextPage() }
        await pageTwoGate.arrivals(1)
        model.receiveChange(Self.idChange(["IMG-2G02"]))
        pageTwoGate.release(1)
        await failedPage.value
        await model.rereadsSettled()
        #expect(searchModel.nextPageError != nil)
        #expect(pageOneCalls.withLock { $0 } == 1)

        // Cancelled page 2 with a pending change does not block later changes either.
        failPageTwo.withLock { $0 = false }
        let cancelledPage = Task { await searchModel.loadNextPage() }
        await pageTwoGate.arrivals(2)
        model.receiveChange(Self.idChange(["IMG-2G02"]))
        cancelledPage.cancel()
        pageTwoGate.open()
        await cancelledPage.value
        await model.rereadsSettled()
        #expect(searchModel.phase == .loaded)
        #expect(pageOneCalls.withLock { $0 } == 1)

        // A later change for IMG-2G01 still rereads cleanly.
        model.receiveChange(Self.idChange(["IMG-2G01"]))
        await model.rereadsSettled()
        #expect(pageOneCalls.withLock { $0 } == 2)
        #expect(searchModel.rows.first?.raw["status"] == .string("ready"))
    }

    @Test("Multiple changes arriving during a reread merge into at most one additional reread")
    func changesDuringRereadMergeIntoOneMoreReread() async throws {
        defer { LiveStub.handler.withLock { $0 = nil } }
        let firstRereadGate = Gate()
        defer { firstRereadGate.open() }
        let calls = Mutex(0)

        LiveStub.handler.withLock { handler in
            handler = { _ in
                let call = calls.withLock { value -> Int in
                    value += 1
                    return value
                }
                if call == 2 { firstRereadGate.holdBlocking() }
                let firstStatus = call >= 2 ? "ready" : "pending"
                let secondStatus = call >= 3 ? "ready" : "pending"
                return (
                    200,
                    Self.encodePage(
                        items: [
                            Self.imageItem("IMG-2H01", status: firstStatus),
                            Self.imageItem("IMG-2H02", status: secondStatus),
                        ], page: 1, pageSize: 50, total: 2)
                )
            }
        }

        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.image], client: try makeClient())
        await model.loadInitial()
        #expect(calls.withLock { $0 } == 1)

        model.receiveChange(Self.idChange(["IMG-2H01"]))
        try #require(model.hasActiveRereads)
        await firstRereadGate.arrivals(1)
        // Changes for a distinct visible row and an unrelated row arrive while reread #1 is in flight.
        model.receiveChange(Self.idChange(["IMG-2H02"]))
        model.receiveChange(Self.idChange(["IMG-9Z99"]))
        firstRereadGate.open()
        await model.rereadsSettled()

        // Initial (1) + first reread (2) + one merged follow-up reread (3).
        #expect(calls.withLock { $0 } == 3)
        #expect(model.rows.map { $0.raw["status"] } == [.string("ready"), .string("ready")])
    }

    @Test("RowChange.all rereads an empty loaded list in place without blanking")
    func filteredEmptyListRereadsOnAnyChange() async throws {
        defer { LiveStub.handler.withLock { $0 = nil } }
        let calls = Mutex(0)
        LiveStub.handler.withLock { handler in
            handler = { _ in
                let call = calls.withLock { value -> Int in
                    value += 1
                    return value
                }
                let items = call == 1 ? [] : [Self.imageItem("IMG-2I01", status: "ready")]
                return (200, Self.encodePage(items: items, page: 1, pageSize: 50, total: items.count))
            }
        }

        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.image], client: try makeClient(),
            filters: EntityFilterState(["status": ["UPLOADED"]]))
        await model.loadInitial()
        #expect(model.phase == .loaded)
        #expect(model.rows.isEmpty)

        model.receiveChange(.all)
        await model.rereadsSettled()
        #expect(calls.withLock { $0 } == 2)
        #expect(model.phase == .loaded)
        #expect(model.rows.map(\.id) == ["IMG-2I01"])
    }

    @Test("refreshVisible while searching refreshes search and catches base up when cleared")
    func refreshVisibleDefersBaseBehindSearch() async throws {
        defer { LiveStub.handler.withLock { $0 = nil } }
        let searchKey = try #require(EntityCatalog[.product].primarySearch?.key)
        let baseRequests = Mutex<[JSONValue]>([])
        let searchCalls = Mutex(0)

        LiveStub.handler.withLock { handler in
            handler = { request in
                let input = Self.requestInput(request)
                if input["filters"]?[searchKey] == "bolt" {
                    searchCalls.withLock { $0 += 1 }
                    return (
                        200,
                        Self.encodePage(
                            items: [Self.productItem("PRD-2J02", name: "Bolt")],
                            page: 1, pageSize: 50, total: 1)
                    )
                }
                baseRequests.withLock { $0.append(input) }
                return (
                    200,
                    Self.encodePage(
                        items: [Self.productItem("PRD-2J01", name: "Coupling", foldCount: 2)],
                        page: 1, pageSize: 50, total: 1)
                )
            }
        }

        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient(), view: .table,
            searchDebounceNanoseconds: 0)
        await model.loadInitial()
        let searchModel = try #require(model.searchModel)
        model.setSearchQuery("bolt")
        await searchModel.settled()
        #expect(baseRequests.withLock { $0.count } == 1)
        #expect(searchCalls.withLock { $0 } == 1)

        await model.refreshVisible()
        #expect(searchCalls.withLock { $0 } == 2)
        #expect(baseRequests.withLock { $0.count } == 1)

        model.clearSearch()
        await model.rereadsSettled()
        #expect(baseRequests.withLock { $0.count } == 2)
        #expect(baseRequests.withLock { $0.last?["foldGroups"] } == .bool(true))
    }

    @Test("Superseded search, failed base page, and cancelled expansions never block later changes")
    func supersededFailedAndCancelledProjectionsRecover() async throws {
        defer { LiveStub.handler.withLock { $0 = nil } }
        let searchKey = try #require(EntityCatalog[.product].primarySearch?.key)
        let oldSearchGate = Gate()
        let basePageTwoGate = Gate()
        let foldGate = Gate()
        defer {
            oldSearchGate.open()
            basePageTwoGate.open()
            foldGate.open()
        }
        let failBasePageTwo = Mutex(true)
        let basePageOneCalls = Mutex(0)
        let foldCalls = Mutex(0)

        LiveStub.handler.withLock { handler in
            handler = { request in
                let input = Self.requestInput(request)
                if input["foldGroupLeaderId"] == "PRD-2K01" {
                    let call = foldCalls.withLock { value -> Int in
                        value += 1
                        return value
                    }
                    if call == 1 { foldGate.holdBlocking() }
                    return (
                        200,
                        Self.encodePage(
                            items: [
                                Self.productItem(
                                    "PRD-2K01", name: "Clamp 1 in", imageID: "IMG-2K10",
                                    cutout: call < 3 ? "stale" : "fresh", groupDiff: "1 in")
                            ], page: 1, pageSize: 100, total: 1)
                    )
                }
                if let query = input["filters"]?[searchKey]?.stringValue {
                    if query == "old" { oldSearchGate.holdBlocking() }
                    return (
                        200,
                        Self.encodePage(
                            items: [Self.productItem("PRD-2K99", name: query, imageID: "IMG-2K99")],
                            page: 1, pageSize: 1, total: 1)
                    )
                }
                let page = Self.pageNumber(of: input)
                if page == 2 {
                    basePageTwoGate.holdBlocking()
                    if failBasePageTwo.withLock({ $0 }) {
                        return (500, Data(#"{"message":"offline"}"#.utf8))
                    }
                    return (
                        200,
                        Self.encodePage(
                            items: [Self.productItem("PRD-2K02", name: "Valve")],
                            page: 2, pageSize: 1, total: 2)
                    )
                }
                let call = basePageOneCalls.withLock { value -> Int in
                    value += 1
                    return value
                }
                return (
                    200,
                    Self.encodePage(
                        items: [
                            Self.productItem(
                                "PRD-2K01", name: "Clamp", imageID: "IMG-2K01",
                                cutout: call == 1 ? "stale" : "fresh", foldCount: 2)
                        ], page: 1, pageSize: 1, total: 2)
                )
            }
        }

        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient(), pageSize: 1, view: .table,
            searchDebounceNanoseconds: 0)
        await model.loadInitial()
        #expect(basePageOneCalls.withLock { $0 } == 1)

        // Failed base page 2 drops pending change without blocking later changes.
        let failedPageTwo = Task { await model.loadNextPage() }
        await basePageTwoGate.arrivals(1)
        model.receiveChange(Self.rawImageChange(["IMG-2K02"]))
        basePageTwoGate.open()
        await failedPageTwo.value
        await model.rereadsSettled()
        #expect(model.nextPageError != nil)
        #expect(basePageOneCalls.withLock { $0 } == 1)

        // Cancelled folded group load drops pending change and recovers on next toggle.
        let cancelledFold = Task { await model.toggleFoldedGroup(leaderID: "PRD-2K01") }
        await foldGate.arrivals(1)
        model.receiveChange(Self.rawImageChange(["IMG-2K10"]))
        cancelledFold.cancel()
        foldGate.open()
        await cancelledFold.value
        await model.rereadsSettled()
        #expect(model.foldedGroupMembers["PRD-2K01"] == nil)

        await model.toggleFoldedGroup(leaderID: "PRD-2K01")
        #expect(foldCalls.withLock { $0 } == 2)
        model.receiveChange(Self.rawImageChange(["IMG-2K10"]))
        await model.rereadsSettled()
        #expect(foldCalls.withLock { $0 } == 3)
        #expect(model.expandedMembers(for: "PRD-2K01").first?.raw["cutout"] == .string("fresh"))

        // Superseded search query drops its pending change and lets the new query settle cleanly.
        let searchModel = try #require(model.searchModel)
        model.setSearchQuery("old")
        await oldSearchGate.arrivals(1)
        model.receiveChange(Self.rawImageChange(["IMG-2K99"]))
        model.setSearchQuery("new")
        await searchModel.settled()
        oldSearchGate.open()
        await model.rereadsSettled()
        #expect(searchModel.query == "new")
        #expect(searchModel.rows.first?.title == "new")

        // Clearing search leaves base able to respond to later changes normally.
        model.clearSearch()
        await model.rereadsSettled()
        model.receiveChange(Self.rawImageChange(["IMG-2K01"]))
        await model.rereadsSettled()
        #expect(basePageOneCalls.withLock { $0 } == 3)
        #expect(model.rows.first?.raw["cutout"] == .string("fresh"))
    }

    @Test("Unrelated changes during a reread trigger no extra reread")
    func unrelatedChangesDuringRereadDoNotLoop() async throws {
        defer { LiveStub.handler.withLock { $0 = nil } }
        let rereadGate = Gate()
        defer { rereadGate.open() }
        let calls = Mutex(0)

        LiveStub.handler.withLock { handler in
            handler = { _ in
                let call = calls.withLock { value -> Int in
                    value += 1
                    return value
                }
                if call == 2 { rereadGate.holdBlocking() }
                return (
                    200,
                    Self.encodePage(
                        items: [Self.imageItem("IMG-2L01", status: "ready")],
                        page: 1, pageSize: 50, total: 1)
                )
            }
        }

        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.image], client: try makeClient())
        await model.loadInitial()
        model.receiveChange(Self.idChange(["IMG-2L01"]))
        try #require(model.hasActiveRereads)
        await rereadGate.arrivals(1)
        model.receiveChange(Self.idChange(["IMG-9Z98"]))
        model.receiveChange(Self.idChange(["IMG-9Z99"]))
        rereadGate.open()
        await model.rereadsSettled()

        #expect(calls.withLock { $0 } == 2)
    }

    @Test("Expanded folded group hidden behind search stays quiet during search and catches up on clear")
    func hiddenFoldedGroupCatchesUpWhenSearchClears() async throws {
        defer { LiveStub.handler.withLock { $0 = nil } }
        let searchKey = try #require(EntityCatalog[.product].primarySearch?.key)
        let baseRequests = Mutex<[JSONValue]>([])
        let searchCalls = Mutex(0)
        let memberCalls = Mutex(0)

        LiveStub.handler.withLock { handler in
            handler = { request in
                let input = Self.requestInput(request)
                if input["foldGroupLeaderId"] == "PRD-2M10" {
                    let call = memberCalls.withLock { value -> Int in
                        value += 1
                        return value
                    }
                    return (
                        200,
                        Self.encodePage(
                            items: [
                                Self.productItem(
                                    "PRD-2M11", name: "Oil 32 oz", imageID: "IMG-2M99",
                                    cutout: call == 1 ? "stale" : "fresh", groupDiff: "32 oz")
                            ], page: 1, pageSize: 100, total: 1)
                    )
                }
                if input["filters"]?[searchKey] == "other" {
                    searchCalls.withLock { $0 += 1 }
                    return (
                        200,
                        Self.encodePage(
                            items: [Self.productItem("PRD-2M50", name: "Other")],
                            page: 1, pageSize: 50, total: 1)
                    )
                }
                baseRequests.withLock { $0.append(input) }
                return (
                    200,
                    Self.encodePage(
                        items: [Self.productItem("PRD-2M10", name: "Oil", foldCount: 2)],
                        page: 1, pageSize: 50, total: 1)
                )
            }
        }

        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient(), view: .table,
            searchDebounceNanoseconds: 0)
        await model.loadInitial()
        await model.toggleFoldedGroup(leaderID: "PRD-2M10")
        #expect(baseRequests.withLock { $0.count } == 1)
        #expect(memberCalls.withLock { $0 } == 1)

        let searchModel = try #require(model.searchModel)
        model.setSearchQuery("other")
        await searchModel.settled()
        #expect(searchCalls.withLock { $0 } == 1)

        // Change concerns only the hidden expanded folded group member: never touches search or base yet.
        model.receiveChange(Self.rawImageChange(["IMG-2M99"]))
        await model.rereadsSettled()
        #expect(searchCalls.withLock { $0 } == 1)
        #expect(baseRequests.withLock { $0.count } == 1)
        #expect(memberCalls.withLock { $0 } == 1)

        // Clearing search refreshes the base side with folding intact and updates the expanded group.
        model.clearSearch()
        await model.rereadsSettled()
        #expect(baseRequests.withLock { $0.count } == 2)
        #expect(baseRequests.withLock { $0.last?["foldGroups"] } == .bool(true))
        #expect(memberCalls.withLock { $0 } == 2)
        #expect(model.expandedMembers(for: "PRD-2M10").first?.raw["cutout"] == .string("fresh"))
    }

    @Test("Failed tree branch load clears pending change and recovers for later changes")
    func failedTreeBranchRecoversForLaterChanges() async throws {
        defer { LiveStub.handler.withLock { $0 = nil } }
        let branchGate = Gate()
        defer { branchGate.open() }
        let branchCalls = Mutex(0)

        LiveStub.handler.withLock { handler in
            handler = { request in
                let input = Self.requestInput(request)
                guard input["nesting"]?["scope"] == "children" else {
                    return (
                        200,
                        Self.encodePage(
                            items: [Self.categoryItem("PCT-2N01", name: "Hardware", children: 1)],
                            page: 1, pageSize: 50, total: 1)
                    )
                }
                let call = branchCalls.withLock { value -> Int in
                    value += 1
                    return value
                }
                if call == 1 {
                    branchGate.holdBlocking()
                    return (500, Data(#"{"message":"temporary"}"#.utf8))
                }
                return (
                    200,
                    Self.encodePage(
                        items: [
                            Self.categoryItem(
                                "PCT-2N02", name: "Bolts", imageID: "IMG-2N99",
                                cutout: call == 2 ? "stale" : "fresh")
                        ], page: 1, pageSize: 50, total: 1)
                )
            }
        }

        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.productCategory], client: try makeClient(), view: .table)
        try #require(model.nests)
        await model.loadInitial()

        let failedExpand = Task { await model.toggle(node: "PCT-2N01") }
        await branchGate.arrivals(1)
        model.receiveChange(Self.rawImageChange(["IMG-2N99"]))
        branchGate.open()
        await failedExpand.value
        await model.rereadsSettled()
        #expect(branchCalls.withLock { $0 } == 1)

        // Retry succeeds cleanly without triggering a stale reread from the failed attempt.
        await model.loadMoreChildren(of: "PCT-2N01")
        await model.rereadsSettled()
        #expect(branchCalls.withLock { $0 } == 2)

        // A later change for the branch triggers an in-place reread.
        model.receiveChange(Self.rawImageChange(["IMG-2N99"]))
        await model.rereadsSettled()
        #expect(branchCalls.withLock { $0 } == 3)
        let child = model.treeNodes(roots: model.rows, batches: []).first { $0.id == "PCT-2N02" }
        guard case .record(let row) = child?.content else {
            Issue.record("Expected expanded child row PCT-2N02")
            return
        }
        #expect(row.raw["cutout"] == .string("fresh"))
    }

    @Test("Failed search page two still rereads when a pending change concerns page one")
    func failedSearchPageStillJudgesExistingRows() async throws {
        defer { LiveStub.handler.withLock { $0 = nil } }
        let searchKey = try #require(EntityCatalog[.image].primarySearch?.key)
        let pageTwoGate = Gate()
        defer { pageTwoGate.open() }
        let pageOneCalls = Mutex(0)

        LiveStub.handler.withLock { handler in
            handler = { request in
                let input = Self.requestInput(request)
                let page = Self.pageNumber(of: input)
                guard input["filters"]?[searchKey] == "mug" else {
                    return (
                        200,
                        Self.encodePage(
                            items: [Self.imageItem("IMG-2P00", status: "ready")], page: 1, total: 1)
                    )
                }
                if page == 2 {
                    pageTwoGate.holdBlocking()
                    return (500, Data(#"{"message":"temporary"}"#.utf8))
                }
                let call = pageOneCalls.withLock { value -> Int in
                    value += 1
                    return value
                }
                return (
                    200,
                    Self.encodePage(
                        items: [Self.imageItem("IMG-2P01", status: call == 1 ? "pending" : "ready")],
                        page: 1, total: 2)
                )
            }
        }

        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.image], client: try makeClient(), pageSize: 1,
            searchDebounceNanoseconds: 0)
        await model.loadInitial()
        let searchModel = try #require(model.searchModel)
        model.setSearchQuery("mug")
        await searchModel.settled()
        #expect(pageOneCalls.withLock { $0 } == 1)

        let failedPageTwo = Task { await searchModel.loadNextPage() }
        await pageTwoGate.arrivals(1)
        // Change concerns IMG-2P01 already shown on page 1.
        model.receiveChange(Self.idChange(["IMG-2P01"]))
        pageTwoGate.open()
        await failedPageTwo.value
        await model.rereadsSettled()

        #expect(pageOneCalls.withLock { $0 } == 2)
        #expect(searchModel.rows.first?.raw["status"] == .string("ready"))
    }

    @Test("Failed base page two still rereads when a pending change concerns page one")
    func failedBasePageStillJudgesExistingRows() async throws {
        defer { LiveStub.handler.withLock { $0 = nil } }
        let pageTwoGate = Gate()
        defer { pageTwoGate.open() }
        let pageOneCalls = Mutex(0)

        LiveStub.handler.withLock { handler in
            handler = { request in
                let page = Self.pageNumber(of: Self.requestInput(request))
                if page == 2 {
                    pageTwoGate.holdBlocking()
                    return (500, Data(#"{"message":"temporary"}"#.utf8))
                }
                let call = pageOneCalls.withLock { value -> Int in
                    value += 1
                    return value
                }
                return (
                    200,
                    Self.encodePage(
                        items: [Self.imageItem("IMG-2Q01", status: call == 1 ? "pending" : "ready")],
                        page: 1, total: 2)
                )
            }
        }

        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.image], client: try makeClient(), pageSize: 1)
        await model.loadInitial()
        #expect(pageOneCalls.withLock { $0 } == 1)

        let failedPageTwo = Task { await model.loadNextPage() }
        await pageTwoGate.arrivals(1)
        // Change concerns IMG-2Q01 already shown on page 1.
        model.receiveChange(Self.idChange(["IMG-2Q01"]))
        pageTwoGate.open()
        await failedPageTwo.value
        await model.rereadsSettled()

        #expect(pageOneCalls.withLock { $0 } == 2)
        #expect(model.rows.first?.raw["status"] == .string("ready"))
    }

    @Test("Next page during folded group reload does not leave the group stuck loading")
    func nextPageDuringFoldedGroupReloadDoesNotStickGroupLoading() async throws {
        defer { LiveStub.handler.withLock { $0 = nil } }
        let groupReloadGate = Gate()
        defer { groupReloadGate.open() }
        let groupCalls = Mutex(0)

        LiveStub.handler.withLock { handler in
            handler = { request in
                let input = Self.requestInput(request)
                if input["foldGroupLeaderId"] == "PRD-2R01" {
                    let call = groupCalls.withLock { value -> Int in
                        value += 1
                        return value
                    }
                    if call == 1 {
                        return (500, Data(#"{"message":"first fail"}"#.utf8))
                    }
                    if call == 2 { groupReloadGate.holdBlocking() }
                    return (
                        200,
                        Self.encodePage(
                            items: [
                                Self.productItem(
                                    "PRD-2R01", name: "Clamp 1 in", imageID: "IMG-2R99",
                                    cutout: call < 3 ? "stale" : "fresh", groupDiff: "1 in")
                            ], page: 1, pageSize: 100, total: 1)
                    )
                }
                let page = Self.pageNumber(of: input)
                if page == 2 {
                    return (
                        200,
                        Self.encodePage(
                            items: [Self.productItem("PRD-2R02", name: "Valve")],
                            page: 2, pageSize: 1, total: 2)
                    )
                }
                return (
                    200,
                    Self.encodePage(
                        items: [Self.productItem("PRD-2R01", name: "Clamp", foldCount: 2)],
                        page: 1, pageSize: 1, total: 2)
                )
            }
        }

        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient(), pageSize: 1, view: .table)
        await model.loadInitial()
        // First expand fails so the group enters `.loading` during `refresh()`.
        await model.toggleFoldedGroup(leaderID: "PRD-2R01")
        if case .failed = model.foldedGroupMembers["PRD-2R01"] {
            // expected
        } else {
            Issue.record("Expected failed state before refresh")
        }

        let refreshTask = Task { await model.refresh() }
        await groupReloadGate.arrivals(1)
        // Start page 2 while the group is still reloading (bumps requestGeneration).
        await model.loadNextPage()
        #expect(model.page == 2)

        groupReloadGate.open()
        await refreshTask.value

        // Group must land as `.loaded`, never stuck `.loading`, so later changes still work.
        #expect(model.expandedMembers(for: "PRD-2R01").map(\.id) == ["PRD-2R01"])
        model.receiveChange(Self.rawImageChange(["IMG-2R99"]))
        await model.rereadsSettled()
        #expect(groupCalls.withLock { $0 } == 3)
        #expect(model.expandedMembers(for: "PRD-2R01").first?.raw["cutout"] == .string("fresh"))
    }

    @Test("A change during a refresh of an expanded group's visible members is judged on the new ones")
    func changeDuringVisibleGroupReread() async throws {
        defer { LiveStub.handler.withLock { $0 = nil } }
        let gate = Gate()
        defer { gate.open() }
        let groupCalls = Mutex(0)
        LiveStub.handler.withLock { handler in
            handler = { request in
                guard Self.requestInput(request)["foldGroupLeaderId"] == "PRD-2S01" else {
                    return (
                        200,
                        Self.encodePage(
                            items: [Self.productItem("PRD-2S01", name: "Clamp", foldCount: 2)], page: 1)
                    )
                }
                let call = groupCalls.withLock { value -> Int in
                    value += 1
                    return value
                }
                if call == 2 { gate.holdBlocking() }
                return (
                    200,
                    Self.encodePage(
                        items: [
                            Self.productItem(
                                "PRD-2S01", name: "Clamp", imageID: call == 1 ? nil : "IMG-2S99",
                                cutout: call < 3 ? "stale" : "fresh")
                        ], page: 1)
                )
            }
        }
        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient(), pageSize: 1, view: .table)
        await model.loadInitial()
        await model.toggleFoldedGroup(leaderID: "PRD-2S01")
        let refresh = Task { await model.refresh() }
        await gate.arrivals(1)
        // The members on screen do not name the image yet; the ones being read do.
        model.receiveChange(Self.rawImageChange(["IMG-2S99"]))
        gate.open()
        await refresh.value
        await model.rereadsSettled()
        #expect(groupCalls.withLock { $0 } == 3)
        #expect(model.expandedMembers(for: "PRD-2S01").first?.raw["cutout"] == .string("fresh"))
    }

    @Test("The list behind a search is read folded, before and after its first load")
    func listReadsStayFoldedBehindSearch() async throws {
        defer { LiveStub.handler.withLock { $0 = nil } }
        let folds = Mutex<[Bool]>([])
        let search = try #require(EntityCatalog[.product].primarySearch)
        LiveStub.handler.withLock { handler in
            handler = { request in
                let input = Self.requestInput(request)
                let fold = input["foldGroups"] == .bool(true)
                if input["filters"]?[search.key] == nil { folds.withLock { $0.append(fold) } }
                return (
                    200,
                    Self.encodePage(
                        items: [Self.productItem("PRD-2T01", name: "Clamp", foldCount: fold ? 2 : nil)],
                        page: 1)
                )
            }
        }
        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient(), pageSize: 1,
            view: .table, searchDebounceNanoseconds: 0)
        model.setSearchQuery("clamp")
        await model.apply(sort: "-name")
        await model.apply(sort: "name")
        #expect(folds.withLock { $0 } == [true, true])
        model.clearSearch()
        #expect(model.rows.first?.groupFold != nil)
    }

    @Test("A search opened during a reread keeps expanded branches")
    func searchDuringRereadKeepsBranches() async throws {
        defer { LiveStub.handler.withLock { $0 = nil } }
        let gate = Gate()
        defer { gate.open() }
        let rootCalls = Mutex(0)
        let search = try #require(EntityCatalog[.productCategory].primarySearch)
        LiveStub.handler.withLock { handler in
            handler = { request in
                let input = Self.requestInput(request)
                let isSearch = input["filters"]?[search.key] != nil
                if isSearch || input["nesting"]?["parentId"] != nil {
                    return (
                        200, Self.encodePage(items: [Self.categoryItem("PCT-2V02", name: "Bolts")], page: 1)
                    )
                }
                let call = rootCalls.withLock { value -> Int in
                    value += 1
                    return value
                }
                if call == 2 { gate.holdBlocking() }
                return (
                    200,
                    Self.encodePage(
                        items: [Self.categoryItem("PCT-2V01", name: "Hardware", children: 1)], page: 1)
                )
            }
        }
        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.productCategory], client: try makeClient(), view: .table,
            searchDebounceNanoseconds: 0)
        await model.loadInitial()
        await model.toggle(node: "PCT-2V01")
        func shown() -> [String] { model.treeNodes(roots: model.rows, batches: []).map(\.id) }
        #expect(shown() == ["PCT-2V01", "PCT-2V02"])

        model.receiveChange(Self.idChange(["PCT-2V01"]))
        await gate.arrivals(1)
        model.setSearchQuery("bolts")
        gate.open()
        await model.rereadsSettled()
        model.clearSearch()
        #expect(rootCalls.withLock { $0 } == 2)
        #expect(shown() == ["PCT-2V01", "PCT-2V02"])
    }

    @Test("A failed search replay keeps its rows and still takes changes")
    func failedReplayTakesChanges() async {
        struct Failure: Error {}
        let search = EntityListSearchModel(debounceNanoseconds: 0) { _, _ in
            ListPage(
                items: [EntityRow(id: "IMG-2U01", title: "old", subtitle: nil, imageURL: nil, raw: .null)],
                meta: .init(pageIndex: 0, pageSize: 1, totalCount: 1, hasNextPage: false))
        }
        search.setQuery("bolt")
        await search.settled()
        let calls = Mutex(0)
        search.setLoader { _, _ in
            let call = calls.withLock { value -> Int in
                value += 1
                return value
            }
            if call == 1 { throw Failure() }
            return ListPage(
                items: [EntityRow(id: "IMG-2U01", title: "new", subtitle: nil, imageURL: nil, raw: .null)],
                meta: .init(pageIndex: 0, pageSize: 1, totalCount: 1, hasNextPage: false))
        }
        search.receiveChange(Self.idChange(["IMG-2U01"]))
        await search.settled()
        #expect(calls.withLock { $0 } == 2)
        #expect(search.rows.map(\.title) == ["new"])
    }
}
