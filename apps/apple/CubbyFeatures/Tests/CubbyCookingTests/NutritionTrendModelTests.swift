import CubbyKit
import Foundation
import Synchronization
import Testing

@testable import CubbyCooking

@MainActor
struct NutritionTrendModelTests {
    @Test(.timeLimit(.minutes(1)))
    func recomputeFinishesAfterRefreshAndIgnoresAResponseFromThePreviousMember() async throws {
        let (pending, responses) = AsyncStream<RecomputeStub>.makeStream()
        RecomputeStub.responses.withLock { $0 = responses }
        RecomputeStub.member.withLock { $0 = "LPT-0001" }
        defer {
            RecomputeStub.responses.withLock { $0 = nil }
            responses.finish()
        }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [RecomputeStub.self]
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("synthetic"), for: "example.invalid")
        let client = CubbyClient(
            baseURL: URL(string: "https://example.invalid")!,
            credentials: CredentialProvider(host: "example.invalid", store: store),
            session: URLSession(configuration: config))
        let model = NutritionTrendModel(client: client, initialMemberId: "LPT-0001")
        await model.refresh()
        _ = try #require(model.loadedOverview)

        var requests = pending.makeAsyncIterator()
        let first = Task { await model.recomputeHistory() }
        let firstResponse = await requests.next()
        try #require(firstResponse).answerRecompute()
        await first.value
        try #require(!model.isRecomputing)
        #expect(model.recomputeNotice?.contains("Recomputed 2 days") == true)

        let previous = Task { await model.recomputeHistory() }
        let previousResponse = await requests.next()
        RecomputeStub.member.withLock { $0 = "LPT-0002" }
        await model.selectMember("LPT-0002")
        #expect(model.loadedOverview?.member.id == "LPT-0002")
        try #require(!model.isRecomputing)
        let current = Task { await model.recomputeHistory() }
        let currentResponse = await requests.next()
        try #require(previousResponse).answerRecompute()
        await previous.value
        #expect(model.isRecomputing)
        #expect(model.recomputeNotice == nil)
        #expect(model.recomputeError == nil)

        try #require(currentResponse).answerRecompute()
        await current.value
        #expect(!model.isRecomputing)
        #expect(model.recomputeNotice?.contains("Recomputed 2 days") == true)
    }
}

/// The continuation transfers each Foundation-owned request to the test for a single response.
nonisolated private final class RecomputeStub: URLProtocol, @unchecked Sendable {
    static let responses = Mutex<AsyncStream<RecomputeStub>.Continuation?>(nil)
    static let member = Mutex("LPT-0001")

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        switch request.url?.lastPathComponent {
        case "coaching.getOverview":
            reply(Self.overview.replacingOccurrences(of: "LPT-0001", with: Self.member.withLock { $0 }))
        case "coaching.recompute":
            if let continuation = Self.responses.withLock({ $0 }) {
                continuation.yield(self)
            } else {
                client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            }
        default:
            client?.urlProtocol(self, didFailWithError: URLError(.resourceUnavailable))
        }
    }

    func answerRecompute() {
        reply(
            """
            {"memberId":"LPT-0001","algorithmVersion":"test","from":"2027-01-01","to":"2027-01-02",
             "recomputedDays":2}
            """)
    }

    private func reply(_ data: String) {
        let response = HTTPURLResponse(
            url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data("{\"ok\":true,\"data\":\(data)}".utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    private static let overview = """
        {"member":{"id":"LPT-0001","name":"Synthetic member","isOwner":true},
         "asOfDate":"2027-01-03","algorithmVersion":"test","program":null,"todayTarget":null,
         "latestState":null,"series":[],"expenditureStatus":"none","lastExpenditureUpdateDate":null,
         "latestUpdateBreakdown":null,"coverageSummary":{"asOfClosedDate":null,"windowDays":0,
           "historyAgeDays":0,"validIntakeDays":0,"minValidIntakeDays":0,"fastingDays":0,
           "partialOrUncertainDays":0,"maxPartialOrUncertainDays":0,"weighInDays":0,"minWeighInDays":0,
           "earlyHalfWeighIns":0,"recentHalfWeighIns":0,"daysSinceValidIntake":null,
           "maxDaysSinceValidIntake":0,"daysSinceWeighIn":null,"maxDaysSinceWeighIn":0},
         "resumeCriteria":[],"projectedWeightPoints":[],"pendingCheckIn":null,"recentCheckIns":[],
         "uncertainDays":[],"historySummary":{"hasHistoricalData":false,"earliestDate":null,
           "latestDate":null,"dailyIntakeCount":0,"foodEntryCount":0,"bodyMeasurementCount":0,
           "targetSnapshotCount":0,"trendBenchmarkCount":0,"expenditureBenchmarkCount":0},"disclaimer":""}
        """
}
