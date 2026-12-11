import CubbyKitCore
import Foundation

/// What the Camera surface is doing with the frame. Code and Identify only read; Count and Photo
/// write, and only on an explicit tap inside their own panel.
public enum CameraMode: String, Sendable, Hashable, Codable, CaseIterable, Identifiable {
    case code, count, photo, identify

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .code: "Code"
        case .count: "Count"
        case .photo: "Photo"
        case .identify: "Identify"
        }
    }

    private static let lastModeKey = "camera.lastMode"

    /// The mode Camera reopens in when nothing asks for a specific one; Code until one is remembered.
    public static func remembered(in defaults: UserDefaults = .standard) -> CameraMode {
        defaults.string(forKey: lastModeKey).flatMap(CameraMode.init(rawValue:)) ?? .code
    }

    public func remember(in defaults: UserDefaults = .standard) {
        defaults.set(rawValue, forKey: Self.lastModeKey)
    }
}

/// Count's two write modes. A sweep stocks or confirms each read at the chosen location as it is
/// submitted (`ScanSession`); a recount stages decisions per bin and applies them together when
/// the bin is finished (`RecountSession`). They share the camera and the location, never a commit.
public enum CountWrite: String, Sendable, Hashable, Codable, CaseIterable, Identifiable {
    case sweep, recount

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .sweep: "Sweep"
        case .recount: "Recount"
        }
    }
}
