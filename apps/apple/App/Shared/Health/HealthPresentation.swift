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

/// Archive overview: reads directly from server `status.presentation.summary` when idle or remote,
/// and overlays live on-device HealthKit sync progress while this iPhone is actively importing.
struct HealthArchiveSummary: Equatable, Sendable {
    struct StatusBadge: Equatable, Sendable {
        let text: String
        let tone: StatusPill.Tone
        let icon: CubbyIcon
    }

    let connected: Bool
    let isSyncing: Bool
    let isUsingLiveSession: Bool
    let hasIssues: Bool
    let hasUncheckedTypes: Bool
    let isAllChecked: Bool
    let totalTypes: Int
    let checkedTypes: Int
    let incompleteTypes: Int
    let waitingForUnlockTypes: Int
    let totalSamples: Int
    let measurementsWithSamples: Int
    let oldestSample: Date?
    let pausedReason: String?
    let run: HealthRun?
    let lastCheckedAt: Date?
    let statusBadge: StatusBadge
    let progressFraction: Double?
    let progressHeadline: String?
    let attentionSummary: String?

    init(status: HealthStatus, live: HealthLiveSyncProgress?, now: Date = .now) {
        let matchedLive =
            live.flatMap { progress in
                status.connected && progress.isRunning && progress.generation == status.generation
                    ? progress : nil
            }
        let server = status.presentation?.summary
        self.connected = server?.connected ?? status.connected
        self.totalSamples =
            server?.totalSamples
            ?? status.coverage.reduce(0) { $0 + max(0, Int($1.count.rounded())) }
        self.measurementsWithSamples =
            server?.measurementsWithSamples
            ?? status.coverage.filter { $0.count > 0 }.count
        self.oldestSample = server?.oldestSample ?? status.coverage.compactMap(\.earliest).min()
        self.lastCheckedAt = server?.lastCheckedAt ?? status.coverage.map(\.checkedAt).max()

        guard let matchedLive else {
            self.isUsingLiveSession = false
            self.run = status.connected ? status.run : nil
            self.pausedReason = status.run?.pausedReason
            self.isSyncing = server?.isSyncing ?? false
            self.hasIssues = server?.hasIssues ?? false
            self.hasUncheckedTypes = server?.hasUncheckedTypes ?? false
            self.isAllChecked = server?.isAllChecked ?? false
            self.totalTypes = server?.totalTypes ?? 0
            self.checkedTypes = server?.checkedTypes ?? 0
            self.incompleteTypes = server?.incompleteTypes ?? 0
            self.waitingForUnlockTypes = server?.waitingForUnlockTypes ?? 0
            self.statusBadge =
                server.map {
                    StatusBadge(
                        text: $0.statusBadge.text,
                        tone: HealthPresentation.pillTone($0.statusBadge.tone.rawValue),
                        icon: CubbyIcon(rawValue: $0.statusBadge.icon) ?? .health)
                }
                ?? StatusBadge(
                    text: status.connected ? "Connected" : "Disconnected",
                    tone: .neutral,
                    icon: status.connected ? .health : .offline)
            self.progressFraction = server?.progressFraction
            self.progressHeadline = server?.progressHeadline
            self.attentionSummary = server?.attentionSummary
            return
        }

        // Live on-device HealthKit session on this iPhone.
        self.isUsingLiveSession = true
        self.run = matchedLive.run
        self.isSyncing = matchedLive.isRefreshing
        self.pausedReason = matchedLive.pausedReason

        var total = 0
        var checked = 0
        var failed = 0
        var failedIdentifier: String?
        var waiting = 0
        var needsAuth = 0
        var unavailable = 0
        var limited = 0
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
        let incomplete = max(0, total - checked - unavailable)
        let issues = failed > 0 || waiting > 0 || needsAuth > 0 || matchedLive.pausedReason != nil
        let unchecked = total > 0 && checked < total
        let allChecked =
            status.connected && !matchedLive.isRefreshing && total > 0 && checked == total && !issues

        self.totalTypes = total
        self.checkedTypes = checked
        self.incompleteTypes = incomplete
        self.waitingForUnlockTypes = waiting
        self.hasIssues = issues
        self.hasUncheckedTypes = unchecked
        self.isAllChecked = allChecked

        self.statusBadge =
            if matchedLive.isRefreshing {
                StatusBadge(text: "Syncing", tone: .neutral, icon: .sync)
            } else if waiting > 0 || matchedLive.run.phase == .paused {
                StatusBadge(text: "Paused", tone: .warning, icon: .lock)
            } else if issues {
                StatusBadge(text: "Needs attention", tone: .warning, icon: .warning)
            } else if unchecked {
                StatusBadge(text: "Partial history", tone: .warning, icon: .inProgress)
            } else if allChecked {
                StatusBadge(text: "Up to date", tone: .positive, icon: .check)
            } else {
                StatusBadge(text: "Connected", tone: .neutral, icon: .health)
            }

        if total > 0 {
            let raw = Double(checked) / Double(total)
            self.progressFraction = checked == total ? min(raw, 1) : min(raw, 0.99)
            self.progressHeadline = "History imported · \(checked) of \(total) types"
        } else {
            self.progressFraction = nil
            self.progressHeadline = nil
        }

        var parts: [String] = []
        if failed > 0 {
            let title = failed == 1 ? failedIdentifier.map(HealthPresentation.measurementTitle) : nil
            let retry: String =
                if let at = matchedLive.run.nextRetryAt, at > now {
                    ", retrying at \(DatePresentation.format(at, as: .clock))"
                } else {
                    matchedLive.isRefreshing ? ", retrying" : ""
                }
            parts.append("\(title ?? "\(failed) types") couldn’t sync\(retry)")
        }
        if needsAuth > 0 { parts.append("\(needsAuth) need permission") }
        if !matchedLive.isRefreshing && incomplete > 0 {
            parts.append("\(incomplete) still missing older history")
        }
        if limited > 0 { parts.append("\(limited) with limited history access") }
        self.attentionSummary = parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

/// Whether this iPhone's import goes on after the member leaves Cubby.
enum HealthImportContinuation: Sendable {
    case continues
    /// On battery, so it stops with the app.
    case needsCharger
    case stopsWithApp
}

/// Plain-language lines for the sync header. Reads directly from server `HealthSyncNarrativePresentation`
/// when idle or viewing a remote iPhone; computes live copy only during an active on-device iPhone session.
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
        summary: HealthArchiveSummary,
        serverNarrative: HealthSyncNarrativePresentation? = nil,
        continuation: HealthImportContinuation = .stopsWithApp,
        now: Date
    ) {
        if !summary.isUsingLiveSession, let serverNarrative {
            title = serverNarrative.title
            runLine =
                if let stalled = serverNarrative.stalledSince {
                    "Last progress \(HealthPresentation.relativeCheckedText(stalled, now: now)). Open Cubby on your iPhone to continue."
                } else {
                    serverNarrative.runLine
                }
            etaLine = serverNarrative.etaLine
            nowLine = serverNarrative.nowLine
            nextLine = serverNarrative.nextLine
            keepOpenLine = serverNarrative.keepOpenLine
            freshnessLine =
                serverNarrative.lastCheckedAt.map {
                    "Last checked \(HealthPresentation.relativeCheckedText($0, now: now))"
                } ?? serverNarrative.freshnessLine
            return
        }

        // Live on-device iPhone HealthKit session narrative.
        let run = summary.run
        let freshness = (run?.lastSuccessAt ?? summary.lastCheckedAt).map {
            "Last checked \(HealthPresentation.relativeCheckedText($0, now: now))"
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
        case .recent: title = "Getting the last \(SharedConstants.healthRecentSyncDays) days first"
        case .history: title = "Importing older history"
        case .catchUp: title = "Checking for new readings"
        case .paused: title = "Paused"
        case .idle, .unrecognized: title = "Syncing"
        }
        var parts = ["This check: \(run.typesDone) of \(run.typesPlanned) types"]
        if run.samples > 0 { parts.append("\(run.samples.formatted(.number)) samples") }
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

/// Per-measurement status: reads directly from server `HealthMeasurementPresentation`, overlaying
/// live on-device HealthKit state only when this iPhone is actively syncing.
struct HealthMeasurementRowState: Equatable, Sendable {
    let label: String
    let tone: StatusPill.Tone
    let isSyncing: Bool
    let checkedAt: Date?
    let earliestAuthorized: Date?
    let dateSpan: String?

    init(
        presentation: HealthMeasurementPresentation?,
        liveType: HealthLiveTypeSnapshot?
    ) {
        self.dateSpan = presentation?.dateSpan
        self.earliestAuthorized = liveType?.earliestAuthorizedDate ?? presentation?.earliestAuthorized
        self.checkedAt = [presentation?.checkedAt, liveType?.lastSuccessAt].compactMap { $0 }.max()

        if let liveType {
            switch liveType.state {
            case .syncing:
                self.isSyncing = true
                self.label =
                    liveType.recentPassComplete && !liveType.backfillComplete
                    ? "Backfilling history" : "Syncing"
                self.tone = .neutral
                return
            case .waitingForUnlock:
                self.isSyncing = false
                self.label = "Waiting for iPhone unlock"
                self.tone = .warning
                return
            case .needsAuthorization:
                self.isSyncing = false
                self.label = "Needs permission on iPhone"
                self.tone = .warning
                return
            case .failed, .unavailable:
                self.isSyncing = false
                self.label = "Sync unavailable"
                self.tone = .warning
                return
            case .pausedForConsent:
                self.isSyncing = false
                self.label = "Sync paused"
                self.tone = .warning
                return
            case .possiblyStale:
                self.isSyncing = false
                self.label = liveType.backfillComplete ? "Possibly stale" : "Backfill incomplete"
                self.tone = .warning
                return
            case .upToDate:
                self.isSyncing = false
                if !liveType.backfillComplete {
                    self.label = "Backfill incomplete"
                    self.tone = .warning
                } else if let presentation, !presentation.isSyncing, presentation.complete,
                    presentation.count == 0
                {
                    self.label = "No samples returned"
                    self.tone = .neutral
                } else {
                    self.label = "Checked"
                    self.tone = .positive
                }
                return
            case .idle:
                break
            }
            if !liveType.backfillComplete {
                self.isSyncing = false
                self.label = "Backfill incomplete"
                self.tone = .warning
                return
            }
        }

        self.isSyncing = presentation?.isSyncing ?? false
        self.label = presentation?.stateLabel ?? "Not checked yet"
        self.tone = presentation.map { HealthPresentation.pillTone($0.tone.rawValue) } ?? .neutral
    }
}

/// On-device numeric/unit/duration formatting and live HealthKit sync ETA helpers.
/// Server-composed archive metadata, measurement icons/titles/series support, and sample provenance
/// come from `HealthStatus.presentation` and `HealthDetailOut.presentation`.
nonisolated enum HealthPresentation {
    static let activitySummaryIdentifier = "HKActivitySummaryTypeIdentifier"

    /// Fallback capability check when server `HealthMeasurementPresentation` has not loaded yet.
    static func supportsSeriesChart(_ identifier: String) -> Bool {
        identifier.hasPrefix("HKQuantityTypeIdentifier") || identifier == activitySummaryIdentifier
    }

    static func pillTone(_ rawValue: String) -> StatusPill.Tone {
        switch rawValue {
        case "positive": .positive
        case "warning": .warning
        default: .neutral
        }
    }
    /// Hides a Health chart section on a 403 refusal (revoked access); other errors offer a retry.
    static func chartFailureMessage(for error: any Error) -> String? {
        (error as? CubbyAPIError)?.status == 403 ? nil : error.userMessage
    }

    /// Fallback title for live on-device HealthKit identifiers before a server poll arrives.
    static func measurementTitle(_ identifier: String) -> String {
        #if os(iOS)
            if let descriptor = HealthKitCatalog.descriptor(for: identifier) {
                return descriptor.displayName
            }
        #endif
        let suffix = identifier.components(separatedBy: "TypeIdentifier").last ?? identifier
        return (suffix.isEmpty ? identifier : suffix)
            .replacingOccurrences(of: "^HK", with: "", options: .regularExpression)
            .replacingOccurrences(of: "([a-z])([A-Z])", with: "$1 $2", options: .regularExpression)
            .replacingOccurrences(of: "([A-Z]+)([A-Z][a-z])", with: "$1 $2", options: .regularExpression)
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

    static func formatDuration(start: Date, end: Date) -> String? {
        let seconds = Int(end.timeIntervalSince(start).rounded())
        guard seconds >= 1 else { return nil }
        if seconds < 60 { return "\(seconds)s" }
        let minutes = seconds / 60
        if minutes < 60 { return "\(minutes)m" }
        let hours = minutes / 60
        let remainingMinutes = minutes % 60
        return remainingMinutes == 0 ? "\(hours)h" : "\(hours)h \(remainingMinutes)m"
    }

    /// "About 3 min left", "2–6 min left", or "At least 4 min left" for live on-device iPhone import.
    static func etaText(low: Double?, high: Double?, isLowerBound: Bool, phase: HealthRunPhase) -> String {
        guard let low, let high else {
            return phase == .history || phase == .recent ? "Estimating time left…" : ""
        }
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
}
