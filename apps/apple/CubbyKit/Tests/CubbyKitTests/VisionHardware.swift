import Testing

@testable import CubbyKitPhoto

/// Vision's foreground-instance masks and image feature prints
/// (`FeaturePrintIndex`) need the host's Vision models: on the iOS Simulator the mask request
/// finds no subject and feature prints are degenerate, so those contracts only hold on a real
/// Mac (`pnpm apple test`, `swift test`). Hosted CI runs these tests on macOS;
/// local simulator runs skip them rather than fail for a platform reason.
extension Trait where Self == ConditionTrait {
    static var requiresVisionHardware: Self {
        .disabled(
            if: runningOnSimulator,
            "Vision subject lifting and feature prints are unavailable on the iOS Simulator")
    }

    /// `SubjectLift` also needs the segmentation model the system downloads on demand, which a
    /// hosted runner may be unable to fetch. `SubjectMatteTests` covers the rules without it.
    static var requiresSubjectLiftModels: Self {
        .enabled("The Vision segmentation model is unavailable on this host") {
            guard !runningOnSimulator else { return false }
            return (try? await SubjectSegmentation.prepare()) != nil
        }
    }
}

private var runningOnSimulator: Bool {
    #if targetEnvironment(simulator)
        true
    #else
        false
    #endif
}
