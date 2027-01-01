import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyKit

private typealias PresentationStub = StubURLProtocol<NativeReadPresentationTests>

@Suite("Native negotiated reads and ordinary edits", .serialized)
@MainActor
struct NativeReadPresentationTests {
    nonisolated private static let requestPlan: JSONValue = ["version": .number(1), "surface": "native"]

    private struct WireRequest: Sendable {
        let path: String
        let body: JSONValue
    }

    private final class Recorder: Sendable {
        let requests = Mutex<[WireRequest]>([])
    }

    private func client(
        replies: @escaping @Sendable (WireRequest) -> (Int, JSONValue)
    ) throws -> (CubbyClient, Recorder) {
        let seen = Recorder()
        PresentationStub.handler.withLock { handler in
            handler = { request in
                let wire = WireRequest(
                    path: request.url?.path ?? "", body: StubNetworking.operationInput(of: request) ?? .null)
                seen.requests.withLock { $0.append(wire) }
                let (status, response) = replies(wire)
                return (status, (try? JSONEncoder().encode(response)) ?? Data())
            }
        }
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("synthetic"), for: "localhost:3000")
        return (
            CubbyClient(
                baseURL: URL(string: "http://localhost:3000")!,
                credentials: CredentialProvider(host: "localhost:3000", store: store),
                session: PresentationStub.session(parking: true)),
            seen
        )
    }

    nonisolated private static func listPlan(columns: [String]) -> JSONValue {
        [
            "version": .number(1), "surface": "native", "columns": .array(columns.map(JSONValue.string)),
            "hiddenColumns": ["createdAt"], "actions": ["edit", "create", "unknown"],
            "mobile": ["title": [], "subtitle": ["vendorId", "seenOn"], "meta": [], "trailing": ["price"]],
        ]
    }

    nonisolated private static func detailPlan(
        actions: JSONValue = ["edit"], sections: JSONValue = [],
        fields: [String] = ["note", "price"], revision: String? = nil
    ) -> JSONValue {
        var plan: [String: JSONValue] = [
            "version": .number(1), "surface": "native", "actions": actions, "sections": sections,
            "editor": ["intents": ["full": .array(fields.map(JSONValue.string))]],
        ]
        if let revision { plan["revision"] = .string(revision) }
        return .object(plan)
    }

    @Test func listNegotiatesWithoutChangingLegacyRequestsOrPagingMetadata() async throws {
        defer { PresentationStub.handler.withLock { $0 = nil } }
        let (client, seen) = try client { wire in
            let index = wire.body["pagination"]?["pageIndex"]?.doubleValue ?? 0
            var meta: [String: JSONValue] = [
                "pageIndex": .number(index), "pageSize": .number(1), "totalCount": .number(2),
                "hasNextPage": .bool(index == 0),
            ]
            if wire.body["presentation"] == Self.requestPlan, index == 0 {
                let sorted = wire.body["sort"] != nil
                meta["presentation"] = Self.listPlan(
                    columns: sorted ? ["seenOn", "price"] : ["price", "seenOn"])
            }
            let id = index == 0 ? "PRC-2345" : "PRC-3456"
            return (200, ["items": [["id": .string(id)]], "meta": .object(meta)])
        }
        let descriptor = EntityCatalog[.price]
        let legacy = try await client.list(descriptor, pageSize: 1)
        #expect(legacy.nativePresentation == nil)
        let model = GenericEntityListModel(
            descriptor: descriptor, client: client, pageSize: 1, nativePresentation: true)
        await model.loadInitial()
        #expect(model.visiblePresentation?.columns == ["price", "seenOn"])
        #expect(model.visiblePresentation?.mobile.subtitle == ["vendorId", "seenOn"])
        await model.loadNextPage()
        #expect(model.rows.map(\.id) == ["PRC-2345", "PRC-3456"])
        #expect(model.visiblePresentation?.columns == ["price", "seenOn"])
        await model.apply(sort: "-seenOn")
        #expect(model.visiblePresentation?.columns == ["seenOn", "price"])
        let requests = seen.requests.withLock { $0.map(\.body) }
        #expect(requests.first?["presentation"] == nil)
        #expect(requests.dropFirst().allSatisfy { $0["presentation"] == Self.requestPlan })
        #expect(requests[1]["includeTotals"] == .bool(true))
        #expect(requests[2]["includeTotals"] == .bool(false))
    }

    @Test func negotiatedDetailKeepsOrderedPlacementAndLocalLoadTransitions() async throws {
        defer { PresentationStub.handler.withLock { $0 = nil } }
        let sections: JSONValue = [
            [
                "id": "documents", "place": "main", "folded": .bool(true), "keepWhenEmpty": .bool(false),
                "emptyActions": ["edit", "unknown"],
            ],
            [
                "id": "about", "place": "main", "folded": .bool(false), "keepWhenEmpty": .bool(true),
                "emptyActions": [],
            ],
            [
                "id": "totals", "place": "side", "folded": .bool(false), "keepWhenEmpty": .bool(false),
                "emptyActions": [],
            ],
        ]
        let (client, seen) = try client { wire in
            let row: JSONValue = [
                "id": "PRC-2345", "displayName": "Fixture price",
                "actions": [["id": "edit", "enabled": .bool(true)]],
            ]
            guard wire.body["presentation"] != nil else { return (200, row) }
            return (
                200,
                .object(
                    (row.objectValue ?? [:]).merging([
                        "presentation": Self.detailPlan(
                            actions: ["unknown", "edit"], sections: sections, revision: "v1")
                    ]) { _, next in next })
            )
        }
        let descriptor = EntityCatalog[.price]
        let legacy = try await client.row(descriptor, id: "PRC-2345")
        #expect(legacy?.nativePresentation == nil)
        let detail = GenericEntityDetailModel(
            descriptor: descriptor, client: client, nativePresentation: true)
        await detail.loadInitial(id: "PRC-2345")
        let row = try #require(detail.row)
        let presentation = try #require(row.nativePresentation)
        let page = descriptor.presentation.page
        func plan(_ loads: [String: DetailPagePlanner.ReadLoad], reveal: String? = nil)
            -> DetailPagePlanner.Plan
        {
            DetailPagePlanner.plan(
                page: page, actions: ["edit", "delete"], loadOf: { loads[$0] ?? .empty },
                can: { $0 == "edit" }, reveal: reveal, presentation: presentation)
        }
        let error = plan(["documents": .error])
        #expect(error.main.map(\.id) == ["documents", "about"])
        #expect(error.main.first?.retry.contains("documents") == true)
        #expect(error.linkTargets["documents"]?.folded == true)
        #expect(error.linkTargets["activity"] == nil)
        #expect(error.header.actions == ["edit"])
        #expect(plan([:]).main.map(\.id) == ["about"])
        #expect(plan([:]).more.contains(.add(id: "documents", title: "Documents", actions: ["edit"])))
        #expect(plan([:], reveal: "documents").main.map(\.id) == ["documents", "about"])
        let placement = ActionPlacement(entity: descriptor, row: row, listActions: ["edit", "unknown"])
        #expect(placement.contextMenu.joined().contains { $0.id == "edit" })
        #expect(!placement.more.joined().contains { $0.id == "unknown" || $0.id == "delete" })
        #expect(seen.requests.withLock { $0.map { $0.body["presentation"] } } == [nil, Self.requestPlan])
    }

    @Test func pricePinsFreshEditRevisionUntilExplicitReviewAndKeepsDraftThroughFailures() async throws {
        defer { PresentationStub.handler.withLock { $0 = nil } }
        let writes = Mutex(0)
        let reads = Mutex(0)
        let (client, seen) = try client { wire in
            if wire.path.hasSuffix("entity.mutate") {
                let attempt = writes.withLock { count in
                    count += 1; return count
                }
                switch attempt {
                case 1: return (503, ["code": "SERVICE_UNAVAILABLE", "message": "Fixture unavailable"])
                case 2:
                    return (
                        409,
                        ["code": "CONFLICT", "reason": "RECORD_EDIT_STALE", "message": "Fixture changed"]
                    )
                default: return (200, ["action": "update", "item": ["id": "PRC-2345"]])
                }
            }
            let attempt = reads.withLock { count in
                count += 1; return count
            }
            return (
                200,
                [
                    "id": "PRC-2345", "displayName": "Fixture price",
                    "note": attempt == 1 ? "Opening" : "Other edit",
                    "price": .number(12), "estimated": .bool(false),
                    "presentation": Self.detailPlan(revision: attempt == 1 ? "fresh-open" : "reviewed"),
                ]
            )
        }
        let model = GenericEntityEditModel(
            descriptor: EntityCatalog[.price], mode: .update(id: "PRC-2345"), client: client,
            original: [
                "id": "PRC-2345", "note": "Old projection", "presentation": Self.detailPlan(revision: "old"),
            ],
            nativePresentation: true)
        await model.load()
        #expect(model.draft["note"] == "Opening")
        #expect(model.sections.flatMap(\.fields) == ["note", "price"])
        #expect(!model.stage(["estimated": .bool(true)]))
        model.draft["note"] = "My edit"
        await model.load()
        #expect(reads.withLock { $0 } == 1)
        #expect(model.draft["note"] == "My edit")
        #expect(await model.save() == false)
        #expect(model.canSave)
        #expect(await model.save() == false)
        #expect(model.editConflict)
        #expect(model.draft["note"] == "My edit")
        #expect(await model.save() == false)
        await model.readLatestAfterConflict()
        #expect(model.latestRecord?.raw["note"] == "Other edit")
        #expect(model.draft["note"] == "My edit")
        #expect(!model.canSave)
        model.keepEditsOnLatest()
        #expect(model.canSave)
        #expect(await model.save())
        let sent = seen.requests.withLock { $0.filter { $0.path.hasSuffix("entity.mutate") }.map(\.body) }
        #expect(sent.map { $0["expectedRevision"] } == ["fresh-open", "fresh-open", "reviewed"])
        #expect(sent.allSatisfy { $0["data"] == ["note": "My edit"] })
    }

    @Test func legacyDetailsStillReadAndNegotiatedPriceRequiresARevision() async throws {
        defer { PresentationStub.handler.withLock { $0 = nil } }
        let (client, seen) = try client { _ in (200, ["id": "PRC-2345", "note": "Existing"]) }
        let model = GenericEntityEditModel(
            descriptor: EntityCatalog[.price], mode: .update(id: "PRC-2345"),
            client: client, nativePresentation: true)
        await model.load()
        #expect(model.loadError == nil)
        #expect(model.draft["note"] == "Existing")
        model.draft["note"] = "My edit"
        #expect(model.updatePolicyError != nil)
        #expect(await model.save() == false)
        #expect(seen.requests.withLock { $0.count } == 1)
    }

    @Test func anUnknownFieldInTheNegotiatedIntentBlocksSubmission() async throws {
        defer { PresentationStub.handler.withLock { $0 = nil } }
        let (client, seen) = try client { _ in
            (
                200,
                [
                    "id": "PRC-2345", "note": "Before",
                    "presentation": Self.detailPlan(fields: ["note", "newServerField"], revision: "v1"),
                ]
            )
        }
        let model = GenericEntityEditModel(
            descriptor: EntityCatalog[.price], mode: .update(id: "PRC-2345"),
            client: client, nativePresentation: true)
        await model.load()
        model.draft["note"] = "Still here"
        #expect(model.updatePolicyError != nil)
        #expect(await model.save() == false)
        #expect(model.draft["note"] == "Still here")
        #expect(seen.requests.withLock { $0.count } == 1)
    }

    @Test(arguments: [EntityKey.shipment, .purchase])
    func unguardedOrdinaryUpdatesUseTheServerRoster(entity: EntityKey) async throws {
        defer { PresentationStub.handler.withLock { $0 = nil } }
        let id = entity == .shipment ? "SHIP-2345" : "PUR-2345"
        let field = entity == .shipment ? "purpose" : "notes"
        let initial: JSONValue = entity == .shipment ? "incoming" : "Opening"
        let edited: JSONValue = entity == .shipment ? "outgoing" : "Edited"
        let (client, seen) = try client { wire in
            if wire.path.hasSuffix("entity.mutate") { return (200, ["item": ["id": .string(id)]]) }
            return (
                200,
                .object([
                    "id": .string(id), field: initial, "presentation": Self.detailPlan(fields: [field]),
                ])
            )
        }
        let model = GenericEntityEditModel(
            descriptor: EntityCatalog[entity], mode: .update(id: id), client: client, nativePresentation: true
        )
        await model.load()
        #expect(model.visibleFields.map(\.key) == [field])
        #expect(model.stage([field: edited]))
        #expect(await model.save())
        let body = seen.requests.withLock { $0.last?.body }
        #expect(body?["expectedRevision"] == nil)
        #expect(body?["data"] == .object([field: edited]))
    }
}
