import CubbyKit
import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyCooking

@MainActor
struct NutritionTrendModelTests {
    @Test(.timeLimit(.minutes(1)))
    func recomputeFinishesAfterRefreshAndIgnoresAResponseFromThePreviousMember() async throws {
        let member = Mutex("LPT-0001")
        let recomputes = [Gate(), Gate(), Gate()]
        defer { for gate in recomputes { gate.open() } }
        let started = Mutex(0)
        let session = StubURLProtocol<Self>.session { request in
            switch request.url?.lastPathComponent {
            case "coaching.getOverview":
                return .data(Self.overview.replacingOccurrences(of: "LPT-0001", with: member.withLock { $0 }))
            case "coaching.recompute":
                let index = started.withLock { started in
                    defer { started += 1 }
                    return started
                }
                await recomputes[index].hold()
                return .data(Self.recomputed)
            default: throw URLError(.resourceUnavailable)
            }
        }
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("synthetic"), for: "example.invalid")
        let client = CubbyClient(
            baseURL: URL(string: "https://example.invalid")!,
            credentials: CredentialProvider(host: "example.invalid", store: store),
            session: session)
        let model = NutritionTrendModel(client: client, initialMemberId: "LPT-0001")
        await model.refresh()
        _ = try #require(model.loadedOverview)

        let first = Task { await model.recomputeHistory() }
        await recomputes[0].arrivals()
        recomputes[0].open()
        await first.value
        try #require(!model.isRecomputing)
        #expect(model.recomputeNotice?.contains("Recomputed 2 days") == true)

        let previous = Task { await model.recomputeHistory() }
        await recomputes[1].arrivals()
        member.withLock { $0 = "LPT-0002" }
        await model.selectMember("LPT-0002")
        #expect(model.loadedOverview?.member.id == "LPT-0002")
        try #require(!model.isRecomputing)
        let current = Task { await model.recomputeHistory() }
        await recomputes[2].arrivals()
        recomputes[1].open()
        await previous.value
        #expect(model.isRecomputing)
        #expect(model.recomputeNotice == nil)
        #expect(model.recomputeError == nil)

        recomputes[2].open()
        await current.value
        #expect(!model.isRecomputing)
        #expect(model.recomputeNotice?.contains("Recomputed 2 days") == true)
    }

    private nonisolated static let recomputed = """
        {"memberId":"LPT-0001","algorithmVersion":"test","from":"2027-01-01","to":"2027-01-02",
         "recomputedDays":2}
        """

    private nonisolated static let overview = """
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

extension StubResponse {
    fileprivate nonisolated static func data(_ json: String) -> Self {
        StubResponse(200, Data("{\"ok\":true,\"data\":\(json)}".utf8))
    }
}
