#if os(iOS)
    import ActivityKit
    import Foundation

    // The widget extension compiles `CubbyIcon` from CubbyKit's source; the app imports it.
    #if !CUBBY_CONTROL_EXTENSION
        import CubbyKit
    #endif

    /// Recipe cook mode on the Lock Screen: the current step and the time since cooking started.
    /// Recipe steps carry no durations, so the only timer is elapsed cooking time.
    nonisolated struct CookActivityAttributes: ActivityAttributes {
        nonisolated struct ContentState: Codable, Hashable {
            let step: Int
            let stepCount: Int
            let stepText: String
        }

        let recipeID: String
        let recipeTitle: String
        let startedAt: Date
        /// A `cubby://` link built by the app, which owns the URL scheme.
        let destination: String
    }

    /// A recount pass: bins committed out of the bins under the scope. Tapping opens Camera Count.
    nonisolated struct CountActivityAttributes: ActivityAttributes {
        nonisolated struct ContentState: Codable, Hashable {
            let counted: Int
            let total: Int
            let binName: String
            let isComplete: Bool
        }

        let scopeName: String
        /// A `cubby://` link built by the app, which owns the URL scheme.
        let destination: String
    }

    extension CookActivityAttributes: DeviceWorkActivityAttributes {
        nonisolated func presentation(for state: ContentState) -> DeviceWorkPresentation {
            .init(
                title: recipeTitle,
                detail: "Step \(state.step) of \(state.stepCount) · \(state.stepText)",
                systemName: CubbyIcon.cook.systemName,
                progress: state.stepCount > 0 ? Double(state.step) / Double(state.stepCount) : nil,
                timerStart: startedAt,
                url: URL(string: destination))
        }
    }

    extension CountActivityAttributes: DeviceWorkActivityAttributes {
        nonisolated func presentation(for state: ContentState) -> DeviceWorkPresentation {
            .init(
                title: "Counting \(scopeName)",
                detail: state.isComplete
                    ? "\(state.counted) of \(state.total) bins counted · done"
                    : "\(state.counted) of \(state.total) bins counted"
                        + (state.binName.isEmpty ? "" : " · now \(state.binName)"),
                systemName: state.isComplete ? CubbyIcon.approve.systemName : CubbyIcon.task.systemName,
                progress: state.total > 0 ? min(1, Double(state.counted) / Double(state.total)) : nil,
                isRunning: !state.isComplete,
                url: URL(string: destination))
        }
    }
#endif
