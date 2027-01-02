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
        try JSONDecoder.cubby().decode(RecordTrace.self, from: Data(json.utf8))
    }

    private static let syntheticServerPresentationJSON = """
        {
          "root": {
            "entity": "purchase",
            "shortcode": "PUR-9A1B",
            "label": "Synthetic Hardware"
          },
          "steps": [],
          "hops": [],
          "fieldHops": [],
          "presentation": {
            "steps": [
              {
                "id": "0:h1",
                "key": "h1",
                "stepNumber": 1,
                "kind": "evidence",
                "label": "Order email arrived",
                "at": "2026-12-02T17:14:00.000Z",
                "actor": null,
                "clientName": null,
                "routeLabel": null,
                "reason": null,
                "metadataParts": [],
                "metadataLine": null,
                "isInferred": false,
                "incomingConnector": "none",
                "record": {
                  "id": "record:email:EML-1A2B",
                  "role": "record",
                  "entity": "email",
                  "shortcode": "EML-1A2B",
                  "rawTitle": "Order #4012 confirmation",
                  "displayLabel": "Order #4012 confirmation",
                  "isCurrentRecord": false
                },
                "run": null,
                "links": [
                  {
                    "id": "record:email:EML-1A2B",
                    "role": "record",
                    "entity": "email",
                    "shortcode": "EML-1A2B",
                    "rawTitle": "Order #4012 confirmation",
                    "displayLabel": "Order #4012 confirmation",
                    "isCurrentRecord": false
                  }
                ],
                "accessibilitySentence": "Step 1: Order email arrived on Dec 2, 2026, from Order #4012 confirmation."
              },
              {
                "id": "1:h2",
                "key": "h2",
                "stepNumber": 2,
                "kind": "creation",
                "label": "Mail import",
                "at": "2026-12-02T17:15:00.000Z",
                "actor": "Pi",
                "clientName": null,
                "routeLabel": null,
                "reason": null,
                "metadataParts": ["Pi"],
                "metadataLine": "Pi",
                "isInferred": false,
                "incomingConnector": "solid",
                "record": null,
                "run": {
                  "id": "run:run:RUN-3C4D",
                  "role": "run",
                  "entity": "run",
                  "shortcode": "RUN-3C4D",
                  "rawTitle": null,
                  "displayLabel": "Run",
                  "isCurrentRecord": false
                },
                "links": [
                  {
                    "id": "run:run:RUN-3C4D",
                    "role": "run",
                    "entity": "run",
                    "shortcode": "RUN-3C4D",
                    "rawTitle": null,
                    "displayLabel": "Run",
                    "isCurrentRecord": false
                  }
                ],
                "accessibilitySentence": "Step 2: Mail import by Pi."
              },
              {
                "id": "2:h3",
                "key": "h3",
                "stepNumber": 3,
                "kind": "settlement",
                "label": "Bank charge matched",
                "at": "2026-12-02T17:30:00.000Z",
                "actor": null,
                "clientName": null,
                "routeLabel": null,
                "reason": null,
                "metadataParts": [],
                "metadataLine": null,
                "isInferred": false,
                "incomingConnector": "solid",
                "record": {
                  "id": "record:external_feed:EXT-7Z8Y",
                  "role": "record",
                  "entity": "external_feed",
                  "shortcode": "EXT-7Z8Y",
                  "rawTitle": "Synthetic statement batch",
                  "displayLabel": "Synthetic statement batch",
                  "isCurrentRecord": false
                },
                "run": null,
                "links": [
                  {
                    "id": "record:external_feed:EXT-7Z8Y",
                    "role": "record",
                    "entity": "external_feed",
                    "shortcode": "EXT-7Z8Y",
                    "rawTitle": "Synthetic statement batch",
                    "displayLabel": "Synthetic statement batch",
                    "isCurrentRecord": false
                  }
                ],
                "accessibilitySentence": "Step 3: Bank charge matched, from Synthetic statement batch."
              },
              {
                "id": "3:h4",
                "key": "h4",
                "stepNumber": 4,
                "kind": "update",
                "label": "Page read by Pi",
                "at": "2026-12-02T18:04:00.000Z",
                "actor": "Pi",
                "clientName": null,
                "routeLabel": null,
                "reason": "Scheduled repair",
                "metadataParts": ["Pi", "Scheduled repair"],
                "metadataLine": "Pi · Scheduled repair",
                "isInferred": true,
                "incomingConnector": "dashed",
                "record": null,
                "run": null,
                "links": [],
                "accessibilitySentence": "Step 4: Page read by Pi on Dec 2, 2026, Scheduled repair, inferred."
              },
              {
                "id": "4:h5",
                "key": "h5",
                "stepNumber": 5,
                "kind": "update",
                "label": "Updated",
                "at": "2026-12-06T16:20:00.000Z",
                "actor": "Synthetic Alex",
                "clientName": "Cubby Web",
                "routeLabel": null,
                "reason": null,
                "metadataParts": ["Synthetic Alex", "Cubby Web"],
                "metadataLine": "Synthetic Alex · Cubby Web",
                "isInferred": false,
                "incomingConnector": "solid",
                "record": null,
                "run": null,
                "links": [],
                "accessibilitySentence": "Step 5: Updated by Synthetic Alex in Cubby Web on Dec 6, 2026."
              }
            ],
            "compactRows": [
              {"kind": "step", "id": "0:h1", "stepKey": "h1"},
              {"kind": "fold", "id": "__fold__:2", "hiddenCount": 2, "label": "+2 more"},
              {"kind": "step", "id": "3:h4", "stepKey": "h4"},
              {"kind": "step", "id": "4:h5", "stepKey": "h5"}
            ],
            "foldHiddenCount": 2,
            "blocks": [
              {"kind": "note", "text": "A dashed line is a link Cubby worked out, not one it recorded.", "tone": "muted"}
            ]
          }
        }
        """

    @Test @MainActor func consumesServerPresentationStepsCompactRowsFoldAndBlocks() async throws {
        let trace = try Self.decodeTrace(Self.syntheticServerPresentationJSON)
        let model = RecordTraceModel(
            subject: EntityRef(entity: .purchase, id: "PUR-9A1B"),
            fetcher: { _ in trace }
        )
        await model.loadIfNeeded()

        #expect(model.hasLoaded)
        #expect(model.isVisible)
        #expect(model.steps.count == 5)
        #expect(model.foldHiddenCount == 2)
        #expect(model.blocks.count == 1)

        // Step 1: server links & VoiceOver sentence preserved directly.
        let first = model.steps[0]
        #expect(first.stepNumber == 1)
        #expect(first.label == "Order email arrived")
        #expect(first.incomingConnector == .none)
        #expect(first.record?.entity == .email)
        #expect(first.record?.isRoutable == true)
        #expect(
            RecordTracePresentation.accessibilitySentence(for: first)
                == "Step 1: Order email arrived on Dec 2, 2026, from Order #4012 confirmation.")

        // Step 2: run link keeps server displayLabel and nil rawTitle.
        let second = model.steps[1]
        #expect(second.metadataLine == "Pi")
        #expect(second.run?.entity == .run)
        #expect(second.run?.rawTitle == nil)
        #expect(second.run?.displayLabel == "Run")

        // Step 3: unknown entity stays non-routable.
        let third = model.steps[2]
        #expect(third.record?.entity == nil)
        #expect(third.record?.isRoutable == false)

        // Step 4: server inferred dashed connector and metadata preserved.
        let fourth = model.steps[3]
        #expect(fourth.isInferred)
        #expect(fourth.incomingConnector == .dashed)
        #expect(fourth.metadataLine == "Pi · Scheduled repair")

        // Compact rows follow server folding directly.
        #expect(model.compactRows.count == 4)
        if case .fold(let hidden, let label) = model.compactRows[1] {
            #expect(hidden == 2)
            #expect(label == "+2 more")
        } else {
            Issue.record("Expected server fold row at index 1")
        }

        let expanded = RecordTracePresentation.displayRows(
            for: model.steps, compactRows: model.compactRows, expanded: true)
        #expect(expanded.count == 5)
    }

    @Test func legacyFallbackHandlesOlderServerWithoutPresentation() throws {
        let json = """
            {
              "root": {"entity": "purchase", "shortcode": "PUR-9A1B", "label": "Synthetic"},
              "steps": [],
              "hops": [
                {
                  "key": "h1",
                  "kind": "creation",
                  "at": "2026-12-02T17:15:00.000Z",
                  "label": "Mail import",
                  "actor": "Pi",
                  "clientName": "Pi",
                  "route": null,
                  "reason": null,
                  "fields": [],
                  "link": "none",
                  "run": {"entity": "run", "shortcode": "RUN-3C4D", "label": "RUN-3C4D"}
                }
              ],
              "fieldHops": []
            }
            """
        let trace = try Self.decodeTrace(json)
        let steps = RecordTracePresentation.steps(from: trace, rootEntity: .purchase)
        #expect(steps.count == 1)
        #expect(steps[0].label == "Mail import")
        #expect(steps[0].metadataLine == "Pi")
        #expect(steps[0].run?.rawTitle == nil)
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
        let populated = try Self.decodeTrace(Self.syntheticServerPresentationJSON)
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
        let freshTrace = try Self.decodeTrace(Self.syntheticServerPresentationJSON)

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
