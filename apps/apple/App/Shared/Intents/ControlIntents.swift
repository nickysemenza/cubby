import AppIntents
import Foundation

#if !CUBBY_CONTROL_EXTENSION
    import CubbyAppCore
    import CubbyKit
#endif

/// The same intent is compiled into the app and its Control Center extension.
/// OpenIntent routes execution into the app instead of the extension's process.
struct OpenCaptureControlIntent: OpenIntent {
    static let title: LocalizedStringResource = "Open Camera"
    static let description = IntentDescription(
        "Opens Cubby's camera in the mode you last used, or the Photos tab.")
    static let supportedModes: IntentModes = .foreground(.immediate)
    @Parameter(title: "Destination", default: .capture)
    var target: CaptureControlDestination

    init() {}

    init(target: CaptureControlDestination) {
        self.target = target
    }

    func perform() async throws -> some IntentResult {
        #if !CUBBY_CONTROL_EXTENSION
            await IntentContext.open(target.link)
        #endif
        return .result()
    }
}

nonisolated enum CaptureControlDestination: String, AppEnum {
    case capture
    case photos

    static let typeDisplayRepresentation = TypeDisplayRepresentation(name: "Destination")
    static let caseDisplayRepresentations: [Self: DisplayRepresentation] = [
        .capture: "Camera",
        .photos: "Photos",
    ]
}

#if !CUBBY_CONTROL_EXTENSION
    extension CaptureControlDestination {
        /// Camera keeps its last mode; Photos selects the Photos tab at its root.
        var link: CubbyLink {
            switch self {
            case .capture: .capture(location: nil)
            case .photos: .photos
            }
        }
    }
#endif
