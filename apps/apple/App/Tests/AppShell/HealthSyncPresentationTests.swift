import CubbyDesignSystem
import CubbyKit
import Foundation
import HealthKit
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
                recentPassComplete: true, earliestAuthorizedDate: nil,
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

    @Test func serverPresentationDrivesArchiveSummaryAndNarrativeWhenNotLive() throws {
        let json = """
            {
              "member": "LPY-2222", "owner": true, "members": [], "connected": true,
              "generation": null, "types": ["HKQuantityTypeIdentifierBodyMass"],
              "checks": [], "run": null, "reportedAt": null, "coverage": [],
              "presentation": {
                "summary": {
                  "connected": true, "isSyncing": false, "isStale": true, "hasIssues": true,
                  "hasUncheckedTypes": true, "isAllChecked": false, "totalTypes": 2,
                  "checkedTypes": 1, "incompleteTypes": 1, "failedTypes": 1,
                  "failedTitle": "Steps", "waitingForUnlockTypes": 0,
                  "needsAuthorizationTypes": 0, "unavailableTypes": 0, "limitedHistoryTypes": 0,
                  "totalSamples": 42, "measurementsWithSamples": 1,
                  "oldestSample": "2025-01-01T00:00:00.000Z",
                  "lastCheckedAt": "2026-06-01T11:55:00.000Z",
                  "statusBadge": { "text": "Waiting for iPhone", "tone": "warning", "icon": "offline" },
                  "progressFraction": 0.5,
                  "progressHeadline": "History imported · 1 of 2 types",
                  "attentionSummary": "Steps couldn’t sync · 1 still missing older history"
                },
                "narrative": {
                  "title": "Waiting for iPhone", "tone": "warning", "syncing": false,
                  "historyDone": 1, "historyTotal": 2,
                  "runLine": "Last progress 5m ago. Open Cubby on your iPhone to continue.",
                  "etaLine": null, "nowLine": null, "nextLine": null, "keepOpenLine": null,
                  "freshnessLine": "Last checked 5m ago",
                  "lastCheckedAt": "2026-06-01T11:55:00.000Z",
                  "stalledSince": null, "retryAt": null
                },
                "measurements": [
                  {
                    "type": "HKQuantityTypeIdentifierBodyMass", "title": "Weight",
                    "icon": "weight", "supportsSeriesChart": true,
                    "stateLabel": "Checked", "tone": "positive", "isSyncing": false,
                    "dateSpan": "Jan 1, 2025 – Jun 1, 2026",
                    "checkedAt": "2026-06-01T11:55:00.000Z", "earliestAuthorized": null,
                    "count": 42, "complete": true
                  }
                ]
              }
            }
            """
        let decoded = try JSONDecoder.cubby().decode(HealthStatus.self, from: Data(json.utf8))
        let summary = HealthArchiveSummary(status: decoded, live: nil)
        #expect(!summary.isUsingLiveSession)
        #expect(summary.statusBadge.text == "Waiting for iPhone")
        #expect(summary.progressHeadline == "History imported · 1 of 2 types")
        #expect(summary.attentionSummary == "Steps couldn’t sync · 1 still missing older history")
        #expect(summary.totalSamples == 42)

        let story = HealthSyncNarrative(
            summary: summary, serverNarrative: decoded.presentation?.narrative, now: .now)
        #expect(story.title == "Waiting for iPhone")
        #expect(story.runLine == "Last progress 5m ago. Open Cubby on your iPhone to continue.")

        let rowState = HealthMeasurementRowState(
            presentation: decoded.presentation?.measurements.first, liveType: nil)
        #expect(rowState.label == "Checked")
        #expect(rowState.tone == .positive)
        #expect(rowState.dateSpan == "Jan 1, 2025 – Jun 1, 2026")
    }

    @Test func liveUpToDateAndPossiblyStaleOverrideStaleServerPresentation() throws {
        let staleSyncing = try JSONDecoder.cubby().decode(
            HealthMeasurementPresentation.self,
            from: Data(
                """
                {
                  "type": "HKQuantityTypeIdentifierBodyMass", "title": "Weight",
                  "icon": "weight", "supportsSeriesChart": true,
                  "stateLabel": "Syncing", "tone": "neutral", "isSyncing": true,
                  "dateSpan": "Jan 1, 2025 – Jun 1, 2026",
                  "checkedAt": "2026-06-01T11:55:00.000Z", "earliestAuthorized": null,
                  "count": 42, "complete": false
                }
                """.utf8))

        let liveUpToDate = HealthLiveTypeSnapshot(
            identifier: "HKQuantityTypeIdentifierBodyMass",
            state: .upToDate,
            backfillComplete: true,
            recentPassComplete: true,
            earliestAuthorizedDate: nil,
            lastSuccessAt: .now)
        let syncedRow = HealthMeasurementRowState(
            presentation: staleSyncing, liveType: liveUpToDate)
        #expect(!syncedRow.isSyncing)
        #expect(syncedRow.label == "Checked")
        #expect(syncedRow.tone == .positive)

        let liveIncomplete = HealthLiveTypeSnapshot(
            identifier: "HKQuantityTypeIdentifierBodyMass",
            state: .upToDate,
            backfillComplete: false,
            recentPassComplete: true,
            earliestAuthorizedDate: nil,
            lastSuccessAt: .now)
        let incompleteRow = HealthMeasurementRowState(
            presentation: staleSyncing, liveType: liveIncomplete)
        #expect(!incompleteRow.isSyncing)
        #expect(incompleteRow.label == "Backfill incomplete")
        #expect(incompleteRow.tone == .warning)

        let liveStale = HealthLiveTypeSnapshot(
            identifier: "HKQuantityTypeIdentifierBodyMass",
            state: .possiblyStale,
            backfillComplete: true,
            recentPassComplete: true,
            earliestAuthorizedDate: nil,
            lastSuccessAt: .now.addingTimeInterval(-30_000))
        let staleRow = HealthMeasurementRowState(
            presentation: staleSyncing, liveType: liveStale)
        #expect(!staleRow.isSyncing)
        #expect(staleRow.label == "Possibly stale")
        #expect(staleRow.tone == .warning)

        // Chart capability fallback works when server presentation hasn't loaded yet.
        #expect(HealthPresentation.supportsSeriesChart("HKQuantityTypeIdentifierBodyMass"))
        #expect(HealthPresentation.supportsSeriesChart("HKActivitySummaryTypeIdentifier"))
        #expect(!HealthPresentation.supportsSeriesChart("HKCategoryTypeIdentifierSleepAnalysis"))
    }

    private final class FixtureBundle {}

    private struct SyncVectors: Decodable {
        struct ETA: Decodable {
            let low: Double?
            let high: Double?
            let lowerBound: Bool
            let phase: HealthRunPhase
            let text: String
        }
        let eta: [ETA]
    }

    @Test func liveImportEtaMatchesSharedVectors() throws {
        let url = try #require(
            Bundle(for: FixtureBundle.self).url(forResource: "health-sync-story", withExtension: "json"))
        let data = try Data(contentsOf: url)
        let vectors = try JSONDecoder.cubby().decode(SyncVectors.self, from: data)
        #expect(!vectors.eta.isEmpty)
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

    @Test func wideningEarliestAuthorizedDateResetsHistoryETAFields() {
        let later = Date(timeIntervalSinceReferenceDate: 1_000_000)
        let earlier = Date(timeIntervalSinceReferenceDate: 500_000)
        let narrow = Date(timeIntervalSinceReferenceDate: 1_500_000)

        var checkpoint = HealthTypeCheckpoint()
        checkpoint.earliestAuthorizedDate = later
        checkpoint.anchorData = Data([1, 2, 3])
        checkpoint.backfillComplete = true
        checkpoint.recentPassComplete = true
        checkpoint.estimatedSampleCount = 12_000
        checkpoint.lastHistoryEstimateAttemptAt = later
        checkpoint.drainedCount = 9_500

        // Narrowing keeps the anchor and history ETA counters intact.
        #expect(HealthSyncEngine.applyEarliestAuthorizedDate(narrow, to: &checkpoint))
        #expect(checkpoint.earliestAuthorizedDate == narrow)
        #expect(checkpoint.anchorData == Data([1, 2, 3]))
        #expect(checkpoint.backfillComplete)
        #expect(checkpoint.estimatedSampleCount == 12_000)
        #expect(checkpoint.lastHistoryEstimateAttemptAt == later)
        #expect(checkpoint.drainedCount == 9_500)

        // Widening to an earlier date clears anchor and ETA counters so history re-estimates.
        #expect(HealthSyncEngine.applyEarliestAuthorizedDate(earlier, to: &checkpoint))
        #expect(checkpoint.earliestAuthorizedDate == earlier)
        #expect(checkpoint.anchorData == nil)
        #expect(!checkpoint.backfillComplete)
        #expect(!checkpoint.recentPassComplete)
        #expect(checkpoint.estimatedSampleCount == nil)
        #expect(checkpoint.lastHistoryEstimateAttemptAt == nil)
        #expect(checkpoint.drainedCount == 0)

        // Widening from a limited date to unlimited (`nil`) also resets ETA counters.
        checkpoint.anchorData = Data([4, 5])
        checkpoint.backfillComplete = true
        checkpoint.estimatedSampleCount = 3_000
        checkpoint.lastHistoryEstimateAttemptAt = later
        checkpoint.drainedCount = 3_000
        #expect(HealthSyncEngine.applyEarliestAuthorizedDate(nil, to: &checkpoint))
        #expect(checkpoint.earliestAuthorizedDate == nil)
        #expect(checkpoint.anchorData == nil)
        #expect(!checkpoint.backfillComplete)
        #expect(checkpoint.estimatedSampleCount == nil)
        #expect(checkpoint.lastHistoryEstimateAttemptAt == nil)
        #expect(checkpoint.drainedCount == 0)
    }

    @Test func historyLowerBoundUsesPerTypePageLimitForHeavySeriesTypes() {
        var ecg = HealthTypeCheckpoint()
        ecg.estimatedSampleCount = 10
        ecg.drainedCount = 10

        var route = HealthTypeCheckpoint()
        route.estimatedSampleCount = 20
        route.drainedCount = 25

        let ecgID = HKObjectType.electrocardiogramType().identifier
        let routeID = HKSeriesType.workoutRoute().identifier
        let estimate = HealthSyncEngine.historySamplesRemaining(for: [
            (identifier: ecgID, checkpoint: ecg),
            (identifier: routeID, checkpoint: route),
        ])
        #expect(estimate.isLowerBound)
        #expect(estimate.samplesLeft == 15)
    }

    @Test func liveSummaryAttentionSummaryHonorsReferenceNow() throws {
        let reportedAt = Date(timeIntervalSince1970: 1_800_000_000)
        let retryAt = reportedAt.addingTimeInterval(300)
        let run = HealthRun(
            phase: .history, startedAt: reportedAt, typesPlanned: 1, typesDone: 0,
            historyComplete: 0, historyTotal: 1, samples: 0, deletions: 0,
            samplesPerSecond: nil, etaLowSeconds: nil, etaHighSeconds: nil,
            etaIsLowerBound: false, active: [], next: nil, pausedReason: nil,
            nextRetryAt: retryAt, lastSuccessAt: nil)
        let encoder = JSONEncoder.cubby()
        let runJSON = String(decoding: try encoder.encode(run), as: UTF8.self)
        let iso = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
        let generation = "5b8f9c1e-0000-4000-8000-000000000001"
        let json = """
            {"member":"LPY-2222","owner":true,"members":[],"connected":true,
             "generation":"\(generation)",
             "types":["HKQuantityTypeIdentifierStepCount"],
             "checks":[{"type":"HKQuantityTypeIdentifierStepCount","checkedAt":null,
               "earliestAuthorized":null,"state":"failed"}],
             "run":\(runJSON),"reportedAt":"\(iso.format(reportedAt))","coverage":[]}
            """
        let decoded = try JSONDecoder.cubby().decode(HealthStatus.self, from: Data(json.utf8))
        let live = HealthLiveSyncProgress(
            generation: generation,
            isRunning: true,
            isRefreshing: true,
            pausedReason: nil,
            run: run,
            totalUploadedSamples: 0,
            types: [
                HealthLiveTypeSnapshot(
                    identifier: "HKQuantityTypeIdentifierStepCount",
                    state: .failed,
                    backfillComplete: false,
                    recentPassComplete: false,
                    earliestAuthorizedDate: nil,
                    lastSuccessAt: nil)
            ])

        // Evaluated before nextRetryAt: shows scheduled retry time.
        let freshNow = reportedAt.addingTimeInterval(10)
        let fresh = HealthArchiveSummary(status: decoded, live: live, now: freshNow)
        #expect(fresh.statusBadge.text == "Syncing")
        #expect(fresh.attentionSummary?.contains("retrying at ") == true)

        // Evaluated after nextRetryAt: drops expired retry timestamp.
        let staleNow = reportedAt.addingTimeInterval(600)
        let stale = HealthArchiveSummary(status: decoded, live: live, now: staleNow)
        #expect(stale.attentionSummary?.contains("retrying at ") == false)
    }
}
