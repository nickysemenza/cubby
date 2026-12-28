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

        #expect(state.action(for: row.id, showsFullRecord: false) == nil)
        #expect(operations.withLock { $0 }.isEmpty)

        let action = try #require(state.action(for: row.id, showsFullRecord: true))
        #expect(action == .loadInitial)

        let loadTask = Task {
            await EntityDetailConcurrency.loadFullRecordSidecars(
                connectedRecords: connected,
                quality: quality,
                row: row,
                refreshing: action == .refresh)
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
        #expect(state.action(for: row.id, showsFullRecord: true) == nil)

        state.markStaleIfLoaded()
        #expect(state.action(for: row.id, showsFullRecord: false) == nil)
        #expect(state.action(for: row.id, showsFullRecord: true) == .refresh)
    }

    @Test func refreshSecondaryOverlapsAllPageRelationSectionsAndSidecarsConcurrently()
        async throws
    {
        defer { DetailStub.handler.withLock { $0 = nil } }

        let descriptor = EntityCatalog[.purchase]
        let row = try purchaseRowWithQualityGap()
        let previewData = Self.emptyConnectedPreviewData()
        let qualityData = Self.qualityExplanationData(entity: "purchase", id: row.id)

        let fullGate = Gate()
        let fullOps = Mutex<[String]>([])
        let fullClient = try makeClient()
        let fullSections = RelationSectionModel.pageSections(
            of: descriptor, recordID: row.id, client: fullClient)
        #expect(!fullSections.isEmpty)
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
                relationSections: fullSections,
                connectedRecords: fullConnected,
                quality: fullQuality,
                row: row,
                includeConnectionEvidence: true)
        }
        await fullGate.arrivals(fullSections.count + 2)
        fullGate.open()
        await fullRefresh.value

        let recordedOps = fullOps.withLock { $0 }
        #expect(recordedOps.contains("entity.connectedRecordsPreview"))
        #expect(recordedOps.contains("fieldExplanation.explain"))
        #expect(recordedOps.filter { $0 == "entity.list" }.count == fullSections.count)
    }
}
