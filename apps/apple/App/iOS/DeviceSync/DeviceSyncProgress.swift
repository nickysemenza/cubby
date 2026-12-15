import CubbyAppServices
import Foundation

/// What the system Live Activity says about the work in progress.
nonisolated struct DeviceSyncLabel: Equatable, Sendable {
    let title: String
    let subtitle: String

    @MainActor init(_ work: BackgroundActivityCenter.Slice) {
        if work.activities.count == 1, let only = work.primary {
            title = only.title
            subtitle = only.detail ?? "Working…"
        } else {
            title = "Syncing Cubby"
            subtitle = work.summary ?? "Finishing up…"
        }
    }
}

/// Adds up several jobs for iOS, which ends a background task whose progress stands still. Each
/// job is worth the same and completed units never go down. A job that joins later raises the
/// total, so it adds progress to make instead of holding the bar still.
struct DeviceSyncProgress {
    static let unitsPerJob: Int64 = 100_000
    private struct Job {
        var units: Int64 = 0
        var detail: String?
    }
    private var running: [String: Job] = [:]
    private var finished: Int64 = 0

    var completed: Int64 { running.values.reduce(finished) { $0 + $1.units } }
    var total: Int64 { finished + Int64(running.count) * Self.unitsPerJob }

    mutating func record(_ activities: [BackgroundActivity]) {
        let current = Set(activities.map(\.id))
        for id in running.keys where !current.contains(id) {
            running[id] = nil
            finished += Self.unitsPerJob
        }
        for activity in activities {
            var job = running[activity.id] ?? Job()
            if let progress = activity.progress {
                let units = Int64(min(max(progress, 0), 1) * Double(Self.unitsPerJob))
                job.units = max(job.units, units)
            } else if job.detail != nil, activity.detail != job.detail {
                // No known total: each reported step closes a little of the remaining gap.
                job.units += (Self.unitsPerJob - job.units) / 20
            }
            job.detail = activity.detail
            running[activity.id] = job
        }
    }
}
