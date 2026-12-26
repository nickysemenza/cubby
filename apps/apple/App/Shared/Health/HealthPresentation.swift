import CubbyDesignSystem
import CubbyKit
import Foundation
import SwiftUI

/// Day-window presets supported by `health.series`.
enum HealthDayRange: Int, CaseIterable, Identifiable, Sendable {
    case seven = 7
    case thirty = 30
    case ninety = 90

    var id: Int { rawValue }

    var shortLabel: String {
        "\(rawValue)D"
    }

    var accessibilityTitle: String {
        "\(rawValue) days"
    }

    static let choiceOptions: [(value: HealthDayRange, label: String)] =
        allCases.map { ($0, $0.shortLabel) }
}

/// Platform-neutral per-type live sync status bridged from `HealthSyncEngine` on iOS.
enum HealthLiveTypeState: Equatable, Sendable {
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

/// Platform-neutral per-type live sync telemetry from the active iPhone session.
struct HealthLiveTypeSnapshot: Equatable, Sendable {
    let identifier: String
    let state: HealthLiveTypeState
    let backfillComplete: Bool
    let recentPassComplete: Bool
    let earliestAuthorizedDate: Date?
    let lastAttemptAt: Date?
    let lastSuccessAt: Date?
}

/// Platform-neutral live sync snapshot so shared views render honest progress on both iOS and macOS.
struct HealthLiveSyncProgress: Equatable, Sendable {
    let generation: String?
    let isRunning: Bool
    let isRefreshing: Bool
    let pausedReason: String?
    let run: HealthRun
    let totalUploadedSamples: Int
    let types: [HealthLiveTypeSnapshot]

    /// A long import is under way. Auto-lock would suspend the app and stop it.
    var isImporting: Bool {
        isRunning && isRefreshing && (run.phase == .recent || run.phase == .history)
    }

    var typesByIdentifier: [String: HealthLiveTypeSnapshot] {
        Dictionary(uniqueKeysWithValues: types.map { ($0.identifier, $0) })
    }

    var progressSignature: Int {
        var hasher = Hasher()
        hasher.combine(isRefreshing)
        hasher.combine(totalUploadedSamples)
        hasher.combine(run.historyComplete)
        hasher.combine(run.typesDone)
        return hasher.finalize()
    }
}

/// Archive overview from server coverage plus the iPhone's run, live on iOS or as last
/// reported on macOS. History coverage is durable backfill only: a refresh re-checking a type
/// never lowers it. The run describes what is happening now.
struct HealthArchiveSummary: Equatable, Sendable {
    /// A run report older than this, while not idle, means the iPhone stopped working on it.
    static let staleRunAfter: TimeInterval = 90

    let connected: Bool
    let isSyncing: Bool
    let isUsingLiveSession: Bool
    let totalTypes: Int
    let checkedTypes: Int
    let incompleteTypes: Int
    let failedTypes: Int
    /// Set when exactly one type failed, so the message can name it.
    let failedTitle: String?
    let waitingForUnlockTypes: Int
    let needsAuthorizationTypes: Int
    let unavailableTypes: Int
    let limitedHistoryTypes: Int
    let totalSamples: Int
    let measurementsWithSamples: Int
    let oldestSample: Date?
    let newestSample: Date?
    let pausedReason: String?
    let run: HealthRun?
    /// When the run was last reported; nil for the live session on this iPhone.
    let runReportedAt: Date?
    let lastCheckedAt: Date?

    init(status: HealthStatus, live: HealthLiveSyncProgress?, now: Date = .now) {
        let matchedLive =
            live.flatMap { progress in
                status.connected && progress.isRunning && progress.generation == status.generation
                    ? progress : nil
            }
        self.connected = status.connected
        self.isUsingLiveSession = matchedLive != nil

        let coverageByType = Dictionary(uniqueKeysWithValues: status.coverage.map { ($0.type, $0) })
        let checksByType = Dictionary(uniqueKeysWithValues: status.checks.map { ($0.type, $0) })

        self.totalSamples = status.coverage.reduce(0) { partial, row in
            partial + max(0, Int(row.count.rounded()))
        }
        self.measurementsWithSamples = status.coverage.filter { $0.count > 0 }.count
        self.oldestSample = status.coverage.compactMap(\.earliest).min()
        self.newestSample = status.coverage.compactMap(\.latest).max()
        self.lastCheckedAt = status.coverage.map(\.checkedAt).max()

        var total = 0
        var checked = 0
        var failed = 0
        var failedIdentifier: String?
        var waiting = 0
        var needsAuth = 0
        var unavailable = 0
        var limited = 0

        if let matchedLive {
            self.run = matchedLive.run
            self.runReportedAt = nil
            self.isSyncing = matchedLive.isRefreshing
            self.pausedReason = matchedLive.pausedReason
            for row in matchedLive.types {
                if row.earliestAuthorizedDate != nil { limited += 1 }
                total += 1
                switch row.state {
                case .failed:
                    failed += 1
                    failedIdentifier = row.identifier
                case .waitingForUnlock: waiting += 1
                case .needsAuthorization: needsAuth += 1
                case .unavailable: unavailable += 1
                case .idle, .syncing, .upToDate, .possiblyStale, .pausedForConsent: break
                }
                if row.state != .unavailable && row.backfillComplete && row.lastSuccessAt != nil {
                    checked += 1
                }
            }
        } else {
            self.run = status.connected ? status.run : nil
            self.runReportedAt = status.connected ? status.reportedAt : nil
            self.pausedReason = status.run?.pausedReason
            let reportedRecently =
                status.reportedAt.map { now.timeIntervalSince($0) <= Self.staleRunAfter } ?? false
            self.isSyncing =
                status.connected && reportedRecently
                && [HealthRunPhase.recent, .history, .catchUp].contains(status.run?.phase ?? .idle)
            if status.connected {
                for type in Set(status.types) {
                    let row = coverageByType[type]
                    let check = checksByType[type]
                    if check?.earliestAuthorized != nil { limited += 1 }
                    total += 1
                    switch check?.state {
                    case .failed:
                        failed += 1
                        failedIdentifier = type
                    case .waitingForUnlock: waiting += 1
                    case .needsAuthorization: needsAuth += 1
                    case .unavailable: unavailable += 1
                    default: break
                    }
                    if check?.state != .unavailable, row?.complete == true { checked += 1 }
                }
            }
        }

        self.totalTypes = total
        self.checkedTypes = checked
        self.incompleteTypes = max(0, total - checked - unavailable)
        self.failedTypes = failed
        self.failedTitle = failed == 1 ? failedIdentifier.map(HealthPresentation.measurementTitle) : nil
        self.waitingForUnlockTypes = waiting
        self.needsAuthorizationTypes = needsAuth
        self.unavailableTypes = unavailable
        self.limitedHistoryTypes = limited
    }

    var hasIssues: Bool {
        failedTypes > 0 || waitingForUnlockTypes > 0 || needsAuthorizationTypes > 0 || pausedReason != nil
    }

    var hasUncheckedTypes: Bool {
        totalTypes > 0 && checkedTypes < totalTypes
    }

    /// True only when not syncing and every automatic type has its full history with no errors,
    /// locks, missing permissions, or unavailable types.
    var isAllChecked: Bool {
        connected && !isSyncing && totalTypes > 0 && checkedTypes == totalTypes && !hasIssues
            && incompleteTypes == 0 && unavailableTypes == 0
    }

    /// The run stopped reporting while it still had work: the iPhone app was closed or suspended.
    func isRunStale(now: Date = .now) -> Bool {
        guard let run, let runReportedAt, run.phase != .idle, run.phase != .paused else { return false }
        return now.timeIntervalSince(runReportedAt) > Self.staleRunAfter
    }

    var statusBadge: (text: String, tone: StatusPill.Tone, icon: CubbyIcon) {
        if !connected {
            return ("Disconnected", .neutral, .offline)
        }
        if isRunStale() {
            return ("Waiting for iPhone", .warning, .offline)
        }
        if isSyncing {
            return ("Syncing", .neutral, .sync)
        }
        if waitingForUnlockTypes > 0 || run?.phase == .paused {
            return ("Paused", .warning, .lock)
        }
        if hasIssues {
            return ("Needs attention", .warning, .warning)
        }
        if hasUncheckedTypes || incompleteTypes > 0 || unavailableTypes > 0 {
            return ("Partial history", .warning, .inProgress)
        }
        if isAllChecked {
            return ("Up to date", .positive, .check)
        }
        return ("Connected", .neutral, .health)
    }

    /// Durable history coverage. Never reaches 1.0 while unchecked types remain.
    var progressFraction: Double? {
        guard connected, totalTypes > 0 else { return nil }
        let raw = Double(checkedTypes) / Double(totalTypes)
        return isAllChecked || checkedTypes == totalTypes ? min(raw, 1) : min(raw, 0.99)
    }

    var progressHeadline: String? {
        guard connected, totalTypes > 0 else { return nil }
        return "History imported · \(checkedTypes) of \(totalTypes) types"
    }

    var narrative: HealthSyncNarrative? {
        connected ? HealthSyncNarrative(summary: self, now: .now) : nil
    }

    var attentionSummary: String? {
        var parts: [String] = []
        if failedTypes > 0 {
            let retry =
                if let at = run?.nextRetryAt, at > .now {
                    ", retrying at \(DatePresentation.format(at, as: .clock))"
                } else {
                    isSyncing ? ", retrying" : ""
                }
            parts.append("\(failedTitle ?? "\(failedTypes) types") couldn’t sync\(retry)")
        }
        if needsAuthorizationTypes > 0 {
            parts.append("\(needsAuthorizationTypes) need permission")
        }
        if !isSyncing && incompleteTypes > 0 {
            parts.append("\(incompleteTypes) still missing older history")
        }
        if limitedHistoryTypes > 0 {
            parts.append("\(limitedHistoryTypes) with limited history access")
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

/// Whether this iPhone's import goes on after the member leaves Cubby.
enum HealthImportContinuation: Sendable {
    case continues
    /// On battery, so it stops with the app.
    case needsCharger
    case stopsWithApp
}

/// Plain-language lines for the sync header: what is happening, how far along, how long,
/// what comes next, and how fresh the data is. Mirrors `syncNarrative` on the web.
struct HealthSyncNarrative: Equatable, Sendable {
    let title: String
    let runLine: String?
    let etaLine: String?
    let nowLine: String?
    let nextLine: String?
    let freshnessLine: String?
    /// Shown during long imports: how to keep iOS from suspending the app.
    var keepOpenLine: String?

    init(
        summary: HealthArchiveSummary, continuation: HealthImportContinuation = .stopsWithApp,
        now: Date
    ) {
        let run = summary.run
        let freshness = (run?.lastSuccessAt ?? summary.lastCheckedAt).map {
            "Last checked \(HealthPresentation.relativeCheckedText($0, now: now))"
        }
        if summary.isRunStale(now: now), let reportedAt = summary.runReportedAt {
            title = "Waiting for iPhone"
            runLine =
                "Last progress \(HealthPresentation.relativeCheckedText(reportedAt, now: now)). Open Cubby on your iPhone to continue."
            etaLine = nil
            nowLine = nil
            nextLine = nil
            freshnessLine = freshness
            return
        }
        guard let run, summary.isSyncing else {
            let paused = run?.phase == .paused || summary.waitingForUnlockTypes > 0
            title =
                if paused {
                    "Paused"
                } else if summary.hasIssues && summary.incompleteTypes == 0 {
                    "Needs attention"
                } else if summary.isAllChecked {
                    "Up to date"
                } else if summary.hasUncheckedTypes {
                    "Partly imported"
                } else {
                    "Connected"
                }
            runLine = paused ? Self.pauseText(run?.pausedReason ?? "deviceLocked") : nil
            etaLine = nil
            nowLine = nil
            if let retry = run?.nextRetryAt, retry > now {
                nextLine = "Retrying at \(DatePresentation.format(retry, as: .clock))"
            } else if paused {
                nextLine = nil
            } else {
                nextLine = "Next check: when Apple Health has new data, or when you open Cubby on iPhone"
            }
            freshnessLine = freshness
            return
        }

        switch run.phase {
        case .recent: title = "Getting the last 30 days first"
        case .history: title = "Importing older history"
        case .catchUp: title = "Checking for new readings"
        case .paused: title = "Paused"
        case .idle, .unrecognized: title = "Syncing"
        }
        var parts = ["This check: \(run.typesDone) of \(run.typesPlanned) types"]
        if run.samples > 0 {
            parts.append("\(run.samples.formatted(.number)) samples")
        }
        if let rate = run.samplesPerSecond, rate >= 1 {
            parts.append("\(Int(rate.rounded()).formatted(.number))/s")
        }
        runLine =
            run.phase == .paused ? Self.pauseText(run.pausedReason ?? "") : parts.joined(separator: " · ")
        etaLine = HealthPresentation.etaText(
            low: run.etaLowSeconds, high: run.etaHighSeconds, isLowerBound: run.etaIsLowerBound,
            phase: run.phase)
        let active = run.active.map(HealthPresentation.measurementTitle)
        nowLine =
            active.isEmpty
            ? nil
            : "Now: " + active.prefix(3).joined(separator: ", ")
                + (active.count > 3 ? " +\(active.count - 3)" : "")
        nextLine = run.next.map { "Next: \(HealthPresentation.measurementTitle($0))" }
        freshnessLine = freshness
        if run.phase == .recent || run.phase == .history {
            keepOpenLine =
                if !summary.isUsingLiveSession {
                    "Importing continues in the background while your iPhone charges. If it pauses, open Cubby there."
                } else {
                    switch continuation {
                    case .continues:
                        "You can switch apps while your iPhone charges. Importing may pause while it’s locked."
                    case .needsCharger:
                        "Keep this page open and the screen stays on. Charge your iPhone to import in the background."
                    case .stopsWithApp:
                        "Keep this page open and the screen stays on. Importing pauses when you switch apps or lock your iPhone."
                    }
                }
        }
    }

    static func pauseText(_ reason: String) -> String {
        switch reason {
        case "deviceLocked": "Unlock your iPhone to continue. Health data is locked while it’s locked."
        case "consentRevoked": "Health sharing was turned off. Reconnect on iPhone to resume."
        case "unauthorized": "Sign in again on iPhone to resume."
        case "scopeSuperseded": "Another connection took over. Reconnect on this iPhone to resume."
        default: "Sync is paused."
        }
    }
}

/// Honest per-measurement status presentation shared by list rows and detail headers.
struct HealthMeasurementRowState: Equatable, Sendable {
    let label: String
    let tone: StatusPill.Tone
    let isSyncing: Bool
    let checkedAt: Date?
    let earliestAuthorized: Date?
    let dateSpan: String?
    let isEmptyResult: Bool

    init(
        type: String,
        connected: Bool,
        isActiveType: Bool,
        coverage: HealthStatusCoverageItem?,
        check: HealthStatusChecksItem?,
        liveType: HealthLiveTypeSnapshot?,
        now: Date = .now
    ) {
        let earliestAuth = liveType?.earliestAuthorizedDate ?? check?.earliestAuthorized
        self.earliestAuthorized = earliestAuth
        self.dateSpan = HealthPresentation.formatDateSpan(
            earliest: coverage?.earliest, latest: coverage?.latest)

        let checkedDate: Date? = {
            let candidates = [coverage?.checkedAt, check?.checkedAt, liveType?.lastSuccessAt].compactMap {
                $0
            }
            return candidates.max()
        }()
        self.checkedAt = checkedDate

        let count = Int((coverage?.count ?? 0).rounded())
        self.isEmptyResult = coverage != nil && count == 0

        if liveType?.state == .syncing || check?.state == .syncing {
            self.isSyncing = true
            if liveType?.recentPassComplete == true && liveType?.backfillComplete == false {
                self.label = "Backfilling history"
            } else {
                self.label = "Syncing"
            }
            self.tone = .neutral
            return
        }
        self.isSyncing = false

        if liveType?.state == .waitingForUnlock || check?.state == .waitingForUnlock {
            self.label = "Waiting for iPhone unlock"
            self.tone = .warning
            return
        }
        if liveType?.state == .needsAuthorization || check?.state == .needsAuthorization {
            self.label = "Needs permission on iPhone"
            self.tone = .warning
            return
        }
        if liveType?.state == .failed || liveType?.state == .unavailable || check?.state == .failed
            || check?.state == .unavailable
        {
            self.label = "Sync unavailable"
            self.tone = .warning
            return
        }
        if liveType?.state == .pausedForConsent || check?.state == .pausedForConsent {
            self.label = "Sync paused"
            self.tone = .warning
            return
        }

        if !connected {
            self.label = "Saved"
            self.tone = .neutral
            return
        }
        if !isActiveType {
            self.label = "Sync off"
            self.tone = .neutral
            return
        }

        guard let coverage else {
            self.label = "Not checked yet"
            self.tone = .neutral
            return
        }

        let backfillIncomplete = !coverage.complete || liveType?.backfillComplete == false
        if backfillIncomplete {
            self.label = "Backfill incomplete"
            self.tone = .warning
            return
        }

        if let checkedDate, now.timeIntervalSince(checkedDate) > 86_400 {
            self.label = "Possibly stale"
            self.tone = .warning
            return
        }

        if count == 0 {
            self.label = "No samples returned"
            self.tone = .neutral
            return
        }

        self.label = "Checked"
        self.tone = .positive
    }
}

/// Structured human-readable provenance extracted from a sample's `health.detail` JSON payload.
struct HealthProvenanceDetail: Equatable, Sendable {
    struct Fact: Identifiable, Equatable, Sendable {
        let id: String
        let label: String
        let value: String
    }

    let sourceName: String?
    let bundleIdentifier: String?
    let appVersion: String?
    let productType: String?
    let operatingSystemVersion: String?
    let deviceSummary: String?
    let timeZone: String?
    let extraFacts: [Fact]

    nonisolated static func parse(jsonString: String, fallbackSource: String) -> HealthProvenanceDetail {
        guard let data = jsonString.data(using: .utf8),
            let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        else {
            return HealthProvenanceDetail(
                sourceName: nil, bundleIdentifier: fallbackSource, appVersion: nil, productType: nil,
                operatingSystemVersion: nil, deviceSummary: nil, timeZone: nil, extraFacts: [])
        }

        let revision = root["sourceRevision"] as? [String: Any]
        let rawName = nonEmpty(revision?["name"] as? String)
        let bundleID = nonEmpty(revision?["bundleIdentifier"] as? String) ?? fallbackSource
        let appVersion = nonEmpty(revision?["version"] as? String)
        let productType = nonEmpty(revision?["productType"] as? String)
        let osVersion = nonEmpty(revision?["operatingSystemVersion"] as? String)

        let device = root["device"] as? [String: Any]
        let deviceName = nonEmpty(device?["name"] as? String)
        let manufacturer = nonEmpty(device?["manufacturer"] as? String)
        let model = nonEmpty(device?["model"] as? String)
        let hardware = nonEmpty(device?["hardwareVersion"] as? String)
        let software = nonEmpty(device?["softwareVersion"] as? String)

        var deviceParts: [String] = []
        if let manufacturer {
            deviceParts.append(manufacturer)
        }
        if let deviceName,
            !deviceParts.contains(where: { $0.caseInsensitiveCompare(deviceName) == .orderedSame })
        {
            deviceParts.append(deviceName)
        }
        if let model, !deviceParts.contains(where: { $0.caseInsensitiveCompare(model) == .orderedSame }) {
            deviceParts.append(model)
        }
        if let hardware {
            deviceParts.append(hardware)
        }
        if let software {
            deviceParts.append("v\(software)")
        }
        let deviceSummary = deviceParts.isEmpty ? nil : deviceParts.joined(separator: " · ")

        let timeZone = nonEmpty(root["timeZone"] as? String)

        var facts: [Fact] = []
        if let agg = nonEmpty(root["aggregationStyle"] as? String) {
            facts.append(Fact(id: "aggregation", label: "Aggregation", value: agg.capitalized))
        }
        if let count = root["count"] as? Int, count > 1 {
            facts.append(Fact(id: "count", label: "Sub-samples", value: count.formatted(.number)))
        }
        if let stats = root["discreteStatistics"] as? [String: Any] {
            var statParts: [String] = []
            if let minVal = stats["min"] as? Double {
                statParts.append("Min \(HealthPresentation.formatNumber(minVal))")
            }
            if let avgVal = stats["average"] as? Double {
                statParts.append("Avg \(HealthPresentation.formatNumber(avgVal))")
            }
            if let maxVal = stats["max"] as? Double {
                statParts.append("Max \(HealthPresentation.formatNumber(maxVal))")
            }
            if !statParts.isEmpty {
                facts.append(
                    Fact(id: "stats", label: "Sample range", value: statParts.joined(separator: " · ")))
            }
        }
        if let workout = nonEmpty(root["workoutActivityName"] as? String) {
            facts.append(Fact(id: "workout", label: "Activity", value: workout))
        }
        if let category = nonEmpty(root["categoryLabel"] as? String) {
            facts.append(Fact(id: "category", label: "Category", value: category))
        }
        if let classification = nonEmpty(root["classification"] as? String) {
            facts.append(Fact(id: "classification", label: "Classification", value: classification))
        }
        if let metadata = root["metadata"] as? [String: Any],
            let userEntered = metadata["HKWasUserEntered"] as? Bool, userEntered
        {
            facts.append(Fact(id: "entry", label: "Entry", value: "Entered manually"))
        }

        return HealthProvenanceDetail(
            sourceName: rawName,
            bundleIdentifier: bundleID,
            appVersion: appVersion,
            productType: productType.map(HealthPresentation.readableProductType),
            operatingSystemVersion: osVersion,
            deviceSummary: deviceSummary,
            timeZone: timeZone,
            extraFacts: facts
        )
    }

    private nonisolated static func nonEmpty(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }
}

/// Pure formatting and domain presentation helpers for Apple Health records.
nonisolated enum HealthPresentation {
    static let activitySummaryIdentifier = "HKActivitySummaryTypeIdentifier"

    /// Mirrors `health.series` server support so non-numeric types do not render empty charts.
    static func supportsSeriesChart(_ identifier: String) -> Bool {
        identifier.hasPrefix("HKQuantityTypeIdentifier") || identifier == activitySummaryIdentifier
    }

    static func measurementIcon(_ type: String) -> CubbyIcon {
        switch type {
        case "HKQuantityTypeIdentifierBodyMass": .weight
        case "HKQuantityTypeIdentifierBodyFatPercentage",
            "HKQuantityTypeIdentifierBodyMassIndex",
            "HKQuantityTypeIdentifierLeanBodyMass":
            .bodyComposition
        case "HKCategoryTypeIdentifierSleepAnalysis": .sleep
        case "HKQuantityTypeIdentifierStepCount": .steps
        case "HKQuantityTypeIdentifierActiveEnergyBurned": .activeEnergy
        case "HKQuantityTypeIdentifierBasalEnergyBurned": .energyExpenditure
        case "HKQuantityTypeIdentifierRestingHeartRate", "HKQuantityTypeIdentifierHeartRate": .heartRate
        case "HKQuantityTypeIdentifierHeartRateVariabilitySDNN": .heartRateVariability
        case "HKQuantityTypeIdentifierAppleExerciseTime": .exercise
        case "HKQuantityTypeIdentifierDietaryEnergyConsumed": .calories
        case "HKQuantityTypeIdentifierDietaryProtein": .protein
        case "HKQuantityTypeIdentifierDietaryCarbohydrates": .carbs
        case "HKQuantityTypeIdentifierDietaryFatTotal": .fat
        case "HKQuantityTypeIdentifierDietaryFiber": .fiber
        default: .activity
        }
    }

    static func measurementTitle(_ identifier: String) -> String {
        #if os(iOS)
            if let descriptor = HealthKitCatalog.descriptor(for: identifier) {
                return descriptor.displayName
            }
        #endif
        switch identifier {
        case "HKQuantityTypeIdentifierBodyMass":
            return "Weight"
        case "HKQuantityTypeIdentifierBodyMassIndex":
            return "Body Mass Index"
        case "HKQuantityTypeIdentifierVO2Max":
            return "VO2 Max"
        case "HKQuantityTypeIdentifierHeartRateVariabilitySDNN":
            return "Heart Rate Variability"
        case "HKQuantityTypeIdentifierOxygenSaturation":
            return "Blood Oxygen"
        case "HKQuantityTypeIdentifierUVExposure":
            return "UV Exposure"
        case activitySummaryIdentifier:
            return "Activity Summary"
        case "HKWorkoutTypeIdentifier":
            return "Workouts"
        case "CubbyHealthTypeWorkoutEffortRelationship":
            return "Workout Effort Relationships"
        default:
            break
        }
        let suffix = identifier.components(separatedBy: "TypeIdentifier").last ?? identifier
        let cleaned = (suffix.isEmpty ? identifier : suffix)
            .replacingOccurrences(of: "^HK", with: "", options: .regularExpression)
            .replacingOccurrences(of: "([a-z])([A-Z])", with: "$1 $2", options: .regularExpression)
            .replacingOccurrences(of: "([A-Z]+)([A-Z][a-z])", with: "$1 $2", options: .regularExpression)
        return cleaned
    }

    /// Converts raw HealthKit bundle IDs (e.g. `com.apple.health.<uuid>`) into readable provenance.
    static func readableSource(_ rawSource: String) -> String {
        let trimmed = rawSource.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "Unknown source" }

        let lower = trimmed.lowercased()
        if lower == "com.apple.health" || lower.hasPrefix("com.apple.health.") {
            return "Apple Health"
        }
        if lower.hasPrefix("com.apple.fitness") { return "Apple Fitness" }
        if lower.hasPrefix("com.apple.nanosleep") || lower.hasPrefix("com.apple.clock") {
            return "Apple Sleep & Clock"
        }
        if lower.hasPrefix("com.apple.watch") || lower.hasPrefix("com.apple.nano") {
            return "Apple Watch"
        }
        if lower.hasPrefix("com.apple.mobilesafari") { return "Safari" }
        if lower.hasPrefix("com.apple.shortcuts") { return "Shortcuts" }

        for (needle, name) in knownSourceNames where lower.contains(needle) {
            return name
        }

        // If it does not look like a reverse-DNS bundle identifier, preserve it as-is.
        guard trimmed.contains("."), !trimmed.contains(" ") else {
            return trimmed
        }

        let segments = trimmed.split(separator: ".").map(String.init)
        let ignoredPrefixes: Set<String> = ["com", "org", "net", "io", "app", "co", "ai", "health", "me"]
        let meaningful = segments.filter { segment in
            let segLower = segment.lowercased()
            if ignoredPrefixes.contains(segLower) { return false }
            // Drop opaque UUID/hex suffixes appended to bundle IDs.
            if UUID(uuidString: segment) != nil { return false }
            if segment.count >= 16 && segment.allSatisfy({ $0.isHexDigit || $0 == "-" }) { return false }
            return true
        }

        guard let candidate = meaningful.last ?? meaningful.first else {
            return trimmed
        }
        let words =
            candidate
            .replacingOccurrences(of: "[-_]+", with: " ", options: .regularExpression)
            .replacingOccurrences(of: "([a-z])([A-Z])", with: "$1 $2", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !words.isEmpty else { return trimmed }
        return words.prefix(1).uppercased() + words.dropFirst()
    }

    static func readableProductType(_ productType: String) -> String {
        if productType.hasPrefix("Watch") { return "Apple Watch (\(productType))" }
        if productType.hasPrefix("iPhone") { return "iPhone (\(productType))" }
        if productType.hasPrefix("iPad") { return "iPad (\(productType))" }
        return productType
    }

    static func readableUnit(_ rawUnit: String?) -> String {
        guard let raw = rawUnit?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return ""
        }
        switch raw {
        case "count/min": return "/min"
        case "count": return ""
        case "degC": return "°C"
        case "degF": return "°F"
        case "ml/(kg*min)", "mL/min·kg": return "mL/kg·min"
        case "m/s": return "m/s"
        case "kcal": return "kcal"
        case "min": return "min"
        case "hr": return "hr"
        case "s": return "s"
        case "ms": return "ms"
        case "mmHg": return "mmHg"
        case "%": return "%"
        case "kg": return "lb"
        default: return raw
        }
    }

    /// HealthKit's canonical `%` unit stores fractions (`0.0...1.0`), e.g. `0.98` for `98%`.
    /// Body mass syncs in kilograms but displays in pounds (household preference).
    static func displayNumericValue(_ value: Double, unit: String?) -> Double {
        if unit == "%", value >= 0, value <= 1 {
            return value * 100
        }
        if unit == "kg" {
            return value * 2.20462262185
        }
        return value
    }

    static func formatNumber(_ value: Double) -> String {
        let absVal = abs(value)
        if absVal >= 1000 || value.rounded() == value {
            return value.formatted(.number.precision(.fractionLength(0)))
        }
        if absVal >= 10 {
            return value.formatted(.number.precision(.fractionLength(0...1)))
        }
        return value.formatted(.number.precision(.fractionLength(0...2)))
    }

    static func formatValue(_ value: Double, unit: String?) -> String {
        let scaled = displayNumericValue(value, unit: unit)
        let formatted = formatNumber(scaled)
        let displayUnit = readableUnit(unit)
        if displayUnit == "%" {
            return "\(formatted)%"
        }
        return displayUnit.isEmpty ? formatted : "\(formatted) \(displayUnit)"
    }

    static func formatDateSpan(earliest: Date?, latest: Date?) -> String? {
        guard let earliest, let latest else { return nil }
        let startText = DatePresentation.format(earliest, as: .dateShort)
        let endText = DatePresentation.format(latest, as: .dateShort)
        return startText == endText ? startText : "\(startText) – \(endText)"
    }

    static func formatDuration(start: Date, end: Date) -> String? {
        let seconds = Int(end.timeIntervalSince(start).rounded())
        guard seconds >= 1 else { return nil }
        if seconds < 60 {
            return "\(seconds)s"
        }
        let minutes = seconds / 60
        if minutes < 60 {
            return "\(minutes)m"
        }
        let hours = minutes / 60
        let remainingMinutes = minutes % 60
        if remainingMinutes == 0 {
            return "\(hours)h"
        }
        return "\(hours)h \(remainingMinutes)m"
    }

    /// "About 3 min left", "2–6 min left", or "At least 4 min left". The engine's bounds
    /// come from extrapolated history size, so they stay a range rather than a point.
    static func etaText(low: Double?, high: Double?, isLowerBound: Bool, phase: HealthRunPhase) -> String {
        guard let low, let high else {
            return phase == .history || phase == .recent ? "Estimating time left…" : ""
        }
        // The recent step's estimate leaves out the older history that follows it.
        if phase == .recent {
            return etaText(low: low, high: high, isLowerBound: isLowerBound, phase: .history)
                + ", then older history"
        }
        func minutes(_ seconds: Double) -> Int { max(1, Int((seconds / 60).rounded())) }
        func text(_ seconds: Double) -> String {
            let value = minutes(seconds)
            if value < 90 { return "\(value) min" }
            let hours = (Double(value) / 60 * 2).rounded() / 2
            return "\(HealthPresentation.formatNumber(hours)) h"
        }
        // Past the estimate with little known work left, a floor would stay at 1 min to the end.
        if isLowerBound {
            return low < 60 ? "Still importing, time left unknown" : "At least \(text(low)) left"
        }
        if high < 45 { return "Less than a minute left" }
        let lowText = text(low)
        let highText = text(high)
        if lowText == highText { return "About \(lowText) left" }
        if lowText.hasSuffix(" min") && highText.hasSuffix(" min") {
            return "\(minutes(low))–\(highText) left"
        }
        return "\(lowText) – \(highText) left"
    }

    static func relativeCheckedText(_ date: Date, now: Date = .now) -> String {
        DatePresentation.timestamp(date, now: now, compact: true).relative
    }

    private static let knownSourceNames: [(String, String)] = [
        ("inbody", "InBody"),
        ("withings", "Withings"),
        ("ouraring", "Oura"),
        ("garmin", "Garmin Connect"),
        ("strava", "Strava"),
        ("whoop", "WHOOP"),
        ("peloton", "Peloton"),
        ("fitbit", "Fitbit"),
        ("myfitnesspal", "MyFitnessPal"),
        ("cronometer", "Cronometer"),
        ("macrofactor", "MacroFactor"),
        ("loseit", "Lose It!"),
        ("dexcom", "Dexcom"),
        ("abbott", "FreeStyle Libre"),
        ("omron", "OMRON"),
        ("renpho", "Renpho"),
        ("eufylife", "Eufy"),
        ("polar", "Polar"),
        ("wahoofitness", "Wahoo"),
        ("zwift", "Zwift"),
        ("autosleep", "AutoSleep"),
        ("sleepcycle", "Sleep Cycle"),
        ("hevy", "Hevy"),
        ("strongapp", "Strong"),
        ("nikeplus", "Nike Run Club"),
        ("headspace", "Headspace"),
        ("calm", "Calm"),
        ("cubby", "Cubby"),
    ]
}
