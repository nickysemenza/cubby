import BackgroundTasks
import CubbyAppServices
import CubbyKit
import Foundation
import Observation
import UIKit

/// Keeps a Health import running after the member leaves Cubby, with no action from them. iOS shows
/// its progress in a Live Activity and may end it early; the import then resumes from its
/// checkpoints when Cubby opens. iOS only accepts a request while Cubby is on screen.
@MainActor @Observable
final class HealthBackgroundImport {
    static let shared = HealthBackgroundImport()
    private nonisolated static let title = "Importing Apple Health"
    private static let units: Int64 = 100_000

    private(set) var isActive = false
    /// One request per visit, so a refusal or a cancelled Live Activity is not retried at once.
    @ObservationIgnored private var requested = false
    @ObservationIgnored private var activation: (any NSObjectProtocol)?

    private init() {
        activation = NotificationCenter.default.addObserver(
            forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main
        ) { _ in
            MainActor.assumeIsolated { Self.shared.requested = false }
        }
    }

    func startIfImporting(_ snapshot: HealthSyncSnapshot) async {
        guard !isActive, !requested, HealthLiveSyncProgress(snapshot: snapshot).isImporting,
            UIApplication.shared.applicationState == .active
        else { return }
        requested = true
        // Each request needs its own identifier: registering one twice ends the app.
        let identifier = "\(Bundle.main.bundleIdentifier ?? "").health-import.\(UUID().uuidString)"
        let registered = BGTaskScheduler.shared.register(forTaskWithIdentifier: identifier, using: .main) {
            task in
            guard let task = task as? BGContinuedProcessingTask else { return }
            Task { @MainActor in await Self.shared.run(task) }
        }
        guard registered else { return }
        do {
            try await Self.submit(identifier)
        } catch {
            Diagnostics.report(error, context: "health.background.submit")
        }
    }

    /// Apple says not to submit from the main thread.
    @concurrent private nonisolated static func submit(_ identifier: String) async throws {
        let request = BGContinuedProcessingTaskRequest(
            identifier: identifier, title: title, subtitle: "Starting…")
        request.strategy = .fail
        try await BGTaskScheduler.shared.submitTaskRequest(request)
    }

    private func run(_ task: BGContinuedProcessingTask) async {
        isActive = true
        let work = Task { await follow(task) }
        task.expirationHandler = { work.cancel() }
        let finished = await work.value
        task.expirationHandler = nil
        isActive = false
        task.setTaskCompleted(success: finished)
    }

    /// Reports progress until the import finishes. Returns false if it stopped first.
    private func follow(_ task: BGContinuedProcessingTask) async -> Bool {
        task.progress.totalUnitCount = Self.units
        var started = false
        for await snapshot in await HealthSyncEngine.shared.statusUpdates() {
            guard snapshot.isRunning, snapshot.pausedReason == nil else { return false }
            let locked = !snapshot.isRefreshing && snapshot.waitingForUnlockCount > 0
            if snapshot.isRefreshing {
                started = true
            } else if started, !locked {
                // Hold through a short retry. A long one resumes when Cubby next opens.
                let retry = snapshot.run.nextRetryAt?.timeIntervalSinceNow
                guard let retry, retry < 120 else {
                    task.progress.completedUnitCount = Self.units
                    return retry == nil
                }
            }
            let done = Int64(Self.fraction(snapshot) * Double(Self.units))
            task.progress.completedUnitCount = max(task.progress.completedUnitCount, done)
            let subtitle = locked ? "Unlock your iPhone to continue" : Self.subtitle(snapshot)
            if task.subtitle != subtitle { task.updateTitle(Self.title, subtitle: subtitle) }
        }
        return false
    }

    /// Share of all readings uploaded, across every run of this import. The 30-day step comes
    /// before sizes are known, so it fills the first few percent by type.
    static func fraction(_ snapshot: HealthSyncSnapshot) -> Double {
        let run = snapshot.run
        if run.phase == .recent {
            return 0.05 * Double(run.typesDone) / Double(max(run.typesPlanned, 1))
        }
        guard let left = run.samplesLeft else { return 0 }
        let uploaded = snapshot.types.reduce(0) { $0 + $1.totalUploadedSampleCount }
        return Double(uploaded) / Double(max(uploaded + left, 1))
    }

    private static func subtitle(_ snapshot: HealthSyncSnapshot) -> String {
        let run = HealthRun(snapshot.run)
        let eta = HealthPresentation.etaText(
            low: run.etaLowSeconds, high: run.etaHighSeconds, isLowerBound: run.etaIsLowerBound,
            phase: run.phase)
        return ["\(snapshot.run.historyComplete) of \(snapshot.run.historyTotal) types", eta]
            .compactMap { $0 }.joined(separator: " · ")
    }
}
