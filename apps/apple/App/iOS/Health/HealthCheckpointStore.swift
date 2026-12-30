import Foundation
import HealthKit
import os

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
    /// For non-anchored snapshot types (characteristics, activity summaries): maps deterministic UUID -> SHA-256 digest of serialized sample so changes
    /// and removals are detected without storing any health data on disk.
    var snapshotDigests: [String: String] = [:]
    /// Rough total for the history drain, extrapolated from recent density. ETA only.
    var estimatedSampleCount: Int?
    var lastHistoryEstimateAttemptAt: Date?
    /// Samples and deletions processed by the history drain since the anchor was last reset.
    var drainedCount: Int = 0

    init() {}

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.anchorData = try container.decodeIfPresent(Data.self, forKey: .anchorData)
        self.backfillComplete = try container.decodeIfPresent(Bool.self, forKey: .backfillComplete) ?? false
        self.recentPassComplete =
            try container.decodeIfPresent(Bool.self, forKey: .recentPassComplete) ?? false
        self.earliestAuthorizedDate = try container.decodeIfPresent(
            Date.self, forKey: .earliestAuthorizedDate)
        self.lastAttemptAt = try container.decodeIfPresent(Date.self, forKey: .lastAttemptAt)
        self.lastSuccessAt = try container.decodeIfPresent(Date.self, forKey: .lastSuccessAt)
        self.lastUploadedSampleCount =
            try container.decodeIfPresent(Int.self, forKey: .lastUploadedSampleCount) ?? 0
        self.lastDeletedCount = try container.decodeIfPresent(Int.self, forKey: .lastDeletedCount) ?? 0
        self.totalUploadedSampleCount =
            try container.decodeIfPresent(Int.self, forKey: .totalUploadedSampleCount) ?? 0
        self.consecutiveFailures =
            try container.decodeIfPresent(Int.self, forKey: .consecutiveFailures) ?? 0
        self.nextRetryAt = try container.decodeIfPresent(Date.self, forKey: .nextRetryAt)
        self.lastErrorSummary = try container.decodeIfPresent(String.self, forKey: .lastErrorSummary)
        self.waitingForUnlock = try container.decodeIfPresent(Bool.self, forKey: .waitingForUnlock) ?? false
        self.needsAuthorization =
            try container.decodeIfPresent(Bool.self, forKey: .needsAuthorization) ?? false
        self.snapshotDigests =
            try container.decodeIfPresent([String: String].self, forKey: .snapshotDigests) ?? [:]
        self.estimatedSampleCount = try container.decodeIfPresent(Int.self, forKey: .estimatedSampleCount)
        self.lastHistoryEstimateAttemptAt = try container.decodeIfPresent(
            Date.self, forKey: .lastHistoryEstimateAttemptAt)
        self.drainedCount = try container.decodeIfPresent(Int.self, forKey: .drainedCount) ?? 0
    }

    mutating func clearFailure() {
        waitingForUnlock = false
        needsAuthorization = false
        consecutiveFailures = 0
        nextRetryAt = nil
        lastErrorSummary = nil
    }

    mutating func markSucceeded() {
        lastSuccessAt = Date()
        clearFailure()
    }

    func decodedAnchor() -> HKQueryAnchor? {
        guard let anchorData else { return nil }
        return try? NSKeyedUnarchiver.unarchivedObject(ofClass: HKQueryAnchor.self, from: anchorData)
    }

    @discardableResult
    mutating func setAnchor(_ anchor: HKQueryAnchor?) -> Bool {
        guard let anchor else {
            anchorData = nil
            return true
        }
        guard
            let archived = try? NSKeyedArchiver.archivedData(
                withRootObject: anchor,
                requiringSecureCoding: true
            )
        else {
            return false
        }
        anchorData = archived
        return true
    }
}

/// Manages scope-isolated, backup-excluded local checkpoint persistence.
///
/// Storage layout:
/// `<Application Support>/CubbyHealthSync/<SHA256(origin|login|install)>/<SHA256(generation)>/<SHA256(typeID)>.json`
///
/// Every directory and file is explicitly marked `isExcludedFromBackup = true` and written with
/// `.completeFileProtectionUntilFirstUserAuthentication` so background delivery functions after
/// first unlock while nothing is ever backed up to iCloud/iTunes.
nonisolated final class HealthCheckpointStore: Sendable {
    private let rootURL: URL
    /// Scope directories already created and excluded from backup this process.
    private let preparedScopes = OSAllocatedUnfairLock(initialState: Set<String>())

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
        let data =
            (try? Data(contentsOf: url))
            ?? (try? Data(contentsOf: legacyFileURL(scope: scope, identifier: identifier)))
        guard let data else {
            return HealthTypeCheckpoint()
        }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return (try? decoder.decode(HealthTypeCheckpoint.self, from: data)) ?? HealthTypeCheckpoint()
    }

    func save(_ checkpoint: HealthTypeCheckpoint, scope: HealthSyncScope, identifier: String) throws {
        let scopeDir = scopeDirectoryURL(scope: scope)
        if !preparedScopes.withLock({ $0.contains(scopeDir.path) }) {
            try ensureExcludedDirectory(rootURL)
            try ensureExcludedDirectory(namespaceDirectoryURL(scope: scope))
            try ensureExcludedDirectory(scopeDir)
            preparedScopes.withLock { _ = $0.insert(scopeDir.path) }
        }

        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.outputFormatting = [.sortedKeys]
        let data = try encoder.encode(checkpoint)

        let fileURL = fileURL(scope: scope, identifier: identifier)
        do {
            try data.write(
                to: fileURL,
                options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
            )
        } catch {
            preparedScopes.withLock { _ = $0.remove(scopeDir.path) }
            throw error
        }
        excludeFromBackup(fileURL)
    }

    func resetCheckpoints(scope: HealthSyncScope, identifiers: [String]?) {
        if let identifiers {
            for identifier in identifiers {
                try? FileManager.default.removeItem(at: fileURL(scope: scope, identifier: identifier))
                try? FileManager.default.removeItem(at: legacyFileURL(scope: scope, identifier: identifier))
            }
        } else {
            clearScope(scope)
        }
    }

    func clearScope(_ scope: HealthSyncScope) {
        preparedScopes.withLock { $0.removeAll() }
        let fm = FileManager.default
        try? fm.removeItem(at: scopeDirectoryURL(scope: scope))
        try? fm.removeItem(at: legacyScopeDirectoryURL(scope: scope))
        let namespaceDir = namespaceDirectoryURL(scope: scope)
        if let remaining = try? fm.contentsOfDirectory(atPath: namespaceDir.path), remaining.isEmpty {
            try? fm.removeItem(at: namespaceDir)
        }
    }

    /// Removes any orphaned generation directories under the same `(origin, loginID, installationID)`
    /// namespace, plus any legacy flat directory belonging to `previousScope` when superseded.
    func pruneSupersededGenerations(keeping scope: HealthSyncScope, previousScope: HealthSyncScope? = nil) {
        let fm = FileManager.default
        if let previousScope, previousScope != scope,
            previousScope.installationNamespaceKey == scope.installationNamespaceKey
        {
            try? fm.removeItem(at: legacyScopeDirectoryURL(scope: previousScope))
        }
        let namespaceDir = namespaceDirectoryURL(scope: scope)
        guard
            let children = try? fm.contentsOfDirectory(
                at: namespaceDir,
                includingPropertiesForKeys: nil,
                options: []
            )
        else {
            return
        }
        let keepName = scope.generationStorageKey
        preparedScopes.withLock { $0.removeAll() }
        for child in children where child.lastPathComponent != keepName {
            try? fm.removeItem(at: child)
        }
    }

    func clearAllScopes() {
        preparedScopes.withLock { $0.removeAll() }
        try? FileManager.default.removeItem(at: rootURL)
    }

    // MARK: - Private Paths & Exclusion Helpers

    private func namespaceDirectoryURL(scope: HealthSyncScope) -> URL {
        rootURL.appendingPathComponent(scope.installationNamespaceKey, isDirectory: true)
    }

    private func scopeDirectoryURL(scope: HealthSyncScope) -> URL {
        namespaceDirectoryURL(scope: scope).appendingPathComponent(
            scope.generationStorageKey,
            isDirectory: true
        )
    }

    private func legacyScopeDirectoryURL(scope: HealthSyncScope) -> URL {
        rootURL.appendingPathComponent(scope.storageKey, isDirectory: true)
    }

    private func fileURL(scope: HealthSyncScope, identifier: String) -> URL {
        let fileName = "\(HealthDeterministicUUID.sha256Hex(identifier)).json"
        return scopeDirectoryURL(scope: scope).appendingPathComponent(fileName, isDirectory: false)
    }

    private func legacyFileURL(scope: HealthSyncScope, identifier: String) -> URL {
        let fileName = "\(HealthDeterministicUUID.sha256Hex(identifier)).json"
        return legacyScopeDirectoryURL(scope: scope).appendingPathComponent(fileName, isDirectory: false)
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
