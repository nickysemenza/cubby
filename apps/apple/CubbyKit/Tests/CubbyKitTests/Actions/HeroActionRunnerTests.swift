import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyKit
@testable import CubbyKitCore

private typealias HeroStub = StubURLProtocol<HeroActionRunnerTests>

enum ActionRunnerTestHarness {
    struct Seen: Sendable {
        let method: String?
        let path: String
        let body: [String: JSONValue]
    }

    final class Recorder: Sendable {
        let seen = Mutex<[Seen]>([])
        var requests: [Seen] { seen.withLock { $0 } }
    }

    static func makeRunner(session: URLSession) throws -> HeroActionRunner {
        HeroActionRunner(client: try Fixtures.client(session: session))
    }

    static func capture<T: AnyObject>(
        on stub: StubURLProtocol<T>.Type,
        _ respond: @escaping @Sendable (URLRequest) -> (Int, Data)
    ) -> Recorder {
        let recorder = Recorder()
        stub.handler.withLock { handler in
            handler = { request in
                let fields = StubNetworking.operationFields(of: request)
                recorder.seen.withLock {
                    $0.append(Seen(method: request.httpMethod, path: request.url?.path ?? "", body: fields))
                }
                return respond(request)
            }
        }
        return recorder
    }

    static func row(_ id: String, raw: JSONValue = [:]) -> EntityRow {
        EntityRow(id: id, title: "Sample", subtitle: nil, imageURL: nil, raw: raw)
    }
}

/// The generic hero-action runner: a manifest verb maps to one generated operation, destructive
/// verbs cannot run unconfirmed, and the request body is exactly the plan's template filled from
/// the form. Synthetic ids throughout.
@Suite("HeroActionRunner", .timeLimit(.minutes(1)), .serialized)
struct HeroActionRunnerTests {
    private typealias Seen = ActionRunnerTestHarness.Seen
    private typealias Recorder = ActionRunnerTestHarness.Recorder

    private func makeRunner() throws -> HeroActionRunner {
        try ActionRunnerTestHarness.makeRunner(session: HeroStub.session())
    }

    private func capture(_ respond: @escaping @Sendable (URLRequest) -> (Int, Data)) -> Recorder {
        ActionRunnerTestHarness.capture(on: HeroStub.self, respond)
    }

    nonisolated private static let deleted = Data(
        #"{"action":"delete","entity":"task","deletedReferences":[],"affectedEdges":[],"sideEffects":{}}"#
            .utf8)
    nonisolated private static let discarded = Data(
        #"{"expenseId":"EXP-4K7M","storedQuantity":-2,"inventory":null,"sideEffects":{}}"#.utf8)

    private static func row(_ id: String, raw: JSONValue = [:]) -> EntityRow {
        ActionRunnerTestHarness.row(id, raw: raw)
    }

    // MARK: - Verb to operation

    @Test func everyPlanOperationIsAGeneratedRouteTheRunnerHandles() throws {
        for (verb, plan) in NativeCoverageManifest.shared.heroActionPlan {
            guard case .operation(let operation) = plan.kind else { continue }
            #expect(OperationCatalog.all.contains(operation.operation), "\(verb): \(operation.operation)")
            #expect(HeroActionRunner.handledOperations.contains(operation.operation), "\(verb)")
            if let preview = operation.preview {
                #expect(OperationCatalog.all.contains(preview.operation), "\(verb) preview")
                #expect(HeroActionRunner.handledPreviews.contains(preview.operation), "\(verb) preview")
            }
        }
    }

    /// Every entity's delete runs through the one kernel `entity.mutate` POST; there is no
    /// per-entity delete route left to resolve to.
    @Test func deleteResolvesToTheEntitysGeneratedDeleteRoute() throws {
        var count = 0
        for key in EntityKey.allCases where key.nativeActions.contains(.delete) {
            let plan = try #require(HeroActionRunner.plan(for: .delete, on: key), "\(key)")
            #expect(plan.kind == .delete, "\(key)")
            count += 1
        }
        #expect(count > 0)
        #expect(OperationCatalog.all.contains("entity.mutate"))
        // The detail sheet's old "Preview delete impact" gate is now true for kernel entities.
        #expect(EntityKey.task.nativeActions.contains(.delete))
    }

    @Test func aVerbIsOnlyOfferedOnEntitiesItsPlanNames() {
        #expect(HeroActionRunner.plan(for: .discard, on: .product) != nil)
        #expect(HeroActionRunner.plan(for: .discard, on: .task) == nil)
        #expect(HeroActionRunner.plan(for: .setStatus, on: .project) != nil)
        #expect(HeroActionRunner.plan(for: .recordSale, on: .product) != nil)
        #expect(HeroActionRunner.plan(for: .addToInventory, on: .product) != nil)
        #expect(HeroActionRunner.plan(for: .delete, on: .task) != nil)
        // List/multi-select and toolbar verbs are classified elsewhere, not faked here.
        #expect(HeroActionRunner.plan(for: .bulkEdit, on: .task) == nil)
        #expect(HeroActionRunner.plan(for: .edit, on: .task) == nil)
    }

    // MARK: - Confirmation

    @Test func destructiveVerbsRequireConfirmation() throws {
        let delete = try #require(HeroActionRunner.plan(for: .delete, on: .task))
        let discard = try #require(HeroActionRunner.plan(for: .discard, on: .product))
        #expect(delete.confirmation == .destructive)
        #expect(discard.confirmation == .destructive)
        for (verb, entity) in [
            (EntityHeroActionID.addToInventory, EntityKey.product), (.recordSale, .product),
            (.setStatus, .project),
        ] {
            #expect(HeroActionRunner.plan(for: verb, on: entity)?.confirmation == HeroActionConfirmation.none)
        }
    }

    @Test func unconfirmedDeleteSendsNothing() async throws {
        let recorder = capture { _ in (200, Self.deleted) }
        let runner = try makeRunner()
        let plan = try #require(HeroActionRunner.plan(for: .delete, on: .task))
        await #expect(throws: HeroActionError.confirmationRequired) {
            try await runner.perform(
                plan, on: .task, row: Self.row("TSK-4K7M"), values: [:], confirmed: false)
        }
        #expect(recorder.requests.isEmpty)
    }

    @Test func confirmedDeleteCallsTheGeneratedDeleteRoute() async throws {
        let recorder = capture { _ in (200, Self.deleted) }
        let runner = try makeRunner()
        let plan = try #require(HeroActionRunner.plan(for: .delete, on: .task))
        _ = try await runner.perform(plan, on: .task, row: Self.row("TSK-4K7M"), values: [:], confirmed: true)
        let request = try #require(recorder.requests.first)
        #expect(request.method == "POST")
        #expect(request.path == "/api/operations/entity.mutate")
        #expect(request.body == ["action": "delete", "entity": "task", "ids": ["TSK-4K7M"]])
    }

    @Test func unconfirmedDiscardSendsNothing() async throws {
        let recorder = capture { _ in (200, Self.discarded) }
        let runner = try makeRunner()
        let plan = try #require(HeroActionRunner.plan(for: .discard, on: .product))
        await #expect(throws: HeroActionError.confirmationRequired) {
            try await runner.perform(
                plan, on: .product, row: Self.row("PRD-4K7M"), values: ["quantity": 2], confirmed: false)
        }
        #expect(recorder.requests.isEmpty)
    }

    // MARK: - Body

    @Test func ledgerOnlyDiscardKeepsTheShelfForItsUnit() throws {
        let plan = try #require(HeroActionRunner.plan(for: .discard, on: .product))
        guard case .operation(let operation) = plan.kind else {
            Issue.record("Expected an operation plan")
            return
        }
        let values = try HeroActionRunner.resolvedValues(
            operation.fields,
            values: [
                "quantity": 2, "date": "2026-06-03", "reason": "  ",
                "adjustInventory": false, "inventoryEntryId": "INV-4K7M",
            ])
        let body = HeroActionRunner.fill(operation.body, rowID: "PRD-4K7M", values: values)
        #expect(body["productId"] == "PRD-4K7M")
        #expect(body["quantity"] == 2)
        #expect(body["trade"] == nil)
        // The shelf identifies the unit. Only the toggle authorizes changing its quantity.
        #expect(body["reason"] == .null)
        #expect(body["inventoryEntryId"] == "INV-4K7M")
        #expect(body["adjustInventory"] == false)
    }

    @Test func aMissingRequiredFieldIsRefusedBeforeAnyRequest() throws {
        let plan = try #require(HeroActionRunner.plan(for: .addToInventory, on: .product))
        guard case .operation(let operation) = plan.kind else {
            Issue.record("Expected an operation plan")
            return
        }
        #expect(throws: HeroActionError.missing("Location")) {
            try HeroActionRunner.resolvedValues(
                operation.fields, values: ["amount": ["value": 1, "unit": "each"]])
        }
    }

    @Test func discardPostsTheFilledBody() async throws {
        let recorder = capture { _ in (200, Self.discarded) }
        let runner = try makeRunner()
        let plan = try #require(HeroActionRunner.plan(for: .discard, on: .product))
        _ = try await runner.perform(
            plan, on: .product, row: Self.row("PRD-4K7M"),
            values: [
                "quantity": 2, "date": "2026-06-03", "adjustInventory": true,
                "inventoryEntryId": "INV-4K7M",
            ], confirmed: true)
        let request = try #require(recorder.requests.first)
        #expect(request.method == "POST")
        #expect(request.path == "/api/operations/product.discard")
        #expect(request.body["productId"] == "PRD-4K7M")
        #expect(request.body["inventoryEntryId"] == "INV-4K7M")
        #expect(request.body["date"] == "2026-06-03")
        #expect(request.body["trade"] == nil)
    }

    nonisolated private static let twoShelves = Data(
        #"{"productName":"Sample","shelves":[{"id":"INV-4K7M","amount":{"value":3,"unit":"each"},"location":{"id":"LOC-4K7M","name":"Workshop"}},{"id":"INV-5K7M","amount":{"value":12,"unit":"each"},"location":{"id":"LOC-5K7M","name":"Garage"}}],"ledgerOnly":false,"selectedShelf":null,"defaultQuantity":1,"needsShelfChoice":true,"warning":null}"#
            .utf8)

    nonisolated private static let oneShelf = Data(
        #"{"productName":"Sample","shelves":[{"id":"INV-4K7M","amount":{"value":0.5,"unit":"each"},"location":{"id":"LOC-4K7M","name":"Workshop"}}],"ledgerOnly":false,"selectedShelf":{"id":"INV-4K7M","amount":{"value":0.5,"unit":"each"},"location":{"id":"LOC-4K7M","name":"Workshop"}},"defaultQuantity":0.5,"needsShelfChoice":false,"warning":null}"#
            .utf8)

    @MainActor private func discardModel(_ preview: Data) throws -> (HeroActionModel, Recorder) {
        let recorder = capture { request in
            request.url?.path.hasSuffix("discardPreview") == true ? (200, preview) : (200, Self.discarded)
        }
        let plan = try #require(HeroActionRunner.plan(for: .discard, on: .product))
        let model = HeroActionModel(
            plan: plan, entity: .product, row: Self.row("PRD-4K7M"), runner: try makeRunner())
        return (model, recorder)
    }

    @MainActor @Test func discardCannotSubmitUntilTheServerAnswersAndAShelfIsChosen() async throws {
        let (model, _) = try discardModel(Self.twoShelves)
        // Before the first preview the verdict is unknown: never submit ahead of it.
        #expect(!model.canSubmit)
        #expect(!model.visibleFields.contains { $0.kind == .shelf })
        await model.refreshPreview()
        #expect(model.shelfOptions.map(\.value) == ["INV-4K7M", "INV-5K7M"])
        // Several shelves, none chosen: the server owes the operator a choice, not a guess.
        #expect(!model.canSubmit)
        model.setValue("adjustInventory", false)
        #expect(model.visibleFields.contains { $0.kind == .shelf })
    }

    @MainActor @Test func theServerSeedsTheSoleShelfAndTheDefaultQuantity() async throws {
        let (model, _) = try discardModel(Self.oneShelf)
        await model.refreshPreview()
        // Native never decides these: it renders the preview's selected shelf and default.
        #expect(model.values["inventoryEntryId"] == "INV-4K7M")
        #expect(model.values["quantity"] == 0.5)
        // The preview answered the form as it stood before seeding, so it must refresh first.
        #expect(!model.canSubmit)
        await model.refreshPreview()
        #expect(model.canSubmit)
    }

    @MainActor @Test func aServerDefaultNeverOverwritesAnEditEvenBackToTheSeed() async throws {
        let (model, _) = try discardModel(Self.oneShelf)
        // The person types the same value the form was seeded with: still their choice.
        model.setValue("quantity", 1)
        await model.refreshPreview()
        #expect(model.values["quantity"] == 1)
    }

    @MainActor @Test func aStalePreviewNeverEnablesSubmit() async throws {
        let (model, _) = try discardModel(Self.oneShelf)
        await model.refreshPreview()
        await model.refreshPreview()
        #expect(model.canSubmit)
        model.setValue("quantity", 7)
        #expect(!model.canSubmit)
        #expect(model.advisory == nil)
    }

    @MainActor @Test func aFailedPreviewClearsTheOldAnswer() async throws {
        let (model, _) = try discardModel(Self.oneShelf)
        await model.refreshPreview()
        await model.refreshPreview()
        #expect(model.canSubmit)
        _ = capture { _ in (500, Data()) }
        model.setValue("quantity", 2)
        await model.refreshPreview()
        #expect(model.preview == nil)
        #expect(!model.canSubmit)
    }

    @MainActor @Test func previewsSendNormalizedValues() async throws {
        let (model, recorder) = try discardModel(Self.twoShelves)
        model.setValue("inventoryEntryId", "")
        await model.refreshPreview()
        let request = try #require(recorder.requests.first)
        #expect(request.method == "POST")
        #expect(request.path == "/api/operations/product.discardPreview")
        #expect(request.body["productId"] == "PRD-4K7M")
        // A blank shelf is JSON null, never an empty string the server would reject.
        #expect(request.body["inventoryEntryId"] == .null)
    }

    @MainActor @Test func submitStartsOnlyOnceForRepeatedTaps() async throws {
        let (model, recorder) = try discardModel(Self.oneShelf)
        await model.refreshPreview()
        await model.refreshPreview()
        let finished = Mutex(0)
        model.submit(confirmed: true) { _ in finished.withLock { $0 += 1 } }
        model.submit(confirmed: true) { _ in finished.withLock { $0 += 1 } }
        #expect(model.isRunning)
        await model.submission?.waitUnlessCancelled()
        #expect(recorder.requests.filter { $0.path == "/api/operations/product.discard" }.count == 1)
        #expect(finished.withLock { $0 } == 1)
    }

    /// A preset write (a task's Done) runs on the tap: no form, exactly the plan's value, and it is
    /// not offered on a record that already carries it.
    @Test func completeWritesTheDoneStatusWithoutAForm() async throws {
        let recorder = capture { _ in
            (
                200,
                Data(#"{"action":"update","entity":"task","item":{"id":"TSK-4K7M"},"sideEffects":{}}"#.utf8)
            )
        }
        let runner = try makeRunner()
        let plan = try #require(HeroActionRunner.plan(for: .complete, on: .task))
        #expect(plan.runsOnTap)
        _ = try await runner.perform(
            plan, on: .task, row: Self.row("TSK-4K7M", raw: ["status": "todo"]), values: [:],
            confirmed: false)
        let sent = try #require(recorder.requests.first)
        #expect(sent.path == "/api/operations/entity.mutate")
        #expect(sent.body["entity"] == "task")
        #expect(sent.body["data"] == ["status": "done"])
    }

    /// An edit-field plan opens on the record's current value, cannot submit an empty amount, and
    /// writes only that field.
    @MainActor @Test func adjustAmountEditsTheCurrentAmount() async throws {
        let recorder = capture { _ in
            (
                200,
                Data(
                    #"{"action":"update","entity":"inventory","item":{"id":"INV-4K7M"},"sideEffects":{}}"#
                        .utf8)
            )
        }
        let plan = try #require(HeroActionRunner.plan(for: .adjustAmount, on: .inventory))
        #expect(!plan.runsOnTap)
        let current: JSONValue = ["value": 3, "unit": "count"]
        let model = HeroActionModel(
            plan: plan, entity: .inventory, row: Self.row("INV-4K7M", raw: ["amount": current]),
            runner: try makeRunner())
        #expect(model.values["amount"] == current)
        model.setValue("amount", ["value": 0, "unit": "count"])
        #expect(!model.canSubmit)
        model.setValue("amount", ["value": 2, "unit": "count"])
        #expect(model.canSubmit)
        model.submit(confirmed: false) { _ in }
        await model.submission?.waitUnlessCancelled()
        let sent = try #require(recorder.requests.first)
        #expect(sent.body["entity"] == "inventory")
        #expect(sent.body["data"] == ["amount": ["value": 2, "unit": "count"]])
    }

    @Test func recordSaleOpensTheExpenseEditorSeededWithTheProduct() async throws {
        let runner = try makeRunner()
        let plan = try #require(HeroActionRunner.plan(for: .recordSale, on: .product))
        let outcome = try await runner.perform(
            plan, on: .product, row: Self.row("PRD-4K7M"), values: [:], confirmed: false)
        guard case .editor(let entity, let prefill, let context) = outcome else {
            Issue.record("expected editor")
            return
        }
        #expect(entity == .expense)
        #expect(prefill["productId"] == "PRD-4K7M")
        #expect(prefill["costType"] == "tools")
        // An explicit null overrides any default the editor would otherwise seed.
        #expect(prefill["projectId"] == .null)
        // The same disposition context web opens the expense editor with: its title and guidance
        // come from the plan, not from a native special case.
        #expect(context?.title == "Record Sale or Disposal")
        #expect(context?.description.contains("negative cost") == true)
    }

    @Test func aCreatePlanWithoutEditorCopyOpensAPlainEditor() throws {
        let plan = try JSONDecoder().decode(
            HeroActionPlan.self,
            from: Data(
                """
                {"kind":"create","label":"Add","icon":"add","entity":"task","entities":["product"],
                 "seed":{"productId":"$row.id"}}
                """.utf8))
        guard case .create(_, _, let editor) = plan.kind else {
            Issue.record("expected create")
            return
        }
        #expect(editor == nil)
    }

    @Test func deletingAPriceNotifiesAllPriceDependentEntities() async throws {
        let recorder = capture { _ in
            (
                200,
                Data(
                    #"{"action":"delete","entity":"price","deletedReferences":[],"affectedEdges":[],"sideEffects":{}}"#
                        .utf8)
            )
        }
        let runner = try makeRunner()
        let plan = try #require(HeroActionRunner.plan(for: .delete, on: .price))
        let outcome = try await runner.perform(
            plan, on: .price, row: Self.row("PRC-4K7M"), values: [:], confirmed: true)
        guard case .completed(_, let changed) = outcome else {
            Issue.record("Expected completed outcome")
            return
        }
        let expected: Set<EntityKey> = [
            .price, .product, .vendor, .ingredient, .wishlistItem,
            .inventory, .location, .recipe, .meal,
        ]
        #expect(expected.isSubset(of: changed))
        #expect(HeroActionRunner.affectedKeys(for: EntityCatalog[.price]) == expected)
        #expect(!HeroActionRunner.affectedKeys(for: EntityCatalog[.task]).contains(.meal))
        let request = try #require(recorder.requests.first)
        #expect(request.body == ["action": "delete", "entity": "price", "ids": ["PRC-4K7M"]])
    }

    @Test func fieldUpdatesKeepOriginalSingleEntityRefreshAndNullToggleSemantics() async throws {
        let recorder = capture { _ in
            (
                200,
                Data(#"{"action":"update","entity":"task","item":{"id":"TSK-4K7M"},"sideEffects":{}}"#.utf8)
            )
        }
        let runner = try makeRunner()
        let setPlan = try JSONDecoder().decode(
            HeroActionPlan.self,
            from: Data(
                """
                {"kind":"setField","label":"Complete","icon":"approve",
                 "entities":["task"],"field":"status","value":"done"}
                """.utf8))
        let setOutcome = try await runner.perform(
            setPlan, on: .task, row: Self.row("TSK-4K7M"), values: [:], confirmed: false)
        guard case .completed(_, let setChanged) = setOutcome else {
            Issue.record("Expected completed outcome for setField")
            return
        }
        #expect(setChanged == [.task])

        let editPlan = try JSONDecoder().decode(
            HeroActionPlan.self,
            from: Data(
                """
                {"kind":"editField","label":"Set notes","icon":"edit",
                 "entities":["task"],"field":"notes"}
                """.utf8))
        let editOutcome = try await runner.perform(
            editPlan, on: .task, row: Self.row("TSK-4K7M"), values: ["notes": "Ready"], confirmed: false)
        guard case .completed(_, let editChanged) = editOutcome else {
            Issue.record("Expected completed outcome for editField")
            return
        }
        #expect(editChanged == [.task])

        let togglePlan = try JSONDecoder().decode(
            HeroActionPlan.self,
            from: Data(
                """
                {"kind":"toggleField","label":"Toggle flag","icon":"adjust",
                 "entities":["task"],"field":"completed","stateField":"completedAt"}
                """.utf8))
        let toggleNull = try await runner.perform(
            togglePlan, on: .task, row: Self.row("TSK-4K7M", raw: ["completedAt": .null]), values: [:],
            confirmed: false)
        guard case .completed(_, let toggleChanged) = toggleNull else {
            Issue.record("Expected completed outcome for toggleField")
            return
        }
        #expect(toggleChanged == [.task])
        #expect(recorder.requests.last?.body["data"] == ["completed": true])

        _ = try await runner.perform(
            togglePlan, on: .task, row: Self.row("TSK-4K7M", raw: ["completedAt": false]), values: [:],
            confirmed: false)
        #expect(recorder.requests.last?.body["data"] == ["completed": false])
    }
}
