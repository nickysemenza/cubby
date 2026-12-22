import CubbyKit
import Foundation
import Testing

@testable import Cubby

@Suite("Health sync presentation")
struct HealthSyncPresentationTests {
    private static let types = (0..<212).map { "HKQuantityTypeIdentifierT\($0)" }

    private func status() throws -> HealthStatus {
        let json = """
            {"member":"LPY-2222","owner":true,"members":[],"connected":true,
             "generation":"5b8f9c1e-0000-4000-8000-000000000001","types":\(Self.types),
             "checks":[],"run":null,"reportedAt":null,"coverage":[]}
            """
        return try JSONDecoder.cubby().decode(HealthStatus.self, from: Data(json.utf8))
    }

    private func run(phase: HealthRunPhase, done: Int) -> HealthRun {
        HealthRun(
            phase: phase, startedAt: .now, typesPlanned: 212, typesDone: done, historyComplete: 187,
            historyTotal: 212, samples: 0, deletions: 0, samplesPerSecond: nil, etaLowSeconds: nil,
            etaHighSeconds: nil, etaIsLowerBound: false, active: [], next: nil, pausedReason: nil,
            nextRetryAt: nil, lastSuccessAt: nil)
    }

    /// A refresh re-checking finished types used to drop "187 of 212 checked" to
    /// "Checking recent readings · 23 of 212".
    @Test func refreshNeverLowersImportedHistory() throws {
        let rows = Self.types.enumerated().map { index, id in
            HealthLiveTypeSnapshot(
                identifier: id, state: index < 50 ? .syncing : .upToDate, backfillComplete: index < 187,
                recentPassComplete: true, earliestAuthorizedDate: nil, lastAttemptAt: .now,
                lastSuccessAt: .now)
        }
        let live = HealthLiveSyncProgress(
            generation: "5b8f9c1e-0000-4000-8000-000000000001", isRunning: true, isRefreshing: true,
            pausedReason: nil, run: run(phase: .catchUp, done: 23), totalUploadedSamples: 0, types: rows)
        let summary = HealthArchiveSummary(status: try status(), live: live)
        #expect(summary.checkedTypes == 187)
        #expect(summary.progressHeadline == "History imported · 187 of 212 types")
        let story = HealthSyncNarrative(summary: summary, now: .now)
        #expect(story.title == "Checking for new readings")
        #expect(story.runLine == "This check: 23 of 212 types")
    }

    private final class FixtureBundle {}

    private struct SyncVectors: Decodable {
        struct Story: Decodable {
            let name: String
            let status: HealthStatus
            let title: String
            let eta: String?
        }
        struct ETA: Decodable {
            let low: Double?
            let high: Double?
            let lowerBound: Bool
            let phase: HealthRunPhase
            let text: String
        }
        let now: Date
        let cases: [Story]
        let eta: [ETA]
    }

    @Test func matchesSharedSyncVectors() throws {
        let url = try #require(
            Bundle(for: FixtureBundle.self).url(forResource: "health-sync-story", withExtension: "json"))
        let data = try Data(contentsOf: url)
        let vectors = try JSONDecoder.cubby().decode(SyncVectors.self, from: data)
        #expect(!vectors.cases.isEmpty)
        for vector in vectors.cases {
            let summary = HealthArchiveSummary(status: vector.status, live: nil, now: vectors.now)
            let story = HealthSyncNarrative(summary: summary, now: vectors.now)
            #expect(story.title == vector.title, "\(vector.name)")
            #expect(story.etaLine == vector.eta, "\(vector.name)")
            #expect(summary.checkedTypes == 1, "\(vector.name)")
        }
        for vector in vectors.eta {
            #expect(
                HealthPresentation.etaText(
                    low: vector.low, high: vector.high, isLowerBound: vector.lowerBound, phase: vector.phase
                ) == vector.text)
        }
    }

    /// New Apple Health data queues a finished type again. That used to lower "This check".
    @Test func requeuedTypesStayCounted() {
        let all: Set = ["a", "b", "c"]
        #expect(HealthSyncEngine.typesDone(counted: all, checked: ["a", "b"], remaining: ["a", "c"]) == 2)
        #expect(HealthSyncEngine.typesDone(counted: all, checked: all, remaining: ["a"]) == 2)
        #expect(HealthSyncEngine.typesDone(counted: all, checked: all, remaining: []) == 3)
    }

    /// Time spent suspended used to count, showing about 200/s while uploads ran at thousands.
    @Test func uploadRateIgnoresSuspendedTime() throws {
        let start = Date(timeIntervalSinceReferenceDate: 0)
        let resumed = start.addingTimeInterval(800)
        let before = (0..<5).map { (at: start.addingTimeInterval(Double($0)), samples: 2_000) }
        let after = (0..<5).map { (at: resumed.addingTimeInterval(Double($0)), samples: 2_000) }
        let last = resumed.addingTimeInterval(4)
        #expect(HealthSyncEngine.uploadRate(before + after, now: last) == 2_000)
        #expect(HealthSyncEngine.uploadRate(before, now: resumed) == nil)
        #expect(HealthSyncEngine.uploadRate([], now: start) == nil)
    }

    @Test func historyPartsUseExactCountsUntilTheLimit() {
        let start = Date(timeIntervalSinceReferenceDate: 0)
        let end = start.addingTimeInterval(100)
        func size(_ count: Int, last: TimeInterval?) -> Double {
            HealthSyncEngine.estimatePartSize(
                count: count, last: last.map(start.addingTimeInterval), start: start, end: end, limit: 2_000)
        }
        #expect(size(0, last: nil) == 0)
        #expect(size(7, last: 50) == 7)
        // 2,000 samples in the first quarter: about 8,000 in the whole part.
        #expect(size(2_000, last: 25) == 8_000)
    }
}
