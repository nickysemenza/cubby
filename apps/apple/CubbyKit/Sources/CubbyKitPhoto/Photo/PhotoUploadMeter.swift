import Foundation

/// One step of one photo's upload, reported by `PhotoStagingSession`.
public enum PhotoUploadEvent: Sendable, Equatable {
    case began(String, total: Int)
    case sent(String, Int64)
    case finished(String)
    /// Cubby already has these bytes, so nothing is sent.
    case reused(String)
}

/// Upload progress in bytes for any subset of a selection. It never moves backwards: a retried
/// or superseded attempt, or events that arrive out of order, can only add to what was sent.
public struct PhotoUploadMeter: Sendable, Equatable {
    private struct File: Sendable, Equatable {
        var total: Int64
        var sent: Int64 = 0
        var isDone = false
    }

    private var files: [String: File] = [:]

    public init() {}

    public mutating func apply(_ event: PhotoUploadEvent) {
        switch event {
        case .began(let id, let total):
            // A finished file beginning again is a new copy the member asked for.
            if files[id]?.isDone ?? true { files[id] = File(total: Int64(max(1, total))) }
        case .sent(let id, let sent):
            guard var file = files[id], !file.isDone else { return }
            file.sent = min(file.total, max(file.sent, sent))
            files[id] = file
        case .finished(let id):
            guard var file = files[id] else { return }
            file.sent = file.total
            file.isDone = true
            files[id] = file
        case .reused(let id):
            // Bytes already sent for a copy the member then replaced stay counted.
            files[id] = File(
                total: files[id]?.sent ?? 0, sent: files[id]?.sent ?? 0, isDone: true)
        }
    }

    /// The share of `ids`' bytes sent, or `nil` while any of their sizes is still unknown.
    /// 1 only once every upload has been accepted.
    public func fraction(of ids: some Collection<String>) -> Double? {
        let selected = ids.compactMap { files[$0] }
        guard !ids.isEmpty, selected.count == ids.count else { return nil }
        if selected.allSatisfy(\.isDone) { return 1 }
        let total = selected.reduce(0) { $0 + $1.total }
        let sent = selected.reduce(0) { $0 + $1.sent }
        return min(0.99, Double(sent) / Double(max(1, total)))
    }
}
