import CryptoKit
import Foundation

// MARK: - Wire Batch Contract

/// A single HealthKit sample or deterministic non-sample snapshot encoded for server upload.
public nonisolated struct HealthSyncSample: Sendable, Hashable, Codable {
    public let uuid: String
    public let start: String
    public let end: String
    public let source: String
    public let unit: String?
    public let value: Double?
    public let detail: String
    public let label: String?

    public init(
        uuid: String,
        start: String,
        end: String,
        source: String,
        unit: String?,
        value: Double?,
        detail: String, label: String? = nil
    ) {
        self.uuid = uuid
        self.start = start
        self.end = end
        self.source = source
        let finiteValue = value.flatMap { $0.isFinite ? $0 : nil }
        self.unit = (value != nil && finiteValue == nil) ? nil : unit
        self.value = finiteValue
        self.detail = detail
        self.label = label
    }
}

/// A single-type upload batch emitted by `HealthSyncEngine`.
/// `samples` is always bounded to at most `HealthSyncConfiguration.maxSamplesPerBatch`.
public nonisolated struct HealthSyncBatch: Sendable, Hashable, Codable {
    public let type: String
    public let samples: [HealthSyncSample]
    public let deleted: [String]
    public let complete: Bool
    /// The type finished its first import earlier, so an upload split must keep it marked complete.
    public let historyImported: Bool

    public init(
        type: String,
        samples: [HealthSyncSample],
        deleted: [String],
        complete: Bool,
        historyImported: Bool = false
    ) {
        self.type = type
        self.samples = samples
        self.deleted = deleted
        self.complete = complete
        self.historyImported = historyImported
    }
}

/// Async throwing upload closure injected by the app host to deliver a single-type batch.
/// Anchors and checkpoints advance ONLY after this closure returns without throwing.
public typealias HealthBatchUploader = @Sendable (HealthSyncBatch) async throws -> Void

// MARK: - Scope & Configuration

/// Identity tuple isolating local HealthKit anchors and sync checkpoints.
/// Changing any field creates an isolated checkpoint namespace so account switches,
/// reinstalls, server switches, or consent-generation bumps never reuse stale anchors.
public nonisolated struct HealthSyncScope: Sendable, Hashable, Codable {
    public let origin: String
    public let loginID: String
    public let installationID: String
    public let generation: String

    public init(
        origin: String,
        loginID: String,
        installationID: String,
        generation: String
    ) {
        self.origin = origin
        self.loginID = loginID
        self.installationID = installationID
        self.generation = generation
    }

    /// Stable, filesystem-safe SHA-256 hex digest uniquely identifying `(origin, loginID, installationID)`
    /// across generations so superseded generations can be pruned cleanly.
    var installationNamespaceKey: String {
        let canonical = "\(origin)\u{0}\(loginID)\u{0}\(installationID)"
        let digest = SHA256.hash(data: Data(canonical.utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    /// Stable, filesystem-safe SHA-256 hex digest of this scope's `generation`.
    var generationStorageKey: String {
        HealthDeterministicUUID.sha256Hex(generation)
    }

    /// Stable, filesystem-safe SHA-256 hex digest uniquely identifying this scope.
    public var storageKey: String {
        let canonical = "\(origin)\u{0}\(loginID)\u{0}\(installationID)\u{0}\(generation)"
        let digest = SHA256.hash(data: Data(canonical.utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }
}

/// Tunable runtime parameters for `HealthSyncEngine`.
public nonisolated struct HealthSyncConfiguration: Sendable, Hashable {
    /// Hard upper bound on samples in any emitted `HealthSyncBatch` (`healthBatchSampleLimit` on the server).
    public static let maxSamplesPerBatch = 2000

    /// Hard upper bound on deleted UUIDs in any emitted `HealthSyncBatch`.
    public static let maxDeletionsPerBatch = 2000

    /// Number of types read and uploaded at once. The server locks each type separately.
    public let typeConcurrency: Int

    /// Number of days included in the recent-first priority pass before draining full history.
    public let recentPriorityDays: Int

    /// Staleness threshold after which a previously synced type reports `.possiblyStale`.
    public let staleAfterSeconds: TimeInterval

    /// Minimum interval between automatic retry attempts after a transient upload failure.
    public let initialRetryBackoffSeconds: TimeInterval

    /// Maximum interval between automatic retry attempts.
    public let maxRetryBackoffSeconds: TimeInterval

    /// Whether the engine registers `UIApplication` foreground and protected-data observers itself.
    public let observeApplicationLifecycle: Bool

    /// Whether to include quantity series sub-points when `HKQuantitySample.count > 1`.
    public let expandQuantitySeries: Bool

    /// Calendar time zone used for daily activity summaries.
    public let timeZoneIdentifier: String

    public init(
        recentPriorityDays: Int = 30,
        staleAfterSeconds: TimeInterval = 6 * 3600,
        initialRetryBackoffSeconds: TimeInterval = 15,
        maxRetryBackoffSeconds: TimeInterval = 3600,
        observeApplicationLifecycle: Bool = true,
        expandQuantitySeries: Bool = true,
        timeZoneIdentifier: String = TimeZone.current.identifier,
        typeConcurrency: Int = 4
    ) {
        self.typeConcurrency = min(8, max(1, typeConcurrency))
        self.recentPriorityDays = max(1, recentPriorityDays)
        self.staleAfterSeconds = staleAfterSeconds.isFinite ? max(60, staleAfterSeconds) : 6 * 3600
        let safeInitial = initialRetryBackoffSeconds.isFinite ? max(1, initialRetryBackoffSeconds) : 15
        self.initialRetryBackoffSeconds = safeInitial
        self.maxRetryBackoffSeconds =
            maxRetryBackoffSeconds.isFinite
            ? max(safeInitial, maxRetryBackoffSeconds)
            : max(safeInitial, 3600)
        self.observeApplicationLifecycle = observeApplicationLifecycle
        self.expandQuantitySeries = expandQuantitySeries
        self.timeZoneIdentifier = timeZoneIdentifier
    }
}

/// Optional structured errors the injected `HealthBatchUploader` may throw to control engine behavior.
/// Any other thrown error is treated as retryable without committing the anchor.
public nonisolated enum HealthSyncControlError: Error, Sendable, Equatable {
    /// Server reports health upload consent has been revoked or generation is no longer active.
    /// Engine halts the current pass immediately and does not advance anchors.
    case consentRevoked
    /// Session or installation authentication is no longer valid.
    case unauthorized
    /// The scope has been superseded by a newer generation or login.
    case scopeSuperseded
    /// Transient server unavailability (for example overnight DB sleep or HTTP 503).
    case temporarilyUnavailable(retryAfterSeconds: TimeInterval?)
}

/// Non-PHI callbacks emitted by `HealthSyncEngine`.
public nonisolated struct HealthSyncCallbacks: Sendable {
    /// Invoked whenever aggregate or per-type sync status changes.
    public let onStatusChange: (@Sendable (HealthSyncSnapshot) -> Void)?
    /// Invoked after a single-type batch has been durably accepted by `HealthBatchUploader`.
    public let onBatchUploaded: (@Sendable (HealthSyncBatchSummary) -> Void)?
    /// Invoked when a non-PHI sync error or control interruption occurs.
    public let onError: (@Sendable (HealthSyncErrorEvent) -> Void)?

    public init(
        onStatusChange: (@Sendable (HealthSyncSnapshot) -> Void)? = nil,
        onBatchUploaded: (@Sendable (HealthSyncBatchSummary) -> Void)? = nil,
        onError: (@Sendable (HealthSyncErrorEvent) -> Void)? = nil
    ) {
        self.onStatusChange = onStatusChange
        self.onBatchUploaded = onBatchUploaded
        self.onError = onError
    }
}

/// Strictly non-PHI summary of a durably uploaded batch.
public nonisolated struct HealthSyncBatchSummary: Sendable, Hashable, Codable {
    public let type: String
    public let sampleCount: Int
    public let deletedCount: Int
    public let complete: Bool
    public let uploadedAt: Date

    public init(
        type: String,
        sampleCount: Int,
        deletedCount: Int,
        complete: Bool,
        uploadedAt: Date
    ) {
        self.type = type
        self.sampleCount = sampleCount
        self.deletedCount = deletedCount
        self.complete = complete
        self.uploadedAt = uploadedAt
    }
}

/// Strictly non-PHI error event for operator and UI reporting.
public nonisolated struct HealthSyncErrorEvent: Sendable, Hashable, Codable {
    public let typeIdentifier: String?
    public let category: HealthSyncErrorCategory
    public let domain: String
    public let code: Int
    public let retryable: Bool
    public let occurredAt: Date

    public init(
        typeIdentifier: String?,
        category: HealthSyncErrorCategory,
        domain: String,
        code: Int,
        retryable: Bool,
        occurredAt: Date = Date()
    ) {
        self.typeIdentifier = typeIdentifier
        self.category = category
        self.domain = domain
        self.code = code
        self.retryable = retryable
        self.occurredAt = occurredAt
    }

    public var summary: String {
        "\(category.rawValue):\(domain)#\(code)"
    }
}

public nonisolated enum HealthSyncErrorCategory: String, Sendable, Hashable, Codable {
    case healthDataUnavailable
    case databaseInaccessible
    case authorizationRequired
    case consentRevoked
    case unauthorized
    case scopeSuperseded
    case uploadFailed
    case queryFailed
    case unsupportedType
}

// MARK: - Authorization & Coverage Reporting

public nonisolated enum HealthAuthorizationRequestState: String, Sendable, Hashable, Codable {
    case unknown
    case shouldRequest
    case unnecessary
    case unavailable
}

public nonisolated struct HealthAuthorizationOutcome: Sendable, Hashable, Codable {
    public let requestedIdentifiers: [String]
    public let perObjectIdentifiersNeedingPrompt: [String]
    public let skippedUnavailableIdentifiers: [String]
    public let earliestAuthorizedDates: [String: Date]
    public let healthRecordsSupported: Bool

    public init(
        requestedIdentifiers: [String],
        perObjectIdentifiersNeedingPrompt: [String],
        skippedUnavailableIdentifiers: [String],
        earliestAuthorizedDates: [String: Date],
        healthRecordsSupported: Bool
    ) {
        self.requestedIdentifiers = requestedIdentifiers
        self.perObjectIdentifiersNeedingPrompt = perObjectIdentifiersNeedingPrompt
        self.skippedUnavailableIdentifiers = skippedUnavailableIdentifiers
        self.earliestAuthorizedDates = earliestAuthorizedDates
        self.healthRecordsSupported = healthRecordsSupported
    }
}

public nonisolated enum HealthTypeSyncState: String, Sendable, Hashable, Codable {
    case idle
    case syncing
    case upToDate
    case possiblyStale
    case waitingForUnlock
    case needsAuthorization
    case pausedForConsent
    case unavailable
    case failed
}

/// Non-PHI per-type coverage and sync telemetry for UI and operator reporting.
public nonisolated struct HealthTypeSyncStatus: Sendable, Hashable, Codable, Identifiable {
    public var id: String { identifier }

    public let identifier: String
    public let state: HealthTypeSyncState
    public let backfillComplete: Bool
    public let recentPassComplete: Bool
    public let earliestAuthorizedDate: Date?
    public let lastAttemptAt: Date?
    public let lastSuccessAt: Date?
    public let lastUploadedSampleCount: Int
    public let lastDeletedCount: Int
    public let totalUploadedSampleCount: Int
    public let hasGap: Bool
    public let gapReason: String?
    public let lastErrorSummary: String?
    public let nextRetryAt: Date?

    public init(
        identifier: String,
        state: HealthTypeSyncState,
        backfillComplete: Bool,
        recentPassComplete: Bool,
        earliestAuthorizedDate: Date?,
        lastAttemptAt: Date?,
        lastSuccessAt: Date?,
        lastUploadedSampleCount: Int,
        lastDeletedCount: Int,
        totalUploadedSampleCount: Int,
        hasGap: Bool,
        gapReason: String?,
        lastErrorSummary: String?,
        nextRetryAt: Date?
    ) {
        self.identifier = identifier
        self.state = state
        self.backfillComplete = backfillComplete
        self.recentPassComplete = recentPassComplete
        self.earliestAuthorizedDate = earliestAuthorizedDate
        self.lastAttemptAt = lastAttemptAt
        self.lastSuccessAt = lastSuccessAt
        self.lastUploadedSampleCount = lastUploadedSampleCount
        self.lastDeletedCount = lastDeletedCount
        self.totalUploadedSampleCount = totalUploadedSampleCount
        self.hasGap = hasGap
        self.gapReason = gapReason
        self.lastErrorSummary = lastErrorSummary
        self.nextRetryAt = nextRetryAt
    }
}

/// What the current sync run is doing. Separate from durable history coverage: a refresh
/// re-checks types that already finished their backfill without un-counting them.
public nonisolated enum HealthSyncRunPhase: String, Sendable, Hashable, Codable {
    /// Nothing running.
    case idle
    /// First 30 days of each newly connected type.
    case recent
    /// Draining older history for types whose backfill is incomplete.
    case history
    /// Every type has its history; checking for additions and deletions since the last anchor.
    case catchUp
    /// Waiting for unlock, consent, or a retry.
    case paused
}

/// Non-PHI aggregate progress for the active run. ETA bounds are wide on purpose: HealthKit
/// has no cheap per-type count, so history size is extrapolated from recent density.
public nonisolated struct HealthSyncRunProgress: Sendable, Hashable, Codable {
    public let phase: HealthSyncRunPhase
    public let startedAt: Date?
    public let typesPlanned: Int
    public let typesDone: Int
    public let historyComplete: Int
    public let historyTotal: Int
    public let samples: Int
    public let deletions: Int
    public let samplesPerSecond: Double?
    public let etaLowSeconds: Double?
    public let etaHighSeconds: Double?
    public let etaIsLowerBound: Bool
    public let active: [String]
    public let next: String?
    public let pausedReason: String?
    public let nextRetryAt: Date?
    public let lastSuccessAt: Date?
}

/// Overall state snapshot of `HealthSyncEngine`.
public nonisolated struct HealthSyncSnapshot: Sendable, Hashable, Codable {
    public let isRunning: Bool
    public let isRefreshing: Bool
    public let isHealthDataAvailable: Bool
    public let supportsHealthRecords: Bool
    public let scope: HealthSyncScope?
    public let selectedIdentifiers: [String]
    public let lastSuccessAt: Date?
    public let hasPossiblyStaleTypes: Bool
    public let waitingForUnlockCount: Int
    public let failedCount: Int
    public let gapCount: Int
    public let pausedReason: String?
    public let types: [HealthTypeSyncStatus]
    public let run: HealthSyncRunProgress

    public init(
        isRunning: Bool,
        isRefreshing: Bool,
        isHealthDataAvailable: Bool,
        supportsHealthRecords: Bool,
        scope: HealthSyncScope?,
        selectedIdentifiers: [String],
        lastSuccessAt: Date?,
        hasPossiblyStaleTypes: Bool,
        waitingForUnlockCount: Int,
        failedCount: Int,
        gapCount: Int,
        pausedReason: String?,
        types: [HealthTypeSyncStatus],
        run: HealthSyncRunProgress
    ) {
        self.isRunning = isRunning
        self.isRefreshing = isRefreshing
        self.isHealthDataAvailable = isHealthDataAvailable
        self.supportsHealthRecords = supportsHealthRecords
        self.scope = scope
        self.selectedIdentifiers = selectedIdentifiers
        self.lastSuccessAt = lastSuccessAt
        self.hasPossiblyStaleTypes = hasPossiblyStaleTypes
        self.waitingForUnlockCount = waitingForUnlockCount
        self.failedCount = failedCount
        self.gapCount = gapCount
        self.pausedReason = pausedReason
        self.types = types
        self.run = run
    }
}

/// Summary of SDK catalog coverage, availability, and documented limitations.
public nonisolated struct HealthCoverageReport: Sendable, Hashable, Codable {
    public let totalCatalogTypes: Int
    public let availableCount: Int
    public let perObjectAuthorizationCount: Int
    public let clinicalRecordCount: Int
    public let unavailableTypes: [UnavailableHealthType]

    public nonisolated struct UnavailableHealthType: Sendable, Hashable, Codable {
        public let identifier: String
        public let reason: String

        public init(identifier: String, reason: String) {
            self.identifier = identifier
            self.reason = reason
        }
    }

    public init(
        totalCatalogTypes: Int,
        availableCount: Int,
        perObjectAuthorizationCount: Int,
        clinicalRecordCount: Int,
        unavailableTypes: [UnavailableHealthType]
    ) {
        self.totalCatalogTypes = totalCatalogTypes
        self.availableCount = availableCount
        self.perObjectAuthorizationCount = perObjectAuthorizationCount
        self.clinicalRecordCount = clinicalRecordCount
        self.unavailableTypes = unavailableTypes
    }
}

// MARK: - Deterministic UUID & ISO-8601 Helpers

/// Generates deterministic RFC 4122 version-5-style uppercase UUIDs for non-sample snapshots
/// (characteristics, activity summaries, annotated medications, workout effort relationships)
/// so reinstalls and replays stay idempotent.
public nonisolated enum HealthDeterministicUUID {
    private static let namespacePrefix = "com.nickysemenza.cubby.healthkit.v1|"

    public static func make(namespace: String, key: String) -> String {
        let input = "\(namespacePrefix)\(namespace)|\(key)"
        let digest = Array(SHA256.hash(data: Data(input.utf8)))
        var bytes: [UInt8] = Array(digest.prefix(16))
        bytes[6] = (bytes[6] & 0x0F) | 0x50
        bytes[8] = (bytes[8] & 0x3F) | 0x80
        let uuid = UUID(
            uuid: (
                bytes[0], bytes[1], bytes[2], bytes[3],
                bytes[4], bytes[5], bytes[6], bytes[7],
                bytes[8], bytes[9], bytes[10], bytes[11],
                bytes[12], bytes[13], bytes[14], bytes[15]
            )
        )
        return uuid.uuidString
    }

    public static func sha256Hex(_ string: String) -> String {
        let digest = SHA256.hash(data: Data(string.utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }
}

/// Thread-safe UTC ISO-8601 formatting with fractional seconds for wire timestamps.
public nonisolated enum HealthISO8601 {
    private static let style = Date.ISO8601FormatStyle(includingFractionalSeconds: true)

    public static func string(from date: Date) -> String {
        style.format(date)
    }

    public static func calendarDateString(from components: DateComponents) -> String? {
        guard let year = components.year, let month = components.month, let day = components.day else {
            return nil
        }
        return String(format: "%04d-%02d-%02d", year, month, day)
    }
}
