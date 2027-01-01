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

    nonisolated private static func listPlan(
        columns: [String], actions: JSONValue = ["edit", "create", "unknown"], createFields: JSONValue? = nil
    ) -> JSONValue {
        var plan: [String: JSONValue] = [
            "version": .number(1), "surface": "native", "columns": .array(columns.map(JSONValue.string)),
            "hiddenColumns": ["createdAt"], "actions": actions,
            "mobile": ["title": [], "subtitle": ["vendorId", "seenOn"], "meta": [], "trailing": ["price"]],
        ]
        plan["createFields"] = createFields
        return .object(plan)
    }

    nonisolated private static func listPage(plan: JSONValue?, items: JSONValue = []) -> JSONValue {
        var meta: [String: JSONValue] = [
            "pageIndex": .number(0), "pageSize": .number(1), "totalCount": .number(1),
            "hasNextPage": .bool(false),
        ]
        meta["presentation"] = plan
        return ["items": items, "meta": .object(meta)]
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
                    columns: sorted ? ["seenOn", "price"] : ["price", "seenOn"], actions: ["unknown"])
            }
            let id = index == 0 ? "PRC-2345" : "PRC-3456"
            return (200, ["items": [["id": .string(id)]], "meta": .object(meta)])
        }
        let descriptor = EntityCatalog[.price]
        let legacy = try await client.list(descriptor, pageSize: 1)
        #expect(legacy.nativePresentation == nil)
        let model = GenericEntityListModel(
            descriptor: descriptor, client: client, pageSize: 1, view: .shelf, nativePresentation: true)
        await model.loadInitial()
        #expect(descriptor.key.nativeActions.contains(.create))
        #expect(model.view == .shelf)
        #expect(model.visiblePresentation?.actions == ["unknown"])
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

    @Test func treeNegotiatesBranchesWithoutReplacingTheRootPresentation() async throws {
        defer { PresentationStub.handler.withLock { $0 = nil } }
        let rootID = "CAT-2345"
        let childID = "CAT-3456"
        let (client, seen) = try client { wire in
            let child = wire.body["nesting"]?["scope"] == "children"
            let plan = Self.listPlan(columns: child ? ["createdAt"] : ["name"])
            let item: JSONValue =
                child
                ? ["id": .string(childID)]
                : ["id": .string(rootID), "childCount": .number(1)]
            return (200, Self.listPage(plan: plan, items: .array([item])))
        }
        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.productCategory], client: client, pageSize: 1, nested: true,
            nativePresentation: true)
        await model.loadInitial()
        await model.toggle(node: rootID)
        #expect(model.treeNodes(roots: model.rows, batches: []).map(\.id) == [rootID, childID])
        #expect(model.visiblePresentation?.columns == ["name"])
        let requests = seen.requests.withLock { $0.map(\.body) }
        #expect(requests.map { $0["presentation"] } == [Self.requestPlan, Self.requestPlan])
        #expect(
            requests.map { $0["nesting"] } == [
                ["scope": "roots"], ["scope": "children", "parentId": .string(rootID)],
            ])
    }

    @Test func ordinaryCreatePinsTheFreshRosterAndPreservesDraftOnRetry() async throws {
        defer { PresentationStub.handler.withLock { $0 = nil } }
        let roster: JSONValue = ["locationId", "observedOn", "notes"]
        let reads = Mutex(0)
        let writes = Mutex(0)
        let (client, seen) = try client { wire in
            if wire.path.hasSuffix("entity.mutate") {
                if writes.withLock({
                    $0 += 1; return $0
                }) == 1 {
                    return (503, ["code": "SERVICE_UNAVAILABLE", "message": "Fixture unavailable"])
                }
                return (200, ["action": "create", "item": ["id": "GDE-2345"]])
            }
            let attempt = reads.withLock {
                $0 += 1; return $0
            }
            return (
                200,
                Self.listPage(
                    plan: Self.listPlan(
                        columns: ["notes"], createFields: attempt == 1 ? nil : roster))
            )
        }
        let model = GenericEntityEditModel(
            descriptor: EntityCatalog[.gardenEntry],
            mode: .create(prefill: ["locationId": "LOC-2345", "observedOn": "2026-12-30", "kind": "note"]),
            client: client, nativePresentation: true)
        #expect(await model.save() == false)
        await model.load()
        #expect(model.loadError != nil)
        #expect(!model.canEditDraft)
        await model.load()
        #expect(model.loadError == nil)
        #expect(model.visibleFields.map(\.key) == ["locationId", "observedOn", "notes"])
        #expect(model.sections.flatMap(\.fields) == ["locationId", "observedOn", "notes"])
        #expect(!model.isDirty)
        #expect(model.stage(["notes": "Inspect the lower leaves"]))
        #expect(!model.stage(["kind": "note"]))
        #expect(await model.save() == false)
        await model.load()
        #expect(model.isDirty)
        #expect(await model.save())
        let requests = seen.requests.withLock { $0 }
        let list = requests.filter { $0.path.hasSuffix("entity.list") }
        #expect(list.map { $0.body["presentation"] } == [Self.requestPlan, Self.requestPlan])
        let data = requests.filter { $0.path.hasSuffix("entity.mutate") }.map { $0.body["data"] }
        let drafted: JSONValue = [
            "locationId": "LOC-2345", "observedOn": "2026-12-30", "notes": "Inspect the lower leaves",
        ]
        #expect(data == [drafted, drafted])
    }

    @Test(arguments: [EntityKey.recipe, .purchase])
    func ordinaryGalleryEditsSendPendingUploadsWithoutRewritingExistingPhotos(entity: EntityKey) async throws
    {
        defer { PresentationStub.handler.withLock { $0 = nil } }
        let id = entity == .recipe ? "RCP-2345" : "PUR-2345"
        let field = entity == .recipe ? "name" : "vendorId"
        let value: JSONValue = entity == .recipe ? "Synthetic recipe" : "VND-2345"
        let existing = ImageCode("IMG-2345")
        let pending = ImageCode("IMG-3456")
        let fields = [field, "pendingImageIds"]
        let revision: String? = entity == .purchase ? "fresh" : nil
        let (client, seen) = try client { wire in
            if wire.path.hasSuffix("entity.mutate") {
                return (200, ["action": wire.body["action"] ?? .null, "item": ["id": .string(id)]])
            }
            if wire.path.hasSuffix("entity.list") {
                return (
                    200,
                    Self.listPage(
                        plan: Self.listPlan(
                            columns: [field], createFields: .array(fields.map(JSONValue.string))))
                )
            }
            return (
                200,
                .object([
                    "id": .string(id), field: value, "attachments": [["id": .string(existing.rawValue)]],
                    "presentation": Self.detailPlan(fields: fields, revision: revision),
                ])
            )
        }
        let descriptor = EntityCatalog[entity]
        let create = GenericEntityEditModel(
            descriptor: descriptor, mode: .create(prefill: [field: value]), client: client,
            nativePresentation: true)
        await create.load()
        #expect(create.canAddImages && !create.canRemoveImages && !create.canReorderImages)
        create.pendingUploads = [pending]
        #expect(await create.save())

        let update = GenericEntityEditModel(
            descriptor: descriptor, mode: .update(id: id), client: client, nativePresentation: true)
        await update.load()
        #expect(update.canAddImages && !update.canRemoveImages && !update.canReorderImages)
        #expect(update.imageOrder == [existing])
        #expect(!update.canSave)
        #expect(update.canSave(addingPhotos: true))
        update.removedImages = [existing]
        update.imageOrder = []
        #expect(!update.canSave)
        #expect(await update.save() == false)
        update.removedImages = []
        update.imageOrder = [existing]
        update.pendingUploads = [pending]
        #expect(await update.save())

        let writes = seen.requests.withLock { $0.filter { $0.path.hasSuffix("entity.mutate") }.map(\.body) }
        #expect(
            writes.map { $0["data"] } == [
                .object([field: value, "pendingImageIds": ["IMG-3456"]]),
                ["pendingImageIds": ["IMG-3456"]],
            ])
        #expect(writes.last?["expectedRevision"] == revision.map(JSONValue.string))
    }

    @Test func stalePurchaseGalleryRetainsTheOpeningRevisionAndPhotoEdits() async throws {
        defer { PresentationStub.handler.withLock { $0 = nil } }
        let openingPlan = Self.detailPlan(
            fields: ["notes", "pendingImageIds", "removeImageIds", "imageOrder"],
            revision: "1.scalar.gallery")
        let (client, seen) = try client { wire in
            if wire.path.hasSuffix("entity.mutate") {
                return (
                    409,
                    [
                        "code": "CONFLICT", "reason": "RECORD_EDIT_STALE", "message": "Photos changed.",
                    ]
                )
            }
            return (
                200,
                [
                    "id": "PUR-2345", "notes": "Opening",
                    "attachments": [["id": "IMG-2345"], ["id": "IMG-3456"], ["id": "IMG-4567"]],
                    "presentation": openingPlan,
                ]
            )
        }
        let model = GenericEntityEditModel(
            descriptor: EntityCatalog[.purchase], mode: .update(id: "PUR-2345"),
            client: client, nativePresentation: true)
        await model.load()
        #expect(model.canAddImages && model.canRemoveImages && model.canReorderImages)
        model.removedImages = [ImageCode("IMG-2345")]
        model.imageOrder = [ImageCode("IMG-4567"), ImageCode("IMG-3456")]
        #expect(model.canSave)
        #expect(await model.save() == false)
        #expect(model.editConflict && model.isDirty)
        #expect(!model.canSave)
        #expect(model.imageOrder == [ImageCode("IMG-4567"), ImageCode("IMG-3456")])
        #expect(model.removedImages == [ImageCode("IMG-2345")])
        let request = try #require(seen.requests.withLock { $0.last?.body })
        #expect(request["expectedRevision"] == "1.scalar.gallery")
        #expect(
            request["data"] == [
                "removeImageIds": ["IMG-2345"], "imageOrder": ["IMG-4567", "IMG-3456"],
            ])
    }

    @Test(arguments: [false, true])
    func purchaseConflictCanReviewGalleryEdits(galleryChanged: Bool) async throws {
        defer { PresentationStub.handler.withLock { $0 = nil } }
        let readCount = Mutex(0)
        let writeCount = Mutex(0)
        let opening = ["IMG-2345", "IMG-3456", "IMG-4567"]
        let latest = galleryChanged ? ["IMG-4567", "IMG-3456", "IMG-2345"] : opening
        let (client, seen) = try client { wire in
            if wire.path.hasSuffix("entity.mutate") {
                if writeCount.withLock({
                    $0 += 1; return $0
                }) == 1 {
                    return (
                        409,
                        [
                            "code": "CONFLICT", "reason": "RECORD_EDIT_STALE", "message": "Purchase changed.",
                        ]
                    )
                }
                return (200, ["action": "update", "item": ["id": "PUR-2345"]])
            }
            let first = readCount.withLock {
                $0 += 1; return $0 == 1
            }
            return (
                200,
                [
                    "id": "PUR-2345",
                    "notes": first ? "Opening" : "Other note",
                    "attachments": .array((first ? opening : latest).map { ["id": .string($0)] }),
                    "presentation": Self.detailPlan(
                        fields: ["notes", "pendingImageIds", "removeImageIds", "imageOrder"],
                        revision: first ? "1.opening.gallery" : "1.reviewed.gallery"),
                ]
            )
        }
        let model = GenericEntityEditModel(
            descriptor: EntityCatalog[.purchase], mode: .update(id: "PUR-2345"),
            client: client, nativePresentation: true)
        await model.load()
        #expect(model.stage(["notes": "My notes"]))
        model.pendingUploads = [ImageCode("IMG-5678")]
        model.removedImages = [ImageCode("IMG-2345")]
        model.imageOrder = [ImageCode("IMG-4567"), ImageCode("IMG-3456")]
        #expect(await model.save() == false)
        await model.readLatestAfterConflict()
        #expect(model.canKeepEditsOnLatest == !galleryChanged)
        #expect(model.canResetConflictingPhotoEdits == galleryChanged)
        #expect(!model.canSave)
        #expect(model.draft["notes"] == "My notes")
        #expect(model.removedImages == [ImageCode("IMG-2345")])

        if galleryChanged {
            model.keepEditsOnLatest()
            #expect(model.editConflict && !model.canSave)
            model.resetConflictingPhotoEditsOnLatest()
            #expect(model.imageOrder == latest.map { ImageCode($0) })
            #expect(model.removedImages.isEmpty)
        } else {
            model.resetConflictingPhotoEditsOnLatest()
            #expect(model.editConflict && !model.canSave)
            model.keepEditsOnLatest()
            #expect(model.imageOrder == [ImageCode("IMG-4567"), ImageCode("IMG-3456")])
            #expect(model.removedImages == [ImageCode("IMG-2345")])
        }

        #expect(!model.editConflict && model.canSave)
        #expect(model.draft["notes"] == "My notes")
        #expect(model.pendingUploads == [ImageCode("IMG-5678")])
        #expect(seen.requests.withLock { $0.filter { $0.path.hasSuffix("entity.mutate") }.count } == 1)
        #expect(await model.save())
        let writes = seen.requests.withLock { $0.filter { $0.path.hasSuffix("entity.mutate") }.map(\.body) }
        #expect(writes.map { $0["expectedRevision"] } == ["1.opening.gallery", "1.reviewed.gallery"])
        var expected: [String: JSONValue] = ["notes": "My notes", "pendingImageIds": ["IMG-5678"]]
        if !galleryChanged {
            expected["removeImageIds"] = ["IMG-2345"]
            expected["imageOrder"] = ["IMG-4567", "IMG-3456"]
        }
        #expect(writes.last?["data"] == .object(expected))
    }

    @Test func taskKeepsItsParentAndBlockersInOrdinaryDrafts() async throws {
        defer { PresentationStub.handler.withLock { $0 = nil } }
        let (client, _) = try client { wire in
            if wire.path.hasSuffix("entity.list") {
                return (
                    200,
                    Self.listPage(
                        plan: Self.listPlan(
                            columns: ["name"], createFields: ["name", "parentTaskId"]))
                )
            }
            return (
                200,
                [
                    "id": "TSK-2345", "name": "Synthetic task", "parentTaskId": "TSK-3456",
                    "blockedByIds": [],
                    "presentation": Self.detailPlan(fields: ["name", "parentTaskId", "blockedByIds"]),
                ]
            )
        }
        let descriptor = EntityCatalog[.task]
        let create = GenericEntityEditModel(
            descriptor: descriptor,
            mode: .create(prefill: ["name": "Synthetic task", "parentTaskId": "TSK-3456"]),
            client: client, nativePresentation: true)
        await create.load()
        #expect(create.sections.flatMap(\.fields) == ["name", "parentTaskId"])
        #expect(create.createBody()["parentTaskId"] == "TSK-3456")
        let update = GenericEntityEditModel(
            descriptor: descriptor, mode: .update(id: "TSK-2345"), client: client, nativePresentation: true)
        await update.load()
        #expect(update.canEditDraft)
        #expect(update.stage(["parentTaskId": .null, "blockedByIds": ["TSK-4567"]]))
        let patch = try update.patch()
        #expect(patch.cleared == ["parentTaskId"])
        #expect(patch.values == ["blockedByIds": ["TSK-4567"]])
    }

    @Test func anUnknownCreateFieldBlocksSubmission() async throws {
        defer { PresentationStub.handler.withLock { $0 = nil } }
        let (client, seen) = try client { _ in
            (200, Self.listPage(plan: Self.listPlan(columns: [], createFields: ["notes", "newServerField"])))
        }
        let model = GenericEntityEditModel(
            descriptor: EntityCatalog[.gardenEntry], mode: .create(prefill: [:]), client: client,
            nativePresentation: true)
        await model.load()
        #expect(model.loadError != nil)
        #expect(!model.canEditDraft)
        #expect(await model.save() == false)
        #expect(seen.requests.withLock { $0.count } == 1)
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

    @Test func legacyDetailsStillReadButMissingPresentationBlocksOrdinaryEdit() async throws {
        defer { PresentationStub.handler.withLock { $0 = nil } }
        let (client, seen) = try client { _ in (200, ["id": "PRD-2345", "name": "Existing"]) }
        let descriptor = EntityCatalog[.product]
        let legacy = try await client.row(descriptor, id: "PRD-2345")
        #expect(legacy?.raw["name"] == "Existing")
        let model = GenericEntityEditModel(
            descriptor: descriptor, mode: .update(id: "PRD-2345"), client: client, nativePresentation: true)
        await model.load()
        #expect(model.loadError == nil)
        #expect(model.draft["name"] == "Existing")
        #expect(!model.stage(["name": "My edit"]))
        #expect(model.updatePolicyError != nil)
        #expect(await model.save() == false)
        #expect(seen.requests.withLock { $0.map { $0.body["presentation"] } } == [nil, Self.requestPlan])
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

    @Test(arguments: [EntityKey.price, .shipment, .purchase, .device, .wishlistItem, .product])
    func ordinaryUpdatesUseTheServerRosterAndEnforceRevisionsWhereRequired(entity: EntityKey) async throws {
        defer { PresentationStub.handler.withLock { $0 = nil } }
        let fixture: (id: String, field: String, before: JSONValue, after: JSONValue)
        switch entity {
        case .price: fixture = ("PRC-2345", "note", "Opening", "Edited")
        case .shipment: fixture = ("SHIP-2345", "purpose", "incoming", "outgoing")
        case .purchase: fixture = ("PUR-2345", "notes", "Opening", "Edited")
        case .device: fixture = ("DEV-2345", "name", "Opening", "Edited")
        case .wishlistItem: fixture = ("WSH-2345", "note", "Opening", "Edited")
        default: fixture = ("PRD-2345", "name", "Opening", "Edited")
        }
        let (id, field, before, after) = fixture
        let reads = Mutex(0)
        let writes = Mutex(0)
        let (client, seen) = try client { wire in
            if wire.path.hasSuffix("entity.mutate") {
                let attempt = writes.withLock { count in
                    count += 1
                    return count
                }
                if attempt == 1 {
                    return (503, ["code": "SERVICE_UNAVAILABLE", "message": "Fixture unavailable"])
                }
                return (200, ["item": ["id": .string(id)]])
            }
            let opening = reads.withLock {
                $0 += 1; return $0 == 1
            }
            return (
                200,
                .object([
                    "id": .string(id), field: before,
                    "presentation": Self.detailPlan(
                        fields: [field], revision: opening || entity == .product ? nil : "fresh"),
                ])
            )
        }
        func makeModel() -> GenericEntityEditModel {
            GenericEntityEditModel(
                descriptor: EntityCatalog[entity], mode: .update(id: id), client: client,
                nativePresentation: true)
        }
        let first = makeModel()
        await first.load()
        if entity != .product {
            #expect(first.updatePolicyError != nil)
            first.draft[field] = after
            #expect(await first.save() == false)
        }
        let model = entity == .product ? first : makeModel()
        await model.load()
        #expect(model.visibleFields.map(\.key) == [field])
        #expect(model.stage([field: after]))
        #expect(await model.save() == false)
        await model.load()
        #expect(model.draft[field] == after)
        #expect(await model.save())
        let bodies = seen.requests.withLock { $0.filter { $0.path.hasSuffix("entity.mutate") }.map(\.body) }
        let revision: JSONValue? = entity == .product ? nil : "fresh"
        #expect(bodies.map { $0["expectedRevision"] } == [revision, revision])
        #expect(bodies.map { $0["data"] } == [.object([field: after]), .object([field: after])])
    }
}
