import Foundation
import Testing

@testable import CubbyKit

/// Synthetic questions only: shortcodes and labels are placeholders.
@Suite("Needs you question wire")
struct NeedsYouQuestionWireTests {
    private static func decode(_ json: String) throws -> NeedsYouQuestionWire {
        try JSONDecoder.cubby().decode(NeedsYouQuestionWire.self, from: Data(json.utf8))
    }

    private static let common = """
        "clusterKey":"cluster-a","clusterCount":3,"createdAt":"2027-01-15T08:00:00.000Z",
        "primaryRef":{"entity":"sourceTransactionRecord","id":"STR-0001","label":"Coffee"}
        """

    @Test func triageDecisionExposesUniformFieldsAndAISuggestion() throws {
        let question = try Self.decode(
            """
            {"kind":"triage_decision","id":"NYQ-0001","prompt":"What kind is this?",\(Self.common),
             "secondaryRef":null,
             "aiSuggestion":{"actionId":"transfer","confidence":0.92,"rationale":"Matches a transfer."},
             "actions":[
               {"id":"transfer","kind":"classify_kind","label":"Transfer","standing":false},
               {"id":"dismiss","kind":"dismiss","label":"Dismiss","standing":false}]}
            """)
        #expect(question.id == "NYQ-0001")
        #expect(question.prompt == "What kind is this?")
        #expect(question.clusterKey == "cluster-a")
        #expect(question.clusterCount == 3)
        #expect(question.primaryRef?.id == "STR-0001")
        #expect(question.primaryRef?.displayLabel == "Coffee")
        #expect(question.secondaryRef == nil)
        #expect(question.candidateRefs.isEmpty)
        #expect(question.aiSuggestion?.actionId == "transfer")
        #expect(question.aiSuggestion?.confidence == 0.92)
        #expect(question.kindLabel == "Triage")
        #expect(!question.isDuplicateOrConflict)
        #expect(question.clusterActions.map(\.id) == ["transfer", "dismiss"])
    }

    @Test func duplicatePrefersCandidateListAndBulkAppliesOnlyUniformAnswers() throws {
        let question = try Self.decode(
            """
            {"kind":"duplicate_or_conflict","id":"NYQ-0002","prompt":"Same charge?",\(Self.common),
             "secondaryRef":{"entity":"sourceTransactionRecord","id":"STR-0002"},
             "candidateRefs":[
               {"entity":"sourceTransactionRecord","id":"STR-0002"},
               {"entity":"sourceTransactionRecord","id":"STR-0003"}],
             "actions":[
               {"id":"merge","kind":"merge_same","label":"Same record","standing":false},
               {"id":"keep","kind":"keep_distinct","label":"Keep apart","standing":false},
               {"id":"dismiss","kind":"dismiss","label":"Dismiss","standing":false}]}
            """)
        #expect(question.isDuplicateOrConflict)
        #expect(question.secondaryRef?.id == "STR-0002")
        #expect(question.candidateRefs.map(\.id) == ["STR-0002", "STR-0003"])
        #expect(question.aiSuggestion == nil)
        #expect(question.actions.count == 3)
        #expect(question.clusterActions.map(\.id) == ["keep", "dismiss"])
    }

    @Test func duplicateWithoutCandidateListFallsBackToSecondary() throws {
        let question = try Self.decode(
            """
            {"kind":"duplicate_or_conflict","id":"NYQ-0003","prompt":"Same charge?",\(Self.common),
             "secondaryRef":{"entity":"sourceTransactionRecord","id":"STR-0004"},
             "actions":[]}
            """)
        #expect(question.candidateRefs.map(\.id) == ["STR-0004"])
    }

    @Test func answerLabelsNameComparedRecordsInsteadOfTheirCodes() throws {
        let question = try Self.decode(
            """
            {"kind":"duplicate_or_conflict","id":"NYQ-0005","prompt":"Same charge?",\(Self.common),
             "secondaryRef":null,
             "candidateRefs":[
               {"entity":"purchase","id":"PUR-0002"},
               {"entity":"purchase","id":"PUR-0003"}],
             "actions":[
               {"id":"match","kind":"merge_same","label":"Matches PUR-0002","standing":false},
               {"id":"keep","kind":"keep_distinct","label":"Different from PUR-0003","standing":false}]}
            """)
        let match = question.actions[0]
        let keep = question.actions[1]
        let names = ["PUR-0002": "Corner Cafe", "PUR-0003": "Bookshop"]
        #expect(question.label(for: match) { names[$0.id] } == "Matches Corner Cafe")
        // A name still loading leaves the code; a name two records share keeps the code beside it.
        #expect(question.label(for: match) { _ in nil } == "Matches PUR-0002")
        #expect(
            question.label(for: keep) { _ in "Corner Cafe" } == "Different from Corner Cafe · PUR-0003")
        #expect(question.clusterLabel(for: keep) == "Different from the compared purchase")
    }

    @Test func unknownKindReadsAsEmpty() throws {
        let question = try Self.decode(#"{"kind":"something_new","id":"NYQ-0004"}"#)
        #expect(question.id == nil)
        #expect(question.actions.isEmpty)
        #expect(question.clusterActions.isEmpty)
        #expect(question.kindLabel == "Question")
    }
}
