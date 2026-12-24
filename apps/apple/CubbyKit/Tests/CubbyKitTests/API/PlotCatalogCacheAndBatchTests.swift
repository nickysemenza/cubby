import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitWorkflows

private enum BatchAndCacheStub {
    typealias Handler = @Sendable (URLRequest) async throws -> StubResponse
    static let handler = Mutex<Handler?>(nil)

    static func session() -> URLSession {
        StubURLProtocol<PlotCatalogCacheAndBatchTests>.session { request in
            guard let handler = handler.withLock({ $0 }) else { throw URLError(.badServerResponse) }
            return try await handler(request)
        }
    }
}

@Suite("Plot catalog cache and Today batch", .serialized, .timeLimit(.minutes(1)))
struct PlotCatalogCacheAndBatchTests {
    private static func makeClient() throws -> CubbyClient {
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("synthetic-token"), for: "cubby.example")
        return CubbyClient(
            baseURL: URL(string: "https://cubby.example")!,
            credentials: CredentialProvider(host: "cubby.example", store: store),
            session: BatchAndCacheStub.session())
    }

    private static let sampleCatalogJSON =
        #"{"metrics":[{"id":"expense.spending_net","source":"expense","label":"Net spend","shortLabel":"Spend","domain":"finance","description":"","unit":"currency","missingPolicy":"zero","defaultAggregation":"sum","defaultChart":"bar","additive":true,"countNoun":["item","items"],"supportedGranularities":["day"],"supportedGroupBys":[],"supportedFilters":[],"requiresHealthAccess":false,"supportsCompare":true}],"presets":[],"healthAuthorized":true}"#

    @Test func plotCatalogCacheCoalescesInFlightHonorsTTLAndInvalidates() async throws {
        let clock = Mutex(ContinuousClock.now)
        let cache = PlotCatalogCache(ttl: .seconds(900), now: { clock.withLock { $0 } })
        let catalog = try JSONDecoder.cubby().decode(
            PlotCatalogOutput.self, from: Data(Self.sampleCatalogJSON.utf8))

        let gate = Gate()
        let fetchCount = Mutex(0)
        let fetch: @Sendable () async throws -> PlotCatalogOutput = {
            fetchCount.withLock { $0 += 1 }
            try await gate.pass()
            return catalog
        }

        // Two concurrent callers share one in-flight fetch.
        let first = Task { try await cache.load(for: nil, fetch: fetch) }
        await gate.arrivals()
        let second = Task { try await cache.load(for: nil, fetch: fetch) }
        gate.open()
        let a = try await first.value
        let b = try await second.value
        #expect(a.healthAuthorized == true)
        #expect(b.healthAuthorized == true)
        #expect(fetchCount.withLock { $0 } == 1)
        #expect(await cache.hasFresh(for: nil))

        // Within TTL, returns cached value without refetching.
        clock.withLock { $0 = $0.advanced(by: .seconds(600)) }
        _ = try await cache.load(for: nil) {
            fetchCount.withLock { $0 += 1 }
            return catalog
        }
        #expect(fetchCount.withLock { $0 } == 1)

        // Past TTL, refetches once.
        clock.withLock { $0 = $0.advanced(by: .seconds(400)) }
        #expect(!(await cache.hasFresh(for: nil)))
        _ = try await cache.load(for: nil) {
            fetchCount.withLock { $0 += 1 }
            return catalog
        }
        #expect(fetchCount.withLock { $0 } == 2)

        // Explicit invalidation clears cache immediately.
        await cache.invalidate()
        #expect(!(await cache.hasFresh(for: nil)))
        _ = try await cache.load(for: nil) {
            fetchCount.withLock { $0 += 1 }
            return catalog
        }
        #expect(fetchCount.withLock { $0 } == 3)
    }

    @Test func fetchTodayBatchSendsOneRequestSettlesIndependentlyAndSeedsPlotCatalog() async throws {
        defer { BatchAndCacheStub.handler.withLock { $0 = nil } }
        let requestPaths = Mutex<[String]>([])
        BatchAndCacheStub.handler.withLock {
            $0 = { request in
                let path = request.url?.path ?? ""
                requestPaths.withLock { $0.append(path) }
                #expect(
                    path
                        == "/api/operations/batch~entityReport.get,calendar.range,meal.getNutrition,machinery.needsYou,auditLog.list,dashboard.counts,plot.catalog"
                )
                let lines = [
                    #"{"i":0,"r":{"ok":true,"value":{"ok":true,"data":{"blocks":[]}}}}"#,
                    #"{"i":1,"r":{"ok":true,"value":{"ok":true,"data":{"items":[],"days":{}}}}}"#,
                    #"{"i":2,"r":{"ok":true,"value":{"ok":false,"error":{"code":"SERVICE_UNAVAILABLE","message":"Nutrition offline"}}}}"#,
                    #"{"i":3,"r":{"ok":true,"value":{"ok":true,"data":{"totalCount":1,"clusterCount":1,"alertCount":1,"missingFactCount":0,"items":[],"groups":[]}}}}"#,
                    #"{"i":4,"r":{"ok":true,"value":{"ok":true,"data":{"entries":[],"nextCursor":null}}}}"#,
                    #"{"i":5,"r":{"ok":true,"value":{"ok":true,"data":{"product":15,"task":4}}}}"#,
                    #"{"i":6,"r":{"ok":true,"value":{"ok":true,"data":\#(Self.sampleCatalogJSON)}}}"#,
                ]
                return StubResponse(
                    200, Data((lines.joined(separator: "\n") + "\n").utf8),
                    headers: ["Content-Type": "application/x-ndjson"])
            }
        }

        let client = try Self.makeClient()
        let day = try #require(CalendarDays.epochDay(PlainDate(rawValue: "2026-12-17")))
        let batch = try await client.fetchTodayBatch(
            day: "2026-12-17",
            calendarDay: day,
            includeCounts: true,
            includePlotCatalog: true,
            orders: .mine)

        #expect(requestPaths.withLock { $0.count } == 1)
        if case .success(let report) = batch.tasks {
            #expect(report.blocks.isEmpty)
        } else {
            Issue.record("Expected tasks to succeed")
        }
        if case .success(let events) = batch.events {
            #expect(events.isEmpty)
        } else {
            Issue.record("Expected events to succeed")
        }
        if case .failure(let error) = batch.nutrition {
            #expect((error as? CubbyAPIError)?.status == 503)
        } else {
            Issue.record("Expected nutrition failure to remain isolated from siblings")
        }
        if case .success(let digest) = batch.needsYou {
            #expect(digest.alertCount == 1)
        } else {
            Issue.record("Expected needsYou to succeed")
        }
        if case .success(let counts)? = batch.counts {
            #expect(counts.count(for: .product) == 15)
            #expect(counts.count(for: .task) == 4)
        } else {
            Issue.record("Expected counts to succeed")
        }

        // Follow-up `cachedPlotCatalog` hits the cache seeded by the batch without a network call.
        #expect(await client.hasFreshPlotCatalog(HealthScope()))
        let cached = try await client.cachedPlotCatalog(HealthScope())
        #expect(cached.healthAuthorized == true)
        #expect(requestPaths.withLock { $0.count } == 1)
    }
}
