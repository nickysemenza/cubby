import CubbyKit
import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyAppCore

nonisolated private enum BrowseCountsStub {
    typealias Handler = @Sendable (URLRequest) async throws -> StubResponse
    static let handler = Mutex<Handler?>(nil)

    static func session() -> URLSession {
        StubURLProtocol<BrowseCountsModelTests>.session { request in
            guard let handler = handler.withLock({ $0 }) else { throw URLError(.badServerResponse) }
            return try await handler(request)
        }
    }
}

@MainActor
@Suite("BrowseCountsModel", .serialized, .timeLimit(.minutes(1)))
struct BrowseCountsModelTests {
    private func makeClient() throws -> CubbyClient {
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("synthetic-token"), for: "cubby.example")
        return CubbyClient(
            baseURL: URL(string: "https://cubby.example")!,
            credentials: CredentialProvider(host: "cubby.example", store: store),
            session: BrowseCountsStub.session())
    }

    @Test func concurrentNonForcedLoadsCoalesceIntoOneRequest() async throws {
        defer { BrowseCountsStub.handler.withLock { $0 = nil } }
        let gate = Gate()
        let requests = Mutex(0)
        BrowseCountsStub.handler.withLock {
            $0 = { request in
                #expect(request.url?.path == "/api/operations/dashboard.counts")
                requests.withLock { $0 += 1 }
                try await gate.pass()
                return StubResponse(200, Data(#"{"ok":true,"data":{"product":42,"task":7}}"#.utf8))
            }
        }

        let client = try makeClient()
        let model = BrowseCountsModel()
        #expect(model.needsLoad(for: "cubby.example"))

        let first = Task { await model.load(client: client, host: "cubby.example") }
        await gate.arrivals()
        let second = Task { await model.load(client: client, host: "cubby.example") }
        gate.open()

        await first.value
        await second.value

        #expect(requests.withLock { $0 } == 1)
        #expect(!model.needsLoad(for: "cubby.example"))
        #expect(model.count(for: .product) == 42)
        #expect(model.count(for: .task) == 7)
    }

    @Test func applySeedsCountsAndResetClearsHost() throws {
        let model = BrowseCountsModel()
        let counts = EntityCounts(fields: ["product": .number(12), "meal": .number(3)])
        model.apply(.success(counts), host: "cubby.example")
        #expect(!model.needsLoad(for: "cubby.example"))
        #expect(model.count(for: .product) == 12)
        #expect(model.count(for: .meal) == 3)

        model.reset()
        #expect(model.needsLoad(for: "cubby.example"))
        #expect(model.count(for: .product) == nil)
    }
}
