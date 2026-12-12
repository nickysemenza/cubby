import CubbyAppServices
import CubbyKit
import Foundation

/// Reads the worker's queue session through a stable adapter across host rebinds.
final class CompanionActivitySource: BackgroundActivitySource {
    private let activity: () -> CompanionImageWorkerActivity

    init(activity: @escaping () -> CompanionImageWorkerActivity) {
        self.activity = activity
    }

    var currentActivities: [BackgroundActivity] {
        let activity = self.activity()
        guard activity.phase == .processing, let queue = activity.queueProgress else { return [] }
        let running = max(1, activity.processingCount)
        let title =
            running == 1 ? "Analyzing 1 photo" : "Analyzing \(running) photos"
        return [
            BackgroundActivity(
                id: DeviceWorkIdentity.imageQueueActivityID, kind: .companionJob,
                title: title, phase: .running,
                progress: nil, detail: queue.detail(running: activity.processingCount),
                startedAt: queue.startedAt, link: .activity,
                isUserInitiated: false, isCancellable: false)
        ]
    }
}
