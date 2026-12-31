import Foundation

/// One step of one photo's upload, reported by `PhotoStagingSession`.
public enum PhotoUploadEvent: Sendable, Equatable {
    case began(String, total: Int)
    case sent(String, Int64)
    case finished(String)
    /// Cubby already has these bytes, so nothing is sent.
    case reused(String)
    /// The member chose to add this photo separately from the copy Cubby already has.
    case choseOwnCopy(String, total: Int)
    /// The member chose the copy Cubby already has.
    case choseExisting(String)
}

/// Upload progress in bytes for any subset of a selection. A retried or superseded attempt, or
/// events that arrive out of order, never move it backwards; only the member asking for another
/// copy does, at the moment they ask.
public struct PhotoUploadMeter: Sendable, Equatable {
    private struct File: Sendable, Equatable {
        var total: Int64
        var sent: Int64 = 0
        var isDone = false
        /// This photo's own bytes were accepted, whichever copy is in use now.
        var hasOwnCopy = false
        var wantsOwnCopy = false
    }

    /// The most `fraction(of:)` reports before every upload has been accepted.
    public static let unconfirmed = 0.99

    private var files: [String: File] = [:]

    public init() {}

    public mutating func apply(_ event: PhotoUploadEvent) {
        switch event {
        case .began(let id, let total):
            // A finished file beginning again is a new copy the member asked for.
            guard files[id]?.isDone ?? true else { return }
            files[id] = File(
                total: Int64(max(1, total)), wantsOwnCopy: files[id]?.wantsOwnCopy ?? false)
        case .sent(let id, let sent):
            guard var file = files[id], !file.isDone else { return }
            file.sent = min(file.total, max(file.sent, sent))
            files[id] = file
        case .finished(let id):
            guard var file = files[id] else { return }
            file.sent = file.total
            file.isDone = true
            file.hasOwnCopy = true
            files[id] = file
        case .reused(let id):
            // Decided before the member asked for a separate copy, which is still to be sent.
            guard files[id]?.wantsOwnCopy != true else { return }
            reuse(id)
        case .choseOwnCopy(let id, let total):
            var file = files[id] ?? File(total: 0)
            file.wantsOwnCopy = true
            if file.isDone, !file.hasOwnCopy { file.isDone = false }
            if !file.isDone { file.total = Int64(max(1, total)) }
            files[id] = file
        case .choseExisting(let id):
            reuse(id)
        }
    }

    /// Bytes already sent for a copy the member then replaced stay counted.
    private mutating func reuse(_ id: String) {
        let sent = files[id]?.sent ?? 0
        files[id] = File(
            total: sent, sent: sent, isDone: true, hasOwnCopy: files[id]?.hasOwnCopy ?? false)
    }

    /// The share of `ids`' bytes sent, or `nil` while any of their sizes is still unknown.
    /// 1 only once every upload has been accepted.
    public func fraction(of ids: some Collection<String>) -> Double? {
        let selected = ids.compactMap { files[$0] }
        guard !ids.isEmpty, selected.count == ids.count else { return nil }
        if selected.allSatisfy(\.isDone) { return 1 }
        let total = selected.reduce(0) { $0 + $1.total }
        let sent = selected.reduce(0) { $0 + $1.sent }
        return min(Self.unconfirmed, Double(sent) / Double(max(1, total)))
    }
}
