import Foundation

/// Counts completed assignments in one uninterrupted session on this device.
public struct CompanionImageQueueProgress: Sendable, Equatable {
    public let id = UUID().uuidString
    public let startedAt: Date
    public internal(set) var completedCount = 0

    init(startedAt: Date) { self.startedAt = startedAt }

    public func detail(running: Int) -> String {
        "\(running) running · \(completedCount) done"
    }
}
