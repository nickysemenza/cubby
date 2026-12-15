import ActivityKit
import Foundation

// The widget extension compiles `CubbyIcon` from CubbyKit's source; the app imports it.
#if !CUBBY_CONTROL_EXTENSION
    import CubbyKit
#endif

/// Photo imports, cooking and counting share a presentation, not an execution feed.
nonisolated protocol DeviceWorkActivityAttributes: ActivityAttributes {
    func presentation(for state: ContentState) -> DeviceWorkPresentation
}

nonisolated struct DeviceWorkPresentation {
    let title: String
    let detail: String
    let systemName: String
    let progress: Double?
    var isRunning = true
    /// Shown as a running clock when set (cook mode's elapsed time).
    var timerStart: Date?
    let url: URL?
}

extension PhotoRunActivityAttributes: DeviceWorkActivityAttributes {
    nonisolated func presentation(for state: ContentState) -> DeviceWorkPresentation {
        .init(
            title: state.title, detail: state.detail, systemName: state.symbol.systemName,
            progress: state.total > 0 ? min(1, max(0, Double(state.completed) / Double(state.total))) : nil,
            isRunning: !state.shouldEnd,
            url: URL(string: "cubby://activity/\(runId)"))
    }
}
