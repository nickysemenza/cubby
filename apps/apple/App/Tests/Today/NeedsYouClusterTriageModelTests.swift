import CubbyKit
import Foundation
import Synchronization
import Testing

@testable import Cubby
@testable import CubbyAppCore

private typealias TriageStub = StubURLProtocol<NeedsYouClusterTriageModelTests>

/// Synthetic questions only: ids and labels are placeholders.
@MainActor
@Suite("Needs you cluster triage", .serialized)
struct NeedsYouClusterTriageModelTests {
    @Test func groupAnswerSendsOnlyTheSelectedQuestions() async throws {
        let answered = Mutex(false)
        let sent = Mutex<[JSONValue]>([])
        defer { TriageStub.handler.withLock { $0 = nil } }
        TriageStub.handler.withLock { handler in
            handler = { request in
                guard let input = StubNetworking.operationInput(of: request) else {
                    return (500, Self.failure)
                }
                if request.url?.path == "/api/operations/machinery.decideCluster" {
                    sent.withLock { $0.append(input) }
                    answered.withLock { $0 = true }
                    return (200, Data(#"{"applied":2,"skipped":0,"remaining":49,"ruleShortcode":null}"#.utf8))
                }
                guard input["domain"] == .string("finance") else { return (500, Self.failure) }
                return answered.withLock { $0 }
                    ? (200, Self.page([Self.question("b")], open: 49))
                    : (200, Self.page(["a", "b", "c"].map { Self.question($0) }, open: 51))
            }
        }
        let model = NeedsYouClusterTriageModel(
            clusterKey: "cluster-a", domain: .finance, client: try makeClient())
        await model.load()
        #expect(model.openCount == 51)

        let dining = try #require(model.cards.first?.question.actions.first)
        // Nothing selected: no answer is offered and nothing is sent.
        #expect(model.groupAction == nil)
        #expect(await !model.answerSelected(with: dining, saveAsStandingRule: false, ruleLabel: nil))
        #expect(sent.withLock { $0.isEmpty })

        model.toggleSelection(model.cards[0])
        model.toggleSelection(model.cards[2])
        model.chosenActionID = "dining"
        let action = try #require(model.groupAction)
        #expect(await model.answerSelected(with: action, saveAsStandingRule: false, ruleLabel: nil))

        let input = try #require(sent.withLock { $0.first })
        #expect(input["questionIds"] == .array([.string("a"), .string("c")]))
        #expect(input["domain"] == .string("finance"))
        #expect(input["saveAsStandingRule"] == nil)
        #expect(model.selection.isEmpty)
        #expect(model.cards.map(\.id) == ["b"])
        #expect(model.currentID == "b")
        #expect(model.openCount == 49)
        #expect(model.notice == .init(text: "Answered 2 questions. 49 still open."))
    }

    @Test func refusalReloadsAndDropsOnlyTheChangedQuestionsFromTheSelection() async throws {
        let refused = Mutex(false)
        defer { TriageStub.handler.withLock { $0 = nil } }
        TriageStub.handler.withLock { handler in
            handler = { request in
                if request.url?.path == "/api/operations/machinery.decideCluster" {
                    refused.withLock { $0 = true }
                    return (409, Self.failure)
                }
                return refused.withLock { $0 }
                    ? (
                        200,
                        Self.page(
                            [Self.question("a", prompt: "Is this a refund?"), Self.question("b")], open: 2)
                    )
                    : (200, Self.page(["a", "b", "c"].map { Self.question($0) }, open: 3))
            }
        }
        let model = NeedsYouClusterTriageModel(clusterKey: "cluster-a", client: try makeClient())
        await model.load()
        let dining = try #require(model.cards.first?.question.actions.first)
        model.selectPage()
        #expect(model.selection == ["a", "b", "c"])

        #expect(await !model.answerSelected(with: dining, saveAsStandingRule: false, ruleLabel: nil))
        #expect(model.actionError != nil)
        #expect(model.cards.map(\.id) == ["a", "b"])
        #expect(model.selection == ["b"])
    }

    @Test func groupOffersOnlyAnswersEverySelectedQuestionShares() async throws {
        defer { TriageStub.handler.withLock { $0 = nil } }
        TriageStub.handler.withLock { handler in
            handler = { _ in
                (
                    200,
                    Self.page(
                        [
                            Self.question("a"), Self.question("b", actions: ["travel", "dining"]),
                            Self.question("c", actions: ["fuel"]), Self.question("d", actions: []),
                        ], open: 4)
                )
            }
        }
        let model = NeedsYouClusterTriageModel(clusterKey: "cluster-a", client: try makeClient())
        await model.load()
        model.toggleSelection(model.cards[0])
        model.toggleSelection(model.cards[1])
        #expect(model.sharedActions.map(\.id) == ["dining"])
        // No default without an AI pick or an alert: the member chooses.
        #expect(model.groupAction == nil)

        model.chosenActionID = "dining"
        #expect(model.groupAction?.id == "dining")
        model.toggleSelection(model.cards[2])
        #expect(model.sharedActions.isEmpty)
        #expect(model.groupAction == nil)

        // A question with no group answer can't join the selection.
        model.toggleSelection(model.cards[3])
        #expect(model.selection == ["a", "b", "c"])
    }

    @Test func aRuleIsChosenAgainWhenTheSelectionOrAnswerChanges() async throws {
        let cluster = Cluster(["a", "b", "c"])
        defer { TriageStub.handler.withLock { $0 = nil } }
        TriageStub.handler.withLock { $0 = { cluster.respond(to: $0) } }
        let model = NeedsYouClusterTriageModel(clusterKey: "cluster-a", client: try makeClient())
        await model.load()
        func chooseRule() {
            model.saveAsRule = true
            model.ruleLabel = "Lunches"
        }
        model.toggleSelection(model.cards[0])
        model.chosenActionID = "dining"

        chooseRule()
        // Reading the same questions again changes nothing.
        await model.load()
        #expect(model.saveAsRule)
        #expect(model.ruleLabel == "Lunches")

        model.toggleSelection(model.cards[1])
        #expect(!model.saveAsRule)
        #expect(model.ruleLabel.isEmpty)

        chooseRule()
        model.chosenActionID = "fuel"
        #expect(!model.saveAsRule)
        #expect(model.ruleLabel.isEmpty)

        // A selected question closing elsewhere also changes the selection.
        chooseRule()
        cluster.open.withLock { $0.removeAll { $0 == "b" } }
        await model.load()
        #expect(model.selection == ["a"])
        #expect(!model.saveAsRule)
        #expect(model.ruleLabel.isEmpty)
    }

    @Test func webHandoffKeepsTheDomain() throws {
        let client = try makeClient()
        #expect(
            NeedsYouClusterTriageModel(clusterKey: "cluster-a", domain: .finance, client: client).webQuery
                == ["cluster": "cluster-a", "domain": "finance"])
        #expect(
            NeedsYouClusterTriageModel(clusterKey: "cluster-a", client: client).webQuery
                == ["cluster": "cluster-a"])
    }

    @Test func pagesCoverEveryQuestionAndTheSelectionStaysOnOnePage() async throws {
        let cluster = Cluster((0..<120).map { "q\($0)" })
        defer { TriageStub.handler.withLock { $0 = nil } }
        TriageStub.handler.withLock { $0 = { cluster.respond(to: $0) } }
        let model = NeedsYouClusterTriageModel(clusterKey: "cluster-a", client: try makeClient())
        await model.load()
        #expect(model.pageRange == "1–50 of 120")
        #expect(!model.hasPreviousPage)

        // A failed turn leaves the page and its selection alone; Retry repeats the turn.
        model.selectPage()
        #expect(model.selection.count == 50)
        cluster.isFailing.withLock { $0 = true }
        await model.turnPage(forward: true)
        #expect(model.loadError != nil)
        #expect(model.currentID == "q0")
        #expect(model.selection.count == 50)
        cluster.isFailing.withLock { $0 = false }
        await model.retryLoad()
        #expect(model.loadError == nil)
        #expect(model.pageRange == "51–100 of 120")
        #expect(model.currentID == "q50")
        #expect(model.selection.isEmpty)

        // The 51st question can be answered, and only it is sent.
        model.toggleSelection(model.cards[0])
        let dining = try #require(model.cards.first?.question.actions.first)
        #expect(await model.answerSelected(with: dining, saveAsStandingRule: false, ruleLabel: nil))
        #expect(cluster.answers.withLock { $0.first }?["questionIds"] == .array([.string("q50")]))
        #expect(model.cards.first?.id == "q51")
        #expect(model.pageRange == "51–100 of 119")

        await model.turnPage(forward: true)
        #expect(model.cards.map(\.id) == (101..<120).map { "q\($0)" })
        #expect(!model.hasNextPage)
        await model.turnPage(forward: false)
        #expect(model.cards.first?.id == "q51")
    }

    @Test func questionsClosedElsewhereNeverHideLaterOnes() async throws {
        let cluster = Cluster((0..<120).map { "q\($0)" })
        defer { TriageStub.handler.withLock { $0 = nil } }
        TriageStub.handler.withLock { $0 = { cluster.respond(to: $0) } }
        let model = NeedsYouClusterTriageModel(clusterKey: "cluster-a", client: try makeClient())
        await model.load()

        // Answering here and closing ten elsewhere both move the second page up.
        let dining = try #require(model.current?.question.actions.first)
        await model.decide(try #require(model.current), action: dining, label: "Dining")
        #expect(model.pageRange == "1–49 of 119")
        let closed = (1...10).map { "q\($0)" }
        cluster.open.withLock { $0.removeAll { closed.contains($0) } }
        await model.turnPage(forward: true)
        #expect(model.cards.first?.id == "q50")
        #expect(model.pageRange == "40–89 of 109")

        // The page is gone: start over from the first.
        cluster.open.withLock { $0 = ["q3"] }
        await model.load()
        #expect(model.cards.map(\.id) == ["q3"])
        #expect(!model.hasOtherPages)
    }

    @Test func skippedQuestionsAreReportedAsUnchanged() async throws {
        let cluster = Cluster(["a", "b", "c"])
        defer { TriageStub.handler.withLock { $0 = nil } }
        TriageStub.handler.withLock { $0 = { cluster.respond(to: $0) } }
        let model = NeedsYouClusterTriageModel(clusterKey: "cluster-a", client: try makeClient())
        await model.load()
        let dining = try #require(model.cards.first?.question.actions.first)
        model.toggleSelection(model.cards[0])
        model.toggleSelection(model.cards[1])
        cluster.open.withLock { $0.removeAll { $0 == "b" } }
        #expect(await model.answerSelected(with: dining, saveAsStandingRule: false, ruleLabel: nil))
        #expect(model.notice?.isPartial == true)
        #expect(
            model.notice?.text
                == "Answered 1 question. 1 question skipped: already closed, changed or unable to take this answer. 1 still open."
        )
        #expect(model.cards.map(\.id) == ["c"])
    }

    @Test func answeringMovesToTheNextOpenQuestionAndKeepsTheRestSelected() async throws {
        let decidedIDs = Mutex<[String]>([])
        defer { TriageStub.handler.withLock { $0 = nil } }
        TriageStub.handler.withLock { handler in
            handler = { request in
                if request.url?.path == "/api/operations/machinery.decide" {
                    let id = StubNetworking.operationInput(of: request)?["questionId"]?.stringValue ?? ""
                    decidedIDs.withLock { $0.append(id) }
                    return (200, Data(#"{"questionId":"\#(id)","actionId":"dining"}"#.utf8))
                }
                return (200, Self.page(["a", "b", "c"].map { Self.question($0) }, open: 3))
            }
        }
        let model = NeedsYouClusterTriageModel(clusterKey: "cluster-a", client: try makeClient())
        await model.load()
        #expect(model.currentID == "a")
        let dining = try #require(model.current?.question.actions.first)
        model.selectPage()
        model.step(by: 1)
        await model.decide(try #require(model.current), action: dining, label: "Dining")
        #expect(model.currentID == "c")
        #expect(model.selection == ["a", "c"])
        #expect(!model.canStep(by: 1))

        await model.decide(try #require(model.current), action: dining, label: "Dining")
        #expect(model.currentID == "a")
        #expect(decidedIDs.withLock { $0 } == ["b", "c"])
    }

    /// Answers reads and writes from one live list of open questions, as the server would.
    nonisolated private final class Cluster: Sendable {
        let open: Mutex<[String]>
        let isFailing = Mutex(false)
        /// Every group answer received.
        let answers = Mutex<[JSONValue]>([])

        init(_ open: [String]) { self.open = Mutex(open) }

        func respond(to request: URLRequest) -> (Int, Data) {
            guard !isFailing.withLock({ $0 }), let input = StubNetworking.operationInput(of: request)
            else { return (500, NeedsYouClusterTriageModelTests.failure) }
            switch request.url?.path {
            case "/api/operations/machinery.needsYou":
                let limit = Int(input["limit"]?.doubleValue ?? 50)
                let offset = Int(input["offset"]?.doubleValue ?? 0)
                return open.withLock { open in
                    let rows = open.dropFirst(offset).prefix(limit)
                    return (
                        200,
                        NeedsYouClusterTriageModelTests.page(
                            rows.map { NeedsYouClusterTriageModelTests.question($0) }, open: open.count)
                    )
                }
            case "/api/operations/machinery.decide":
                let id = input["questionId"]?.stringValue ?? ""
                open.withLock { $0.removeAll { $0 == id } }
                return (200, Data(#"{"questionId":"\#(id)","actionId":"dining"}"#.utf8))
            case "/api/operations/machinery.decideCluster":
                answers.withLock { $0.append(input) }
                let ids = Set((input["questionIds"]?.arrayValue ?? []).compactMap(\.stringValue))
                return open.withLock { open in
                    let before = open.count
                    open.removeAll { ids.contains($0) }
                    let applied = before - open.count
                    let result = """
                        {"applied":\(applied),"skipped":\(ids.count - applied),"remaining":\(open.count),
                         "ruleShortcode":null}
                        """
                    return (200, Data(result.utf8))
                }
            default: return (500, NeedsYouClusterTriageModelTests.failure)
            }
        }
    }

    nonisolated private static let failure = Data(#"{"code":"TEST","message":"Not now"}"#.utf8)

    nonisolated private static func question(
        _ id: String, prompt: String = "What kind is this?", actions: [String] = ["dining", "fuel"]
    ) -> String {
        let offered = actions.map {
            #"{"id":"\#($0)","kind":"classify_kind","label":"\#($0)","standing":false}"#
        }.joined(separator: ",")
        return """
            {"kind":"triage_decision","id":"\(id)","prompt":"\(prompt)","clusterKey":"cluster-a",
             "clusterCount":3,"urgency":"missing_fact","createdAt":"2027-01-15T08:00:00.000Z",
             "secondaryRef":null,"primaryRef":{"entity":"sourceTransactionRecord","id":"STR-0001"},
             "actions":[\(offered)]}
            """
    }

    nonisolated private static func page(_ questions: [String], open: Int) -> Data {
        // Past the end there is no question to describe the group, so no count either.
        let groups =
            questions.first.map {
                """
                {"clusterKey":"cluster-a","kind":"triage_decision","urgency":"missing_fact",
                 "count":\(open),"sample":\($0)}
                """
            } ?? ""
        return Data(
            """
            {"totalCount":\(open),"clusterCount":1,"alertCount":0,"missingFactCount":\(open),
             "items":[\(questions.joined(separator: ","))],
             "groups":[\(groups)]}
            """.utf8)
    }

    private func makeClient() throws -> CubbyClient {
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("tok"), for: "localhost:3000")
        return CubbyClient(
            baseURL: URL(string: "http://localhost:3000")!,
            credentials: CredentialProvider(host: "localhost:3000", store: store),
            session: TriageStub.session(parking: true)
        )
    }
}
