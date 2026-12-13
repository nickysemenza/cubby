#if os(iOS)
    import ActivityKit
    import Foundation

    // The widget extension compiles `DeviceWorkIdentity` from CubbyKit's source; the app imports it.
    #if !CUBBY_CONTROL_EXTENSION
        import CubbyKit
    #endif

    nonisolated struct DeviceWorkAttributes: ActivityAttributes {

        nonisolated struct ContentState: Codable, Hashable {
            let title: String
            let detail: String
            let progress: Double?
            let estimatedRemaining: String?
            let additionalCount: Int
            let localActivityID: String
            var kindSymbol: String?
            var systemName: String { kindSymbol ?? CubbyIcon.sync.systemName }
            var destination: String?
            var hasEnded: Bool?

            func ending() -> Self {
                .init(
                    title: title, detail: "Activity ended", progress: nil,
                    estimatedRemaining: nil, additionalCount: 0, localActivityID: localActivityID,
                    kindSymbol: CubbyIcon.stop.systemName, destination: destination, hasEnded: true)
            }

            var destinationURL: URL? {
                URL(
                    string: destination
                        ?? (localActivityID == DeviceWorkIdentity.imageQueueActivityID
                            ? "cubby://activity" : "cubby://activity/local/\(localActivityID)"))
            }
        }

        let sessionID: String
    }

#endif
