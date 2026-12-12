import CubbyAppServices
import Foundation

// The photo stores report their own progress to `BackgroundActivityCenter`.

extension PhotoLibraryStore: BackgroundActivitySource {
    package var currentActivities: [BackgroundActivity] {
        guard isScanning else { return [] }
        let total = count
        let progress = total > 0 ? Double(min(scannedCount, total)) / Double(total) : nil
        return [
            BackgroundActivity(
                id: "photo-library-scan",
                kind: .libraryScan,
                title: "Scanning library",
                phase: .running,
                progress: progress,
                detail: total > 0 ? "\(min(scannedCount + 1, total)) of \(total)" : nil,
                startedAt: loadingStartedAt ?? .now,
                link: .localActivity("photo-library-scan"),
                isUserInitiated: false,
                isCancellable: false)
        ]
    }
}

extension PhotoMatchStore: BackgroundActivitySource {
    package var currentActivities: [BackgroundActivity] {
        guard isRepairing else { return [] }
        let total = totalCount
        let completed = max(0, total - remainingCount)
        let progress = total > 0 ? Double(completed) / Double(total) : nil
        return [
            BackgroundActivity(
                id: "photo-hash-repair",
                kind: .hashRepair,
                title: "Repairing photo hashes",
                phase: .running,
                progress: progress,
                detail: total > 0 ? "\(completed) of \(total)" : nil,
                startedAt: repairStartedAt ?? .now,
                link: .localActivity("photo-hash-repair"),
                isUserInitiated: false,
                isCancellable: false)
        ]
    }
}

extension PhotoClassificationSweep: BackgroundActivitySource {
    package var currentActivities: [BackgroundActivity] {
        guard isRunning, totalCount > 0 else { return [] }
        let progress = Double(min(analysedCount, totalCount)) / Double(totalCount)
        return [
            BackgroundActivity(
                id: "photo-classification-sweep",
                kind: .classificationSweep,
                title: "Analysing photos",
                phase: .running,
                progress: progress,
                detail: "\(analysedCount) of \(totalCount)",
                startedAt: startedAt ?? .now,
                link: .localActivity("photo-classification-sweep"),
                isUserInitiated: false,
                isCancellable: false)
        ]
    }
}

/// A thin adapter over `AppModel.storedLibraryMetadataSync`, exactly like `CompanionActivitySource`
/// in CubbyAppCore and for the same reason: the sync instance itself is rebuilt on a host change
/// (`AppModel.rebindClients()`), so a stable, closure-based adapter registered once avoids ever
/// registering (and leaking) a new `RegisteredSource` per rebind.
package final class LibraryMetadataSyncActivitySource: BackgroundActivitySource {
    private let activities: () -> [BackgroundActivity]

    package init(activities: @escaping () -> [BackgroundActivity]) {
        self.activities = activities
    }

    package var currentActivities: [BackgroundActivity] { activities() }
}
