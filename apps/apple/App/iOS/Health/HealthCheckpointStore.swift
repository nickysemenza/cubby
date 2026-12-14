import Foundation
import HealthKit

/// Persisted per-type sync checkpoint. Contains ONLY opaque HealthKit anchors, sync timestamps,
/// counters, non-PHI error codes, and SHA-256 digests of deterministic snapshot UUIDs — NEVER
/// health sample payloads or personal health data.
nonisolated struct HealthTypeCheckpoint: Sendable, Codable, Equatable {
    var anchorData: Data?
    var backfillComplete: Bool = false
    var recentPassComplete: Bool = false
    var earliestAuthorizedDate: Date?
    var lastAttemptAt: Date?
    var lastSuccessAt: Date?
    var lastUploadedSampleCount: Int = 0
    var lastDeletedCount: Int = 0
    var totalUploadedSampleCount: Int = 0
    var consecutiveFailures: Int = 0
    var nextRetryAt: Date?
    var lastErrorSummary: String?
    var waitingForUnlock: Bool = false
    var needsAuthorization: Bool = false
    /// For non-anchored snapshot types (characteristics, activity summaries, annotated medications,
    /// workout relationships): maps deterministic UUID -> SHA-256 digest of serialized sample so changes
    /// and removals are detected without storing any health data on disk.
    var snapshotDigests: [String: String] = [:]

    func decodedAnchor() -> HKQueryAnchor? {
        guard let anchorData else { return nil }
        return try? NSKeyedUnarchiver.unarchivedObject(ofClass: HKQueryAnchor.self, from: anchorData)
    }

    mutating func setAnchor(_ anchor: HKQueryAnchor?) {
        guard let anchor else {
            anchorData = nil
            return
        }
        anchorData = try? NSKeyedArchiver.archivedData(
            withRootObject: anchor,
            requiringSecureCoding: true
        )
    }
}

/// Manages scope-isolated, backup-excluded local checkpoint persistence.
///
/// Storage layout:
/// `<Application Support>/CubbyHealthSync/<SHA256(origin|login|install|generation)>/<SHA256(typeID)>.json`
///
/// Every directory and file is explicitly marked `isExcludedFromBackup = true` and written with
/// `.completeFileProtectionUntilFirstUserAuthentication` so background delivery functions after
/// first unlock while nothing is ever backed up to iCloud/iTunes.
nonisolated final class HealthCheckpointStore: Sendable {
    private let rootURL: URL

    init(baseDirectory: URL? = nil) {
        if let baseDirectory {
            self.rootURL = baseDirectory.appendingPathComponent("CubbyHealthSync", isDirectory: true)
        } else {
            let appSupport =
                FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
                ?? FileManager.default.temporaryDirectory
            self.rootURL = appSupport.appendingPathComponent("CubbyHealthSync", isDirectory: true)
        }
    }

    func load(scope: HealthSyncScope, identifier: String) -> HealthTypeCheckpoint {
        let url = fileURL(scope: scope, identifier: identifier)
        guard let data = try? Data(contentsOf: url) else {
            return HealthTypeCheckpoint()
        }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return (try? decoder.decode(HealthTypeCheckpoint.self, from: data)) ?? HealthTypeCheckpoint()
    }

    func save(_ checkpoint: HealthTypeCheckpoint, scope: HealthSyncScope, identifier: String) {
        do {
            let scopeDir = scopeDirectoryURL(scope: scope)
            try ensureExcludedDirectory(rootURL)
            try ensureExcludedDirectory(scopeDir)

            let encoder = JSONEncoder()
            encoder.dateEncodingStrategy = .iso8601
            encoder.outputFormatting = [.sortedKeys]
            let data = try encoder.encode(checkpoint)

            let fileURL = fileURL(scope: scope, identifier: identifier)
            try data.write(
                to: fileURL,
                options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
            )
            excludeFromBackup(fileURL)
        } catch {
            // Non-fatal: failing to persist a checkpoint simply causes safe idempotent replay next run.
        }
    }

    func resetCheckpoints(scope: HealthSyncScope, identifiers: [String]?) {
        if let identifiers {
            for identifier in identifiers {
                let url = fileURL(scope: scope, identifier: identifier)
                try? FileManager.default.removeItem(at: url)
            }
        } else {
            clearScope(scope)
        }
    }

    func clearScope(_ scope: HealthSyncScope) {
        let dir = scopeDirectoryURL(scope: scope)
        try? FileManager.default.removeItem(at: dir)
    }

    func clearAllScopes() {
        try? FileManager.default.removeItem(at: rootURL)
    }

    // MARK: - Private Paths & Exclusion Helpers

    private func scopeDirectoryURL(scope: HealthSyncScope) -> URL {
        rootURL.appendingPathComponent(scope.storageKey, isDirectory: true)
    }

    private func fileURL(scope: HealthSyncScope, identifier: String) -> URL {
        let fileName = "\(HealthDeterministicUUID.sha256Hex(identifier)).json"
        return scopeDirectoryURL(scope: scope).appendingPathComponent(fileName, isDirectory: false)
    }

    private func ensureExcludedDirectory(_ url: URL) throws {
        let fm = FileManager.default
        if !fm.fileExists(atPath: url.path) {
            try fm.createDirectory(at: url, withIntermediateDirectories: true)
        }
        excludeFromBackup(url)
    }

    private func excludeFromBackup(_ url: URL) {
        var mutableURL = url
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? mutableURL.setResourceValues(values)
    }
}
