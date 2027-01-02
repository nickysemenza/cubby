import CubbyAPI
import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyKit
@testable import CubbyKitCore

@Suite("Record trace presentation and model")
struct RecordTraceModelTests {
    private static func decodeTrace(_ json: String) throws -> RecordTrace {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return try decoder.decode(RecordTrace.self, from: Data(json.utf8))
    }

    private static let syntheticFiveHopJSON = """
        {
          "root": {
            "entity": "purchase",
            "shortcode": "PUR-9A1B",
            "label": "Synthetic Hardware"
          },
          "steps": [],
          "hops": [
            {
              "key": "h1",
              "kind": "evidence",
              "at": "2026-12-02T17:14:00.000Z",
              "label": "Order email arrived",
              "actor": null,
              "clientName": null,
              "route": null,
              "reason": null,
              "fields": [],
              "link": "none",
              "record": {
                "entity": "email",
                "shortcode": "EML-1A2B",
                "label": "Order #4012 confirmation"
              }
            },
            {
              "key": "h2",
              "kind": "creation",
              "at": "2026-12-02T17:15:00.000Z",
              "label": "Mail import",
              "actor": "Pi",
              "clientName": "Pi",
              "route": null,
              "reason": null,
              "fields": ["vendorId"],
              "link": "recorded",
              "run": {
                "entity": "run",
                "shortcode": "RUN-3C4D",
                "label": "RUN-3C4D"
              }
            },
            {
              "key": "h3",
              "kind": "settlement",
              "at": "2026-12-02T17:30:00.000Z",
              "label": "Bank charge matched",
              "actor": null,
              "clientName": null,
              "route": null,
              "reason": null,
              "fields": [],
              "link": "recorded",
              "record": {
                "entity": "external_feed",
                "shortcode": "EXT-7Z8Y",
                "label": "Synthetic statement batch"
              }
            },
            {
              "key": "h4",
              "kind": "update",
              "at": "2026-12-02T18:04:00.000Z",
              "label": "Page read by Pi",
              "actor": "Pi",
              "clientName": null,
              "route": "pi_browser_read",
              "reason": "Scheduled repair",
              "fields": ["statedTotal"],
              "link": "inferred"
            },
            {
              "key": "h5",
              "kind": "update",
              "at": "2026-12-06T16:20:00.000Z",
              "label": "Updated",
              "actor": "Synthetic Alex",
              "clientName": "Cubby Web",
              "route": null,
              "reason": null,
              "fields": ["defaultProjectId"],
              "link": "recorded"
            }
          ],
          "fieldHops": []
        }
        """

    @Test func tracedEntitiesMatchWebRoster() {
        let traced: [EntityKey] = [
            .purchase, .expense, .email, .financialTransaction, .product, .shipment, .shopOrder,
        ]
        for key in traced {
            #expect(RecordTracePresentation.isTraced(key))
            #expect(RecordTraceModel.isTraced(key))
        }

        let untraced: [EntityKey] = [.recipe, .task, .inventory, .location, .run, .meal]
        for key in untraced {
            #expect(!RecordTracePresentation.isTraced(key))
            #expect(!RecordTraceModel.isTraced(key))
        }
    }

    @Test func buildsStepsWithInferredMarksMetadataAndLinks() throws {
        let trace = try Self.decodeTrace(Self.syntheticFiveHopJSON)
        let steps = RecordTracePresentation.steps(from: trace, rootEntity: .purchase)

        #expect(steps.count == 5)

        // Step 1: initial evidence with routable email link.
        let first = steps[0]
        #expect(first.stepNumber == 1)
        #expect(first.label == "Order email arrived")
        #expect(first.incomingConnector == .none)
        #expect(!first.isInferred)
        #expect(first.record?.entity == .email)
        #expect(first.record?.isRoutable == true)
        #expect(first.record?.displayLabel == "Order #4012 confirmation")

        // Step 2: actor == clientName deduplicates clientName; shortcode run label falls back.
        let second = steps[1]
        #expect(second.actor == "Pi")
        #expect(second.clientName == nil)
        #expect(second.metadataLine == "Pi")
        #expect(second.incomingConnector == .solid)
        #expect(second.run?.entity == .run)
        #expect(second.run?.isRoutable == true)
        #expect(second.run?.rawTitle == nil)
        #expect(second.run?.displayLabel == EntityCatalog[.run].linkedRecordLabel)

        // Step 3: unknown entity stays non-routable plain text.
        let third = steps[2]
        #expect(third.record?.entity == nil)
        #expect(third.record?.isRoutable == false)
        #expect(third.record?.displayLabel == "Synthetic statement batch")

        // Step 4: inferred step carries dashed connector, avoids repeating route when equal to label.
        let fourth = steps[3]
        #expect(fourth.isInferred)
        #expect(fourth.incomingConnector == .dashed)
        #expect(fourth.routeLabel == nil)
        #expect(fourth.metadataLine == "Pi · Scheduled repair")

        // Step 5: distinct actor and app both appear.
        let fifth = steps[4]
        #expect(fifth.metadataLine == "Synthetic Alex · Cubby Web")
        #expect(!fifth.isInferred)
        #expect(fifth.incomingConnector == .solid)
    }

    @Test func foldsMiddleStepsBehindPlusNMoreWhenMoreThanThree() throws {
        let trace = try Self.decodeTrace(Self.syntheticFiveHopJSON)
        let steps = RecordTracePresentation.steps(from: trace, rootEntity: .purchase)

        let collapsed = RecordTracePresentation.displayRows(for: steps, expanded: false)
        #expect(collapsed.count == 4)
        if case .step(let first) = collapsed[0] {
            #expect(first.key == "h1")
        } else {
            Issue.record("Expected first row to be step h1")
        }
        if case .fold(let hidden) = collapsed[1] {
            #expect(hidden == 2)
        } else {
            Issue.record("Expected second row to be fold(2)")
        }
        if case .step(let fourth) = collapsed[2] {
            #expect(fourth.key == "h4")
        } else {
            Issue.record("Expected third row to be step h4")
        }
        if case .step(let fifth) = collapsed[3] {
            #expect(fifth.key == "h5")
        } else {
            Issue.record("Expected fourth row to be step h5")
        }

        let expanded = RecordTracePresentation.displayRows(for: steps, expanded: true)
        #expect(expanded.count == 5)

        let threeSteps = Array(steps.prefix(3))
        #expect(RecordTracePresentation.displayRows(for: threeSteps, expanded: false).count == 3)
    }

    @Test func neverUsesRawShortcodeAsMainLabelOrLinkLabel() throws {
        let json = """
            {
              "root": {
                "entity": "purchase",
                "shortcode": "PUR-9A1B",
                "label": "PUR-9A1B"
              },
              "steps": [],
              "hops": [
                {
                  "key": "h1",
                  "kind": "evidence",
                  "at": null,
                  "label": "EML-1A2B",
                  "actor": null,
                  "clientName": null,
                  "route": "browser_capture",
                  "reason": null,
                  "fields": [],
                  "link": "none",
                  "record": {
                    "entity": "purchase",
                    "shortcode": "PUR-9A1B",
                    "label": "PUR-9A1B"
                  }
                },
                {
                  "key": "h2",
                  "kind": "update",
                  "at": null,
                  "label": "PUR-9A1B",
                  "actor": null,
                  "clientName": null,
                  "route": null,
                  "reason": null,
                  "fields": [],
                  "link": "recorded",
                  "run": {
                    "entity": "unknown_runner",
                    "shortcode": "JOB-9Z1A",
                    "label": "JOB-9Z1A"
                  }
                },
                {
                  "key": "h3",
                  "kind": "update",
                  "at": null,
                  "label": "Re-imported",
                  "actor": null,
                  "clientName": null,
                  "route": null,
                  "reason": null,
                  "fields": [],
                  "link": "recorded"
                }
              ],
              "fieldHops": []
            }
            """
        let trace = try Self.decodeTrace(json)
        let steps = RecordTracePresentation.steps(from: trace, rootEntity: .purchase)

        // Shortcode label falls back to route label; self-reference is not routable.
        #expect(steps[0].label == "Browser capture")
        #expect(steps[0].record?.isCurrentRecord == true)
        #expect(steps[0].record?.isRoutable == false)
        #expect(steps[0].record?.displayLabel == EntityCatalog[.purchase].linkedRecordLabel)

        // Shortcode label without route falls back to kind label; unknown shortcode run falls back.
        #expect(steps[1].label == "Updated")
        #expect(steps[1].run?.isRoutable == false)
        #expect(steps[1].run?.displayLabel == "Linked run")

        // Legitimate hyphenated English labels stay intact.
        #expect(steps[2].label == "Re-imported")
    }

    @Test func voiceOverReadsEachStepAsOneSentence() throws {
        let trace = try Self.decodeTrace(Self.syntheticFiveHopJSON)
        let steps = RecordTracePresentation.steps(from: trace, rootEntity: .purchase)

        let firstSentence = RecordTracePresentation.accessibilitySentence(
            for: steps[0], dateText: "Dec 2, 2026")
        #expect(
            firstSentence
                == "Step 1: Order email arrived on Dec 2, 2026, from Order #4012 confirmation.")

        let inferredSentence = RecordTracePresentation.accessibilitySentence(
            for: steps[3], dateText: "Dec 2, 2026")
        #expect(
            inferredSentence
                == "Step 4: Page read by Pi on Dec 2, 2026, Scheduled repair, inferred.")

        let memberSentence = RecordTracePresentation.accessibilitySentence(
            for: steps[4], dateText: "Dec 6, 2026")
        #expect(
            memberSentence
                == "Step 5: Updated by Synthetic Alex in Cubby Web on Dec 6, 2026.")
    }

    @Test @MainActor func modelHandlesEmptyTraceAndRecoversFromOfflineFailure() async throws {
        struct SyntheticOfflineError: Error, LocalizedError {
            var errorDescription: String? { "The Internet connection appears to be offline." }
        }

        // Untraced entity never fetches and stays hidden.
        let untraced = RecordTraceModel(
            subject: EntityRef(entity: .recipe, id: "RCP-1A2B"),
            fetcher: { _ in throw SyntheticOfflineError() }
        )
        await untraced.loadIfNeeded()
        #expect(!untraced.isVisible)
        #expect(untraced.errorMessage == nil)

        // Empty trace hides the section completely once loaded.
        let emptyTrace = try Self.decodeTrace(
            """
            {"root":{"entity":"purchase","shortcode":"PUR-9A1B","label":"Synthetic"},"steps":[],"hops":[],"fieldHops":[]}
            """)
        let emptyModel = RecordTraceModel(
            subject: EntityRef(entity: .purchase, id: "PUR-9A1B"),
            fetcher: { _ in emptyTrace }
        )
        #expect(emptyModel.isVisible)
        await emptyModel.loadIfNeeded()
        #expect(emptyModel.hasLoaded)
        #expect(!emptyModel.isVisible)

        // Offline failure keeps error visible and recovers on retry.
        actor Attempts {
            var count = 0
            func next() -> Int {
                count += 1
                return count
            }
        }
        let attempts = Attempts()
        let populated = try Self.decodeTrace(Self.syntheticFiveHopJSON)
        let retrying = RecordTraceModel(
            subject: EntityRef(entity: .purchase, id: "PUR-9A1B"),
            fetcher: { _ in
                let call = await attempts.next()
                if call == 1 { throw SyntheticOfflineError() }
                return populated
            }
        )

        await retrying.loadIfNeeded()
        #expect(retrying.errorMessage != nil)
        #expect(retrying.isVisible)
        #expect(retrying.steps.isEmpty)

        await retrying.reload(replacing: false)
        #expect(retrying.errorMessage == nil)
        #expect(retrying.hasLoaded)
        #expect(retrying.steps.count == 5)
        #expect(retrying.isVisible)
    }

    @Test @MainActor func modelKeepsPurchaseEvidenceWithoutAuditHops() async throws {
        let trace = try Self.decodeTrace(
            """
            {
              "root":{"entity":"purchase","shortcode":"PUR-9A1B","label":"Synthetic receipt"},
              "steps":[],
              "hops":[],
              "fieldHops":[],
              "purchaseEvidence":{
                "elapsed":{
                  "email":{"entity":"email","shortcode":"EML-1A2B","label":"Synthetic email"},
                  "emailToBookedMs":60000,"captureToBookedMs":41000
                },
                "intake":[
                  {"kind":"email_received","label":"Order email received","at":"2026-12-02T17:14:00Z",
                   "record":{"entity":"email","shortcode":"EML-1A2B","label":"Synthetic email"}},
                  {"kind":"email_captured","label":"Email captured by Cubby","at":"2026-12-02T17:14:19Z",
                   "record":{"entity":"email","shortcode":"EML-1A2B","label":"Synthetic email"}}
                ],
                "catalog":[
                  {"product":{"entity":"product","shortcode":"PRO-1A2B","label":"Synthetic coupling"},
                   "state":"retry_due","label":"Retry due","missingIdentifier":true,"reason":"Lookup failed",
                   "requestedAt":"2026-12-02T17:15:00Z","attemptedAt":"2026-12-02T17:15:30Z",
                   "dueAt":"2026-12-02T17:30:30Z"},
                  {"product":{"entity":"product","shortcode":"PRO-6C7D","label":"Synthetic washer"},
                   "state":"awaiting_quality","label":"Awaiting quality checks","missingIdentifier":false,
                   "reason":null,"requestedAt":"2026-12-02T17:16:00Z","attemptedAt":null,"dueAt":null,
                   "research":{"route":"capture","label":"Scheduled Capture research","status":"Completed",
                     "at":"2026-12-02T17:35:00Z",
                     "run":{"entity":"run","shortcode":"RUN-7B21","label":"Open research run"}}}
                ]
              }
            }
            """)
        let model = RecordTraceModel(
            subject: EntityRef(entity: .purchase, id: "PUR-9A1B"),
            fetcher: { _ in trace }
        )
        await model.loadIfNeeded()

        #expect(model.isVisible)
        #expect(model.steps.isEmpty)
        let evidence = try #require(model.purchaseEvidence)
        #expect(evidence.intake.map(\.kind) == [.emailReceived, .emailCaptured])
        #expect(evidence.intake[1].at.timeIntervalSince(evidence.intake[0].at) == 19)
        #expect(evidence.elapsed?.emailToBookedMs == 60_000)
        #expect(evidence.elapsed?.captureToBookedMs == 41_000)
        #expect(evidence.catalog.map(\.state) == [.retryDue, .awaitingQuality])
        #expect(evidence.catalog.first?.missingIdentifier == true)
        #expect(evidence.catalog.first?.dueAt != nil)
        #expect(evidence.catalog.last?.dueAt == nil)
        #expect(evidence.catalog.last?.research?.run.shortcode == "RUN-7B21")
    }

    @Test @MainActor func reloadIgnoresStaleOutOfOrderResponse() async throws {
        let firstGate = Gate()
        defer { firstGate.open() }
        let calls = Mutex(0)
        let staleTrace = try Self.decodeTrace(
            """
            {"root":{"entity":"purchase","shortcode":"PUR-9A1B","label":"Stale"},"steps":[],"hops":[],"fieldHops":[]}
            """)
        let freshTrace = try Self.decodeTrace(Self.syntheticFiveHopJSON)

        let model = RecordTraceModel(
            subject: EntityRef(entity: .purchase, id: "PUR-9A1B"),
            fetcher: { _ in
                let call = calls.withLock { count -> Int in
                    count += 1
                    return count
                }
                if call == 1 {
                    await firstGate.hold()
                    return staleTrace
                }
                return freshTrace
            }
        )

        let firstTask = Task { await model.reload(replacing: true) }
        await firstGate.arrivals(1)
        await model.reload(replacing: true)
        #expect(model.steps.count == 5)
        #expect(!model.isLoading)

        firstGate.open()
        await firstTask.value
        #expect(model.steps.count == 5)
        #expect(model.errorMessage == nil)
        #expect(!model.isLoading)
    }
}
