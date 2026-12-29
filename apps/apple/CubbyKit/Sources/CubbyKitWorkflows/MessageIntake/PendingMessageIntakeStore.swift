import CubbyKitCore
import Foundation

/// A text the Send Message to Cubby automation could not deliver: no network, or the app was
/// signed out. `receivedAt` is the phone's first stamp, so the server's day-scoped idempotency
/// key is the same on every retry.
public nonisolated struct PendingMessageIntake: Codable, Sendable, Equatable, Identifiable {
    public var id: UUID
    public var sender: String
    public var content: String
    public var receivedAt: Date
    public var enqueuedAt: Date

    public init(
        id: UUID = UUID(), sender: String, content: String, receivedAt: Date, enqueuedAt: Date
    ) {
        self.id = id
        self.sender = sender
        self.content = content
        self.receivedAt = receivedAt
        self.enqueuedAt = enqueuedAt
    }
}

/// What to do with a pending text after one delivery attempt failed.
public nonisolated enum PendingMessageIntakeDisposition: Sendable, Equatable {
    /// Keep it and stop this flush; the network or the session will come back.
    case retryLater
    /// The server refused it (400, 401 and other client errors); sending it again cannot help.
    case drop
}

/// Up to 50 undelivered texts, kept 7 days, in a file readable after first unlock (the
/// automation runs while the phone is locked) and excluded from backups.
public actor PendingMessageIntakeStore {
    public static let capacity = 50
    public static let maxAge: TimeInterval = 7 * 24 * 60 * 60

    public struct FlushResult: Sendable, Equatable {
        public var delivered = 0
        public var dropped = 0
        public var remaining = 0
    }

    private let fileURL: URL
    public enum StoreError: Error { case flushInProgress }

    private var flushing = false
    private var loaded = false
    private var items: [PendingMessageIntake] = []

    public init(fileURL: URL) {
        self.fileURL = fileURL
    }

    /// The one store the app and its intents share, so an enqueue never races a flush on
    /// another instance. Nil only when Application Support is unavailable.
    public static let shared: PendingMessageIntakeStore? = try? applicationSupport()

    public static func applicationSupport() throws -> PendingMessageIntakeStore {
        PendingMessageIntakeStore(
            fileURL: try AtomicCodableReplayFile.applicationSupportURL(
                directory: "MessageIntake", namespace: "pending", fileName: "pending.json"))
    }

    public func pending(now: Date = .now) throws -> [PendingMessageIntake] {
        try loadIfNeeded()
        return items.filter { now.timeIntervalSince($0.enqueuedAt) < Self.maxAge }
    }

    public func enqueue(_ item: PendingMessageIntake) throws {
        try loadIfNeeded()
        items.removeAll { $0.id == item.id }
        items.append(item)
        if items.count > Self.capacity { items.removeFirst(items.count - Self.capacity) }
        try persist()
    }

    /// Sends pending texts oldest first. Expired texts are discarded without sending; the first
    /// transient failure stops the flush so the rest keep their order.
    @discardableResult
    public func flush(
        now: Date = .now,
        send: @Sendable (PendingMessageIntake) async throws -> Void
    ) async throws -> FlushResult {
        guard !flushing else { throw StoreError.flushInProgress }
        flushing = true
        defer { flushing = false }
        try loadIfNeeded()
        var result = FlushResult()
        let before = items.count
        items.removeAll { now.timeIntervalSince($0.enqueuedAt) >= Self.maxAge }
        result.dropped += before - items.count
        while let next = items.first {
            do {
                try await send(next)
                result.delivered += 1
            } catch {
                guard Self.disposition(for: error) == .drop else { break }
                result.dropped += 1
            }
            items.removeAll { $0.id == next.id }
        }
        result.remaining = items.count
        try persist()
        return result
    }

    /// Transport failures, timeouts, throttling, server errors and an unavailable session retry;
    /// any other client error is permanent.
    public static func disposition(for error: any Error) -> PendingMessageIntakeDisposition {
        guard let api = error as? CubbyAPIError else { return .retryLater }
        switch api.status {
        case 408, 425, 426, 429, 500...: return .retryLater
        default: return .drop
        }
    }

    private func loadIfNeeded() throws {
        guard !loaded else { return }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        do {
            items = try decoder.decode([PendingMessageIntake].self, from: Data(contentsOf: fileURL))
        } catch let error as NSError
            where error.domain == NSCocoaErrorDomain && error.code == NSFileReadNoSuchFileError
        {
            items = []
        }
        loaded = true
    }

    private func persist() throws {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        try AtomicCodableReplayFile.save(
            items, to: fileURL, encoder: encoder, allowLockedDevice: true)
        var url = fileURL
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try url.setResourceValues(values)
    }
}

extension CubbyClient {
    /// Delivers one received text (`imports.ingestMessage`). The caller stamps `receivedAt` once.
    public func forwardMessage(sender: String, content: String, receivedAt: Date) async throws
        -> IngestMessageOut
    {
        try await ingestMessage(
            IngestMessageInput(
                channel: "sms", sender: sender,
                content: String(content.prefix(4_000)),
                receivedAt: receivedAt, hint: .auto))
    }
}
