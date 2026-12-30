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

    private nonisolated static func listPageData(totalCount: Int) -> Data {
        Data(
            """
            {"items":[],"meta":{"pageIndex":0,"pageSize":50,"totalCount":\(totalCount),"hasNextPage":false}}
            """.utf8)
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
}
