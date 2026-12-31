import CubbyAPI
import CubbyKit
import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyRecords

private typealias NeedsStub = StubURLProtocol<RecordNeedsAndTimelineTests>

/// Synthetic tests for record-page Needs you recovery/notices/unknown kinds, device install status,
/// and timeline load generation guards.
@Suite("Record Needs You, device install status, and timeline guard", .timeLimit(.minutes(1)), .serialized)
@MainActor
struct RecordNeedsAndTimelineTests {
    private func makeClient(parking: Bool = false) throws -> CubbyClient {
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("tok"), for: "localhost:3000")
        return CubbyClient(
            baseURL: URL(string: "http://localhost:3000")!,
            credentials: CredentialProvider(host: "localhost:3000", store: store),
            session: NeedsStub.session(parking: parking))
    }

    private nonisolated static func operation(_ request: URLRequest) -> String {
        request.url?.lastPathComponent ?? ""
    }

    private nonisolated static let sampleQuestionJSON = """
        {
          "kind": "triage_decision",
          "id": "NYQ-1001",
          "prompt": "Classify this synthetic item?",
          "clusterKey": "cluster-1",
          "clusterCount": 1,
          "createdAt": "2027-01-15T08:00:00.000Z",
          "urgency": "alert",
          "primaryRef": { "entity": "purchase", "id": "PUR-1001", "label": "Order 1001" },
          "secondaryRef": null,
          "actions": [
            { "id": "confirm", "kind": "classify_kind", "label": "Confirm", "standing": false }
          ]
        }
        """

    private static func decodeQuestion(_ json: String) throws -> NeedsYouQuestionWire {
        try JSONDecoder.cubby().decode(NeedsYouQuestionWire.self, from: Data(json.utf8))
    }

    // MARK: Finding 1 & 9 — RecordNeedsYouModel answer recovery & server notice

    @Test("Refused answer rereads questions and keeps actionError visible even when no questions remain")
    func refusedAnswerRereadsAndKeepsErrorVisible() async throws {
        defer { NeedsStub.handler.withLock { $0 = nil } }
        let readCount = Mutex(0)
        NeedsStub.handler.withLock {
            $0 = { request in
                switch Self.operation(request) {
                case "workQueue.forRecord":
                    let n = readCount.withLock { value -> Int in
                        value += 1
                        return value
                    }
                    let items = n == 1 ? "[\(Self.sampleQuestionJSON)]" : "[]"
                    let body = #"{"items":\#(items)}"#
                    return (200, Data(body.utf8))
                case "machinery.decide":
                    let body = #"{"error":{"code":"CONFLICT","message":"Question was already answered."}}"#
                    return (409, Data(body.utf8))
                default:
                    return (404, Data("{}".utf8))
                }
            }
        }

        let client = try makeClient()
        let model = RecordNeedsYouModel()
        let descriptor = EntityCatalog[.purchase]

        await model.load(recordID: "PUR-1001", descriptor: descriptor, client: client)
        #expect(model.openQuestions.count == 1)

        let question = try #require(model.openQuestions.first)
        let action = try #require(question.actions.first)
        await model.answer(
            question,
            with: action,
            client: client,
            recordID: "PUR-1001",
            descriptor: descriptor)

        #expect(readCount.withLock { $0 } == 2)
        #expect(model.openQuestions.isEmpty)
        #expect(model.actionError != nil)
        #expect(model.hasContent)
    }

    @Test("Successful answer retains server notice even when last question closes")
    func successfulAnswerKeepsServerNotice() async throws {
        defer { NeedsStub.handler.withLock { $0 = nil } }
        let readCount = Mutex(0)
        NeedsStub.handler.withLock {
            $0 = { request in
                switch Self.operation(request) {
                case "workQueue.forRecord":
                    let n = readCount.withLock { value -> Int in
                        value += 1
                        return value
                    }
                    let items = n == 1 ? "[\(Self.sampleQuestionJSON)]" : "[]"
                    return (200, Data(#"{"items":\#(items)}"#.utf8))
                case "machinery.decide":
                    let body =
                        #"{"questionId":"NYQ-1001","actionId":"confirm","notice":"Rule saved for future orders."}"#
                    return (200, Data(body.utf8))
                default:
                    return (404, Data("{}".utf8))
                }
            }
        }

        let client = try makeClient()
        let model = RecordNeedsYouModel()
        let descriptor = EntityCatalog[.purchase]

        await model.load(recordID: "PUR-1001", descriptor: descriptor, client: client)
        let question = try #require(model.openQuestions.first)
        let action = try #require(question.actions.first)

        await model.answer(
            question,
            with: action,
            client: client,
            recordID: "PUR-1001",
            descriptor: descriptor)

        #expect(model.openQuestions.isEmpty)
        #expect(model.notice == "Rule saved for future orders.")
        #expect(model.hasContent)
    }

    // MARK: Finding 8 — Unknown question kinds

    @Test("Unknown question kind never matches nil answeringID and cannot be answered")
    func unknownQuestionKindIsNotAnsweringOrAnswerable() throws {
        let unknown = try Self.decodeQuestion(#"{"kind":"future_unknown_kind"}"#)
        #expect(unknown.id == nil)

        let model = RecordNeedsYouModel()
        #expect(model.answeringID == nil)
        #expect(!model.isAnswering(unknown))
        #expect(!RecordNeedsYouModel.canAnswer(unknown))
    }

    // MARK: Finding 4 — DeviceInstallStatus

    @Test("DeviceInstallStatus shows and speaks Update required and Inactive independently of pause")
    func deviceInstallStatusIndependentOfPause() {
        let active = DeviceInstallStatus(isPaused: false, updateRequired: false, isInactive: false)
        #expect(active.dotState == .active)
        #expect(active.badges.isEmpty)
        #expect(active.spokenStatus == "Active")

        let pausedOutdated = DeviceInstallStatus(isPaused: true, updateRequired: true, isInactive: false)
        #expect(pausedOutdated.dotState == .paused)
        #expect(pausedOutdated.badges == [.updateRequired])
        #expect(pausedOutdated.spokenStatus == "Paused, Update required")

        let pausedInactive = DeviceInstallStatus(isPaused: true, updateRequired: false, isInactive: true)
        #expect(pausedInactive.dotState == .paused)
        #expect(pausedInactive.badges == [.inactive])
        #expect(pausedInactive.spokenStatus == "Paused, Inactive")

        let allThree = DeviceInstallStatus(isPaused: true, updateRequired: true, isInactive: true)
        #expect(allThree.dotState == .paused)
        #expect(allThree.badges == [.updateRequired, .inactive])
        #expect(allThree.spokenStatus == "Paused, Update required, Inactive")

        let unpausedBoth = DeviceInstallStatus(isPaused: false, updateRequired: true, isInactive: true)
        #expect(unpausedBoth.dotState == .updateRequired)
        #expect(unpausedBoth.badges == [.updateRequired, .inactive])
        #expect(unpausedBoth.spokenStatus == "Update required, Inactive")
    }

    // MARK: Finding 5 — RecordPageLoadStore timeline generation guard

    @Test("Stale timeline response neither overwrites newer results nor clears loading early")
    func staleTimelineResponseIsIgnored() async throws {
        defer { NeedsStub.handler.withLock { $0 = nil } }
        let descriptor = try #require(
            EntityCatalog.all.first { $0.key.nativeActions.contains(.timeline) })
        let firstGate = Gate()
        let secondGate = Gate()
        let callCount = Mutex(0)

        NeedsStub.handler.withLock {
            $0 = { request in
                guard Self.operation(request) == "entity.timeline" else {
                    return (404, Data("{}".utf8))
                }
                let index = callCount.withLock { value -> Int in
                    value += 1
                    return value
                }
                if index == 1 {
                    firstGate.holdBlocking()
                    let body = """
                        {"groups":[],"stats":[],"notes":["stale"],
                         "meta":{"totalCount":10,"pageIndex":0,"pageSize":50,"hasNextPage":false}}
                        """
                    return (200, Data(body.utf8))
                } else {
                    secondGate.holdBlocking()
                    let body = """
                        {"groups":[],"stats":[],"notes":["fresh"],
                         "meta":{"totalCount":2,"pageIndex":0,"pageSize":50,"hasNextPage":false}}
                        """
                    return (200, Data(body.utf8))
                }
            }
        }

        let client = try makeClient(parking: true)
        let store = RecordPageLoadStore(descriptor: descriptor, recordID: "REC-0001")

        let first = Task { await store.loadTimeline(client: client) }
        await firstGate.arrivals()
        #expect(store.isLoadingTimeline)

        let second = Task {
            await store.updateTimelineQuery(EntityTimelineQuery(from: "2026-01-01"), client: client)
        }
        await secondGate.arrivals()
        #expect(store.isLoadingTimeline)

        // Release the older request first: it must NOT overwrite timeline or clear isLoadingTimeline.
        firstGate.open()
        await first.value
        #expect(store.timeline.value == nil)
        #expect(store.isLoadingTimeline)

        // Now release the newer request: it settles and clears loading.
        secondGate.open()
        await second.value
        #expect(store.timeline.value?.notes == ["fresh"])
        #expect(!store.isLoadingTimeline)
    }
}
