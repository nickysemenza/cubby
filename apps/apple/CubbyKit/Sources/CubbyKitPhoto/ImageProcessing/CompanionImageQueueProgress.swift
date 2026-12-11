import CubbyKitCore
import Foundation

/// Counts completed assignments in one uninterrupted session on this device.
public struct CompanionImageQueueProgress: Sendable, Equatable {
    public let id = UUID().uuidString
    public let startedAt: Date
    public internal(set) var completedCount = 0

    public init(startedAt: Date, completedCount: Int = 0) {
        self.startedAt = startedAt
        self.completedCount = completedCount
    }

    public func detail(running: Int) -> String {
        "\(running) running · \(completedCount) done"
    }
}
