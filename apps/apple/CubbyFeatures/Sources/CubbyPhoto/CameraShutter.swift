import Foundation
import Observation

/// The running scanner's still capture, handed to the modes that take a photo.
@Observable
package final class CameraShutter {
    package enum Failure: LocalizedError {
        case notRunning, encoding

        package var errorDescription: String? {
            switch self {
            case .notRunning: "The camera is not running yet. Try again."
            case .encoding: "The camera image could not be encoded. Retake the photo."
            }
        }
    }

    /// Set by the scanner while it is on screen; nil without a camera.
    @ObservationIgnored package var take: (() async throws -> Data)?

    package init() {}
}
