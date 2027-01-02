import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitWorkflows

/// Synthetic questions only: shortcodes and labels are placeholders.
@Suite("Needs you question wire")
struct NeedsYouQuestionWireTests {
    private static func decode(_ json: String) throws -> NeedsYouQuestionWire {
        try JSONDecoder.cubby().decode(NeedsYouQuestionWire.self, from: Data(json.utf8))
    }

    private static let commonFields = """
        "clusterKey":"cluster-a","clusterCount":3,"createdAt":"2027-01-15T08:00:00.000Z",
        "primaryRef":{"entity":"sourceTransactionRecord","id":"STR-0001","label":"Coffee"}
        """

    private static func common(urgency: String) -> String {
        #"\#(commonFields),"urgency":"\#(urgency)""#
    }

    @Test func triageDecisionExposesUniformFieldsAndAISuggestion() throws {
        let question = try Self.decode(
            """
            {"kind":"triage_decision","id":"NYQ-0001","prompt":"What kind is this?",\(Self.common(urgency: "missing_fact")),
             "secondaryRef":null,
             "aiSuggestion":{"actionId":"transfer","confidence":0.92,"rationale":"Matches a transfer."},
             "actions":[
               {"id":"transfer","kind":"classify_kind","label":"Transfer","standing":false},
               {"id":"dismiss","kind":"dismiss","label":"Dismiss","standing":false}]}
            """)
        #expect(question.id == "NYQ-0001")
        #expect(question.common?.id == "NYQ-0001")
        #expect(question.common?.actions.map(\.id) == ["transfer", "dismiss"])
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
        #expect(question.urgency == .missingFact)
        #expect(!question.isAlert)
        #expect(question.missingFact == nil)
        #expect(question.anomaly == nil)
    }

    @Test func duplicatePrefersCandidateListAndBulkAppliesOnlyUniformAnswers() throws {
        let question = try Self.decode(
            """
            {"kind":"duplicate_or_conflict","id":"NYQ-0002","prompt":"Same charge?",\(Self.common(urgency: "missing_fact")),
             "secondaryRef":{"entity":"sourceTransactionRecord","id":"STR-0002"},
             "candidateRefs":[
               {"entity":"sourceTransactionRecord","id":"STR-0002"},
               {"entity":"sourceTransactionRecord","id":"STR-0003"}],
             "actions":[
               {"id":"merge","kind":"merge_same","label":"Same record","standing":false},
               {"id":"upload","kind":"upload_evidence","label":"Upload receipt","standing":false},
               {"id":"keep","kind":"keep_distinct","label":"Keep apart","standing":false},
               {"id":"dismiss","kind":"dismiss","label":"Dismiss","standing":false}]}
            """)
        #expect(question.isDuplicateOrConflict)
        #expect(question.secondaryRef?.id == "STR-0002")
        #expect(question.candidateRefs.map(\.id) == ["STR-0002", "STR-0003"])
        #expect(question.aiSuggestion == nil)
        #expect(question.actions.count == 4)
        #expect(question.clusterActions.map(\.id) == ["keep", "dismiss"])
    }

    @Test func repairQuestionTakesNoGroupAnswer() throws {
        let repair = try Self.decode(
            """
            {"kind":"triage_decision","id":"NYQ-0011","prompt":"Which order?",\(Self.common(urgency: "missing_fact")),
             "reason":"Two match","secondaryRef":null,
             "actions":[
               {"id":"one","kind":"repair_choice","label":"This one","standing":false},
               {"id":"dismiss","kind":"dismiss","label":"Dismiss","standing":false}]}
            """)
        #expect(repair.actions.map(\.kind) == [.repairChoice, .dismiss])
        #expect(repair.clusterActions.isEmpty)

        let ordinary = try Self.decode(
            """
            {"kind":"triage_decision","id":"NYQ-0012","prompt":"Classify?",\(Self.common(urgency: "missing_fact")),
             "secondaryRef":null,
             "actions":[
               {"id":"dismiss","kind":"dismiss","label":"Dismiss","standing":false}]}
            """)
        #expect(ordinary.clusterActions.map(\.id) == ["dismiss"])
    }

    @Test func duplicateWithoutCandidateListFallsBackToSecondary() throws {
        let question = try Self.decode(
            """
            {"kind":"duplicate_or_conflict","id":"NYQ-0003","prompt":"Same charge?",\(Self.common(urgency: "missing_fact")),
             "secondaryRef":{"entity":"sourceTransactionRecord","id":"STR-0004"},
             "actions":[]}
            """)
        #expect(question.candidateRefs.map(\.id) == ["STR-0004"])
    }

    @Test func answerLabelsNameComparedRecordsInsteadOfTheirCodes() throws {
        let question = try Self.decode(
            """
            {"kind":"duplicate_or_conflict","id":"NYQ-0005","prompt":"Same charge?",\(Self.common(urgency: "missing_fact")),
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

    @Test func namesDoNotReplaceOtherTokensOrIdentifierPrefixes() throws {
        let question = try Self.decode(
            """
            {"kind":"duplicate_or_conflict","id":"NYQ-0005","prompt":"Same?",\(Self.common(urgency: "missing_fact")),
             "secondaryRef":null,
             "candidateRefs":[{"entity":"purchase","id":"PUR-0001"}, {"entity":"purchase","id":"PUR-0002"}],
             "actions":[{"id":"match","kind":"merge_same","label":"PUR-0001 and PUR-0002 and PUR-00010","standing":false}]}
            """)
        let names = ["PUR-0001": "PUR-0002 Supplies", "PUR-0002": "Other Store"]
        let action = try #require(question.actions.first)
        #expect(
            question.label(for: action) { names[$0.id] } == "PUR-0002 Supplies and Other Store and PUR-00010")
        #expect(
            question.clusterLabel(for: action)
                == "the compared purchase and the compared purchase and PUR-00010")
    }

    @Test func aSelectionStandsUntilTheQuestionOrItsAnswersChange() throws {
        func question(prompt: String = "What kind is this?", count: Int = 3, action: String = "transfer")
            throws -> NeedsYouQuestionWire
        {
            try Self.decode(
                """
                {"kind":"triage_decision","id":"NYQ-0010","prompt":"\(prompt)",
                 "clusterKey":"cluster-a","clusterCount":\(count),"urgency":"missing_fact",
                 "createdAt":"2027-01-15T08:00:00.000Z","secondaryRef":null,
                 "primaryRef":{"entity":"sourceTransactionRecord","id":"STR-0001"},
                 "actions":[{"id":"\(action)","kind":"classify_kind","label":"Transfer","standing":false}]}
                """)
        }
        let original = try question()
        #expect(try question(count: 2).asksTheSame(as: original))
        #expect(try !question(prompt: "Is this a refund?").asksTheSame(as: original))
        #expect(try !question(action: "refund").asksTheSame(as: original))
    }

    @Test func unknownKindReadsAsEmpty() throws {
        let question = try Self.decode(#"{"kind":"something_new","id":"NYQ-0004"}"#)
        #expect(question.id == nil)
        #expect(question.actions.isEmpty)
        #expect(question.clusterActions.isEmpty)
        #expect(question.kindLabel == "Question")
    }

    @Test func worldAnomalyIsAnAlertWhoseClusterAnswersAreAcknowledgeOrDismiss() throws {
        let question = try Self.decode(
            """
            {"kind":"world_anomaly","id":"NYQ-0005","prompt":"Two identical charges",\(Self.common(urgency: "alert")),
             "secondaryRef":null,
             "anomaly":{"code":"merchant_double_bill","summary":"Two $42.00 charges on one day.","amountMinor":4200},
             "actions":[
               {"id":"ack","kind":"acknowledge_alert","label":"Acknowledge","standing":false},
               {"id":"evidence","kind":"upload_evidence","label":"Upload receipt","standing":false},
               {"id":"dismiss","kind":"dismiss","label":"Dismiss","standing":false}]}
            """)
        #expect(question.kindLabel == "Alert")
        #expect(question.urgency == .alert)
        #expect(question.isAlert)
        #expect(question.anomaly?.code == .merchantDoubleBill)
        #expect(question.anomaly?.codeLabel == "Double bill")
        #expect(question.anomaly?.summary == "Two $42.00 charges on one day.")
        #expect(question.anomaly?.amountMinorValue == 4200)
        #expect(question.actions.map(\.kind) == [.acknowledgeAlert, .uploadEvidence, .dismiss])
        #expect(question.clusterActions.map(\.id) == ["ack", "dismiss"])
    }

    @Test func missingFactCarriesItsPayloadAndSuggestedDrop() throws {
        let question = try Self.decode(
            """
            {"kind":"triage_decision","id":"NYQ-0006","prompt":"Who was this paid to?",\(Self.common(urgency: "missing_fact")),
             "secondaryRef":null,
             "missingFact":{"fact":"Payee of a memo-less transfer","searchesTried":["email","orders"],
               "supplier":"document","unblocksCount":7,"materialityMinor":62000,
               "suggestedDrop":"Payment-app CSV export"},
             "actions":[
               {"id":"upload","kind":"upload_evidence","label":"Upload export","standing":false}]}
            """)
        let fact = try #require(question.missingFact)
        #expect(fact.fact == "Payee of a memo-less transfer")
        #expect(fact.searchesTried == ["email", "orders"])
        #expect(fact.supplier == .document)
        #expect(fact.supplierLabel == "a document")
        #expect(fact.unblocksCount == 7)
        #expect(fact.materialityMinor == 62000)
        #expect(fact.suggestedDropText == "Payment-app CSV export")
        #expect(!question.isAlert)
        #expect(question.actions.first?.kind == .uploadEvidence)
    }

    @Test func missingFactWithoutSuggestedDropReadsNil() throws {
        let question = try Self.decode(
            """
            {"kind":"triage_decision","id":"NYQ-0007","prompt":"Check memo?",\(Self.common(urgency: "missing_fact")),
             "secondaryRef":null,
             "missingFact":{"fact":"Blank check payee","searchesTried":[],"supplier":"member",
               "unblocksCount":1,"materialityMinor":30000,"suggestedDrop":null},
             "actions":[]}
            """)
        #expect(question.missingFact?.suggestedDropText == nil)
        #expect(question.missingFact?.supplierLabel == "you")
    }

    @Test func listResponseSplitsBandsAndBadgesOnlyAlerts() throws {
        let alert = """
            {"kind":"world_anomaly","id":"NYQ-0008","prompt":"New merchant",\(Self.common(urgency: "alert")),
             "secondaryRef":null,"actions":[]}
            """
        let quiet = """
            {"kind":"triage_decision","id":"NYQ-0009","prompt":"Payee?",\(Self.common(urgency: "missing_fact")),
             "secondaryRef":null,"actions":[]}
            """
        let json = """
            {"totalCount":12,"alertCount":2,"missingFactCount":10,"clusterCount":2,
             "items":[\(alert),\(quiet)],
             "groups":[
               {"clusterKey":"anomaly-a","kind":"world_anomaly","urgency":"alert","count":2,"sample":\(alert)},
               {"clusterKey":"fact-a","kind":"triage_decision","urgency":"missing_fact","count":10,"sample":\(quiet)}]}
            """
        let page = try JSONDecoder.cubby().decode(NeedsYouListResponse.self, from: Data(json.utf8))
        #expect(page.alertCount == 2)
        #expect(page.missingFactCount == 10)
        #expect(page.badgeCount == 2)
        #expect(page.groups[0].isAlert)
        #expect(page.groups[0].kind == .worldAnomaly)
        #expect(!page.groups[1].isAlert)
    }

    @Test func vendorSenderDecodesAndRequiresPerCardConfirmation() throws {
        let question = try Self.decode(
            """
            {"kind":"vendor_sender","id":"NYQ-0020",
             "prompt":"Confirm from@notifications.synth-sport.example as a sender for Synthetic Sporting Goods?",
             "clusterKey":"vendor_sender","clusterCount":2,"urgency":"missing_fact",
             "createdAt":"2027-01-15T08:00:00.000Z",
             "primaryRef":{"entity":"email","id":"EML-0001","label":"Order #1001"},
             "secondaryRef":{"entity":"vendor","id":"VEN-0001","label":"Synthetic Sporting Goods"},
             "senderAddress":"from@notifications.synth-sport.example",
             "actions":[
               {"id":"confirm_vendor_sender:v1","kind":"confirm_vendor_sender","label":"Confirm sender for Synthetic Sporting Goods","standing":true},
               {"id":"dismiss_vendor_sender:v1","kind":"dismiss","label":"Not this vendor","standing":false}]}
            """)
        #expect(question.id == "NYQ-0020")
        #expect(question.kindLabel == "Confirm sender")
        #expect(!question.isDuplicateOrConflict)
        #expect(question.primaryRef?.id == "EML-0001")
        #expect(question.secondaryRef?.id == "VEN-0001")
        #expect(question.secondaryRef?.displayLabel == "Synthetic Sporting Goods")
        #expect(question.senderAddress == "from@notifications.synth-sport.example")
        #expect(question.actions.map(\.kind) == [.confirmVendorSender, .dismiss])
        #expect(question.clusterActions.isEmpty)

        let differentSender = try Self.decode(
            """
            {"kind":"vendor_sender","id":"NYQ-0020",
             "prompt":"Confirm from@notifications.synth-sport.example as a sender for Synthetic Sporting Goods?",
             "clusterKey":"vendor_sender","clusterCount":2,"urgency":"missing_fact",
             "createdAt":"2027-01-15T08:00:00.000Z",
             "primaryRef":{"entity":"email","id":"EML-0001","label":"Order #1001"},
             "secondaryRef":{"entity":"vendor","id":"VEN-0001","label":"Synthetic Sporting Goods"},
             "senderAddress":"other@notifications.synth-sport.example",
             "actions":[
               {"id":"confirm_vendor_sender:v1","kind":"confirm_vendor_sender","label":"Confirm sender for Synthetic Sporting Goods","standing":true},
               {"id":"dismiss_vendor_sender:v1","kind":"dismiss","label":"Not this vendor","standing":false}]}
            """)
        #expect(!question.asksTheSame(as: differentSender))
    }
}
