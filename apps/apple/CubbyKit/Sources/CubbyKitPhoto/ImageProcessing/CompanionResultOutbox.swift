import CubbyKitCore
import Foundation

/// A small durable outbox for WebSocket results. Recording completes before a send begins, so a
/// disconnect after device work cannot make the server repeat that work on the next connection.
/// Replay order survives relaunch: never-attempted results first, then the least recently
/// attempted, so results the server keeps rejecting cannot take every bounded window.
public actor CompanionResultOutbox<Result: Codable & Sendable> {
    private let fileURL: URL
    /// Each result's last delivery attempt, as a rising sequence number, beside the results file.
    private let attemptsURL: URL
    private var loaded = false
    private var results: [String: Result] = [:]
    private var attempts: [String: Int] = [:]

    public init(fileURL: URL) {
        self.fileURL = fileURL
        attemptsURL = fileURL.deletingPathExtension().appendingPathExtension("attempts.json")
    }

    /// The canonical file for `namespace` (sanitized and truncated), so anything that guards an
    /// outbox — `CompanionOwnerLock` — keys on the same file two namespaces may share.
    public static func applicationSupportFileURL(
        namespace: String, supportDirectory: URL? = nil
    ) throws -> URL {
        try AtomicCodableReplayFile.applicationSupportURL(
            directory: "ImageProcessing", namespace: namespace, fileName: "result-outbox.json",
            supportDirectory: supportDirectory)
    }

    public static func applicationSupport(namespace: String) throws -> Self {
        let fileURL = try applicationSupportFileURL(namespace: namespace)
        #if os(iOS)
            if FileManager.default.fileExists(atPath: fileURL.path(percentEncoded: false)) {
                // Upgrade existing foreground-only outboxes before a charging window runs locked.
                try FileManager.default.setAttributes(
                    [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
                    ofItemAtPath: fileURL.path(percentEncoded: false))
            }
        #endif
        return Self(fileURL: fileURL)
    }

    /// Recorded results in replay order.
    public func pending() throws -> [(key: String, result: Result)] {
        try loadIfNeeded()
        return results.keys.sorted { lhs, rhs in
            switch (attempts[lhs], attempts[rhs]) {
            case (nil, nil): lhs < rhs
            case (nil, _): true
            case (_, nil): false
            case (let left?, let right?): left < right
            }
        }.compactMap { key in
            results[key].map { (key, $0) }
        }
    }

    /// Moves `key` behind every other result in replay order, durably.
    public func markAttempted(_ key: String) throws {
        try loadIfNeeded()
        guard results[key] != nil else { return }
        attempts[key] = (attempts.values.max() ?? 0) + 1
        try persistAttempts()
    }

    public func result(for key: String) throws -> Result? {
        try loadIfNeeded()
        return results[key]
    }

    public func record(_ result: Result, for key: String) throws {
        try loadIfNeeded()
        var proposed = results
        proposed[key] = result
        try persist(proposed)
    }

    public func acknowledge(_ key: String) throws {
        try loadIfNeeded()
        guard results[key] != nil else { return }
        var proposed = results
        proposed.removeValue(forKey: key)
        try persist(proposed)
        if attempts.removeValue(forKey: key) != nil { try? persistAttempts() }
    }

    public func removeAll() throws {
        try loadIfNeeded()
        guard !results.isEmpty else { return }
        try persist([:])
        attempts.removeAll()
        try? persistAttempts()
    }

    private func loadIfNeeded() throws {
        guard !loaded else { return }
        let restored = try AtomicCodableReplayFile.load(
            [String: Result].self, from: fileURL, decoder: .companionImageProcessing)
        results = restored ?? [:]
        // Order is advisory: an unreadable attempts file only resets rotation.
        let order = try? AtomicCodableReplayFile.load(
            [String: Int].self, from: attemptsURL, decoder: .companionImageProcessing)
        attempts = (order ?? [:]).filter { results[$0.key] != nil }
        loaded = true
    }

    private func persist(_ proposed: [String: Result]) throws {
        try AtomicCodableReplayFile.save(
            proposed, to: fileURL, encoder: .companionImageProcessing, allowLockedDevice: true)
        results = proposed
    }

    private func persistAttempts() throws {
        try AtomicCodableReplayFile.save(
            attempts, to: attemptsURL, encoder: .companionImageProcessing, allowLockedDevice: true)
    }
}

extension JSONEncoder {
    static var companionImageProcessing: JSONEncoder {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.outputFormatting = [.sortedKeys]
        return encoder
    }
}

extension JSONDecoder {
    static var companionImageProcessing: JSONDecoder {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return decoder
    }
}
