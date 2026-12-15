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
             "generation":"5b8f9c1e-0000-4000-8000-000000000001","types":\(Self.types),"grants":[],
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
                lastSuccessAt: .now, requiresInteractiveSelection: false)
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

    @Test func etaStaysARange() {
        #expect(
            HealthPresentation.etaText(low: nil, high: nil, isLowerBound: false, phase: .history)
                == "Estimating time left…")
        #expect(
            HealthPresentation.etaText(low: 120, high: 480, isLowerBound: false, phase: .history)
                == "2–8 min left")
        #expect(
            HealthPresentation.etaText(low: 300, high: 900, isLowerBound: true, phase: .history)
                == "At least 5 min left")
        #expect(
            HealthPresentation.etaText(low: 10, high: 30, isLowerBound: false, phase: .catchUp)
                == "Less than a minute left")
        #expect(
            HealthPresentation.etaText(low: 10, high: 30, isLowerBound: false, phase: .recent)
                == "Less than a minute left, then older history")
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

    @Test func historyEstimateExtrapolatesRecentDensity() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let day: TimeInterval = 86_400
        // 300 readings in a full 30-day window, history back one year: about 3,650.
        let recent = (0..<300).map { now.addingTimeInterval(-Double($0) * day / 10) }
        let estimate = HealthSyncEngine.estimateHistorySize(
            recent: recent, windowStart: now.addingTimeInterval(-30 * day), limit: 1_000,
            oldest: now.addingTimeInterval(-365 * day), now: now)
        #expect((3_500...3_800).contains(estimate))
        #expect(
            HealthSyncEngine.estimateHistorySize(
                recent: [], windowStart: now, limit: 1_000, oldest: nil, now: now) == 0)
    }
}
