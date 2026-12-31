import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyKit
@testable import CubbyKitCore

/// A recording stand-in for the server: answers the report read from a script and records every
/// write, so a test can prove what a tap did and did not send.
private final class FakeReports: ReportServing {
    struct Calls {
        var reads: [String] = []
        var controls: [JSONValue] = []
        var findings: [JSONValue] = []
        var reparses: [JSONValue] = []
        var flows: [JSONValue] = []
        var reprocessed: [CookbookReprocessChunkInput] = []
        var imported: [CookbookImportChunkInput] = []
        var added: [JSONValue] = []
        var scaled: [JSONValue] = []
        var removed: [JSONValue] = []
        var prepared: [JSONValue] = []
        var reclassified: [JSONValue] = []
        var corrections: [JSONValue] = []
        var stepRetries: [JSONValue] = []
    }
    let calls = Mutex(Calls())
    /// The import call (1-based) that reports a failure; 0 means none do.
    let importFailsOnCall = Mutex(0)
    /// When set, `run.command` answers with a server error.
    let controlFails = Mutex(false)
    let controlOutput = Mutex<JSONValue?>(nil)
    let pages: Mutex<[EntityReportOut]>

    /// Holds every read until released, so a test can act while one is in flight.
    let reads: Gate
    /// When set, a read answers by its cursor (`-` for the first page) instead of in sequence.
    let byCursor: [String: EntityReportOut]?
    /// Optional per-read failures consumed before returning a page; nil means succeed.
    let readErrors: Mutex<[(any Error)?]>
    /// Optional per-batch slot failure maps consumed on `reportsWithFailures`.
    let batchFailures: Mutex<[[ReportSlot: String]]>
    let cancellableReads: Bool

    init(
        _ pages: [EntityReportOut], reads: Gate = Gate(open: true),
        byCursor: [String: EntityReportOut]? = nil,
        readErrors: [(any Error)?] = [],
        batchFailures: [[ReportSlot: String]] = [],
        cancellableReads: Bool = false
    ) {
        self.pages = Mutex(pages)
        self.reads = reads
        self.byCursor = byCursor
        self.readErrors = Mutex(readErrors)
        self.batchFailures = Mutex(batchFailures)
        self.cancellableReads = cancellableReads
    }

    private func beginRead() async throws {
        if cancellableReads {
            try await reads.pass()
        } else {
            await reads.hold()
        }
        if let error = readErrors.withLock({ $0.isEmpty ? nil : $0.removeFirst() }) {
            throw error
        }
    }

    func report(slot: ReportSlot, id: String, cursor: String?) async throws -> EntityReportOut {
        calls.withLock { $0.reads.append("\(slot.rawValue)|\(cursor ?? "-")") }
        try await beginRead()
        if let byCursor { return byCursor[cursor ?? "-"] ?? byCursor["-"]! }
        return pages.withLock { $0.count > 1 ? $0.removeFirst() : $0[0] }
    }
    func reports(slots: [ReportSlot], id: String) async throws -> [(ReportSlot, EntityReportOut)] {
        calls.withLock { $0.reads.append("batch:\(slots.count)") }
        try await beginRead()
        let page = pages.withLock { $0.count > 1 ? $0.removeFirst() : $0[0] }
        return slots.map { ($0, page) }
    }
    func reportsWithFailures(
        slots: [ReportSlot], id: String, setting: ReportSetting?
    ) async throws -> ReportBatchOutput {
        calls.withLock {
            $0.reads.append("batch:\(slots.count)")
        }
        try await beginRead()
        let page = pages.withLock { $0.count > 1 ? $0.removeFirst() : $0[0] }
        let failureMap = batchFailures.withLock { $0.isEmpty ? [:] : $0.removeFirst() }
        var reports: [(ReportSlot, EntityReportOut)] = []
        var failures: [ReportSlotFailure] = []
        for slot in slots {
            if let message = failureMap[slot] {
                failures.append(ReportSlotFailure(slot: slot, message: message))
            } else {
                reports.append((slot, page))
            }
        }
        return ReportBatchOutput(reports: reports, failures: failures)
    }
    func executeCommand(operation: String, body: JSONValue) async throws -> JSONValue {
        switch operation {
        case "run.command":
            if let output = controlOutput.withLock({ $0 }) { return output }
            let successor = try await controlRun(body)
            return successor.map { ["successor": ["publicId": .string($0)]] } ?? [:]
        case "run.retryStep":
            calls.withLock { $0.stepRetries.append(body) }
        case "purchaseImport.reviewImportEvidence":
            calls.withLock { $0.findings.append(body) }
            let applied = body["action"]?.stringValue == "apply"
            return ["status": .string(applied ? "applied" : "dismissed")]
        case "recipe.reparseLine":
            calls.withLock { $0.reparses.append(body) }
            let recipeID = body["recipeId"]?.stringValue ?? ""
            return ["recipeId": .string(recipeID), "status": "updated", "changed": ["amount", "name"]]
        case "recipe.generateFlow":
            calls.withLock { $0.flows.append(body) }
        case "meal.addRecipe":
            calls.withLock { $0.added.append(body) }
        case "meal.updateRecipe":
            calls.withLock { $0.scaled.append(body) }
        case "meal.removeRecipe":
            calls.withLock { $0.removed.append(body) }
        case "meal.savePreparation":
            calls.withLock { $0.prepared.append(body) }
        case "purchaseImport.correctEmailRelevance":
            calls.withLock { $0.corrections.append(body) }
            return [
                "id": body["id"] ?? .null,
                "checksum": .string(String(repeating: "c", count: 64)),
                "classification": body["classification"] ?? .null,
                "originalAvailable": true,
            ]
        case "purchaseImport.emailReclassify":
            calls.withLock { $0.reclassified.append(body) }
            let count = body["ids"]?.arrayValue?.count ?? 0
            return ["runIds": .array((0..<count).map { .string("RUN-\($0 + 2)K7M") })]
        default: throw ReportActionError.unavailable(operation)
        }
        return [:]
    }
    func controlRun(_ input: JSONValue) async throws -> String? {
        calls.withLock { $0.controls.append(input) }
        if controlFails.withLock({ $0 }) {
            throw CubbyAPIError(
                status: 409, operationID: "run.command",
                detail: .init(code: "CONFLICT", message: "Distinctive control failure"))
        }
        return nil
    }
    func reprocessCookbook(_ input: CookbookReprocessChunkInput) async throws -> CookbookChunkResult {
        calls.withLock { $0.reprocessed.append(input) }
        // Two windows of two, then a short last one.
        return input.start < 4
            ? CookbookChunkResult(done: 2, failureText: nil, next: input.start + 2)
            : CookbookChunkResult(done: 1, failureText: nil, next: nil)
    }
    func importCookbookRecipes(_ input: CookbookImportChunkInput) async throws -> CookbookChunkResult {
        calls.withLock { $0.imported.append(input) }
        let failing = calls.withLock { $0.imported.count } == importFailsOnCall.withLock { $0 }
        return CookbookChunkResult(
            done: failing ? 0 : input.recipeIds.count,
            failureText: failing ? "1 failed: 001.0003: boom" : nil, next: nil)
    }
    func commitPrepared(_ input: RunCommitPreparedInput) async throws {}
}

private func decode<T: Decodable>(_ json: String) throws -> T {
    try JSONDecoder.cubby().decode(T.self, from: Data(json.utf8))
}

private func row(_ id: String, actions: String = "[]") -> String {
    #"{"entity": null, "id": null, "title": "\#(id)", "trailing": null, "key": "\#(id)", "badges": [], "lines": [], "commands": \#(actions)}"#
}

private func report(
    live: Bool, status: String = "running", rows: [String] = [], nextCursor: String? = nil
) throws -> EntityReportOut {
    let cursor = nextCursor.map { #","nextCursor":"\#($0)""# } ?? ""
    return try decode(
        #"{"blocks": [{"kind": "records", "empty": "", "rows": [\#(rows.joined(separator: ","))]}], "live": \#(live), "status": "\#(status)"\#(cursor)}"#
    )
}

private let cancel = #"""
    {"id": "cancel-run", "label": "Cancel Run", "prominent": true,
     "confirm": "Cancel this Run?",
     "request": {"kind": "operation", "operation": "run.command", "body": {"runId": "RUN-4K7M", "command": "cancel", "revision": "rev-1"}}}
    """#

private let dismiss = #"""
    {"id": "f:dismiss", "label": "Dismiss", "prominent": false, "confirm": null,
     "request": {"kind": "operation", "operation": "purchaseImport.reviewImportEvidence", "body": {"id": "8f0d4c2a-6b1e-4c7a-9a52-0d3f1e5b7c91", "action": "dismiss"}}}
    """#

private let reparse = #"""
    {"id": "reparse:8f0d4c2a-6b1e-4c7a-9a52-0d3f1e5b7c91", "label": "Re-parse", "prominent": false,
     "confirm": "Re-parse this line in Synthetic Tart with the current parser?",
     "request": {"kind": "operation", "operation": "recipe.reparseLine", "body": {"recipeId": "RCP-4K7M", "lineId": "8f0d4c2a-6b1e-4c7a-9a52-0d3f1e5b7c91"}}}
    """#

private let generateFlow = #"""
    {"id": "generate-flow:first", "label": "Generate walkthrough", "prominent": true,
     "confirm": "Ask the AI to arrange this recipe's steps? It uses the model.",
     "request": {"kind": "operation", "operation": "recipe.generateFlow", "body": {"force": false, "id": "RCP-4K7M"}}}
    """#

private let mealRecipeID = "8f0d4c2a-6b1e-4c7a-9a52-0d3f1e5b7c91"

private let scaleCommand = #"""
    {"id": "scale:x", "label": "Change scale", "prominent": false, "confirm": null,
     "inputs": [{"kind": "number", "key": "scale", "label": "Recipe scale", "initial": 2, "min": 0.01}],
     "request": {"kind": "operation", "operation": "meal.updateRecipe", "body": {"scale": null, "id": "\#(mealRecipeID)"}}}
    """#

private let removeCommand = #"""
    {"id": "remove:x", "label": "Remove", "prominent": false,
     "confirm": "Remove Synthetic stew from this meal?",
     "request": {"kind": "operation", "operation": "meal.removeRecipe", "body": {"id": "\#(mealRecipeID)"}}}
    """#

private let addRecipeCommand = #"""
    {"id": "add-recipe", "label": "Add recipe", "prominent": true, "confirm": null,
     "inputs": [{"kind": "record", "key": "recipeId", "label": "Recipe", "entity": "recipe"},
                {"kind": "number", "key": "scale", "label": "Recipe scale", "initial": 1, "min": 0.01},
                {"kind": "choice", "key": "convertToCooked", "label": "Not cooked yet", "initial": "true",
                 "options": [{"value": "true", "label": "Switch"}, {"value": "false", "label": "Keep"}]}],
     "request": {"kind": "operation", "operation": "meal.addRecipe", "body": {"mealId": "MEL-4K7M", "recipeId": null, "scale": null, "convertToCooked": null}}}
    """#

private let addPortionCommand = #"""
    {"id": "portion-add", "label": "Add portion", "prominent": true, "confirm": null,
     "inputs": [{"kind": "record", "key": "ledgerPartyId", "label": "Eater", "entity": "ledgerParty"},
                {"kind": "number", "key": "value", "label": "Amount", "initial": 1, "min": 0.01},
                {"kind": "choice", "key": "unit", "label": "Unit", "initial": "serving",
                 "options": [{"value": "serving", "label": "serving"}, {"value": "g", "label": "g"}]}],
     "request": {"kind": "operation", "operation": "meal.savePreparation", "body": {"mealRecipeId": "\#(mealRecipeID)", "changes": [{"action": "set", "mealId": "MEL-4K7M", "ledgerPartyId": null, "confirmed": false, "amount": {"value": null, "unit": null}}]}, "bindings": {"ledgerPartyId": "changes.0.ledgerPartyId", "value": "changes.0.amount.value", "unit": "changes.0.amount.unit"}}}
    """#

private let markEatenCommand = #"""
    {"id": "portion-status", "label": "Mark eaten", "prominent": false, "confirm": null,
     "request": {"kind": "operation", "operation": "meal.savePreparation", "body": {"mealRecipeId": "\#(mealRecipeID)", "changes": [{"action": "set", "mealId": "MEL-4K7M", "ledgerPartyId": "LPY-4K7M", "confirmed": true, "amount": {"value": 1, "unit": "serving"}}]}, "bindings": {"ledgerPartyId": "changes.0.ledgerPartyId", "value": "changes.0.amount.value", "unit": "changes.0.amount.unit"}}}
    """#

private let yieldCommand = #"""
    {"id": "yield", "label": "Set actual yield", "prominent": false, "confirm": null,
     "inputs": [{"kind": "number", "key": "grams", "label": "Made (g)", "initial": null, "min": 1}],
     "request": {"kind": "operation", "operation": "meal.savePreparation", "body": {"mealRecipeId": "\#(mealRecipeID)", "actualYieldGrams": null, "changes": []}, "bindings": {"grams": "actualYieldGrams"}}}
    """#

private let checksumA = String(repeating: "a", count: 64)
private let checksumB = String(repeating: "b", count: 64)

private let correctRelevanceCommand = #"""
    {"id": "correct-relevance", "label": "Correct relevance", "prominent": false, "confirm": null,
     "inputs": [{"kind": "choice", "key": "classification", "label": "Relevance", "initial": "related",
                 "options": [{"value": "related", "label": "Related"}, {"value": "uncertain", "label": "Uncertain"}]},
                {"kind": "text", "key": "reason", "label": "Reason", "initial": null}],
     "request": {"kind": "operation", "operation": "purchaseImport.correctEmailRelevance", "body": {"id": "EML-4K7M", "expectedChecksum": "\#(checksumA)", "reviewedChecksum": "\#(checksumB)", "classification": "related", "reason": "server default"}}}
    """#

private func reclassifyCommand(_ ids: [String]) -> String {
    let list = ids.map { #""\#($0)""# }.joined(separator: ",")
    return
        #"{"id": "reclassify", "label": "Reclassify", "prominent": false, "confirm": null, "request": {"kind": "operation", "operation": "purchaseImport.emailReclassify", "body": {"ids": [\#(list)]}}}"#
}

@MainActor
@Suite("Report slot model", .timeLimit(.minutes(1)))
struct ReportSlotModelTests {
    /// `polls` stands in for the wait between polls: a poll proceeds only once the test lets it.
    private func model(
        _ service: FakeReports, shown: String? = nil, polls: Gate = Gate()
    ) -> ReportSlotModel {
        ReportSlotModel(
            slot: .runOpenWork, id: "RUN-4K7M", shownStatus: shown, service: service,
            waitForNextPoll: { try await polls.pass() })
    }

    private func rowIDs(_ presentation: ReportPresentation?) -> [String] {
        presentation?.blocks.flatMap { block -> [String] in
            if case .records(let records) = block { records.rows.compactMap(\.key) } else { [] }
        } ?? []
    }

    @Test("A destructive command sends nothing until the person confirms, then the exact request")
    func cancellationNeedsConfirmation() async throws {
        let action: ReportCommand = try decode(cancel)
        let service = FakeReports([try report(live: true, rows: [row("a")])])
        let model = model(service)

        #expect(await model.run(action, confirmed: false) == nil)
        #expect(service.calls.withLock { $0.controls.isEmpty })
        #expect(model.actionError != nil)

        #expect(await model.run(action, confirmed: true) != nil)
        let sent = try #require(service.calls.withLock { $0.controls.first })
        #expect(sent["runId"] == "RUN-4K7M")
        #expect(sent["command"] == "cancel")
        #expect(sent["revision"] == "rev-1")
        #expect(service.calls.withLock { $0.controls.count } == 1)
    }

    @Test("A re-parse asks first, sends only the line ids and refreshes the report")
    func reparseSendsOnlyTheLine() async throws {
        let action: ReportCommand = try decode(reparse)
        let service = FakeReports([try report(live: false, status: "completed")])
        let model = model(service)

        #expect(await model.run(action, confirmed: false) == nil)
        #expect(service.calls.withLock { $0.reparses.isEmpty })

        #expect(await model.run(action, confirmed: true) != nil)
        let sent = try #require(service.calls.withLock { $0.reparses.first })
        #expect(sent["recipeId"]?.stringValue == "RCP-4K7M")
        #expect(sent["lineId"]?.stringValue == "8f0d4c2a-6b1e-4c7a-9a52-0d3f1e5b7c91")
        // The report is read again so the drifted badge and its command disappear.
        #expect(service.calls.withLock { $0.reads.count } == 1)
    }

    @Test("Generating a walkthrough spends the model, so it waits for the confirmation")
    func generatingAWalkthroughNeedsConfirmation() async throws {
        let action: ReportCommand = try decode(generateFlow)
        let service = FakeReports([try report(live: false, status: "completed")])
        let model = model(service)

        #expect(await model.run(action, confirmed: false) == nil)
        #expect(service.calls.withLock { $0.flows.isEmpty })

        #expect(await model.run(action, confirmed: true) != nil)
        let sent = try #require(service.calls.withLock { $0.flows.first })
        #expect(sent["id"]?.stringValue == "RCP-4K7M")
        #expect(sent["force"]?.boolValue == false)
        #expect(sent["guidance"] == nil)
    }

    @Test("A scale the person types goes out with the server's ids; an empty or too-small one sends nothing")
    func scaleSendsTheTypedValue() async throws {
        let command: ReportCommand = try decode(scaleCommand)
        let service = FakeReports([try report(live: false, status: "completed")])
        let model = model(service)

        var form = ReportCommandForm(command: command)
        // Seeded with the current scale, so an untouched form is already complete.
        #expect(form.number("scale") == 2)
        form.setNumber("scale", nil)
        #expect(!form.isComplete)
        #expect(await model.run(command, confirmed: false, form: form) == nil)
        form.setNumber("scale", 0.001)
        #expect(!form.isComplete)
        #expect(service.calls.withLock { $0.scaled.isEmpty })

        form.setNumber("scale", 3)
        #expect(await model.run(command, confirmed: false, form: form) != nil)
        let sent = try #require(service.calls.withLock { $0.scaled.first })
        #expect(sent["id"]?.stringValue == mealRecipeID)
        #expect(sent["scale"]?.doubleValue == 3)
    }

    @Test("A number field keeps what was typed, and only a number counts as an answer")
    func numberFieldsKeepTheirText() throws {
        var form = ReportCommandForm(command: try decode(scaleCommand))
        #expect(form.numberText("scale") == "2")
        form.setNumberText("scale", "1.")
        #expect(form.numberText("scale") == "1.")
        #expect(form.number("scale") == 1)
        form.setNumberText("scale", "1.5")
        #expect(form.number("scale") == 1.5)
        form.setNumberText("scale", "a lot")
        #expect(form.number("scale") == nil)
        #expect(form.missing == ["Recipe scale"])
    }

    @Test("Reprocessing asks first, then walks the server's windows until the last")
    func reprocessWalksWindows() async throws {
        let reprocess: ReportCommand = try decode(
            #"{"id":"reprocess","label":"Reprocess","prominent":false,"confirm":"Re-derive 5 recipes (no AI)?","request":{"kind":"reprocess-cookbook","cookbookId":"CKB-4K7M"}}"#
        )
        let service = FakeReports([try report(live: false, status: "completed")])
        let model = model(service)
        #expect(await model.run(reprocess, confirmed: false) == nil)
        #expect(service.calls.withLock { $0.reprocessed.isEmpty })
        #expect(await model.run(reprocess, confirmed: true) == .done("Reprocessed 5 recipes"))
        #expect(service.calls.withLock { $0.reprocessed.map(\.start) } == [0, 2, 4])
    }

    @Test("Adding source recipes goes a server-sized chunk at a time and stops at the first failure")
    func importIsChunkedAndStopsOnError() async throws {
        let add: ReportCommand = try decode(
            #"{"id":"import:all","label":"Add all 5","prominent":true,"confirm":"Import all 5 (no AI)?","request":{"kind":"import-cookbook-recipes","cookbookId":"CKB-4K7M","recipeIds":["a","b","c","d","e"],"chunkSize":2}}"#
        )
        let service = FakeReports([try report(live: false, status: "completed")])
        let model = model(service)
        #expect(await model.run(add, confirmed: false) == nil)
        #expect(service.calls.withLock { $0.imported.isEmpty })
        #expect(await model.run(add, confirmed: true) == .done("Added 5 recipes"))
        #expect(service.calls.withLock { $0.imported.map(\.recipeIds) } == [["a", "b"], ["c", "d"], ["e"]])

        // The second chunk fails: nothing after it is sent, and the raw reason is shown.
        let failing = FakeReports([try report(live: false, status: "completed")])
        failing.importFailsOnCall.withLock { $0 = 2 }
        let failingModel = self.model(failing)
        #expect(await failingModel.run(add, confirmed: true) == nil)
        #expect(failing.calls.withLock { $0.imported.count } == 2)
        #expect(failingModel.actionError?.contains("001.0003: boom") == true)
    }

    @Test("Removing a recipe from a meal waits for the confirmation")
    func removingNeedsConfirmation() async throws {
        let command: ReportCommand = try decode(removeCommand)
        let service = FakeReports([try report(live: false, status: "completed")])
        let model = model(service)
        #expect(await model.run(command, confirmed: false) == nil)
        #expect(service.calls.withLock { $0.removed.isEmpty })
        #expect(await model.run(command, confirmed: true) != nil)
        #expect(service.calls.withLock { $0.removed.first?["id"]?.stringValue } == mealRecipeID)
    }

    @Test("Adding a recipe needs the picked recipe, and sends it with the scale and the meal")
    func addingARecipeNeedsThePick() async throws {
        let command: ReportCommand = try decode(addRecipeCommand)
        let service = FakeReports([try report(live: false, status: "completed")])
        let model = model(service)

        var form = ReportCommandForm(command: command)
        #expect(form.missing == ["Recipe"])
        #expect(await model.run(command, confirmed: false, form: form) == nil)
        #expect(service.calls.withLock { $0.added.isEmpty })

        form.setRecord("recipeId", id: "RCP-4K7M")
        form.setNumber("scale", 1.5)
        #expect(form.isComplete)
        #expect(await model.run(command, confirmed: false, form: form) != nil)
        let sent = try #require(service.calls.withLock { $0.added.first })
        #expect(sent["mealId"]?.stringValue == "MEL-4K7M")
        #expect(sent["recipeId"]?.stringValue == "RCP-4K7M")
        #expect(sent["scale"]?.doubleValue == 1.5)
        // The seeded answer is the reviewed one; changing it changes what is sent.
        #expect(sent["convertToCooked"]?.boolValue == true)
    }

    @Test("A portion is one set change; marking eaten resends the server's amount")
    func portionsAreSetChanges() async throws {
        let service = FakeReports([try report(live: false, status: "completed")])
        let model = model(service)

        let add: ReportCommand = try decode(addPortionCommand)
        var form = ReportCommandForm(command: add)
        form.setRecord("ledgerPartyId", id: "LPY-4K7M")
        form.setNumber("value", 250)
        form.setChoice("unit", "g")
        #expect(await model.run(add, confirmed: false, form: form) != nil)

        let eaten: ReportCommand = try decode(markEatenCommand)
        #expect(await model.run(eaten, confirmed: false) != nil)

        let sent = service.calls.withLock { $0.prepared }
        #expect(sent.count == 2)
        let first = sent[0]
        #expect(first["mealRecipeId"]?.stringValue == mealRecipeID)
        #expect(first["changes"]?.arrayValue?.count == 1)
        let change = try #require(first["changes"]?.arrayValue?.first)
        #expect(change["action"]?.stringValue == "set")
        #expect(change["mealId"]?.stringValue == "MEL-4K7M")
        #expect(change["ledgerPartyId"]?.stringValue == "LPY-4K7M")
        #expect(change["amount"]?["value"]?.doubleValue == 250)
        #expect(change["amount"]?["unit"]?.stringValue == "g")
        #expect(change["confirmed"]?.boolValue == false)
        let second = sent[1]
        #expect(second["changes"]?.arrayValue?.first?["confirmed"]?.boolValue == true)
        #expect(second["changes"]?.arrayValue?.first?["amount"]?["unit"]?.stringValue == "serving")
    }

    @Test("A yield is whole grams the person enters")
    func yieldSendsTheActualGrams() async throws {
        let command: ReportCommand = try decode(yieldCommand)
        let service = FakeReports([try report(live: false, status: "completed")])
        let model = model(service)
        var form = ReportCommandForm(command: command)
        #expect(!form.isComplete)
        form.setNumber("grams", 1200)
        #expect(await model.run(command, confirmed: false, form: form) != nil)
        let sent = try #require(service.calls.withLock { $0.prepared.first })
        #expect(sent["actualYieldGrams"]?.doubleValue == 1200)
        #expect(sent["changes"]?.arrayValue?.isEmpty == true)
    }

    @Test("A relevance correction needs a written reason and sends the picked relevance with it")
    func relevanceCorrectionNeedsAReason() async throws {
        let command: ReportCommand = try decode(correctRelevanceCommand)
        let service = FakeReports([try report(live: false, status: "completed")])
        let model = model(service)

        var form = ReportCommandForm(command: command)
        #expect(form.missing == ["Reason"])
        form.setText("reason", "   ")
        #expect(form.missing == ["Reason"])
        #expect(await model.run(command, confirmed: false, form: form) == nil)
        #expect(service.calls.withLock { $0.corrections.isEmpty })

        form.setChoice("classification", "uncertain")
        form.setText("reason", " Synthetic shipping notice ")
        #expect(
            await model.run(command, confirmed: false, form: form) != nil)
        let sent = try #require(service.calls.withLock { $0.corrections.first })
        #expect(sent["id"]?.stringValue == "EML-4K7M")
        #expect(sent["expectedChecksum"]?.stringValue == checksumA)
        #expect(sent["reviewedChecksum"]?.stringValue == checksumB)
        #expect(sent["classification"]?.stringValue == "uncertain")
        #expect(sent["reason"]?.stringValue == "Synthetic shipping notice")
    }

    @Test("Reclassification submission opens one Run or returns queued Run references")
    func reclassifyOpensOrSummarizes() async throws {
        let service = FakeReports([try report(live: false, status: "completed")])
        let model = model(service)

        let one: ReportCommand = try decode(reclassifyCommand(["EML-4K7M"]))
        #expect(await model.run(one, confirmed: false) == .openedRun("RUN-2K7M"))
        #expect(service.calls.withLock { $0.reclassified.first?["ids"] } == ["EML-4K7M"])

        let several: ReportCommand = try decode(reclassifyCommand(["EML-4K7M", "EML-5K7M", "EML-9X2B"]))
        #expect(
            await model.run(several, confirmed: false)
                == .done(
                    "Import Runs: RUN-2K7M, RUN-3K7M, RUN-4K7M"
                ))
    }

    // A successful command must not swallow a malformed successor and lose navigation.
    @Test func controlSuccessorValidatesBeforeReportingSuccess() async throws {
        let service = FakeReports([try report(live: false, status: "completed")])
        let command: ReportCommand = try decode(cancel)
        service.controlOutput.withLock { $0 = ["successor": ["publicId": 42]] }
        await #expect(throws: (any Error).self) {
            try await ReportSlotModel.perform(command.request, form: nil, service: service)
        }
        service.controlOutput.withLock { $0 = ["successor": ["publicId": "RUN-3456"]] }
        let opened = try await ReportSlotModel.perform(command.request, form: nil, service: service)
        #expect(opened == .openedRun("RUN-3456"))
        service.controlOutput.withLock { $0 = ["successor": .null] }
        let outcome = try await ReportSlotModel.perform(command.request, form: nil, service: service)
        guard case .done = outcome else {
            Issue.record("A null successor should finish without navigation")
            return
        }
    }

    @Test("An action with no confirmation acts on the tap and refreshes the report")
    func dismissActsImmediately() async throws {
        let action: ReportCommand = try decode(dismiss)
        let service = FakeReports([try report(live: false, status: "completed")])
        let model = model(service)
        #expect(await model.run(action, confirmed: false) != nil)
        let sent = try #require(service.calls.withLock { $0.findings.first })
        #expect(sent["action"]?.stringValue == "dismiss")
        #expect(sent["reviewedFingerprint"] == nil)
        #expect(service.calls.withLock { $0.reads.count } == 1)
    }

    @Test("A step's Retry failed sends the Run and step it names")
    func retriesOneStep() async throws {
        let retry: ReportCommand = try decode(
            #"""
            {"id": "retry:exif", "label": "Retry failed", "prominent": true, "confirm": null,
             "request": {"kind": "operation", "operation": "run.retryStep", "body": {"runId": "RUN-4K7M", "stepKey": "exif"}}}
            """#)
        let service = FakeReports([try report(live: false, status: "needs_review")])
        let model = model(service)
        #expect(await model.run(retry, confirmed: false) != nil)
        let sent = try #require(service.calls.withLock { $0.stepRetries.first })
        #expect(sent["runId"]?.stringValue == "RUN-4K7M")
        #expect(sent["stepKey"]?.stringValue == "exif")
    }

    @Test("A failed action keeps the server's raw error and does not look done")
    func failedAction() async throws {
        let retry: ReportCommand = try decode(
            #"""
            {"id": "r", "label": "Retry", "prominent": false, "confirm": null,
             "request": {"kind": "operation", "operation": "run.command", "body": {"runId": "RUN-4K7M", "command": "retry", "revision": "rev-1"}}}
            """#)
        let service = FakeReports([try report(live: false, status: "completed")])
        service.controlFails.withLock { $0 = true }
        let model = model(service)
        #expect(await model.run(retry, confirmed: false) == nil)
        #expect(model.actionError == "CONFLICT: Distinctive control failure")
        #expect(model.busyActionID == nil)
    }

    @Test("Polling continues while the run is live and stops once it is not")
    func pollsOnlyWhileLive() async throws {
        let service = FakeReports([
            try report(live: true, rows: [row("a")]),
            try report(live: true, rows: [row("a")]),
            try report(live: false, status: "completed", rows: [row("b")]),
        ])
        let model = model(service, polls: Gate(open: true))
        model.retain()
        await model.pollTask?.waitUnlessCancelled()
        model.release()
        #expect(service.calls.withLock { $0.reads.count } == 3)
        #expect(!model.live)
        #expect(rowIDs(model.presentation) == ["b"])
    }

    @Test("Releasing the last reader stops polling")
    func releaseStopsPolling() async throws {
        let service = FakeReports([try report(live: true, rows: [row("a")])])
        let polls = Gate()
        let model = model(service, polls: polls)
        model.retain()
        model.retain()
        model.release()
        // One reader remains, so polling goes on.
        await polls.arrivals(1)
        polls.release()
        await polls.arrivals(2)
        let polling = model.pollTask
        model.release()
        await polling?.waitUnlessCancelled()
        #expect(service.calls.withLock { $0.reads.count } == 2)
        #expect(polls.arrived == 2)
    }

    @Test("Load more appends the next page's rows under the first page")
    func pagesAReport() async throws {
        let service = FakeReports([
            try report(live: false, status: "completed", rows: [row("call-1")], nextCursor: "c2"),
            try report(live: false, status: "completed", rows: [row("call-2")]),
        ])
        let model = model(service)
        await model.refresh()
        #expect(model.canLoadMore)
        await model.loadMore()
        #expect(rowIDs(model.presentation) == ["call-1", "call-2"])
        #expect(!model.canLoadMore)
        #expect(service.calls.withLock { $0.reads } == ["run.open-work|-", "run.open-work|c2"])
    }

    @Test("A status the screen does not show asks the screen to reload once")
    func staleRecordIsReportedOnce() async throws {
        let service = FakeReports([try report(live: true, status: "paused_auth")])
        let model = model(service, shown: "running")
        var reloads = 0
        model.onRecordStale = { reloads += 1 }
        await model.refresh()
        await model.refresh()
        #expect(reloads == 1)
    }

    @Test("Records blocks keep rows, actions and the next cursor in the presentation")
    func recordsPresentation() throws {
        let page = try report(live: true, rows: [row("a", actions: "[\(cancel)]")], nextCursor: "c")
        let presentation = ReportPresentation(page)
        guard case .records(let records) = presentation.blocks[0] else {
            Issue.record("expected records")
            return
        }
        #expect(records.rows[0].commands.map(\.id) == ["cancel-run"])
        #expect(presentation.live)
        #expect(presentation.nextCursor == "c")
    }

    @Test("Slots sharing a batch make one request per poll, however many sections there are")
    func batchedSlotsShareOneRead() async throws {
        let service = FakeReports([try report(live: false, status: "completed", rows: [row("a")])])
        let batch = ReportBatchModel(id: "RUN-4K7M", service: service)
        let first = ReportSlotModel(
            slot: .runSteps, id: "RUN-4K7M", batch: batch, service: service)
        let second = ReportSlotModel(
            slot: .runImportStats, id: "RUN-4K7M", batch: batch, service: service)
        first.retain()
        second.retain()
        // The completed record is read once and never polled.
        await batch.pollTask?.waitUnlessCancelled()
        #expect(rowIDs(first.presentation) == ["a"])
        #expect(rowIDs(second.presentation) == ["a"])
        #expect(service.calls.withLock { $0.reads } == ["batch:\(RunReportBatch.slots.count)"])
        first.release()
        second.release()
    }

    @Test("A poll never drops pages that were loaded, and load more waits for a read in flight")
    func pollingKeepsLoadedPages() async throws {
        let reads = Gate()
        let service = FakeReports(
            [], reads: reads,
            byCursor: [
                "-": try report(
                    live: false, status: "completed", rows: [row("one")], nextCursor: "c2"),
                "c2": try report(live: false, status: "completed", rows: [row("two")]),
            ])
        let model = model(service)
        reads.release()
        await model.refresh()
        // Asked for while a refresh is in flight: it must still load the page, not no-op.
        let refreshing = Task.immediate { await model.refresh() }
        #expect(model.isLoading)
        let more = Task.immediate { await model.loadMore() }
        reads.open()
        await refreshing.waitUnlessCancelled()
        await more.waitUnlessCancelled()
        #expect(rowIDs(model.presentation) == ["one", "two"])
        // A later refresh keeps the loaded page.
        await model.refresh()
        #expect(rowIDs(model.presentation) == ["one", "two"])
    }

    @Test("An action's refresh waits for a read in flight and reads again")
    func actionRefreshIsNotSwallowed() async throws {
        let action: ReportCommand = try decode(dismiss)
        let reads = Gate()
        let service = FakeReports(
            [
                try report(live: false, status: "completed", rows: [row("stale")]),
                try report(live: false, status: "completed", rows: [row("fresh")]),
            ], reads: reads)
        let model = model(service)
        let poll = Task.immediate { await model.refresh() }
        #expect(model.isLoading)
        let ran = Task.immediate { _ = await model.run(action, confirmed: false) }
        // The action's refresh queues behind the read still held in flight.
        await observe { model.queuedLoads == 1 }
        reads.open()
        await poll.waitUnlessCancelled()
        await ran.waitUnlessCancelled()
        #expect(rowIDs(model.presentation) == ["fresh"])
    }

    @Test("A stopped run polls again once restarted after its status changed")
    func restartResumesPolling() async throws {
        let service = FakeReports([
            try report(live: false, status: "completed", rows: [row("a")]),
            try report(live: true, status: "running", rows: [row("b")]),
            try report(live: true, status: "running", rows: [row("c")]),
            try report(live: false, status: "completed", rows: [row("d")]),
        ])
        let model = model(service, polls: Gate(open: true))
        model.retain()
        await model.pollTask?.waitUnlessCancelled()
        // The stopped record ended the loop after one read.
        #expect(model.pollTask == nil)
        #expect(service.calls.withLock { $0.reads.count } == 1)
        model.restartPolling()
        await model.pollTask?.waitUnlessCancelled()
        #expect(rowIDs(model.presentation) == ["d"])
        model.release()
    }

    @Test("Cancelled slot reads never surface errors while real errors and retries still work")
    func cancelledReadDoesNotSurfaceErrorAndRetainsRetries() async throws {
        let reads = Gate()
        let service = FakeReports(
            [
                try report(live: false, status: "completed", rows: [row("initial")]),
                try report(live: false, status: "completed", rows: [row("retried")]),
            ],
            reads: reads,
            readErrors: [nil, URLError(.cancelled), URLError(.badServerResponse), nil],
            cancellableReads: true)
        let model = ReportSlotModel(
            slot: .runAiUsage, id: "RUN-4K7M", service: service,
            waitForNextPoll: { try await Gate().pass() })

        reads.release()
        await model.refresh()
        #expect(rowIDs(model.presentation) == ["initial"])
        #expect(model.failure == nil)

        // Task cancellation while a read is in flight is ignored and retains the shown report.
        let cancelled = Task { await model.refresh() }
        await reads.arrivals(2)
        cancelled.cancel()
        await cancelled.value
        #expect(model.failure == nil)
        #expect(model.failureError == nil)
        #expect(rowIDs(model.presentation) == ["initial"])

        // Transport-level URLError.cancelled is also ignored.
        reads.release()
        await model.refresh()
        #expect(model.failure == nil)
        #expect(model.failureError == nil)
        #expect(rowIDs(model.presentation) == ["initial"])

        // A real error still surfaces, and a retry clears it and loads the fresh report.
        reads.release()
        await model.refresh()
        #expect(model.failure != nil)
        #expect(model.failureError != nil)

        reads.release()
        await model.refresh()
        #expect(model.failure == nil)
        #expect(model.failureError == nil)
        #expect(rowIDs(model.presentation) == ["retried"])
    }

    @Test("Releasing and re-retaining an unbatched slot during a load keeps the new load clean")
    func releaseAndRetainWhileInFlightLoadsCleanly() async throws {
        let reads = Gate()
        let service = FakeReports(
            [try report(live: false, status: "completed", rows: [row("log-entry")])],
            reads: reads,
            cancellableReads: true)
        let model = ReportSlotModel(
            slot: .runImportDebugLog, id: "RUN-4K7M", service: service,
            waitForNextPoll: { try await Gate().pass() })

        model.retain()
        await reads.arrivals(1)
        model.release()
        model.retain()
        reads.open()
        await model.pollTask?.waitUnlessCancelled()

        #expect(model.failure == nil)
        #expect(model.failureError == nil)
        #expect(rowIDs(model.presentation) == ["log-entry"])
        model.release()
    }

    @Test("A cancelled load more leaves the current pages and error state intact")
    func cancelledLoadMoreDoesNotSurfaceErrorOrAppendPage() async throws {
        let reads = Gate()
        let service = FakeReports(
            [],
            reads: reads,
            byCursor: [
                "-": try report(
                    live: false, status: "completed", rows: [row("one")], nextCursor: "c2"),
                "c2": try report(live: false, status: "completed", rows: [row("two")]),
            ])
        let model = ReportSlotModel(
            slot: .runImportDebugLog, id: "RUN-4K7M", service: service,
            waitForNextPoll: { try await Gate().pass() })

        reads.release()
        await model.refresh()
        #expect(rowIDs(model.presentation) == ["one"])

        // Gate.hold ignores cancellation so the stale page returns after cancellation.
        let paging = Task { await model.loadMore() }
        await reads.arrivals(2)
        paging.cancel()
        reads.open()
        await paging.value

        #expect(model.failure == nil)
        #expect(rowIDs(model.presentation) == ["one"])
        #expect(model.canLoadMore)
    }

    @Test("Cancelled batch reads never surface errors while real errors still retry")
    func cancelledBatchReadDoesNotSurfaceErrorAndRetainsRetries() async throws {
        let reads = Gate()
        let service = FakeReports(
            [try report(live: false, status: "completed", rows: [row("a")])],
            reads: reads,
            readErrors: [URLError(.badServerResponse), nil],
            cancellableReads: true)
        let batch = ReportBatchModel(id: "RUN-4K7M", service: service)

        let cancelled = Task { await batch.refresh() }
        await reads.arrivals(1)
        cancelled.cancel()
        await cancelled.value
        #expect(batch.loadFailure == nil)
        #expect(batch.loadError == nil)
        #expect(!batch.isLoaded)

        reads.release()
        await batch.refresh()
        #expect(batch.loadFailure != nil)
        #expect(batch.loadError != nil)

        reads.release()
        await batch.refresh()
        #expect(batch.loadFailure == nil)
        #expect(batch.isLoaded)
        #expect(rowIDs(batch.presentation(for: .runSteps)) == ["a"])
    }

    @Test("Run report batch derives from Run manifest and splits past REPORT_BATCH_LIMIT (16)")
    func runReportBatchDerivedFromManifestAndSplitsPastLimit() async throws {
        let slots = RunReportBatch.batchableSlots(for: EntityCatalog[.run])
        #expect(!slots.isEmpty)
        #expect(Set(slots).count == slots.count)
        #expect(!slots.contains(.runChanges))
        #expect(!slots.contains(.runAiUsage))
        #expect(!RunReportBatch.contains(.runChanges))
        #expect(!RunReportBatch.contains(.runAiUsage))

        let eighteen: [ReportSlot] = (1...18).map { ReportSlot(rawValue: "run.synthetic-\($0)") }
        let chunks = RunReportBatch.chunked(eighteen)
        #expect(chunks.map(\.count) == [16, 2])

        let service = FakeReports([
            try report(live: false, status: "completed", rows: [row("r1")]),
            try report(live: false, status: "completed", rows: [row("r2")]),
        ])
        let batch = ReportBatchModel(id: "RUN-4K7M", slots: eighteen, service: service)
        await batch.refresh()
        #expect(service.calls.withLock { $0.reads } == ["batch:16", "batch:2"])
        #expect(batch.isLoaded)
        #expect(batch.presentations.count == 18)
        #expect(batch.presentation(for: eighteen[0]) != nil)
        #expect(batch.presentation(for: eighteen[17]) != nil)
    }

    @Test("Paged run.changes loads page two independently and survives a poll")
    func pagedChangesSurvivesPoll() async throws {
        let service = FakeReports(
            [],
            byCursor: [
                "-": try report(
                    live: true, status: "running", rows: [row("change-1")], nextCursor: "page-2"),
                "page-2": try report(
                    live: true, status: "running", rows: [row("change-2")]),
            ])
        // Paged slots never join the batch, so `canLoadMore` stays enabled.
        #expect(!RunReportBatch.contains(.runChanges))
        let model = ReportSlotModel(
            slot: .runChanges, id: "RUN-4K7M", batch: nil, service: service,
            waitForNextPoll: { try await Gate().pass() })
        await model.refresh()
        #expect(model.canLoadMore)
        await model.loadMore()
        #expect(rowIDs(model.presentation) == ["change-1", "change-2"])
        // A poll refreshes page 1 while preserving page 2 underneath.
        await model.refresh()
        #expect(rowIDs(model.presentation) == ["change-1", "change-2"])
    }

    @Test("Screen-held report batch keeps polling after Work slot unmounts")
    func runKeepsProgressingWhenWorkScrolledOff() async throws {
        let polls = Gate()
        let service = FakeReports([
            try report(live: true, status: "running", rows: [row("step-1")]),
            try report(live: false, status: "completed", rows: [row("step-2")]),
        ])
        let batch = ReportBatchModel(
            id: "RUN-4K7M",
            slots: [.runLiveProgress, .runResults],
            service: service,
            waitForNextPoll: { try await polls.pass() }
        )
        // Screen holds the batch; Work mounts and unmounts (scrolls off) while the run is live.
        let screenHold = Task { await batch.hold() }
        defer { screenHold.cancel() }

        let workSlot = ReportSlotModel(
            slot: .runLiveProgress, id: "RUN-4K7M", batch: batch, service: service)
        workSlot.retain()
        await polls.arrivals(1)
        #expect(rowIDs(batch.presentation(for: .runLiveProgress)) == ["step-1"])

        // Scrolling Work off releases the slot reader, but screenHold keeps the batch polling.
        workSlot.release()
        polls.release()
        await batch.pollTask?.waitUnlessCancelled()
        #expect(batch.status == "completed")
        #expect(batch.revision >= 2)
        #expect(rowIDs(batch.presentation(for: .runLiveProgress)) == ["step-2"])
    }

    @Test("Presentation setting stays on the scale it was read with until the reread lands")
    func presentationSettingMatchesLoadedPresentationNotPendingSetting() async throws {
        let reads = Gate()
        let weightAt1x: EntityReportOut = try decode(
            #"""
            {
              "blocks": [{
                "kind": "stats",
                "title": "Totals",
                "figures": [{ "id": "weightGrams", "label": "Weight", "value": 500, "format": "text", "text": "500 g" }]
              }],
              "live": false
            }
            """#)
        let weightAt2x: EntityReportOut = try decode(
            #"""
            {
              "blocks": [{
                "kind": "stats",
                "title": "Totals",
                "figures": [{ "id": "weightGrams", "label": "Weight", "value": 1000, "format": "text", "text": "1,000 g" }]
              }],
              "live": false
            }
            """#)
        let service = FakeReports(
            [weightAt1x, weightAt2x, weightAt2x],
            reads: reads,
            readErrors: [nil, URLError(.badServerResponse), nil])
        let batch = ReportBatchModel(
            id: "RCP-4K7M", slots: [.recipeCostingCoverage], service: service)

        // Initial 1× read lands.
        reads.release()
        await batch.refresh()
        #expect(batch.presentation(for: .recipeCostingCoverage)?.figureValue("weightGrams") == 500)
        #expect(batch.presentationSetting(for: .recipeCostingCoverage) == nil)

        // Member switches to 2× while the 2× read is still in flight (and then fails):
        // the loaded presentation is still 1×, so presentationSetting must remain nil (1×).
        let failedSwitch = Task { await batch.setSetting(ReportSetting(scale: 2.0)) }
        await reads.arrivals(2)
        #expect(batch.setting?.scale == 2.0)
        #expect(batch.presentationSetting(for: .recipeCostingCoverage) == nil)
        reads.release()
        await failedSwitch.value
        #expect(batch.loadFailure != nil)
        #expect(batch.presentation(for: .recipeCostingCoverage)?.figureValue("weightGrams") == 500)
        #expect(batch.presentationSetting(for: .recipeCostingCoverage) == nil)

        // Once the 2× read actually succeeds, presentation and presentationSetting commit together.
        reads.release()
        await batch.refresh()
        #expect(batch.presentation(for: .recipeCostingCoverage)?.figureValue("weightGrams") == 1000)
        #expect(batch.presentationSetting(for: .recipeCostingCoverage)?.scale == 2.0)
    }

    @Test("Concurrent and per-slot batch refreshes coalesce to one read per change")
    func batchRefreshesCoalescePerChange() async throws {
        // Part 1: 6 mounted slots + enclosing page all seeing the same entityMutationRevision
        // produce exactly ONE batch read.
        let idleService = FakeReports([try report(live: false, status: "completed", rows: [row("v1")])])
        let idleBatch = ReportBatchModel(
            id: "RUN-4K7M", slots: [.runSteps, .runResults],
            service: idleService)
        let slots = (0..<6).map { _ in
            ReportSlotModel(
                slot: .runSteps, id: "RUN-4K7M", batch: idleBatch, service: idleService)
        }
        await withTaskGroup(of: Void.self) { group in
            for slot in slots {
                group.addTask { await slot.refresh(forMutationRevision: 7) }
            }
            group.addTask { await idleBatch.refresh(forMutationRevision: 7) }
        }
        #expect(idleService.calls.withLock { $0.reads.count } == 1)

        // A newer mutation revision triggers exactly ONE more read.
        await withTaskGroup(of: Void.self) { group in
            for slot in slots {
                group.addTask { await slot.refresh(forMutationRevision: 8) }
            }
        }
        #expect(idleService.calls.withLock { $0.reads.count } == 2)

        // Part 2: 6 unconditional refreshes arriving while read #1 is in flight coalesce into
        // ONE single follow-up read (2 total, not 7).
        let reads = Gate()
        let busyService = FakeReports(
            [
                try report(live: false, status: "completed", rows: [row("stale")]),
                try report(live: false, status: "completed", rows: [row("fresh")]),
            ],
            reads: reads)
        let busyBatch = ReportBatchModel(
            id: "RUN-4K7M", slots: [.runSteps], service: busyService)
        let first = Task.immediate { await busyBatch.refresh() }
        #expect(busyBatch.isLoading)
        let followers = (0..<6).map { _ in Task.immediate { await busyBatch.refresh() } }
        await observe { busyBatch.queuedLoads == 1 }
        reads.open()
        await first.waitUnlessCancelled()
        for follower in followers { await follower.waitUnlessCancelled() }
        #expect(busyService.calls.withLock { $0.reads.count } == 2)
        #expect(rowIDs(busyBatch.presentation(for: .runSteps)) == ["fresh"])
    }

    @Test("EntityReportManyOut decodes both with and without optional failures")
    func entityReportManyDecodesOptionalFailures() throws {
        let legacyJSON = """
            {"reports":[{"slot":"run.steps","report":{"blocks":[]}}]}
            """
        let legacy = try JSONDecoder().decode(EntityReportManyOut.self, from: Data(legacyJSON.utf8))
        #expect(legacy.reports.count == 1)
        #expect(legacy.failures == nil)

        let partialJSON = """
            {
              "reports":[{"slot":"run.steps","report":{"blocks":[]}}],
              "failures":[{"slot":"run.results","message":"Timed out","sentryEventId":"evt-123"}]
            }
            """
        let partial = try JSONDecoder().decode(EntityReportManyOut.self, from: Data(partialJSON.utf8))
        #expect(partial.reports.count == 1)
        #expect(partial.failures?.count == 1)
        #expect(partial.failures?[0].slot == .runResults)
        #expect(partial.failures?[0].message == "Timed out")
        #expect(partial.failures?[0].sentryEventId == "evt-123")
    }

    @Test("Per-slot batch failure isolates its error and retry while sibling slots keep drawing")
    func perSlotBatchFailureIsolatesErrorAndRetry() async throws {
        let service = FakeReports(
            [
                try report(live: false, status: "completed", rows: [row("healthy")]),
                try report(live: false, status: "completed", rows: [row("recovered")]),
                try report(live: false, status: "completed", rows: [row("updated")]),
            ],
            batchFailures: [
                [.runResults: "Results failed to load"],
                [:],
                [.runResults: "Transient refresh failure"],
            ])
        let batch = ReportBatchModel(
            id: "RUN-4K7M", slots: [.runSteps, .runResults], service: service)
        let stepsSlot = ReportSlotModel(
            slot: .runSteps, id: "RUN-4K7M", batch: batch, service: service)
        let resultsSlot = ReportSlotModel(
            slot: .runResults, id: "RUN-4K7M", batch: batch, service: service)

        await batch.refresh()
        #expect(batch.isLoaded)
        #expect(batch.loadFailure == nil)
        #expect(rowIDs(stepsSlot.presentation) == ["healthy"])
        #expect(stepsSlot.failure == nil)
        #expect(resultsSlot.presentation == nil)
        #expect(resultsSlot.failure == "Results failed to load")
        #expect((resultsSlot.failureError as? ReportSlotFailure)?.slot == .runResults)

        // Retrying only the failed slot re-reads 1 slot, recovers it, and keeps sibling untouched.
        await batch.refresh(slots: [.runResults])
        #expect(service.calls.withLock { $0.reads } == ["batch:2", "batch:1"])
        #expect(rowIDs(stepsSlot.presentation) == ["healthy"])
        #expect(rowIDs(resultsSlot.presentation) == ["recovered"])
        #expect(resultsSlot.failure == nil)

        // A later refresh failure on one slot preserves its previously loaded presentation.
        await batch.refresh()
        #expect(rowIDs(stepsSlot.presentation) == ["updated"])
        #expect(stepsSlot.failure == nil)
        #expect(rowIDs(resultsSlot.presentation) == ["recovered"])
        #expect(resultsSlot.failure == "Transient refresh failure")
    }

    @Test("Slot plan leaves loadOnOpen out of RunReportBatch and splits closed evidence")
    func slotPlanPartitionsEagerClosedEvidenceAndLoadOnOpen() {
        let runPlan = RunReportBatch.slotPlan(for: EntityCatalog[.run])
        #expect(!runPlan.eager.contains(.runImportTimeline))
        #expect(!runPlan.eager.contains(.runDiagnostics))
        #expect(!runPlan.eager.contains(.runImportDebugLog))
        #expect(!runPlan.eager.contains(.runChanges))
        #expect(!runPlan.eager.contains(.runAiUsage))
        #expect(!RunReportBatch.contains(.runImportTimeline))
        #expect(!RunReportBatch.contains(.runDiagnostics))
        #expect(!RunReportBatch.contains(.runImportDebugLog))
        #expect(
            runPlan.onOpening.first { $0.sectionID == "operations" }?.slots == [.runImportTimeline])
        #expect(
            Set(runPlan.onOpening.first { $0.sectionID == "telemetry" }?.slots ?? [])
                == Set([.runDiagnostics, .runImportDebugLog]))

        let productPlan = RunReportBatch.slotPlan(for: EntityCatalog[.product])
        #expect(productPlan.closedEvidence.contains(.productLabels))
        #expect(productPlan.closedEvidence.contains(.productRuns))
        #expect(!productPlan.eager.contains(.productLabels))
        #expect(!productPlan.eager.contains(.productRuns))

        let purchasePlan = RunReportBatch.slotPlan(for: EntityCatalog[.purchase])
        #expect(purchasePlan.closedEvidence.contains(.purchaseRuns))
        #expect(!purchasePlan.eager.contains(.purchaseRuns))
    }

    @Test("Closed evidence batch loads once without polling while closed and skips redundant fetch on open")
    func closedEvidenceDoesNotPollWhileClosed() async throws {
        // Non-live closed evidence: loadOnce reads once; opening via retain skips redundant fetch.
        let staticService = FakeReports([
            try report(live: false, status: "completed", rows: [row("r1")])
        ])
        let staticStore = ReportBatchStore(descriptor: EntityCatalog[.product])
        let aside = try #require(
            staticStore.closedEvidenceBatch(service: staticService, id: "PRD-1"))
        await aside.loadOnce()
        #expect(staticService.calls.withLock { $0.reads.count } == 1)
        #expect(aside.pollTask == nil)
        #expect(aside.onRecordStale == nil)
        aside.retain()
        #expect(aside.pollTask == nil)
        #expect(staticService.calls.withLock { $0.reads.count } == 1)
        aside.release()

        // Even when live, loadOnce never starts polling while closed; opening starts polling and
        // closing stops it.
        let polls = Gate()
        let liveService = FakeReports([
            try report(live: true, status: "running", rows: [row("live-1")]),
            try report(live: false, status: "completed", rows: [row("live-2")]),
        ])
        let liveAside = ReportBatchModel(
            id: "PRD-2", slots: [.productRuns], skipRefreshOnRetainWhenLoaded: true,
            service: liveService, waitForNextPoll: { try await polls.pass() })
        await liveAside.loadOnce()
        #expect(liveAside.live)
        #expect(liveAside.pollTask == nil)
        #expect(liveService.calls.withLock { $0.reads.count } == 1)

        liveAside.retain()
        #expect(liveAside.pollTask != nil)
        await polls.arrivals(1)
        polls.open()
        await liveAside.pollTask?.waitUnlessCancelled()
        #expect(liveService.calls.withLock { $0.reads.count } == 2)
        #expect(rowIDs(liveAside.presentation(for: .productRuns)) == ["live-2"])
        liveAside.release()
    }

    @Test("ReportPresentation.Block.isCutTo caps plain records blocks and keeps special blocks whole")
    func reportBlockIsCutToMatchesWebRule() throws {
        let elevenRows = (1...11).map { row("r\($0)") }
        let tenRows = (1...10).map { row("r\($0)") }

        let plainEleven = ReportPresentation(try report(live: false, rows: elevenRows)).blocks[0]
        let plainTen = ReportPresentation(try report(live: false, rows: tenRows)).blocks[0]
        #expect(plainEleven.isCutTo(6))
        #expect(!plainEleven.isCutTo(nil))
        // Only a handful past the limit: drawn, not held.
        #expect(!plainTen.isCutTo(6))

        // Timeline, filmstrip, disclosure, form, and choice rows stay whole.
        guard case .records(let base) = plainEleven else {
            Issue.record("expected records block")
            return
        }
        var timeline = base
        timeline.timeline = true
        #expect(!ReportPresentation.Block.records(timeline).isCutTo(6))

        var filmstrip = base
        filmstrip.filmstrip = true
        #expect(!ReportPresentation.Block.records(filmstrip).isCutTo(6))

        var disclosed = base
        disclosed.disclosureLabel = "More items"
        #expect(!ReportPresentation.Block.records(disclosed).isCutTo(6))

        let plainRows = (2...11).map {
            #"{"entity":"product","id":"c\#($0)","title":"Row \#($0)","trailing":null}"#
        }.joined(separator: ",")
        let choiceJSON = """
            {"blocks":[{"kind":"records","rows":[{"entity":"product","id":"c1","title":"Row 1","trailing":null,"choice":{"id":"ch1","label":"Pick","required":true,"options":[{"id":"o1","label":"Yes"}]}},\(plainRows)],"empty":"None"}]}
            """
        let withChoice = ReportPresentation(try decode(choiceJSON)).blocks[0]
        #expect(!withChoice.isCutTo(6))

        let noteBlock = ReportPresentation.Block.note("Summary", tone: nil, strong: false)
        #expect(!noteBlock.isCutTo(1))
    }

    @Test("Failed slot carryover never keeps a finished batch live or poisons status/readAt")
    func staleFailedSlotDoesNotKeepBatchLiveOrOverwriteStatus() async throws {
        let service = FakeReports(
            [
                try report(live: true, status: "running", rows: [row("r1")]),
                try report(live: false, status: "completed", rows: [row("r2")]),
                try report(live: false, status: "completed", rows: [row("r3")]),
                try report(live: false, status: "failed", rows: [row("r4")]),
            ],
            batchFailures: [
                [:],
                [.runResults: "Results timed out"],
                [.runResults: "Still timed out"],
                [:],
            ])
        let batch = ReportBatchModel(
            id: "RUN-4K7M", slots: [.runSteps, .runResults], service: service)

        // Initial read: both slots running/live.
        await batch.refresh()
        #expect(batch.live)
        #expect(batch.status == "running")
        #expect(rowIDs(batch.presentation(for: .runResults)) == ["r1"])

        // Full refresh: runSteps finished, runResults failed and keeps its stale r1 on screen.
        await batch.refresh()
        #expect(rowIDs(batch.presentation(for: .runResults)) == ["r1"])
        #expect(!batch.live)
        #expect(batch.status == "completed")
        let completedReadAt = try #require(batch.readAt)

        // Subset retry where every retried slot fails leaves status and readAt untouched.
        await batch.refresh(slots: [.runResults])
        #expect(!batch.live)
        #expect(batch.status == "completed")
        #expect(batch.readAt == completedReadAt)

        // Subset retry where the retried slot succeeds updates status and readAt from that report.
        await batch.refresh(slots: [.runResults])
        #expect(batch.status == "failed")
        #expect(batch.readAt != completedReadAt)
    }

    @Test("Retry after a failed first read restarts one poll loop when the batch becomes live")
    func retryAfterFailedFirstReadRestartsLivePollLoopOnce() async throws {
        let polls = Gate()
        let service = FakeReports(
            [
                try report(live: true, status: "running", rows: [row("retry-live")]),
                try report(live: false, status: "completed", rows: [row("polled-done")]),
            ],
            readErrors: [URLError(.timedOut), nil, nil])
        let batch = ReportBatchModel(
            id: "RUN-4K7M", slots: [.runSteps], service: service,
            waitForNextPoll: { try await polls.pass() })

        // First read fails while watched: pollTask exits because live is false.
        batch.retain()
        await batch.pollTask?.waitUnlessCancelled()
        #expect(batch.loadFailure != nil)
        #expect(batch.pollTask == nil)
        #expect(service.calls.withLock { $0.reads.count } == 1)

        // Retry succeeds with live == true: poll loop restarts (skipInitialRefresh) without
        // immediately issuing a duplicate read, then polls once on the next tick and stops.
        await batch.refresh()
        #expect(batch.live)
        #expect(batch.pollTask != nil)
        #expect(service.calls.withLock { $0.reads.count } == 2)
        await polls.arrivals(1)
        polls.open()
        await batch.pollTask?.waitUnlessCancelled()
        #expect(!batch.live)
        #expect(rowIDs(batch.presentation(for: .runSteps)) == ["polled-done"])
        #expect(service.calls.withLock { $0.reads.count } == 3)
        batch.release()
    }

    @Test("Subset retry transport failure preserves the original error type for expectedOutcome")
    func subsetRetryTransportFailurePreservesOriginalError() async throws {
        let service = FakeReports(
            [try report(live: false, status: "completed", rows: [row("ok")])],
            readErrors: [nil, URLError(.notConnectedToInternet)])
        let batch = ReportBatchModel(
            id: "RUN-4K7M", slots: [.runSteps, .runResults], service: service)
        await batch.refresh()
        await batch.refresh(slots: [.runResults])

        let err = try #require(batch.failure(for: .runResults))
        #expect((err as? URLError)?.code == .notConnectedToInternet)
        #expect(DiagnosticGrouping.isExpected(err))
    }

    @Test("Closed evidence refreshes after a cross-entity mutation and skips open read only when current")
    func closedEvidenceRefreshesAfterCrossEntityMutationAndCatchesUpOnReturn() async throws {
        let mutationRevision = Mutex(1)
        let service = FakeReports([
            try report(live: false, status: "running", rows: [row("run-running")]),
            try report(live: false, status: "cancelled", rows: [row("run-cancelled")]),
            try report(live: false, status: "completed", rows: [row("run-completed")]),
        ])
        let store = ReportBatchStore(descriptor: EntityCatalog[.product])
        store.currentMutationRevision = { mutationRevision.withLock { $0 } }
        let aside = try #require(store.closedEvidenceBatch(service: service, id: "PRD-1"))

        // Initial closed load at revision 1.
        await aside.loadOnce()
        #expect(rowIDs(aside.presentation(for: .productRuns)) == ["run-running"])
        #expect(service.calls.withLock { $0.reads.count } == 1)

        // Opening the fold while still at revision 1 skips a redundant read.
        aside.retain()
        #expect(service.calls.withLock { $0.reads.count } == 1)
        aside.release()

        // Another record type (a Run) mutates -> revision advances to 2.
        // Opening the fold before background refresh lands must NOT skip the stale read.
        mutationRevision.withLock { $0 = 2 }
        aside.retain()
        await aside.pollTask?.waitUnlessCancelled()
        #expect(service.calls.withLock { $0.reads.count } == 2)
        #expect(rowIDs(aside.presentation(for: .productRuns)) == ["run-cancelled"])
        aside.release()

        // Another mutation happens while away -> revision advances to 3.
        // Returning to the page (`loadOnce`) catches up once; opening afterwards skips redundant read.
        mutationRevision.withLock { $0 = 3 }
        await aside.loadOnce()
        #expect(service.calls.withLock { $0.reads.count } == 3)
        #expect(rowIDs(aside.presentation(for: .productRuns)) == ["run-completed"])

        aside.retain()
        #expect(service.calls.withLock { $0.reads.count } == 3)
        aside.release()
    }
}
