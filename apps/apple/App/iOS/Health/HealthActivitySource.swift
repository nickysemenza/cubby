import CubbyAppServices
import CubbyKit
import Foundation
import Observation

/// Puts the Apple Health history import in the app's activity list, next to photo work. Short
/// checks for new readings stay out of it. The member connected Health, so the automatic-work
/// switch does not hide it.
@MainActor @Observable
final class HealthActivitySource: BackgroundActivitySource {
    static let shared = HealthActivitySource()
    private var activity: BackgroundActivity?

    var currentActivities: [BackgroundActivity] { activity.map { [$0] } ?? [] }

    func update(_ snapshot: HealthSyncSnapshot) {
        let next = next(snapshot)
        // Snapshots arrive many times a second. Readers only need visible changes.
        if next != activity { activity = next }
    }

    func clear() { activity = nil }

    private func next(_ snapshot: HealthSyncSnapshot) -> BackgroundActivity? {
        guard snapshot.isRunning, snapshot.pausedReason == nil else { return nil }
        let run = snapshot.run
        let detail: String
        if snapshot.isRefreshing {
            guard run.phase == .recent || run.phase == .history else { return nil }
            detail = Self.detail(run)
        } else {
            // Hold an import through a locked phone or a short retry. A long retry resumes when
            // Cubby next opens.
            guard activity != nil else { return nil }
            if snapshot.waitingForUnlockCount > 0 {
                detail = "Unlock your iPhone to continue"
            } else if let retry = run.nextRetryAt?.timeIntervalSinceNow, retry < 120 {
                detail = "Retrying soon"
            } else {
                return nil
            }
        }
        let progress =
            Self.fraction(snapshot).map { fraction in
                max(activity?.progress ?? 0, (fraction * 1000).rounded(.down) / 1000)
            } ?? activity?.progress
        return BackgroundActivity(
            id: BackgroundActivity.healthImportID, kind: .healthImport, title: "Importing Apple Health",
            phase: .running, progress: progress,
            detail: detail, startedAt: activity?.startedAt ?? run.startedAt ?? .now,
            link: .localActivity(BackgroundActivity.healthImportID), isUserInitiated: true,
            isCancellable: false)
    }

    /// Share of all readings uploaded, across every run of this import. The 30-day step comes
    /// before sizes are known, so it fills the first few percent by type.
    static func fraction(_ snapshot: HealthSyncSnapshot) -> Double? {
        let run = snapshot.run
        if run.phase == .recent {
            return 0.05 * Double(run.typesDone) / Double(max(run.typesPlanned, 1))
        }
        guard let left = run.samplesLeft else { return nil }
        let uploaded = snapshot.types.reduce(0) { $0 + $1.totalUploadedSampleCount }
        return Double(uploaded) / Double(max(uploaded + left, 1))
    }

    private static func detail(_ progress: HealthSyncRunProgress) -> String {
        let run = HealthRun(progress)
        let eta = HealthPresentation.etaText(
            low: run.etaLowSeconds, high: run.etaHighSeconds, isLowerBound: run.etaIsLowerBound,
            phase: run.phase)
        return ["\(progress.historyComplete) of \(progress.historyTotal) types", eta]
            .compactMap { $0 }.joined(separator: " · ")
    }
}
