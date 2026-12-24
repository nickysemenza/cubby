import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitWorkflows

private typealias CalendarScopeStub = StubURLProtocol<CalendarOrderScopeTests>

@Suite("Calendar order scope", .serialized)
@MainActor
struct CalendarOrderScopeTests {
    private final class Reads: Sendable {
        /// The `orders` each read sent.
        let log = Mutex<[String]>([])
        let offline = Mutex(false)
        func take() -> [String] {
            log.withLock { reads in
                defer { reads = [] }
                return reads
            }
        }
    }

    private func makeModel(lockedKinds: Set<CalendarEntryKind>? = nil) throws -> (CalendarModel, Reads) {
        let reads = Reads()
        CalendarScopeStub.handler.withLock { handler in
            handler = { request in
                let orders = StubNetworking.operationFields(of: request)["orders"]?.stringValue
                reads.log.withLock { $0.append(orders ?? "omitted") }
                if reads.offline.withLock({ $0 }) {
                    return (503, Data(#"{"code":"TEST","message":"Offline"}"#.utf8))
                }
                return (200, Data(#"{ "items": [], "days": {} }"#.utf8))
            }
        }
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("tok"), for: "localhost:3000")
        let client = CubbyClient(
            baseURL: URL(string: "http://localhost:3000")!,
            credentials: CredentialProvider(host: "localhost:3000", store: store),
            session: CalendarScopeStub.session())
        let day = try #require(CalendarDays.epochDay("2026-12-10"))
        return (
            CalendarModel(client: client, period: .week, lockedKinds: lockedKinds, householdDay: { day }),
            reads
        )
    }

    @Test func opensOnMineAndHoldsEachScopeApart() async throws {
        defer { CalendarScopeStub.handler.withLock { $0 = nil } }
        let (model, reads) = try makeModel()
        let mine = model.windowKey
        await model.load()
        #expect(reads.take() == ["mine", "mine", "mine"])

        model.orders = .everyone
        #expect(model.windowKey != mine)
        // Mine's records are gone before Everyone's are read.
        #expect(model.window == nil)
        // The neighbours are read again too: a prefetched Mine week never answers for Everyone.
        await model.load()
        #expect(reads.take() == ["everyone", "everyone", "everyone"])

        model.orders = .mine
        #expect(model.windowKey == mine)
        #expect(model.window != nil)
        await model.load()
        #expect(reads.take().isEmpty)
    }

    @Test func aFailedSwitchNeverShowsTheOtherScope() async throws {
        defer { CalendarScopeStub.handler.withLock { $0 = nil } }
        let (model, reads) = try makeModel()
        await model.load(prefetchingNeighbours: false)
        #expect(model.window != nil)

        reads.offline.withLock { $0 = true }
        model.orders = .everyone
        await model.load(prefetchingNeighbours: false)
        #expect(model.window == nil)
        guard case .failed = model.phase else {
            Issue.record("Expected the failure to show")
            return
        }
    }

    @Test func aListsCalendarLeavesTheScopeToItsFilters() async throws {
        defer { CalendarScopeStub.handler.withLock { $0 = nil } }
        let (model, reads) = try makeModel(lockedKinds: [.expense])
        #expect(!model.supportsOrderScope)
        await model.load(prefetchingNeighbours: false)
        #expect(reads.take() == ["everyone"])
    }
}
