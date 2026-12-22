import Foundation
import Synchronization
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitWorkflows

private final class CalendarDayStub: URLProtocol, @unchecked Sendable {
    static let handler = Mutex<StubNetworking.Handler?>(nil)
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        StubNetworking.startLoading(
            request, client: client, target: self, handler: Self.handler.withLock { $0 })
    }
    override func stopLoading() {}
    static func session() -> URLSession { StubNetworking.session(protocolClass: self) }
}

@Suite("Calendar household day change", .serialized)
@MainActor
struct CalendarDayChangeTests {
    /// Reads as `start>rolled day`, in order.
    private final class Reads: Sendable {
        let log = Mutex<[String]>([])
        let offline = Mutex(false)
        func take() -> [String] {
            log.withLock { reads in
                defer { reads = [] }
                return reads
            }
        }
    }

    private func makeModel(on day: @escaping () -> EpochDay) throws -> (CalendarModel, Reads) {
        let reads = Reads()
        CalendarDayStub.handler.withLock { handler in
            handler = { request in
                let input = StubNetworking.operationFields(of: request)
                let start = input["startDate"]?.stringValue ?? "?"
                let rolled = input["rollForwardTo"]?.stringValue
                reads.log.withLock { $0.append([start, rolled].compactMap { $0 }.joined(separator: ">")) }
                if reads.offline.withLock({ $0 }) {
                    return (503, Data(#"{"code":"TEST","message":"Offline"}"#.utf8))
                }
                let roll = rolled.map {
                    #", "rollForward": { "date": "\#($0)", "itemIds": [], "overflowCount": 0 }"#
                }
                return (200, Data(#"{ "items": [], "days": {}\#(roll ?? "") }"#.utf8))
            }
        }
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("tok"), for: "localhost:3000")
        let client = CubbyClient(
            baseURL: URL(string: "http://localhost:3000")!,
            credentials: CredentialProvider(host: "localhost:3000", store: store),
            session: CalendarDayStub.session())
        return (CalendarModel(client: client, period: .week, householdDay: day), reads)
    }

    @Test func aNewDayReReadsHeldWindowsAndKeepsThemWhileOffline() async throws {
        defer { CalendarDayStub.handler.withLock { $0 = nil } }
        let thursday = try #require(CalendarDays.epochDay("2026-12-10"))
        var day = thursday
        let (model, reads) = try makeModel { day }
        await model.load()
        #expect(reads.take() == ["2026-12-06>2026-12-10", "2026-12-13", "2026-11-29"])
        await model.refreshForHouseholdDay()
        #expect(reads.take().isEmpty)

        day += 1
        reads.offline.withLock { $0 = true }
        await model.refreshForHouseholdDay()
        #expect(model.today == thursday + 1)
        #expect(model.window?.rolledDay == thursday)
        #expect(model.phase == .ready)
        _ = reads.take()

        // The failed read is tried again on the next resume, the neighbours with it.
        reads.offline.withLock { $0 = false }
        await model.refreshForHouseholdDay()
        #expect(reads.take() == ["2026-12-06>2026-12-11", "2026-12-13", "2026-11-29"])
        #expect(model.window?.rolledDay == thursday + 1)
    }

    @Test func aWeekShowingTodayMovesToTheNewWeek() async throws {
        defer { CalendarDayStub.handler.withLock { $0 = nil } }
        let saturday = try #require(CalendarDays.epochDay("2026-12-12"))
        var day = saturday
        let (model, reads) = try makeModel { day }
        await model.load(prefetchingNeighbours: false)
        day += 1
        await model.refreshForHouseholdDay(prefetchingNeighbours: false)
        #expect(reads.take() == ["2026-12-06>2026-12-12", "2026-12-13>2026-12-13"])
        #expect(model.range.active.contains(saturday + 1))
    }
}
