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
    let requiresInteractiveSelection: Bool
}

/// Platform-neutral live sync snapshot so shared views render honest progress on both iOS and macOS.
struct HealthLiveSyncProgress: Equatable, Sendable {
    let generation: String?
    let isRunning: Bool
    let isRefreshing: Bool
    let pausedReason: String?
    let totalUploadedSamples: Int
    let types: [HealthLiveTypeSnapshot]

    var typesByIdentifier: [String: HealthLiveTypeSnapshot] {
        Dictionary(uniqueKeysWithValues: types.map { ($0.identifier, $0) })
    }

    var activeTypeTitle: String? {
        let syncing = types.filter { $0.state == .syncing }
        guard !syncing.isEmpty else { return nil }
        let current =
            syncing
            .filter { $0.lastAttemptAt != nil }
            .max { ($0.lastAttemptAt ?? .distantPast) < ($1.lastAttemptAt ?? .distantPast) }
            ?? syncing.first
        return current.map { HealthPresentation.measurementTitle($0.identifier) }
    }

    var progressSignature: Int {
        var hasher = Hasher()
        hasher.combine(isRefreshing)
        hasher.combine(totalUploadedSamples)
        hasher.combine(
            types.filter { $0.backfillComplete && $0.lastSuccessAt != nil && $0.state != .syncing }.count)
        hasher.combine(types.filter { $0.recentPassComplete }.count)
        return hasher.finalize()
    }
}

/// Honest archive overview synthesized from server coverage and optional live iPhone sync progress.
/// Never reports completeness while syncing, when any tracked type is unchecked or backfilling,
/// or when failures/lock/permission/interactive gaps exist.
struct HealthArchiveSummary: Equatable, Sendable {
    let connected: Bool
    let isSyncing: Bool
    let isUsingLiveSession: Bool
    let totalTypes: Int
    let checkedTypes: Int
    let recentOnlyTypes: Int
    let incompleteTypes: Int
    let failedTypes: Int
    let waitingForUnlockTypes: Int
    let needsAuthorizationTypes: Int
    let unavailableTypes: Int
    let limitedHistoryTypes: Int
    let activeTypeTitle: String?
    let totalSamples: Int
    let measurementsWithSamples: Int
    let oldestSample: Date?
    let newestSample: Date?
    let pausedReason: String?

    init(status: HealthStatus, live: HealthLiveSyncProgress?) {
        let matchedLive =
            live.flatMap { progress in
                status.connected && progress.isRunning && progress.generation == status.generation
                    ? progress : nil
            }
        self.connected = status.connected
        self.isUsingLiveSession = matchedLive != nil
        self.pausedReason = matchedLive?.pausedReason

        let coverageByType = Dictionary(uniqueKeysWithValues: status.coverage.map { ($0.type, $0) })
        let checksByType = Dictionary(uniqueKeysWithValues: status.checks.map { ($0.type, $0) })

        self.totalSamples = status.coverage.reduce(0) { partial, row in
            partial + max(0, Int(row.count.rounded()))
        }
        self.measurementsWithSamples = status.coverage.filter { $0.count > 0 }.count
        self.oldestSample = status.coverage.compactMap(\.earliest).min()
        self.newestSample = status.coverage.compactMap(\.latest).max()

        if let matchedLive {
            self.isSyncing = matchedLive.isRefreshing
            self.activeTypeTitle = matchedLive.isRefreshing ? matchedLive.activeTypeTitle : nil
            var automaticTotal = 0
            var checked = 0
            var recentOnly = 0
            var incomplete = 0
            var failed = 0
            var waiting = 0
            var needsAuth = 0
            var unavailable = 0
            var limited = 0

            for row in matchedLive.types {
                if row.earliestAuthorizedDate != nil { limited += 1 }
                if row.requiresInteractiveSelection && row.lastSuccessAt == nil && row.state != .syncing {
                    continue
                }
                automaticTotal += 1
                switch row.state {
                case .failed:
                    failed += 1
                case .waitingForUnlock:
                    waiting += 1
                case .needsAuthorization:
                    needsAuth += 1
                case .unavailable:
                    unavailable += 1
                case .syncing:
                    if !row.backfillComplete && row.recentPassComplete {
                        recentOnly += 1
                    }
                case .pausedForConsent:
                    if !row.backfillComplete { incomplete += 1 }
                case .idle, .upToDate, .possiblyStale:
                    if row.backfillComplete && row.lastSuccessAt != nil {
                        checked += 1
                    } else if row.recentPassComplete {
                        recentOnly += 1
                        incomplete += 1
                    } else {
                        incomplete += 1
                    }
                }
            }

            self.totalTypes = automaticTotal
            self.checkedTypes = checked
            self.recentOnlyTypes = recentOnly
            self.incompleteTypes = incomplete
            self.failedTypes = failed
            self.waitingForUnlockTypes = waiting
            self.needsAuthorizationTypes = needsAuth
            self.unavailableTypes = unavailable
            self.limitedHistoryTypes = limited
        } else {
            let trackedTypes = Array(Set(status.types))
            let remoteSyncing = status.connected && status.checks.contains { $0.state == .syncing }
            self.isSyncing = remoteSyncing
            self.activeTypeTitle =
                remoteSyncing
                ? status.checks.first { $0.state == .syncing }.map {
                    HealthPresentation.measurementTitle($0.type)
                }
                : nil

            var automaticTotal = 0
            var checked = 0
            var incomplete = 0
            var failed = 0
            var waiting = 0
            var needsAuth = 0
            var unavailable = 0
            var limited = 0

            if status.connected {
                for type in trackedTypes {
                    let row = coverageByType[type]
                    let check = checksByType[type]
                    if check?.earliestAuthorized != nil { limited += 1 }

                    if type == HealthPresentation.cdaDocumentIdentifier && row == nil
                        && check?.state != .syncing
                    {
                        continue
                    }

                    automaticTotal += 1

                    if let state = check?.state {
                        switch state {
                        case .failed:
                            failed += 1
                            continue
                        case .waitingForUnlock:
                            waiting += 1
                            continue
                        case .needsAuthorization:
                            needsAuth += 1
                            continue
                        case .unavailable:
                            unavailable += 1
                            continue
                        case .syncing:
                            continue
                        case .pausedForConsent, .unrecognized:
                            incomplete += 1
                            continue
                        case .idle, .upToDate, .possiblyStale:
                            break
                        }
                    }

                    if let row {
                        if row.complete {
                            checked += 1
                        } else {
                            incomplete += 1
                        }
                    } else {
                        incomplete += 1
                    }
                }
            }

            self.totalTypes = automaticTotal
            self.checkedTypes = checked
            self.recentOnlyTypes = 0
            self.incompleteTypes = incomplete
            self.failedTypes = failed
            self.waitingForUnlockTypes = waiting
            self.needsAuthorizationTypes = needsAuth
            self.unavailableTypes = unavailable
            self.limitedHistoryTypes = limited
        }
    }

    var hasIssues: Bool {
        failedTypes > 0 || waitingForUnlockTypes > 0 || needsAuthorizationTypes > 0 || pausedReason != nil
    }

    var hasUncheckedTypes: Bool {
        totalTypes > 0 && checkedTypes < totalTypes
    }

    /// True only when not syncing, every automatic type completed backfill with no errors, locks,
    /// missing permissions, or unavailable types. Interactive-only document types (such as CDA) are
    /// tracked separately so they never falsely mark routine sync incomplete or complete.
    var isAllChecked: Bool {
        connected && !isSyncing && totalTypes > 0 && checkedTypes == totalTypes && !hasIssues
            && incompleteTypes == 0 && unavailableTypes == 0
    }

    var statusBadge: (text: String, tone: StatusPill.Tone, icon: CubbyIcon) {
        if !connected {
            return ("Disconnected", .neutral, .offline)
        }
        if isSyncing {
            return ("Syncing", .neutral, .sync)
        }
        if waitingForUnlockTypes > 0 {
            return ("Paused", .warning, .lock)
        }
        if hasIssues {
            return ("Needs attention", .warning, .warning)
        }
        if hasUncheckedTypes || incompleteTypes > 0 || unavailableTypes > 0 {
            return ("Partial coverage", .warning, .inProgress)
        }
        if isAllChecked {
            return ("Connected", .positive, .check)
        }
        return ("Connected", .neutral, .health)
    }

    /// Determinate progress fraction. Never reaches 1.0 while syncing or when unchecked types remain.
    var progressFraction: Double? {
        guard connected, totalTypes > 0 else { return nil }
        if isSyncing && checkedTypes == 0 && recentOnlyTypes > 0 {
            return Double(recentOnlyTypes) / Double(totalTypes)
        }
        let raw = Double(checkedTypes) / Double(totalTypes)
        if isSyncing || !isAllChecked {
            return min(raw, 0.99)
        }
        return min(max(raw, 0), 1)
    }

    var progressHeadline: String? {
        guard connected, totalTypes > 0 else { return nil }
        if isSyncing {
            if checkedTypes == 0 && recentOnlyTypes > 0 {
                return "Checking recent readings · \(recentOnlyTypes) of \(totalTypes)"
            }
            return "\(checkedTypes) of \(totalTypes) checked"
        }
        return "\(checkedTypes) of \(totalTypes) checked"
    }

    var attentionSummary: String? {
        var parts: [String] = []
        if let pausedReason, !pausedReason.isEmpty {
            parts.append("Sync paused")
        }
        if waitingForUnlockTypes > 0 {
            parts.append("\(waitingForUnlockTypes) waiting for iPhone unlock. Open Cubby to resume.")
        }
        if failedTypes > 0 {
            parts.append("\(failedTypes) couldn’t sync")
        }
        if needsAuthorizationTypes > 0 {
            parts.append("\(needsAuthorizationTypes) need permission")
        }
        if !isSyncing && incompleteTypes > 0 {
            parts.append("\(incompleteTypes) backfill incomplete")
        }
        if limitedHistoryTypes > 0 {
            parts.append("\(limitedHistoryTypes) with limited history access")
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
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
            if type == HealthPresentation.cdaDocumentIdentifier
                || liveType?.requiresInteractiveSelection == true
            {
                self.label = "Requires selection on iPhone"
            } else {
                self.label = "Not checked yet"
            }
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
    static let cdaDocumentIdentifier = "HKDocumentTypeIdentifierCDA"
    static let activitySummaryIdentifier = "HKActivitySummaryTypeIdentifier"

    /// Mirrors `health.series` server support so non-numeric types do not render empty charts.
    static func supportsSeriesChart(_ identifier: String) -> Bool {
        identifier.hasPrefix("HKQuantityTypeIdentifier") || identifier == activitySummaryIdentifier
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
        case cdaDocumentIdentifier:
            return "Clinical Documents"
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
        default: return raw
        }
    }

    /// HealthKit's canonical `%` unit stores fractions (`0.0...1.0`), e.g. `0.98` for `98%`.
    static func displayNumericValue(_ value: Double, unit: String?) -> Double {
        if unit == "%", value >= 0, value <= 1 {
            return value * 100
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
