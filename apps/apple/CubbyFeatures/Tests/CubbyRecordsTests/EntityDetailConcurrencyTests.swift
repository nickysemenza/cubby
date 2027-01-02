import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyRecordUI
@testable import CubbyRecords

private typealias DetailStub = StubURLProtocol<EntityDetailConcurrencyTests>

@Suite("Entity detail concurrency", .timeLimit(.minutes(1)), .serialized)
@MainActor
struct EntityDetailConcurrencyTests {
    private func makeClient() throws -> CubbyClient {
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("tok"), for: "localhost:3000")
        let credentials = CredentialProvider(host: "localhost:3000", store: store)
        return CubbyClient(
            baseURL: URL(string: "http://localhost:3000")!,
            credentials: credentials,
            session: DetailStub.session(parking: true))
    }

    private func purchaseRowWithQualityGap(id: String = "PUR-4K7M") throws -> EntityRow {
        let raw: JSONValue = [
            "id": .string(id),
            "name": "Synthetic order",
            "dataQuality": ["status": "needs_data"],
        ]
        return try #require(EntityCatalog[.purchase].row(from: raw))
    }

    private static func emptyConnectedPreviewData() -> Data {
        Data(
            """
            {"views":[{"viewKey":"entity:product","evidence":false,"title":"Products","targetEntity":"product","totalCount":2,"items":[]}]}
            """.utf8)
    }

    private static func qualityExplanationData(entity: String, id: String) -> Data {
        Data(
            """
            {
              "subject":{"entityKind":"\(entity)","entityId":"\(id)"},
              "field":"dataQuality",
              "label":"Data quality",
              "envelope":{"status":"needs_data"},
              "evaluatedAt":"2026-04-01T12:00:00.000Z",
              "qualityBreakdown":{
                "passed":3,"missing":1,"exempt":0,"score":75,"status":"needs_data",
                "earnedWeight":3,"totalWeight":4,
                "weightedScore":75,"scoreCap":null,"expectedWeight":4,"satisfiedWeight":3,
                "summary":"1 gap","checks":[]
              },
              "rule":{"id":"quality","revision":1,"description":"Quality check"},
              "sources":[],
              "resolutionEvidence":null,
              "truncated":false,
              "actions":[]
            }
            """.utf8)
    }

    private static func blankQualityExplanationData(
        entity: String, id: String, blankReason: String
    ) -> Data {
        Data(
            """
            {
              "subject":{"entityKind":"\(entity)","entityId":"\(id)"},
              "field":"dataQuality",
              "label":"Data quality",
              "envelope":{"status":"not_assessed"},
              "evaluatedAt":"2026-04-01T12:00:00.000Z",
              "qualityBreakdown":{
                "passed":0,"missing":0,"exempt":0,"score":null,"blankReason":"\(blankReason)",
                "status":"not_assessed","weightedScore":null,"scoreCap":null,
                "earnedWeight":0,"totalWeight":0,
                "expectedWeight":0,"satisfiedWeight":0,"summary":"Waiting to finish before scoring.",
                "checks":[]
              },
              "rule":{"id":"quality","revision":1,"description":"Quality check"},
              "sources":[],
              "resolutionEvidence":null,
              "truncated":false,
              "actions":[]
            }
            """.utf8)
    }

    private nonisolated static func listPageData(totalCount: Int) -> Data {
        Data(
            """
            {"items":[],"meta":{"pageIndex":0,"pageSize":50,"totalCount":\(totalCount),"hasNextPage":false}}
            """.utf8)
    }

    @Test func checklistReadsScoredRecordsAndBlankRecordsWhenOpened() async throws {
        defer { DetailStub.handler.withLock { $0 = nil } }
        let operations = Mutex<[String]>([])
        let data = Self.qualityExplanationData(entity: "purchase", id: "PUR-TEST1")
        DetailStub.handler.withLock { handler in
            handler = { request in
                operations.withLock { $0.append(request.url?.lastPathComponent ?? "") }
                return (200, data)
            }
        }
        let descriptor = EntityCatalog[.purchase]
        let unchecked = try #require(descriptor.row(from: ["id": "PUR-TEST1"]))
        let scored = try #require(
            descriptor.row(from: [
                "id": "PUR-TEST1", "dataQuality": ["status": "complete", "score": 100],
            ]))
        let quality = DetailQualityModel(
            subject: EntityRef(entity: .purchase, id: scored.id), client: try makeClient())

        await quality.load(row: unchecked)
        #expect(operations.withLock { $0.isEmpty })
        await quality.load(row: scored)
        #expect(quality.breakdown?.score == 75)
        await quality.load(row: unchecked, showingChecklist: true)
        #expect(operations.withLock { $0 } == ["fieldExplanation.explain", "fieldExplanation.explain"])
    }

    @Test func checklistDecodesBlankReasonFromExplainedBreakdown() async throws {
        defer { DetailStub.handler.withLock { $0 = nil } }
        let data = Self.blankQualityExplanationData(
            entity: "imageJob", id: "IPR-TEST1", blankReason: "waiting")
        DetailStub.handler.withLock { handler in
            handler = { _ in (200, data) }
        }
        let row = try #require(EntityCatalog[.imageJob].row(from: ["id": "IPR-TEST1"]))
        let quality = DetailQualityModel(
            subject: EntityRef(entity: .imageJob, id: row.id), client: try makeClient())

        await quality.load(row: row, showingChecklist: true)
        #expect(quality.score?.score == nil)
        #expect(quality.score?.blankReasonCode == "waiting")
        #expect(quality.score?.blankReason == "Waiting")
    }

    @Test func fullRecordSidecarsLoadConcurrentlyAndSkipRedundantFetches() async throws {
        defer { DetailStub.handler.withLock { $0 = nil } }

        let gate = Gate()
        let operations = Mutex<[String]>([])
        let previewData = Self.emptyConnectedPreviewData()
        let qualityData = Self.qualityExplanationData(entity: "purchase", id: "PUR-4K7M")

        DetailStub.handler.withLock { handler in
            handler = { request in
                let op = request.url?.lastPathComponent ?? ""
                operations.withLock { $0.append(op) }
                gate.holdBlocking()
                if op == "entity.connectedRecordsPreview" {
                    return (200, previewData)
                }
                return (200, qualityData)
            }
        }

        let client = try makeClient()
        let row = try purchaseRowWithQualityGap()
        let connected = ConnectedRecordsPreviewModel(
            source: EntityRef(entity: .purchase, id: row.id), client: client)
        let quality = DetailQualityModel(
            subject: EntityRef(entity: .purchase, id: row.id), client: client)
        var state = FullRecordSidecarState()

        #expect(state.needsInitialLoad(for: row.id))

        let loadTask = Task {
            await EntityDetailConcurrency.loadFullRecordSidecars(
                connectedRecords: connected,
                quality: quality,
                row: row,
                refreshing: false)
        }

        await gate.arrivals(2)
        gate.open()
        await loadTask.value

        #expect(connected.error == nil)
        #expect(quality.error == nil)
        #expect(connected.preview?.views.first?.totalCount == 2)
        #expect(quality.checkCount == 0)
        #expect(
            Set(operations.withLock { $0 })
                == Set(["entity.connectedRecordsPreview", "fieldExplanation.explain"]))

        state.markLoaded(rowID: row.id)
        #expect(!state.needsInitialLoad(for: row.id))
    }

    @Test func refreshSecondaryOverlapsSidecarsConcurrently()
        async throws
    {
        defer { DetailStub.handler.withLock { $0 = nil } }

        let row = try purchaseRowWithQualityGap()
        let previewData = Self.emptyConnectedPreviewData()
        let qualityData = Self.qualityExplanationData(entity: "purchase", id: row.id)

        let fullGate = Gate()
        let fullOps = Mutex<[String]>([])
        let fullClient = try makeClient()
        let fullConnected = ConnectedRecordsPreviewModel(
            source: EntityRef(entity: .purchase, id: row.id), client: fullClient)
        let fullQuality = DetailQualityModel(
            subject: EntityRef(entity: .purchase, id: row.id), client: fullClient)

        DetailStub.handler.withLock { handler in
            handler = { request in
                let op = request.url?.lastPathComponent ?? ""
                fullOps.withLock { $0.append(op) }
                fullGate.holdBlocking()
                switch op {
                case "entity.connectedRecordsPreview": return (200, previewData)
                case "fieldExplanation.explain": return (200, qualityData)
                default: return (200, Self.listPageData(totalCount: 0))
                }
            }
        }

        let fullRefresh = Task {
            await EntityDetailConcurrency.refreshSecondary(
                connectedRecords: fullConnected,
                quality: fullQuality,
                row: row)
        }
        await fullGate.arrivals(2)
        fullGate.open()
        await fullRefresh.value

        let recordedOps = fullOps.withLock { $0 }
        #expect(recordedOps.contains("entity.connectedRecordsPreview"))
        #expect(recordedOps.contains("fieldExplanation.explain"))
    }

    @Test func initialWaveOverlapsDetailWithRowIndependentSidecarsWithoutDuplicateFetches() async throws {
        defer { DetailStub.handler.withLock { $0 = nil } }

        let waveGate = Gate()
        defer { waveGate.open() }
        let operations = Mutex<[String]>([])
        let previewData = Self.emptyConnectedPreviewData()

        DetailStub.handler.withLock { handler in
            handler = { request in
                let op = request.url?.lastPathComponent ?? ""
                operations.withLock { $0.append(op) }
                if op == "entity.detail" || op == "entity.connectedRecordsPreview"
                    || op == "entityReport.getMany"
                {
                    waveGate.holdBlocking()
                }
                switch op {
                case "entity.detail":
                    return (200, Data(#"{"id":"VEN-4K7M","name":"Synthetic vendor"}"#.utf8))
                case "entity.connectedRecordsPreview":
                    return (200, previewData)
                case "entityReport.getMany":
                    let slots = StubNetworking.operationInput(of: request)?["slots"]?.arrayValue ?? []
                    let reports = slots.map { slot -> [String: Any] in
                        [
                            "slot": slot.stringValue ?? "",
                            "report": ["blocks": [["kind": "note", "text": "Synthetic"]], "live": false],
                        ]
                    }
                    let data = try! JSONSerialization.data(withJSONObject: ["reports": reports])
                    return (200, data)
                case "entity.connectedRecords":
                    return (200, Data(#"{"targetEntity":"purchase","totalCount":0,"items":[]}"#.utf8))
                case "entity.monthlyExpenseSpend":
                    return (200, Data("[]".utf8))
                case "entity.detailActivity":
                    return (200, Data(#"{"items":[],"nextCursor":null}"#.utf8))
                default:
                    return (200, Self.listPageData(totalCount: 0))
                }
            }
        }

        let client = try makeClient()
        let descriptor = EntityCatalog[.vendor]
        let model = GenericEntityDetailModel(descriptor: descriptor, client: client)
        let relations = RelationSectionModel.pageSections(
            of: descriptor, recordID: "VEN-4K7M", client: client)
        let connected = ConnectedRecordsPreviewModel(
            source: EntityRef(entity: .vendor, id: "VEN-4K7M"),
            client: client,
            allowedDirectRelations: descriptor.nativeConnectedDirectRelations)
        let pageLoads = RecordPageLoadStore(descriptor: descriptor, recordID: "VEN-4K7M")
        pageLoads.attach(client: client)

        let waveTask = Task {
            await EntityDetailConcurrency.loadInitialWave(
                id: "VEN-4K7M",
                model: model,
                client: client,
                relationSections: relations,
                connectedRecords: connected,
                pageLoads: pageLoads
            )
        }

        // All three row-independent waves (detail, connected preview, eager/closed reports) arrive
        // concurrently in Wave 1 before `entity.detail` finishes.
        await waveGate.arrivals(3)
        let inFlightOps = Set(operations.withLock { $0 })
        #expect(inFlightOps.contains("entity.detail"))
        #expect(inFlightOps.contains("entity.connectedRecordsPreview"))
        #expect(inFlightOps.contains("entityReport.getMany"))

        waveGate.open()
        let row = await waveTask.value
        #expect(row?.id == "VEN-4K7M")
        #expect(connected.preview != nil)
        #expect(pageLoads.reportBatch?.isLoaded == true)
        #expect(pageLoads.closedEvidenceBatch?.isLoaded == true)

        // Mounting `RecordPageContent` after preload must issue zero duplicate requests.
        let countAfterPreload = operations.withLock { $0.count }
        await pageLoads.loadSecondary(client: client, relationSections: relations, replacing: true)
        await connected.loadInitial()
        await pageLoads.closedEvidenceBatch?.loadOnce()
        let holdTask = Task { await pageLoads.reportBatch?.hold(preloaded: true) }
        await Task.yield()
        holdTask.cancel()
        await holdTask.value

        #expect(operations.withLock { $0.count } == countAfterPreload)
    }

    @Test func initialWaveReturnsSurvivorAndCancelsOldPreloadOnMergedRedirect() async throws {
        defer { DetailStub.handler.withLock { $0 = nil } }

        let sidecarGate = Gate()
        defer { sidecarGate.open() }
        DetailStub.handler.withLock { handler in
            handler = { request in
                let op = request.url?.lastPathComponent ?? ""
                if op == "entity.detail" {
                    return (200, Data(#"{"id":"VEN-NEW1","name":"Survivor vendor"}"#.utf8))
                }
                sidecarGate.holdBlocking()
                return (200, Self.listPageData(totalCount: 0))
            }
        }

        let client = try makeClient()
        let descriptor = EntityCatalog[.vendor]
        let model = GenericEntityDetailModel(descriptor: descriptor, client: client)
        let connected = ConnectedRecordsPreviewModel(
            source: EntityRef(entity: .vendor, id: "VEN-OLD1"), client: client)
        let pageLoads = RecordPageLoadStore(descriptor: descriptor, recordID: "VEN-OLD1")

        let waveTask = Task {
            await EntityDetailConcurrency.loadInitialWave(
                id: "VEN-OLD1",
                model: model,
                client: client,
                relationSections: [],
                connectedRecords: connected,
                pageLoads: pageLoads
            )
        }
        sidecarGate.open()
        let row = await waveTask.value
        #expect(row?.id == "VEN-NEW1")
        #expect(model.row?.id == "VEN-NEW1")
    }

    @Test func remoteChangeDuringInitialDetailLoadTriggersPostSettlementCatchUpReload() async throws {
        defer { DetailStub.handler.withLock { $0 = nil } }

        let detailGate = Gate()
        defer { detailGate.open() }
        let detailAttempts = Mutex(0)
        let previewData = Self.emptyConnectedPreviewData()

        DetailStub.handler.withLock { handler in
            handler = { request in
                let op = request.url?.lastPathComponent ?? ""
                if op == "entity.detail" {
                    let attempt = detailAttempts.withLock { count -> Int in
                        count += 1
                        return count
                    }
                    if attempt == 1 {
                        detailGate.holdBlocking()
                        return (200, Data(#"{"id":"VEN-4K7M","name":"Before remote write"}"#.utf8))
                    }
                    return (200, Data(#"{"id":"VEN-4K7M","name":"After remote write"}"#.utf8))
                }
                switch op {
                case "entity.connectedRecordsPreview":
                    return (200, previewData)
                case "entityReport.getMany":
                    return (200, Data(#"{"reports":[]}"#.utf8))
                case "entity.connectedRecords":
                    return (200, Data(#"{"targetEntity":"purchase","totalCount":0,"items":[]}"#.utf8))
                case "entity.monthlyExpenseSpend":
                    return (200, Data("[]".utf8))
                case "entity.detailActivity":
                    return (200, Data(#"{"items":[],"nextCursor":null}"#.utf8))
                default:
                    return (200, Self.listPageData(totalCount: 0))
                }
            }
        }

        let appModel = AppModel.preview(signedIn: true)
        let client = try makeClient()
        let descriptor = EntityCatalog[.vendor]
        let model = GenericEntityDetailModel(descriptor: descriptor, client: client)
        let pageLoads = RecordPageLoadStore(descriptor: descriptor, recordID: "VEN-4K7M")
        pageLoads.attach(client: client)

        // Mirrors `EntityDetailView.setup()`: record the baseline revision right before the
        // initial wave begins.
        let catchUp = ScreenCatchUp()
        catchUp.writes = ([.vendor], appModel.entityRevision(of: [.vendor]))

        let waveTask = Task {
            await EntityDetailConcurrency.loadInitialWave(
                id: "VEN-4K7M",
                model: model,
                client: client,
                relationSections: [],
                connectedRecords: nil,
                pageLoads: pageLoads
            )
        }

        // Wait until the initial `entity.detail` read is in flight, then deliver a remote mutation
        // for `.vendor`. While loading (`ready: false`), `EntityChangeReloadStep` must NOT
        // acknowledge the new revision.
        await detailGate.arrivals(1)
        appModel.recordRemoteEntityChanges(
            HouseholdEntityChanges(entities: [.vendor: ["VEN-4K7M"]]))
        var catchUpReloads = 0
        await EntityChangeReloadStep.run(
            catchUp: catchUp,
            keys: [.vendor],
            revision: appModel.entityRevision(of: [.vendor]),
            ready: model.phase == .loaded
        ) {
            catchUpReloads += 1
            await model.refresh(id: "VEN-4K7M")
        }
        #expect(catchUpReloads == 0)

        // Initial load settles with the pre-write payload.
        detailGate.open()
        _ = await waveTask.value
        #expect(model.phase == .loaded)
        #expect(model.row?.title == "Before remote write")

        // Now `ready` flips true, running one automatic catch-up reload that fetches post-write data.
        await EntityChangeReloadStep.run(
            catchUp: catchUp,
            keys: [.vendor],
            revision: appModel.entityRevision(of: [.vendor]),
            ready: model.phase == .loaded
        ) {
            catchUpReloads += 1
            await model.refresh(id: "VEN-4K7M")
        }
        #expect(catchUpReloads == 1)
        #expect(model.row?.title == "After remote write")
        #expect(detailAttempts.withLock { $0 } == 2)
    }

    @Test func secondaryInitialLoadRetriesAfterFailureAndSuppressesDuplicatesOnceSucceeded()
        async throws
    {
        defer { DetailStub.handler.withLock { $0 = nil } }

        let shouldFail = Mutex(true)
        let chartCalls = Mutex(0)
        let activityCalls = Mutex(0)

        DetailStub.handler.withLock { handler in
            handler = { request in
                let op = request.url?.lastPathComponent ?? ""
                if op == "entity.monthlyExpenseSpend" {
                    chartCalls.withLock { $0 += 1 }
                    if shouldFail.withLock({ $0 }) {
                        return (500, Data(#"{"code":"ERR","message":"Synthetic chart failure"}"#.utf8))
                    }
                    return (200, Data(#"[{"month":"2026-01","cents":500}]"#.utf8))
                }
                if op == "entity.detailActivity" {
                    activityCalls.withLock { $0 += 1 }
                    return (200, Data(#"{"items":[],"nextCursor":null}"#.utf8))
                }
                if op == "entity.connectedRecords" {
                    return (200, Data(#"{"targetEntity":"purchase","totalCount":0,"items":[]}"#.utf8))
                }
                return (200, Self.listPageData(totalCount: 0))
            }
        }

        let client = try makeClient()
        let descriptor = EntityCatalog[.vendor]
        let store = RecordPageLoadStore(descriptor: descriptor, recordID: "VEN-4K7M")

        // First attempt fails on the chart read; must NOT mark initial load complete.
        await store.loadSecondary(client: client, relationSections: [], replacing: true)
        #expect(store.charts["relation:expenses"]?.error != nil)
        let chartsAfterFailure = chartCalls.withLock { $0 }
        let activityAfterFailure = activityCalls.withLock { $0 }
        #expect(chartsAfterFailure >= 1)

        // Second attempt retries cleanly and succeeds (without redundantly refiring already-succeeded
        // activity).
        shouldFail.withLock { $0 = false }
        await store.loadSecondary(client: client, relationSections: [], replacing: true)
        #expect(store.charts["relation:expenses"]?.error == nil)
        #expect(store.charts["relation:expenses"]?.value?.count == 1)
        #expect(chartCalls.withLock { $0 } == chartsAfterFailure + 1)
        #expect(activityCalls.withLock { $0 } == activityAfterFailure)

        // Third attempt after clean success issues zero duplicate requests.
        let chartsAfterSuccess = chartCalls.withLock { $0 }
        await store.loadSecondary(client: client, relationSections: [], replacing: true)
        #expect(chartCalls.withLock { $0 } == chartsAfterSuccess)
    }

    @Test func secondaryInitialLoadRetriesCleanlyAfterCancellation() async throws {
        defer { DetailStub.handler.withLock { $0 = nil } }

        let firstGate = Gate()
        defer { firstGate.open() }
        let chartCalls = Mutex(0)

        DetailStub.handler.withLock { handler in
            handler = { request in
                let op = request.url?.lastPathComponent ?? ""
                if op == "entity.monthlyExpenseSpend" {
                    let count = chartCalls.withLock { n -> Int in
                        n += 1
                        return n
                    }
                    if count == 1 {
                        firstGate.holdBlocking()
                    }
                    return (200, Data(#"[{"month":"2026-01","cents":500}]"#.utf8))
                }
                if op == "entity.detailActivity" {
                    return (200, Data(#"{"items":[],"nextCursor":null}"#.utf8))
                }
                if op == "entity.connectedRecords" {
                    return (200, Data(#"{"targetEntity":"purchase","totalCount":0,"items":[]}"#.utf8))
                }
                return (200, Self.listPageData(totalCount: 0))
            }
        }

        let client = try makeClient()
        let store = RecordPageLoadStore(descriptor: EntityCatalog[.vendor], recordID: "VEN-4K7M")

        let firstCaller = Task {
            await store.loadSecondary(client: client, relationSections: [], replacing: true)
        }
        await firstGate.arrivals(1)
        firstCaller.cancel()
        await firstCaller.value
        firstGate.open()

        // Re-entering after cancellation must not be suppressed and must complete with data.
        await store.loadSecondary(client: client, relationSections: [], replacing: true)
        #expect(store.charts["relation:expenses"]?.value?.count == 1)
        #expect(store.charts["relation:expenses"]?.error == nil)
    }

    @Test func secondaryInitialLoadSurvivingCallerCompletesWhenFirstCallerCancels() async throws {
        defer { DetailStub.handler.withLock { $0 = nil } }

        let loadGate = Gate()
        defer { loadGate.open() }
        let chartCalls = Mutex(0)

        DetailStub.handler.withLock { handler in
            handler = { request in
                let op = request.url?.lastPathComponent ?? ""
                if op == "entity.monthlyExpenseSpend" {
                    chartCalls.withLock { $0 += 1 }
                    loadGate.holdBlocking()
                    return (200, Data(#"[{"month":"2026-01","cents":750}]"#.utf8))
                }
                if op == "entity.detailActivity" {
                    return (200, Data(#"{"items":[],"nextCursor":null}"#.utf8))
                }
                if op == "entity.connectedRecords" {
                    return (200, Data(#"{"targetEntity":"purchase","totalCount":0,"items":[]}"#.utf8))
                }
                return (200, Self.listPageData(totalCount: 0))
            }
        }

        let client = try makeClient()
        let store = RecordPageLoadStore(descriptor: EntityCatalog[.vendor], recordID: "VEN-4K7M")

        // Caller 1 starts speculative load; Caller 2 joins the shared load while in flight.
        let caller1 = Task {
            await store.loadSecondary(client: client, relationSections: [], replacing: true)
        }
        await loadGate.arrivals(1)

        let caller2 = Task {
            await store.loadSecondary(client: client, relationSections: [], replacing: true)
        }
        await Task.yield()

        // Cancel Caller 1: the shared task must stay alive for Caller 2 instead of aborting.
        caller1.cancel()
        await caller1.value

        loadGate.open()
        await caller2.value

        #expect(store.charts["relation:expenses"]?.value?.count == 1)
        #expect(store.charts["relation:expenses"]?.error == nil)
        #expect(chartCalls.withLock { $0 } == 1)
    }
}
