import ActivityKit
import Foundation

// The widget extension compiles `CubbyIcon` from CubbyKit's source; the app imports it.
#if !CUBBY_CONTROL_EXTENSION
    import CubbyKit
#endif

nonisolated struct PhotoRunActivityAttributes: ActivityAttributes {
    nonisolated struct ContentState: Codable, Hashable {
        let phase: String
        let title: String
        let detail: String
        let completed: Int
        let total: Int
        let needsAttention: Bool

        var shouldEnd: Bool {
            ["ready_for_review", "ready_for_handoff", "completed", "failed", "cancelled"].contains(phase)
                || needsAttention
        }

        var symbol: CubbyIcon {
            if needsAttention || phase == "failed" { return .error }
            if phase == "cancelled" { return .clear }
            if shouldEnd { return .approve }
            return .photos
        }

        /// Ending removes the Dynamic Island immediately; keep the final result briefly on the Lock Screen.
        func dismissalDate(at now: Date) -> Date { now.addingTimeInterval(20 * 60) }
    }

    let runId: String
}
