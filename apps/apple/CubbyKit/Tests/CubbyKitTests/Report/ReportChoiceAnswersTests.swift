import Foundation
import Synchronization
import Testing

@testable import CubbyKit
@testable import CubbyKitCore

// Failure modes this guards (web's `commitPreparedInput` has the same cases in
// `report-choice.unit.test.ts`): an existing-Product decision with no Product, or an unresolved one
// with a blank reason, counted as answered; the exact suggestion preselected for the person; a
// decision sent under another line's order or line ids; the trade left out; a commit sent without
// the confirmation the server declared, twice, or while incomplete; an answer change that keeps the
// old operation id (the server rejects a replayed id carrying other input); a new Product beside an
// exact-name candidate sent without its Distinct-from Sources, which the commit guard refuses.

private func decode<T: Decodable>(_ json: String) throws -> T {
    try JSONDecoder.cubby().decode(T.self, from: Data(json.utf8))
}

private func choiceJSON(_ id: String, title: String, distinctFrom: [String] = []) -> String {
    let records = distinctFrom.map {
        #"{"entity": "product", "id": "\#($0)", "name": "Same-named \#($0)"}"#
    }
    let evidence = records.isEmpty ? "" : #", "distinctFrom": [\#(records.joined(separator: ", "))]"#
    return #"""
        {"id": "\#(id)", "label": "Product decision for \#(title)", "required": true,
         "options": [
           {"id": "existing", "label": "Use an existing Product",
            "pick": {"entity": "product", "label": "Product for \#(title)"}},
           {"id": "new", "label": "Create a new Product", "hint": "A new Product will use this line."\#(evidence)},
           {"id": "unresolved", "label": "Leave Product unresolved",
            "text": {"label": "Reason for leaving \#(title) unresolved"}},
           {"id": "expense_only", "label": "Record as an expense only"}],
         "suggestions": [
           {"optionId": "existing", "entity": "product", "id": "PRD-4K7M", "name": "Exact thing",
            "label": "Use Exact thing", "subtitle": "Fixture maker", "badges": ["Exact identifier"]}]}
        """#
}

private func lineRow(_ title: String, choice: String? = nil) -> String {
    let choice = choice.map { #","choice": \#($0)"# } ?? ""
    return
        #"{"entity": null, "id": null, "title": "\#(title)", "trailing": "$12.50", "key": "line:\#(title)", "badges": [], "lines": [], "commands": []\#(choice)}"#
}

/// A prepared batch: two Product lines (same stable line id in two orders), one adjustment.
private func preparedReport(
    disabledReason: String? = nil, committedTrade: Bool = true, distinctFrom: [String] = []
) throws -> EntityReportOut {
    let reason = disabledReason.map { #""\#($0)""# } ?? "null"
    let trade =
        committedTrade
        ? #"""
        {"id": "trade", "label": "Trade for imported expenses", "required": true,
         "options": [{"id": "other", "label": "Other"}, {"id": "plumbing", "label": "Plumbing"}]}
        """# : ""
    return try decode(
        #"""
        {"blocks": [{"kind": "records", "empty": "", "rows": [
           \#(lineRow("Item A", choice: choiceJSON("o1/l1", title: "Item A", distinctFrom: distinctFrom))),
           \#(lineRow("Item B", choice: choiceJSON("o2/l1", title: "Item B"))),
           \#(lineRow("Adjustment"))],
         "form": {"choices": [\#(trade)],
                  "note": "Approval imports the prepared orders and expenses.",
                  "noun": "Product decision", "completeText": "All Product decisions reviewed.",
                  "disabledReason": \#(reason), "doneText": "Prepared import approved and committed.",
                  "command": {"id": "commit:prepare-1", "label": "Approve and import",
                              "prominent": true,
                              "confirm": "Import 2 prepared orders (3 lines)? Inventory is not changed.",
                              "request": {"kind": "commit-prepared", "runId": "RUN-4K7M",
                                          "prepareOperationId": "prepare-1", "tradeChoiceId": "trade",
                                          "lines": [
                                            {"choiceId": "o1/l1", "stableOrderId": "o1", "stableLineId": "l1"},
                                            {"choiceId": "o2/l1", "stableOrderId": "o2", "stableLineId": "l1"}]}}}}],
         "live": true, "status": "running"}
        """#)
}

private struct MissingRecords: Error {}

private func recordsBlock(_ presentation: ReportPresentation) -> ReportPresentation.Records? {
    for case .records(let records) in presentation.blocks { return records }
    return nil
}

private func recordsBlock(_ report: EntityReportOut) throws -> ReportPresentation.Records {
    guard let block = recordsBlock(ReportPresentation(report)) else { throw MissingRecords() }
    return block
}

@Suite("Report choice answers")
struct ReportChoiceAnswersTests {
    @Test("A prepared batch parses into per-line choices and one form, with nothing preselected")
    func parses() throws {
        let batch = try recordsBlock(try preparedReport())
        let form = try #require(batch.form)
        #expect(form.noun == "Product decision")
        #expect(form.command.label == "Approve and import")
        #expect(form.choices.map(\.id) == ["trade"])
        let choice = try #require(batch.rows.first?.choice)
        #expect(choice.required)
        #expect(choice.options.map(\.id) == ["existing", "new", "unresolved", "expense_only"])
        #expect(choice.options[0].pick?.entity == "product")
        #expect(choice.options[2].text == "Reason for leaving Item A unresolved")
        #expect(choice.suggestions.first?.badges == ["Exact identifier"])
        #expect(choice.suggestions.first?.optionID == "existing")
        #expect(batch.rows.last?.choice == nil)
        #expect(batch.rowChoices.map(\.id) == ["o1/l1", "o2/l1"])
        // An exact suggestion is only ranked: the person has answered nothing yet.
        let answers = ReportChoiceAnswers()
        #expect(answers.answer(for: "o1/l1") == nil)
        #expect(answers.remaining(in: batch.rowChoices) == 2)
        #expect(!answers.canSubmit(form: form, rowChoices: batch.rowChoices))
    }

    @Test("A pick option needs a record and a text option needs a non-blank reason")
    func completeness() throws {
        let block = try recordsBlock(try preparedReport())
        let choice = try #require(block.rows.first?.choice)
        var answers = ReportChoiceAnswers()
        #expect(!answers.isAnswered(choice))
        answers.choose(choice, optionID: "existing")
        #expect(!answers.isAnswered(choice))
        answers.pick(choice, optionID: "existing", id: "PRD-4K7M")
        #expect(answers.isAnswered(choice))
        answers.choose(choice, optionID: "unresolved")
        #expect(!answers.isAnswered(choice))
        answers.write(choice, text: "   ")
        #expect(!answers.isAnswered(choice))
        answers.write(choice, text: "Cannot tell which")
        #expect(answers.isAnswered(choice))
        answers.choose(choice, optionID: "new")
        #expect(answers.isAnswered(choice))
        answers.choose(choice, optionID: nil)
        #expect(answers.answer(for: choice.id) == nil)
    }

    @Test("The commit body carries each decision under its own order and line, with the trade")
    func commitBody() throws {
        let batch = try recordsBlock(try preparedReport())
        let form = try #require(batch.form)
        let (first, second) = (batch.rowChoices[0], batch.rowChoices[1])
        let trade = form.choices[0]
        var answers = ReportChoiceAnswers()
        #expect(answers.commitInput(for: form) == nil)
        answers.pick(first, optionID: "existing", id: "PRD-4K7M")
        answers.choose(second, optionID: "unresolved")
        answers.write(second, text: "  Cannot tell which  ")
        #expect(answers.commitInput(for: form) == nil)  // no trade yet
        answers.choose(trade, optionID: "plumbing")
        #expect(answers.canSubmit(form: form, rowChoices: batch.rowChoices))

        let input = try #require(answers.commitInput(for: form))
        #expect(input.runId == "RUN-4K7M")
        #expect(input.operationId == answers.operationID)
        #expect(input.prepareOperationId == "prepare-1")
        #expect(input.defaultTrade?.rawValue == "plumbing")
        let sent = try JSONEncoder.cubby().encode(input.resolutions)
        let lines = try JSONDecoder().decode([[String: AnyDecodable]].self, from: sent)
        #expect(lines.map { $0["stableOrderId"]?.string } == ["o1", "o2"])
        #expect(lines.map { $0["stableLineId"]?.string } == ["l1", "l1"])
        let kinds = lines.map { $0["resolution"]?.object?["kind"]?.string }
        #expect(kinds == ["existing", "unresolved"])
        #expect(lines[0]["resolution"]?.object?["productId"]?.string == "PRD-4K7M")
        #expect(lines[1]["resolution"]?.object?["reason"]?.string == "Cannot tell which")
    }

    @Test("An expense-only decision is sent as its own kind, with no Product or reason")
    func expenseOnlyBody() throws {
        let batch = try recordsBlock(try preparedReport())
        let form = try #require(batch.form)
        var answers = ReportChoiceAnswers()
        answers.choose(batch.rowChoices[0], optionID: "expense_only")
        answers.choose(batch.rowChoices[1], optionID: "new")
        answers.choose(form.choices[0], optionID: "plumbing")
        let input = try #require(answers.commitInput(for: form))
        let sent = try JSONEncoder.cubby().encode(input.resolutions)
        let lines = try JSONDecoder().decode([[String: AnyDecodable]].self, from: sent)
        #expect(lines[0]["resolution"]?.object?.keys.sorted() == ["kind"])
        #expect(lines[0]["resolution"]?.object?["kind"]?.string == "expense_only")
    }

    @Test("Creating a new Product beside an exact-name candidate needs a Source for each one")
    func distinctFromRequired() throws {
        let batch = try recordsBlock(try preparedReport(distinctFrom: ["PRD-7Q2W", "PRD-9X3Z"]))
        let form = try #require(batch.form)
        let choice = batch.rowChoices[0]
        var answers = ReportChoiceAnswers()
        answers.choose(choice, optionID: "new")
        answers.choose(batch.rowChoices[1], optionID: "new")
        answers.choose(form.choices[0], optionID: "other")
        // A bare `{kind: "new"}` is refused by the commit guard, so it must not be sendable.
        #expect(!answers.isAnswered(choice))
        #expect(answers.commitInput(for: form) == nil)
        #expect(choice.options[1].distinctFrom.map(\.id) == ["PRD-7Q2W", "PRD-9X3Z"])

        answers.writeSource(
            choice, recordID: "PRD-9X3Z", url: " https://example.com/b ", quote: "  Unscented  ")
        #expect(!answers.isAnswered(choice))
        answers.writeSource(choice, recordID: "PRD-7Q2W", url: "https://example.com/a", quote: "   ")
        #expect(!answers.isAnswered(choice))
        answers.writeSource(
            choice, recordID: "PRD-7Q2W", url: "https://example.com/a", quote: "Family size")
        #expect(answers.isAnswered(choice))

        let input = try #require(answers.commitInput(for: form))
        let sent = try JSONEncoder.cubby().encode(input.resolutions)
        let lines = try JSONDecoder().decode([[String: AnyDecodable]].self, from: sent)
        let resolution = try #require(lines[0]["resolution"]?.object)
        #expect(resolution["kind"]?.string == "new")
        let evidence = try #require(resolution["distinctFrom"]?.array)
        #expect(evidence.map { $0.object?["productId"]?.string } == ["PRD-7Q2W", "PRD-9X3Z"])
        #expect(
            evidence.map { $0.object?["url"]?.string } == ["https://example.com/a", "https://example.com/b"])
        #expect(evidence.map { $0.object?["quote"]?.string } == ["Family size", "Unscented"])
        // A line with no exact-name candidate still sends a bare new decision.
        #expect(lines[1]["resolution"]?.object?.keys.sorted() == ["kind"])

        // Another option drops the Sources, as web does, so returning to "new" asks again.
        answers.choose(choice, optionID: "unresolved")
        #expect(answers.answer(for: choice.id)?.distinctFrom.isEmpty == true)
        answers.choose(choice, optionID: "new")
        #expect(!answers.isAnswered(choice))
    }

    @Test("A Source or reason the commit would reject is answered but not sendable")
    func commitBounds() throws {
        let batch = try recordsBlock(try preparedReport(distinctFrom: ["PRD-7Q2W"]))
        let form = try #require(batch.form)
        let (choice, other) = (batch.rowChoices[0], batch.rowChoices[1])
        var answers = ReportChoiceAnswers()
        answers.choose(choice, optionID: "new")
        answers.choose(other, optionID: "new")
        answers.choose(form.choices[0], optionID: "other")
        func sendable(_ url: String, _ quote: String) -> Bool {
            var copy = answers
            copy.writeSource(choice, recordID: "PRD-7Q2W", url: url, quote: quote)
            #expect(copy.isAnswered(choice))
            let sent = copy.commitInput(for: form) != nil
            #expect(copy.canSubmit(form: form, rowChoices: batch.rowChoices) == sent)
            #expect((copy.unsendableText(form: form, rowChoices: batch.rowChoices) == nil) == sent)
            return sent
        }
        #expect(!sendable("https://", "Family size"))
        #expect(!sendable("example.com/a", "Family size"))
        #expect(!sendable("https://example.com/" + String(repeating: "a", count: 2048), "Family size"))
        #expect(!sendable("https://example.com/a", String(repeating: "q", count: 2001)))
        // Bounds count UTF-16 units, as zod does: 1,000 two-unit characters are 2,000.
        #expect(sendable("https://example.com/a", String(repeating: "😀", count: 1000)))
        #expect(!sendable("https://example.com/a", String(repeating: "😀", count: 1001)))
        #expect(sendable(" https://example.com/a ", "Family size"))
        #expect(sendable("ftp://example.com/a", "Family size"))

        var unsent = answers
        unsent.writeSource(choice, recordID: "PRD-7Q2W", url: "https://", quote: "Family size")
        #expect(
            unsent.unsendableText(form: form, rowChoices: batch.rowChoices)
                == "An answer cannot be sent: a reason is at most 1,000 characters, a Product must be chosen from the picker, and a Source needs a full URL."
        )

        var reasoned = answers
        reasoned.writeSource(
            choice, recordID: "PRD-7Q2W", url: "https://example.com/a", quote: "Family size")
        reasoned.choose(other, optionID: "unresolved")
        reasoned.write(other, text: String(repeating: "r", count: 1001))
        #expect(reasoned.isAnswered(other))
        #expect(reasoned.commitInput(for: form) == nil)
        reasoned.write(other, text: " " + String(repeating: "r", count: 1000) + " ")
        #expect(reasoned.commitInput(for: form) != nil)
    }

    @Test("Source feedback words each field's problem the way web does")
    func sourceFeedback() {
        let fine = ReportChoiceAnswers.sourceFeedback(url: "https://example.com/a", quote: " Family size ")
        #expect(fine.url == nil)
        #expect(fine.quote == nil)
        #expect(fine.quoteLength == "11 of 2,000 characters.")
        // A blank url is only incomplete, not wrong.
        #expect(ReportChoiceAnswers.sourceFeedback(url: "  ", quote: "").url == nil)
        let bad = ReportChoiceAnswers.sourceFeedback(
            url: "https://", quote: String(repeating: "q", count: 2001))
        #expect(bad.url == "Enter a full URL of at most 2,048 characters.")
        #expect(bad.quote == "Shorten the quote to at most 2,000 characters.")
        #expect(bad.quoteLength == "2,001 of 2,000 characters.")
    }

    @Test("Every answer change makes a new operation id; reading the same answers does not")
    func operationIDFollowsAnswers() throws {
        let batch = try recordsBlock(try preparedReport())
        let form = try #require(batch.form)
        var answers = ReportChoiceAnswers()
        let start = answers.operationID
        answers.choose(batch.rowChoices[0], optionID: "new")
        let afterOne = answers.operationID
        #expect(afterOne != start)
        answers.choose(batch.rowChoices[0], optionID: "new")
        _ = answers.commitInput(for: form)
        _ = answers.remaining(in: batch.rowChoices)
        #expect(answers.operationID == afterOne)
        answers.write(batch.rowChoices[0], text: "x")
        #expect(answers.operationID != afterOne)
        let afterWrite = answers.operationID
        answers.write(batch.rowChoices[0], text: "x \n")
        #expect(answers.operationID == afterWrite)
    }

    @Test("The remaining count is worded the way web words it")
    func remainingText() throws {
        let batch = try recordsBlock(try preparedReport())
        let form = try #require(batch.form)
        var answers = ReportChoiceAnswers()
        #expect(
            answers.progressText(form: form, rowChoices: batch.rowChoices)
                == "2 Product decisions remaining. Approval imports the prepared orders and expenses.")
        answers.choose(batch.rowChoices[0], optionID: "new")
        #expect(
            answers.progressText(form: form, rowChoices: batch.rowChoices)
                == "1 Product decision remaining. Approval imports the prepared orders and expenses.")
        answers.choose(batch.rowChoices[1], optionID: "new")
        #expect(
            answers.progressText(form: form, rowChoices: batch.rowChoices)
                == "All Product decisions reviewed. Approval imports the prepared orders and expenses.")
    }
}

private final class FakeCommit: ReportServing {
    let committed = Mutex<[RunCommitPreparedInput]>([])
    let failure: (any Error)?
    init(failure: (any Error)? = nil) { self.failure = failure }
    func report(slot: ReportSlot, id: String, cursor: String?) async throws -> EntityReportOut {
        try preparedReport(
            disabledReason: committed.withLock { $0.isEmpty }
                ? nil : "Prepared import approved and committed.")
    }
    func reports(slots: [ReportSlot], id: String) async throws -> [(ReportSlot, EntityReportOut)] { [] }
    func commitPrepared(_ input: RunCommitPreparedInput) async throws {
        if let failure { throw failure }
        committed.withLock { $0.append(input) }
    }
}

@MainActor
@Suite("Approve prepared orders")
struct ApprovePreparedOrdersTests {
    private func ready() throws -> (form: ReportPresentation.Form, answers: ReportChoiceAnswers) {
        let batch = try recordsBlock(try preparedReport())
        let form = try #require(batch.form)
        var answers = ReportChoiceAnswers()
        answers.choose(batch.rowChoices[0], optionID: "new")
        answers.choose(batch.rowChoices[1], optionID: "new")
        answers.choose(form.choices[0], optionID: "other")
        return (form, answers)
    }

    @Test("Nothing is sent without the declared confirmation, then the exact body once")
    func confirmsThenSends() async throws {
        let (form, answers) = try ready()
        let service = FakeCommit()
        let model = ReportSlotModel(slot: .runImportPreparedOrders, id: "RUN-4K7M", service: service)

        #expect(await model.approve(form, answers: answers, confirmed: false) == nil)
        #expect(service.committed.withLock { $0.isEmpty })
        #expect(model.actionError != nil)

        #expect(
            await model.approve(form, answers: answers, confirmed: true) == .done("Approved and imported."))
        let sent = try #require(service.committed.withLock { $0.first })
        #expect(sent.operationId == answers.operationID)
        #expect(sent.prepareOperationId == "prepare-1")
        #expect(service.committed.withLock { $0.count } == 1)
        // The refreshed report now says it is committed.
        let presentation = try #require(model.presentation)
        let fresh = try #require(recordsBlock(presentation))
        #expect(fresh.form?.disabledReason == "Prepared import approved and committed.")
    }

    @Test("An incomplete form or a form the server disabled sends nothing")
    func refusals() async throws {
        let (form, answers) = try ready()
        let service = FakeCommit()
        let model = ReportSlotModel(slot: .runImportPreparedOrders, id: "RUN-4K7M", service: service)

        #expect(await model.approve(form, answers: ReportChoiceAnswers(), confirmed: true) == nil)
        #expect(model.actionError != nil)

        let blocked = try recordsBlock(
            try preparedReport(disabledReason: "Prepared import approved and committed."))
        let disabled = try #require(blocked.form)
        #expect(await model.approve(disabled, answers: answers, confirmed: true) == nil)
        #expect(model.actionError == "Prepared import approved and committed.")
        #expect(service.committed.withLock { $0.isEmpty })
    }

    @Test("A failed commit keeps the server's raw error and is not reported as done")
    func failure() async throws {
        let (form, answers) = try ready()
        let apiError = CubbyAPIError(
            status: 422, operationID: "run.commitPreparedImport",
            detail: .init(code: "INVALID_RESOLUTION", message: "Distinctive raw server refusal"))
        let service = FakeCommit(failure: apiError)
        let model = ReportSlotModel(slot: .runImportPreparedOrders, id: "RUN-4K7M", service: service)
        #expect(await model.approve(form, answers: answers, confirmed: true) == nil)
        #expect(model.actionError == "INVALID_RESOLUTION: Distinctive raw server refusal")
        #expect(model.actionNotice == nil)
    }
}

/// A JSON value for reading the encoded resolutions without naming the generated anonymous types.
private enum AnyDecodable: Decodable {
    case string(String)
    case object([String: AnyDecodable])
    case array([AnyDecodable])
    case other

    init(from decoder: any Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode([String: AnyDecodable].self) {
            self = .object(value)
        } else if let value = try? container.decode([AnyDecodable].self) {
            self = .array(value)
        } else {
            self = .other
        }
    }

    var string: String? { if case .string(let value) = self { value } else { nil } }
    var object: [String: AnyDecodable]? { if case .object(let value) = self { value } else { nil } }
    var array: [AnyDecodable]? { if case .array(let value) = self { value } else { nil } }
}
