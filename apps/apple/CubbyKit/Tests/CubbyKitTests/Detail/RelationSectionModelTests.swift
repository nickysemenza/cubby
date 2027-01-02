import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyKit
@testable import CubbyKitCore

private typealias RelationStub = StubURLProtocol<RelationSectionModelTests>

@Suite("RelationSectionModel", .timeLimit(.minutes(1)), .serialized)
@MainActor
struct RelationSectionModelTests {
    private func makeClient(
        answer: @escaping StubNetworking.Answer
    ) throws -> CubbyClient {
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("tok"), for: "localhost:3000")
        return CubbyClient(
            baseURL: URL(string: "http://localhost:3000")!,
            credentials: CredentialProvider(host: "localhost:3000", store: store),
            session: RelationStub.session(answer)
        )
    }

    private func firstDerivedSection(client: CubbyClient) throws -> RelationSectionModel {
        let section = EntityKey.allCases
            .flatMap {
                RelationSectionModel.pageSections(
                    of: EntityCatalog[$0], recordID: "TST-0001", client: client)
            }
            .first { $0.hasIndirectConnections }
        return try #require(section)
    }

    private nonisolated static func listPageData(id: String) -> Data {
        Data(
            """
            {"items":[{"id":"\(id)","name":"Synthetic Row"}],
             "meta":{"pageIndex":0,"pageSize":50,"totalCount":1,"hasNextPage":false}}
            """.utf8)
    }

    private nonisolated static func connectedData(targetID: String, label: String) -> Data {
        Data(
            """
            {"targetEntity":"product","items":[{"target":{"entityKind":"product","entityId":"\(targetID)","label":"\(label)"},
              "shortestHops":2,"paths":[]}],"totalCount":1}
            """.utf8)
    }

    @Test func loadConnectionEvidenceIgnoresCancellationAndStaleResponses() async throws {
        defer { RelationStub.handler.withLock { $0 = nil } }
        let firstEvidenceGate = Gate()
        defer { firstEvidenceGate.open() }
        let evidenceCalls = Mutex(0)

        let client = try makeClient { request in
            let path = request.url?.path ?? ""
            if path.hasSuffix("/entity.list") {
                return .operation(request, (200, Self.listPageData(id: "PRD-0001")))
            }
            if path.hasSuffix("/entity.connectedRecords") {
                let call = evidenceCalls.withLock { count -> Int in
                    count += 1
                    return count
                }
                switch call {
                case 1:
                    throw URLError(.cancelled)
                case 2:
                    await firstEvidenceGate.hold()
                    return .operation(
                        request, (200, Self.connectedData(targetID: "PRD-0001", label: "Stale")))
                default:
                    return .operation(
                        request, (200, Self.connectedData(targetID: "PRD-0001", label: "Fresh")))
                }
            }
            return .operation(request, (404, Data("{}".utf8)))
        }

        let section = try firstDerivedSection(client: client)
        await section.loadInitial()
        #expect(section.connectionError == nil)

        let staleTask = Task { await section.loadConnectionEvidence() }
        await firstEvidenceGate.arrivals(1)
        await section.loadConnectionEvidence()
        #expect(section.connectionEvidence["PRD-0001"]?.target.label == "Fresh")

        firstEvidenceGate.open()
        await staleTask.value
        #expect(section.connectionEvidence["PRD-0001"]?.target.label == "Fresh")
        #expect(section.connectionError == nil)
    }
}
