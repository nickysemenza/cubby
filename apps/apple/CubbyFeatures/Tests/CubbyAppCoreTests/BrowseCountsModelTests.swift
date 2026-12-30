import CubbyKit
import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyAppCore

@MainActor
@Suite("BrowseCountsModel", .serialized, .timeLimit(.minutes(1)))
struct BrowseCountsModelTests {
    private func makeClient(_ answer: @escaping StubNetworking.Answer) throws -> CubbyClient {
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("synthetic-token"), for: "cubby.example")
        return CubbyClient(
            baseURL: URL(string: "https://cubby.example")!,
            credentials: CredentialProvider(host: "cubby.example", store: store),
            session: StubURLProtocol<BrowseCountsModelTests>.session(answer))
    }

    @Test func concurrentNonForcedLoadsCoalesceIntoOneRequest() async throws {
        let gate = Gate()
        let requests = Mutex(0)
        let client = try makeClient { request in
            #expect(request.url?.path == "/api/operations/dashboard.counts")
            requests.withLock { $0 += 1 }
            try await gate.pass()
            return StubResponse(200, Data(#"{"ok":true,"data":{"product":42,"task":7}}"#.utf8))
        }
        let model = BrowseCountsModel()
        #expect(model.needsLoad(for: "cubby.example"))

        let first = Task { await model.load(client: client, host: "cubby.example") }
        await gate.arrivals()
        let secondStarted = Gate()
        let second = Task {
            secondStarted.signal()
            await model.load(client: client, host: "cubby.example")
            #expect(model.count(for: .product) == 42)
        }
        await secondStarted.arrivals()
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
