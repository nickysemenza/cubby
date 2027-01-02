import CubbyKit
import CubbyRecordUI
import Foundation
import Testing

@testable import CubbyRecords

@MainActor
struct RecordStoryTests {
    @Test
    func everyRecordHasAnExplicitHeaderWhenUnchecked() {
        for descriptor in EntityCatalog.all {
            let header = RecordHeaderScore(descriptor: descriptor, raw: [:])
            #expect(header.score == nil)
            #expect(["Not checked", "Nothing to check"].contains(header.label))
        }
    }

    @Test
    func everyRecordCanPresentItsPublishedScore() {
        let raw: JSONValue = [
            "status": "completed", "state": "ready", "dataQuality": ["status": "complete", "score": 100],
        ]
        for descriptor in EntityCatalog.all {
            let header = RecordHeaderScore(descriptor: descriptor, raw: raw)
            #expect(header.label == "Quality 100/100")
        }
    }

    @Test(
        arguments: [
            ("not_checked", "Not checked"),
            ("failed", "Failed"),
            ("waiting", "Waiting"),
            ("nothing_to_check", "Nothing to check"),
            ("all_exempt", "All exempt"),
        ]
    )
    func qualityScoreReadsServerBlankReasonCodes(code: String, expectedLabel: String) throws {
        let raw: JSONValue = [
            "dataQuality": [
                "status": "not_assessed", "score": nil, "blankReason": .string(code),
            ]
        ]
        let score = try #require(QualityScore(row: raw))
        #expect(score.score == nil)
        #expect(score.blankReasonCode == code)
        #expect(score.blankReason == expectedLabel)
        let header = RecordHeaderScore(descriptor: EntityCatalog[.purchase], raw: raw)
        #expect(header.label == expectedLabel)
    }

    @Test
    func qualityScoreFallsBackCleanlyWhenBlankReasonIsAbsent() throws {
        let defect = try #require(
            QualityScore(row: ["dataQuality": ["status": "defect", "score": nil]]))
        #expect(defect.blankReason == "Failed")

        let exempt = try #require(
            QualityScore(row: ["dataQuality": ["status": "not_assessed", "score": nil, "exempt": 2]]))
        #expect(exempt.blankReason == "All exempt")

        let notAssessed = try #require(
            QualityScore(row: ["dataQuality": ["status": "not_assessed", "score": nil]]))
        #expect(notAssessed.blankReason == "Nothing to check")
    }

    @Test
    func zeroWeightSystemChecksCanPublishOneHundred() throws {
        let breakdown = try JSONDecoder().decode(
            QualityBreakdown.self,
            from: Data(
                """
                {
                  "passed":0,"missing":0,"exempt":0,"score":100,"status":"complete",
                  "earnedWeight":0,"totalWeight":0,
                  "weightedScore":null,"scoreCap":null,"expectedWeight":0,"satisfiedWeight":0,
                  "summary":"Verified","checks":[]
                }
                """.utf8))
        let score = QualityScore(breakdown: breakdown)
        #expect(score.totalWeight == 0)
        #expect(score.counted == 0)
        #expect(score.score == 100)
        let header = RecordHeaderScore(
            descriptor: EntityCatalog[.imageJob],
            raw: ["state": "ready", "dataQuality": ["score": 100, "totalWeight": 0]])
        #expect(header.label == "Quality 100/100")

        let deviceHeader = RecordHeaderScore(
            descriptor: EntityCatalog[.device],
            raw: ["dataQuality": ["status": "complete", "score": 100, "totalWeight": 0]])
        #expect(deviceHeader.label == "Quality 100/100")

        let waiting = RecordHeaderScore(
            descriptor: EntityCatalog[.imageJob],
            raw: ["state": "waiting_for_device", "dataQuality": ["score": 100]])
        #expect(waiting.score == nil)
        #expect(waiting.label == "Waiting")
        #expect(waiting.progress == "Waiting for Apple")
    }

    @Test
    func runsShowTheirStateAndProgressWhenTheResultIsUnverified() {
        let descriptor = EntityCatalog[.run]
        let failed = RecordHeaderScore(
            descriptor: descriptor,
            raw: ["status": "failed", "outcomeLine": "4 of 5 saved", "dataQuality": ["score": 100]])
        #expect(failed.score == nil)
        #expect(failed.label == "Failed")
        #expect(failed.progress == "4 of 5 saved")

        let stuck = RecordHeaderScore(
            descriptor: descriptor, raw: ["status": "running", "stalled": true])
        #expect(stuck.score == nil)
        #expect(stuck.label == "Run is stuck")
        #expect(stuck.progress != nil)

        let completed = RecordHeaderScore(descriptor: descriptor, raw: ["status": "completed"])
        #expect(completed.label == "Not checked")

        let failedCheck = RecordHeaderScore(
            descriptor: descriptor,
            raw: [
                "status": "completed",
                "dataQuality": ["status": "defect", "score": nil, "blankReason": "failed"],
            ])
        #expect(failedCheck.score == nil)
        #expect(failedCheck.label == "Failed")
    }

    @Test
    func blankSummaryTakesPrecedenceInQualityScoreAndRunHeaders() throws {
        let failedRaw: JSONValue = [
            "status": "failed",
            "outcomeLine": "5 of 5 saved",
            "dataQuality": [
                "status": "defect",
                "score": nil,
                "blankReason": "failed",
                "blankSummary": "Failed · 4 of 5 saved",
            ],
        ]
        let rowScore = try #require(QualityScore(row: failedRaw))
        #expect(rowScore.score == nil)
        #expect(rowScore.blankSummary == "Failed · 4 of 5 saved")
        #expect(rowScore.blankReason == "Failed · 4 of 5 saved")

        let breakdown = try JSONDecoder().decode(
            QualityBreakdown.self,
            from: Data(
                """
                {
                  "passed":0,"missing":1,"exempt":0,"score":null,"status":"defect",
                  "earnedWeight":0,"totalWeight":0,
                  "weightedScore":null,"scoreCap":null,"expectedWeight":0,"satisfiedWeight":0,
                  "summary":"Failed · 4 of 5 saved","checks":[]
                }
                """.utf8))
        let explainedScore = QualityScore(
            breakdown: breakdown, blankReasonCode: "failed", blankSummary: "Failed · 4 of 5 saved")
        #expect(explainedScore.blankSummary == "Failed · 4 of 5 saved")
        #expect(explainedScore.blankReason == "Failed · 4 of 5 saved")

        let descriptor = EntityCatalog[.run]
        let failedHeader = RecordHeaderScore(descriptor: descriptor, raw: failedRaw)
        #expect(failedHeader.score == nil)
        #expect(failedHeader.label == "Failed · 4 of 5 saved")
        #expect(failedHeader.progress == nil)

        let waitingHeader = RecordHeaderScore(
            descriptor: descriptor,
            raw: [
                "status": "running",
                "outcomeLine": "3 of 5 processed",
                "dataQuality": [
                    "status": "not_assessed",
                    "score": nil,
                    "blankReason": "waiting",
                    "blankSummary": "Waiting · 2 of 5 saved",
                ],
            ])
        #expect(waitingHeader.score == nil)
        #expect(waitingHeader.label == "Waiting · 2 of 5 saved")
        #expect(waitingHeader.progress == nil)

        let stalledHeader = RecordHeaderScore(
            descriptor: descriptor,
            raw: [
                "status": "running",
                "stalled": true,
                "dataQuality": [
                    "status": "not_assessed",
                    "score": nil,
                    "blankReason": "failed",
                    "blankSummary": "Stalled · 1 of 4 saved",
                ],
            ])
        #expect(stalledHeader.score == nil)
        #expect(stalledHeader.label == "Stalled · 1 of 4 saved")
        #expect(stalledHeader.progress == nil)

        let partialCompleted = RecordHeaderScore(
            descriptor: descriptor,
            raw: [
                "status": "completed",
                "dataQuality": [
                    "status": "defect",
                    "score": nil,
                    "blankReason": "failed",
                    "blankSummary": "Failed · 4 of 5 saved",
                ],
            ])
        #expect(partialCompleted.score == nil)
        #expect(partialCompleted.label == "Failed · 4 of 5 saved")
        #expect(partialCompleted.progress == nil)

        let explainedOverride = RecordHeaderScore(
            descriptor: descriptor,
            raw: ["status": "completed"],
            explained: explainedScore)
        #expect(explainedOverride.score == nil)
        #expect(explainedOverride.label == "Failed · 4 of 5 saved")
        #expect(explainedOverride.progress == nil)
    }

    @Test
    func purchaseStoryHasSevenStableTabs() {
        typealias Purchase = RecordPageTabs.Purchase
        #expect(
            Purchase.allCases.map(\.label) == [
                "Overview", "Lines and payment", "Evidence", "Checklist", "Work and receipts", "Changes",
                "Stored record",
            ])
        #expect(Purchase.destination(for: "financial-settlement", from: .overview) == .payment)
        #expect(Purchase.destination(for: "financial-settlement", from: .evidence) == .evidence)
        #expect(Purchase.destination(for: "runs", from: .overview) == .evidence)
        #expect(Purchase.destination(for: "activity", from: .overview) == .changes)
    }

    @Test
    func purchaseTabsReuseThePlannedSectionsAndKeepReceivingMounted() {
        typealias Purchase = RecordPageTabs.Purchase
        let page = EntityCatalog[.purchase].presentation.page
        let presentation = NativeDetailPresentation.testProjection(for: page, can: { _ in true })
        let plan = DetailPagePlanner.plan(
            page: page, actions: [], loadOf: { _ in .ready() }, can: { _ in true },
            presentation: presentation)
        let overview = Purchase.drawn(plan, page: page, tab: .overview)
        let payment = Purchase.drawn(plan, page: page, tab: .payment)
        let evidence = Purchase.drawn(plan, page: page, tab: .evidence)
        let changes = Purchase.drawn(plan, page: page, tab: .changes)
        #expect(overview.first { $0.id == "receiving" }?.hidden == false)
        #expect(payment.first { $0.id == "receiving" }?.hidden == true)
        #expect(payment.first { $0.id == "expenses" }?.full == true)
        #expect(evidence.first { $0.id == "emails" }?.full == true)
        #expect(evidence.first { $0.id == "expenses" } == nil)
        #expect(changes.first { $0.id == "activity" }?.hidden == false)

        let emptyActivityPlan = DetailPagePlanner.plan(
            page: page, actions: [], loadOf: { $0 == "activity" ? .empty : .ready() }, can: { _ in true },
            presentation: presentation)
        let emptyChanges = Purchase.drawn(emptyActivityPlan, page: page, tab: .changes)
        #expect(emptyChanges.first { $0.id == "activity" }?.hidden == false)
    }

    @Test
    func storedRecordProjectsOnlyNormalReadAndMasksSecrets() {
        let raw: JSONValue = [
            "id": "SYNTHETIC-1",
            "orderStatusToken": "synthetic-secret",
            "statedTotal": nil,
            "rawPayload": ["payload": "omitted"],
            "fields": [
                "cost": ["result": ["value": 12.5]]
            ],
            "note":
                "Order page https://shop.example/orders/synthetic-order-tok and /order-status/synthetic-path-tok",
            "links": [
                [
                    "url":
                        "https://example.test/order?key=synthetic-secret&foo=keep&%54oken=synthetic-secret&sig=synthetic-secret&auth=synthetic-secret",
                    "orderLink": "https://shop.example/orders/synthetic-order-tok",
                    "pushRegistration": ["token": "synthetic-secret"],
                ]
            ],
        ]
        let projection = StoredRecordProjection(entity: .shopOrder, raw: raw)
        #expect(projection.omittedKeys == ["rawPayload"])
        #expect(projection.value["id"] == raw["id"])
        #expect(projection.value["statedTotal"] == .null)
        #expect(projection.value["fields"]?["cost"]?["result"]?["value"] == 12.5)
        #expect(projection.value["orderStatusToken"] == "Recorded")
        #expect(projection.value["links"]?[0]?["pushRegistration"] == "Recorded")
        #expect(projection.value["links"]?[0]?["url"]?.stringValue?.contains("foo=keep") == true)
        #expect(projection.value["links"]?[0]?["orderLink"] == "[Redacted]")
        let json = RawEvidence.json(projection.value)
        #expect(!json.contains("synthetic-secret"))
        #expect(!json.contains("synthetic-order-tok"))
        #expect(!json.contains("synthetic-path-tok"))
        let projectedKeys = Set(projection.value.objectValue?.keys.map { $0 } ?? [])
        let rawKeys = Set(raw.objectValue?.keys.map { $0 } ?? [])
        #expect(projectedKeys.isSubset(of: rawKeys))

        let imageProjection = StoredRecordProjection(
            entity: .image,
            raw: ["id": "IMG-TEST1", "embeddedMetadata": ["exif": 1], "images": ["raw"]])
        #expect(imageProjection.omittedKeys == ["embeddedMetadata", "images"])
        #expect(imageProjection.value["id"] == "IMG-TEST1")

        let purchaseProjection = StoredRecordProjection(
            entity: .purchase,
            raw: [
                "id": "PUR-TEST1",
                "orderUrl": "https://vendor.example/account/receipt/abc123",
                "note":
                    "Link https://carrier.example/track#access_token=synthetic-frag&section=details and https://carrier.example/t#token=synthetic-only-frag and token=synthetic-inline key: \"synthetic-key\" authorization=synthetic-auth keep=yes",
            ])
        #expect(purchaseProjection.value["orderUrl"] == "Recorded")
        let purchaseJson = RawEvidence.json(purchaseProjection.value)
        #expect(!purchaseJson.contains("abc123"))
        #expect(!purchaseJson.contains("synthetic-frag"))
        #expect(!purchaseJson.contains("synthetic-only-frag"))
        #expect(!purchaseJson.contains("synthetic-inline"))
        #expect(!purchaseJson.contains("synthetic-key"))
        #expect(!purchaseJson.contains("synthetic-auth"))
        #expect(purchaseJson.contains("section=details"))
        #expect(purchaseJson.contains("keep=yes"))

        let nullOrderUrl = StoredRecordProjection(entity: .purchase, raw: ["orderUrl": nil])
        #expect(nullOrderUrl.value["orderUrl"] == .null)
    }

    @Test
    func storedRecordRedactsBareRelativeOrderLinksWithoutManglingOrdinaryWords() {
        let projection = StoredRecordProjection(
            entity: .purchase,
            raw: [
                "notes":
                    "Check orders/synthetic-token and order-status/abc-123 and checkouts/xyz-9?foo=1#bar; keep reorders/5 and notes"
            ])
        let notes = projection.value["notes"]?.stringValue
        #expect(
            notes
                == "Check [Redacted] and [Redacted] and [Redacted] keep reorders/5 and notes")
        #expect(notes?.contains("synthetic-token") == false)
        #expect(notes?.contains("abc-123") == false)
        #expect(notes?.contains("xyz-9") == false)
    }

    @Test
    func staleQualityEnvelopeHidesStaleOneHundredOnSystemTypesAndRuns() {
        let staleFields: JSONValue = [
            "dataQuality": [
                "current": [
                    "assignment": nil,
                    "controls": ["kind": "readonly", "reason": "computed"],
                ],
                "result": [
                    "kind": "cached",
                    "decision": [
                        "outcome": ["kind": "value", "value": ["score": 100]],
                        "provenance": ["kind": "computed"],
                    ],
                    "computedAt": "2027-01-01T10:00:00.000Z",
                    "freshness": "stale",
                ],
            ]
        ]
        let deviceHeader = RecordHeaderScore(
            descriptor: EntityCatalog[.device],
            raw: [
                "dataQuality": ["status": "complete", "score": 100, "totalWeight": 0],
                "fields": staleFields,
            ])
        #expect(deviceHeader.score == nil)
        #expect(deviceHeader.label == "Updating")

        let runHeader = RecordHeaderScore(
            descriptor: EntityCatalog[.run],
            raw: [
                "status": "completed",
                "dataQuality": ["status": "complete", "score": 100, "totalWeight": 0],
                "fields": staleFields,
            ])
        #expect(runHeader.score == nil)
        #expect(runHeader.label == "Updating")
    }

    @Test
    func purchaseSideProseCardsOnlyAppearOnOverviewTab() {
        let page = EntityCatalog[.purchase].presentation.page
        let plan = DetailPagePlanner.plan(
            page: page, actions: [], loadOf: { _ in .ready() }, can: { _ in true },
            presentation: .testProjection(for: page, actions: [], can: { _ in true }))
        for tab in RecordPageTabs.Purchase.allCases {
            #expect(
                RecordPageContent.showsSideProseCards(
                    activeTab: tab.rawValue, purchaseTab: tab, in: plan, page: page)
                    == (tab == .overview))
        }
        #expect(
            RecordPageContent.showsSideProseCards(
                activeTab: RecordPageTabs.overview, purchaseTab: nil, in: plan, page: page))
        #expect(
            !RecordPageContent.showsSideProseCards(
                activeTab: RecordPageTabs.checklist, purchaseTab: nil, in: plan, page: page))
    }

    @Test
    func purchaseStrongSettlementWarningsRaiseToPageLevelNotices() throws {
        let payload: JSONValue = [
            "blocks": [
                [
                    "kind": "note",
                    "text": "Synthetic settlement mismatch",
                    "tone": "warning",
                    "strong": true,
                ]
            ]
        ]
        let presentation = ReportPresentation(try payload.decoded() as EntityReportOut)
        let raised = RecordPageNotice.raisedReportWarnings(
            slot: .purchaseFinancialSettlement, in: presentation)
        #expect(raised.notices.map(\.title) == ["Synthetic settlement mismatch"])
        #expect(raised.filtered.blocks.isEmpty)
    }
}
