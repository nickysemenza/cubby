import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyKit
@testable import CubbyKitCore

private typealias FoldStub = StubURLProtocol<ProductGroupFoldTests>

@Suite("ProductGroupFold", .timeLimit(.minutes(1)), .serialized)
@MainActor
struct ProductGroupFoldTests {
    private func makeClient() throws -> CubbyClient {
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("tok"), for: "localhost:3000")
        let credentials = CredentialProvider(host: "localhost:3000", store: store)
        return CubbyClient(
            baseURL: URL(string: "http://localhost:3000")!,
            credentials: credentials,
            session: FoldStub.session(parking: true)
        )
    }

    private nonisolated static func requestBody(_ request: URLRequest) -> JSONValue {
        guard let input = StubNetworking.operationInput(of: request) else {
            Issue.record("Failed to decode operation input from request")
            return .null
        }
        return input
    }

    private static func listResponse(
        items: [JSONValue], pageIndex: Int = 0, total: Int? = nil, hasNextPage: Bool = false
    ) throws -> Data {
        let meta: JSONValue = [
            "pageIndex": .number(Double(pageIndex)), "pageSize": 50,
            "totalCount": .number(Double(total ?? items.count)), "hasNextPage": .bool(hasNextPage),
        ]
        return try JSONEncoder().encode(JSONValue.object(["items": .array(items), "meta": meta]))
    }

    @Test func entityRowParsesGroupFoldAndGroupDiff() {
        let folded = EntityRow(
            id: "PRD-2AAA", title: "Alder Copper Elbow", subtitle: "Alder", imageURL: nil,
            raw: .object([
                "id": "PRD-2AAA",
                "name": "Alder Copper Elbow",
                "groupFold": .object(["count": 3, "kind": "sizes"]),
            ]))
        #expect(folded.groupFold == ProductGroupFold(count: 3, kind: .sizes))
        #expect(folded.groupFold?.label == "3 sizes")
        #expect(folded.groupDiff == nil)

        let versionFold = EntityRow(
            id: "PRD-2AAB", title: "Cedar Stoneware Mug", subtitle: "Cedar", imageURL: nil,
            raw: .object([
                "id": "PRD-2AAB",
                "name": "Cedar Stoneware Mug",
                "groupFold": .object(["count": 2, "kind": "versions"]),
            ]))
        #expect(versionFold.groupFold == ProductGroupFold(count: 2, kind: .versions))
        #expect(versionFold.groupFold?.label == "2 versions")

        let singleCount = EntityRow(
            id: "PRD-2AAC", title: "Solo Bolt", subtitle: nil, imageURL: nil,
            raw: .object([
                "id": "PRD-2AAC",
                "groupFold": .object(["count": 1, "kind": "sizes"]),
            ]))
        #expect(singleCount.groupFold == nil)

        let member = EntityRow(
            id: "PRD-2AAD", title: "Alder Copper Elbow 3/4 in", subtitle: "Alder", imageURL: nil,
            raw: .object([
                "id": "PRD-2AAD",
                "groupDiff": "  3/4 in  ",
            ]))
        #expect(member.groupFold == nil)
        #expect(member.groupDiff == "3/4 in")
    }

    @Test func productListOptsInToFoldGroupsAndExpandsMembersWithActiveScope() async throws {
        defer { FoldStub.handler.withLock { $0 = nil } }
        let requests = Mutex<[JSONValue]>([])

        let leaderItem: JSONValue = .object([
            "id": "PRD-2A10",
            "name": "Quillmoor Lamp Oil",
            "groupFold": .object(["count": 2, "kind": "sizes"]),
        ])
        let soloItem: JSONValue = .object([
            "id": "PRD-2A11",
            "name": "Quillmoor Brass Wick",
        ])
        let member1: JSONValue = .object([
            "id": "PRD-2A10",
            "name": "Quillmoor Lamp Oil 16 oz",
            "groupDiff": "16 oz",
        ])
        let member2: JSONValue = .object([
            "id": "PRD-2A12",
            "name": "Quillmoor Lamp Oil 32 oz",
            "groupDiff": "32 oz",
        ])

        let baseBody = try Self.listResponse(items: [leaderItem, soloItem])
        let membersBody = try Self.listResponse(items: [member1], total: 2, hasNextPage: true)
        let lastMembersBody = try Self.listResponse(items: [member2], pageIndex: 1, total: 2)

        FoldStub.handler.withLock { handler in
            handler = { request in
                let body = Self.requestBody(request)
                requests.withLock { $0.append(body) }
                if body["foldGroupLeaderId"] == "PRD-2A10" {
                    return (
                        200, body["pagination"]?["pageIndex"] == .number(1) ? lastMembersBody : membersBody
                    )
                }
                return (200, baseBody)
            }
        }

        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product],
            client: try makeClient(),
            sort: "-name",
            filters: EntityFilterState(["brandId": ["VEN-2A01"]]),
            view: .table
        )
        #expect(model.foldsProductGroups == true)

        await model.loadInitial()
        try #require(model.rows.count == 2)
        #expect(model.rows[0].groupFold == ProductGroupFold(count: 2, kind: .sizes))

        let initialRequest = try #require(requests.withLock { $0.first })
        #expect(initialRequest["foldGroups"] == .bool(true))
        #expect(initialRequest["foldGroupLeaderId"] == nil)

        // Expand leader: sends foldGroupLeaderId with active filters and sort, never foldGroups.
        await model.toggleFoldedGroup(leaderID: "PRD-2A10")
        #expect(model.expandedFoldedGroupIDs.contains("PRD-2A10"))
        #expect(model.expandedMembers(for: "PRD-2A10").map(\.id) == ["PRD-2A10", "PRD-2A12"])
        #expect(model.expandedMembers(for: "PRD-2A10").map(\.groupDiff) == ["16 oz", "32 oz"])

        let expandRequest = try #require(requests.withLock { $0.last })
        #expect(expandRequest["foldGroupLeaderId"] == .string("PRD-2A10"))
        #expect(expandRequest["foldGroups"] == nil)
        #expect(expandRequest["filters"]?["brandId"] == ["VEN-2A01"])
        #expect(expandRequest["sort"] == [["orderBy": "name", "direction": "desc"]])

        // Collapse and re-expand reuses cached members without another network round trip.
        let countBeforeToggle = requests.withLock { $0.count }
        await model.toggleFoldedGroup(leaderID: "PRD-2A10")
        #expect(!model.expandedFoldedGroupIDs.contains("PRD-2A10"))
        #expect(model.expandedMembers(for: "PRD-2A10").isEmpty)
        await model.toggleFoldedGroup(leaderID: "PRD-2A10")
        #expect(model.expandedFoldedGroupIDs.contains("PRD-2A10"))
        #expect(requests.withLock { $0.count } == countBeforeToggle)

        // Changing filters clears expanded groups and cached members.
        await model.apply(filters: EntityFilterState())
        #expect(model.expandedFoldedGroupIDs.isEmpty)
        #expect(model.foldedGroupMembers.isEmpty)
    }

    @Test func injectedSourcesAndNonProductListsStayFlat() async throws {
        defer { FoldStub.handler.withLock { $0 = nil } }
        let requests = Mutex<[JSONValue]>([])
        let body = try Self.listResponse(items: [])
        FoldStub.handler.withLock { handler in
            handler = { request in
                requests.withLock { $0.append(Self.requestBody(request)) }
                return (200, body)
            }
        }

        let client = try makeClient()

        let injected = GenericEntityListModel(
            descriptor: EntityCatalog[.product],
            client: client,
            source: EntityListPageSource(id: "picker-scope") { _ in
                ListPage(
                    items: [],
                    meta: ListPageMeta(pageIndex: 0, pageSize: 50, totalCount: 0, hasNextPage: false)
                )
            }
        )
        #expect(injected.foldsProductGroups == false)

        let vendors = GenericEntityListModel(descriptor: EntityCatalog[.vendor], client: client)
        #expect(vendors.foldsProductGroups == false)
        await vendors.loadInitial()
        let vendorRequest = try #require(requests.withLock { $0.first })
        #expect(vendorRequest["foldGroups"] == nil)
    }

    @Test func failedMemberLoadRecordsErrorAndCanRetry() async throws {
        defer { FoldStub.handler.withLock { $0 = nil } }
        let attempts = Mutex(0)
        let baseBody = try Self.listResponse(items: [
            .object([
                "id": "PRD-2B10",
                "name": "Bramble Twine",
                "groupFold": .object(["count": 2, "kind": "sizes"]),
            ])
        ])
        let membersBody = try Self.listResponse(items: [
            .object(["id": "PRD-2B10", "name": "Bramble Twine 50 ft", "groupDiff": "50 ft"]),
            .object(["id": "PRD-2B11", "name": "Bramble Twine 100 ft", "groupDiff": "100 ft"]),
        ])

        FoldStub.handler.withLock { handler in
            handler = { request in
                let body = Self.requestBody(request)
                if body["foldGroupLeaderId"] == "PRD-2B10" {
                    let count = attempts.withLock { value -> Int in
                        value += 1
                        return value
                    }
                    if count == 1 {
                        return (500, Data("{\"message\":\"temporary failure\"}".utf8))
                    }
                    return (200, membersBody)
                }
                return (200, baseBody)
            }
        }

        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product],
            client: try makeClient(),
            view: .table
        )
        await model.loadInitial()
        await model.toggleFoldedGroup(leaderID: "PRD-2B10")
        if case .failed = model.foldedGroupMembers["PRD-2B10"] {
            // expected
        } else {
            Issue.record("Expected failed member load state on first attempt")
        }

        await model.retryFoldedGroup(leaderID: "PRD-2B10")
        #expect(model.expandedMembers(for: "PRD-2B10").count == 2)
    }

    @Test func foldedDisplayEntriesUseUniqueIDsAndExcludeHeadersFromSelection() async throws {
        defer { FoldStub.handler.withLock { $0 = nil } }
        let baseBody = try Self.listResponse(items: [
            .object([
                "id": "PRD-2E10",
                "name": "Alder Press Coupling",
                "groupFold": .object(["count": 2, "kind": "sizes"]),
            ]),
            .object([
                "id": "PRD-2E20",
                "name": "Cedar Brass Valve",
            ]),
        ])
        let membersBody = try Self.listResponse(items: [
            .object(["id": "PRD-2E10", "name": "Alder 1/2 in Coupling", "groupDiff": "1/2 in"]),
            .object(["id": "PRD-2E11", "name": "Alder 3/4 in Coupling", "groupDiff": "3/4 in"]),
        ])
        FoldStub.handler.withLock { handler in
            handler = { request in
                let body = Self.requestBody(request)
                return body["foldGroupLeaderId"] == "PRD-2E10" ? (200, membersBody) : (200, baseBody)
            }
        }

        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient(), view: .table)
        await model.loadInitial()

        // Collapsed: header has synthetic non-record ID; only the solo row is selectable.
        let collapsedEntries = model.foldedDisplayEntries(for: model.rows)
        #expect(collapsedEntries.count == 2)
        #expect(!FoldedGroupRowID.isRecordID(collapsedEntries[0].id))
        #expect(!EntityTreeNode.isRecordID(collapsedEntries[0].id))
        #expect(collapsedEntries[0].id == FoldedGroupRowID.header(for: "PRD-2E10"))
        #expect(model.selectableRows(in: model.rows).map(\.id) == ["PRD-2E20"])

        // Expanded: header keeps synthetic ID, leader member keeps real shortcode PRD-2E10 — zero duplicates.
        await model.toggleFoldedGroup(leaderID: "PRD-2E10")
        let expandedEntries = model.foldedDisplayEntries(for: model.rows)
        let ids = expandedEntries.map(\.id)
        #expect(ids == [FoldedGroupRowID.header(for: "PRD-2E10"), "PRD-2E10", "PRD-2E11", "PRD-2E20"])
        #expect(Set(ids).count == ids.count)
        #expect(model.selectableRows(in: model.rows).map(\.id) == ["PRD-2E10", "PRD-2E11", "PRD-2E20"])
    }

    @Test func groupedProductListDisablesFoldingAndOmitsFoldGroups() async throws {
        defer { FoldStub.handler.withLock { $0 = nil } }
        let requests = Mutex<[JSONValue]>([])
        let body = try Self.listResponse(items: [
            .object([
                "id": "PRD-2F10",
                "name": "Alder Press Coupling",
                "groupFold": .object(["count": 2, "kind": "sizes"]),
            ])
        ])
        FoldStub.handler.withLock { handler in
            handler = { request in
                requests.withLock { $0.append(Self.requestBody(request)) }
                return (200, body)
            }
        }

        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient(), view: .table)
        await model.loadInitial()
        #expect(model.foldsProductGroups == true)
        #expect(requests.withLock { $0.last?["foldGroups"] } == .bool(true))

        await model.toggleFoldedGroup(leaderID: "PRD-2F10")
        try #require(model.expandedFoldedGroupIDs.contains("PRD-2F10"))

        let groupKey = try #require(EntityCatalog[.product].grouping.first?.id)
        await model.apply(groupBy: groupKey)
        #expect(model.foldsProductGroups == false)
        let groupedRequest = try #require(requests.withLock { $0.last })
        #expect(groupedRequest["foldGroups"] == nil)
        #expect(model.expandedFoldedGroupIDs.isEmpty)
    }

    @Test func cancelledMemberLoadClearsLoadingStateSoGroupCanReload() async throws {
        defer { FoldStub.handler.withLock { $0 = nil } }
        let baseBody = try Self.listResponse(items: [
            .object([
                "id": "PRD-2G10",
                "name": "Bramble Hose Clamp",
                "groupFold": .object(["count": 2, "kind": "sizes"]),
            ])
        ])
        let membersBody = try Self.listResponse(items: [
            .object(["id": "PRD-2G10", "name": "Bramble Hose Clamp 1/2 in", "groupDiff": "1/2 in"]),
            .object(["id": "PRD-2G11", "name": "Bramble Hose Clamp 3/4 in", "groupDiff": "3/4 in"]),
        ])
        let attempts = Mutex(0)
        let (enteredStream, enteredContinuation) = AsyncStream<Void>.makeStream()
        let releaseFirstAttempt = DispatchSemaphore(value: 0)

        FoldStub.handler.withLock { handler in
            handler = { request in
                let body = Self.requestBody(request)
                if body["foldGroupLeaderId"] == "PRD-2G10" {
                    let count = attempts.withLock { value -> Int in
                        value += 1
                        return value
                    }
                    if count == 1 {
                        enteredContinuation.yield()
                        enteredContinuation.finish()
                        _ = releaseFirstAttempt.wait(timeout: .now() + 5)
                    }
                    return (200, membersBody)
                }
                return (200, baseBody)
            }
        }

        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient(), view: .table)
        await model.loadInitial()

        let task = Task { await model.toggleFoldedGroup(leaderID: "PRD-2G10") }
        for await _ in enteredStream {}
        task.cancel()
        releaseFirstAttempt.signal()
        await task.value

        // Must not be stuck in `.loading` after cancellation.
        #expect(model.foldedGroupMembers["PRD-2G10"] == nil)
        #expect(!model.expandedFoldedGroupIDs.contains("PRD-2G10"))

        await model.toggleFoldedGroup(leaderID: "PRD-2G10")
        #expect(model.expandedMembers(for: "PRD-2G10").map(\.id) == ["PRD-2G10", "PRD-2G11"])
    }

    @Test func refreshReloadsMultipleExpandedFoldedGroupsConcurrently() async throws {
        defer { FoldStub.handler.withLock { $0 = nil } }
        let baseBody = try Self.listResponse(items: [
            .object([
                "id": "PRD-2H10",
                "name": "Alder Coupling",
                "groupFold": .object(["count": 2, "kind": "sizes"]),
            ]),
            .object([
                "id": "PRD-2H20",
                "name": "Cedar Elbow",
                "groupFold": .object(["count": 2, "kind": "sizes"]),
            ]),
        ])
        let membersA = try Self.listResponse(items: [
            .object(["id": "PRD-2H10", "name": "Alder Coupling 1/2 in", "groupDiff": "1/2 in"]),
            .object(["id": "PRD-2H11", "name": "Alder Coupling 3/4 in", "groupDiff": "3/4 in"]),
        ])
        let membersB = try Self.listResponse(items: [
            .object(["id": "PRD-2H20", "name": "Cedar Elbow 1/2 in", "groupDiff": "1/2 in"]),
            .object(["id": "PRD-2H21", "name": "Cedar Elbow 3/4 in", "groupDiff": "3/4 in"]),
        ])

        let inRefresh = Mutex(false)
        let activeCount = Mutex(0)
        let maxConcurrent = Mutex(0)
        let bothArrived = DispatchSemaphore(value: 0)

        FoldStub.handler.withLock { handler in
            handler = { request in
                let body = Self.requestBody(request)
                if let leader = body["foldGroupLeaderId"]?.stringValue {
                    if inRefresh.withLock({ $0 }) {
                        let current = activeCount.withLock { value -> Int in
                            value += 1
                            return value
                        }
                        maxConcurrent.withLock { $0 = max($0, current) }
                        if current >= 2 {
                            bothArrived.signal()
                            bothArrived.signal()
                        } else {
                            _ = bothArrived.wait(timeout: .now() + 2)
                        }
                        activeCount.withLock { $0 -= 1 }
                    }
                    return (200, leader == "PRD-2H10" ? membersA : membersB)
                }
                return (200, baseBody)
            }
        }

        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient(), view: .table)
        await model.loadInitial()
        await model.toggleFoldedGroup(leaderID: "PRD-2H10")
        await model.toggleFoldedGroup(leaderID: "PRD-2H20")

        inRefresh.withLock { $0 = true }
        await model.refresh()

        #expect(maxConcurrent.withLock { $0 } >= 2)
        #expect(model.expandedMembers(for: "PRD-2H10").map(\.id) == ["PRD-2H10", "PRD-2H11"])
        #expect(model.expandedMembers(for: "PRD-2H20").map(\.id) == ["PRD-2H20", "PRD-2H21"])
    }
}
