import CubbyAppServices
import CubbyKit
import Foundation
import Observation
import Photos

/// How far back the sweep classifies. Persisted at `@AppStorage("photoAnalysisWindow")` in
/// Settings; `bound(now:)` is nil for `.all` (no lower bound at all).
package enum PhotoAnalysisWindow: String, CaseIterable, Identifiable, Sendable {
    case thisYear
    case last12Months
    case all

    package var id: Self { self }

    package var title: String {
        switch self {
        case .thisYear: "This year"
        case .last12Months: "Last 12 months"
        case .all: "All photos"
        }
    }

    package func bound(now: Date = .now, calendar: Calendar = .current) -> Date? {
        switch self {
        case .all:
            return nil
        case .thisYear:
            let year = calendar.dateComponents([.year], from: now)
            return calendar.date(from: year)
        case .last12Months:
            return calendar.date(byAdding: .month, value: -12, to: now)
        }
    }
}

/// Injection seams for the sweep's pause conditions (Q11a): production reads `ProcessInfo`
/// directly, tests substitute a fixed value without needing a real thermal event.
package protocol PhotoThermalSource: Sendable {
    var thermalState: ProcessInfo.ThermalState { get }
}
package protocol PhotoPowerSource: Sendable {
    var isLowPowerModeEnabled: Bool { get }
}

package struct SystemThermalSource: PhotoThermalSource {
    package var thermalState: ProcessInfo.ThermalState { ProcessInfo.processInfo.thermalState }
}
package struct SystemPowerSource: PhotoPowerSource {
    package var isLowPowerModeEnabled: Bool { ProcessInfo.processInfo.isLowPowerModeEnabled }
}

/// Pure ordering/window/skip logic, kept apart from the async runner so it is testable without
/// PhotoKit, Vision, or a real `PhotoAnalysisStore`.
package enum PhotoSweepScheduler {
    package struct Candidate: Sendable, Hashable {
        package let localIdentifier: String
        package let creationDate: Date?
        /// The first-of-month bucket this asset's `creationDate` falls in (`.distantPast` for
        /// undated), matching `PhotoLibraryStore.Month.id` — this is what `visibleMonthIDs` names.
        package let monthID: Date
    }

    /// Visible-month candidates first (Q4c), then newest→oldest by `creationDate` within each
    /// group (undated sorts last). Already-classified ids are dropped, and so is anything older
    /// than `windowBound` unless its month is on screen: scrolling back is asking about it.
    package static func order(
        candidates: [Candidate],
        visibleMonthIDs: Set<Date>,
        windowBound: Date?,
        alreadyClassified: Set<String>
    ) -> [Candidate] {
        candidates
            .filter { candidate in
                guard !alreadyClassified.contains(candidate.localIdentifier) else { return false }
                guard let windowBound, let date = candidate.creationDate,
                    !visibleMonthIDs.contains(candidate.monthID)
                else { return true }
                return date >= windowBound
            }
            .sorted { lhs, rhs in
                let lhsVisible = visibleMonthIDs.contains(lhs.monthID)
                let rhsVisible = visibleMonthIDs.contains(rhs.monthID)
                if lhsVisible != rhsVisible { return lhsVisible }
                return (lhs.creationDate ?? .distantPast) > (rhs.creationDate ?? .distantPast)
            }
    }
}

/// Classify-only, on-device background sweep: visits every not-yet-classified photo in the
/// current analysis window, visible months first, and records category hits into
/// `PhotoAnalysisStore`. Never touches OCR, feature prints, or the full `PhotoLocalAnalysis` —
/// that only happens when a photo is actually selected for import (`PhotoImportManifest`) or
/// opened in Diagnostics.
@MainActor
@Observable
package final class PhotoClassificationSweep {
    /// Bumping this makes the sweep read every photo again (`classifiedLocalIdentifiers` and
    /// `classifiedCount(newerThan:)` filter on it) without a schema migration.
    /// 2: stored labels keep what `PhotoFoodGuess` reads, not only the top five.
    package static let classifyVersion = 2

    /// The oldest `classifyVersion` whose categories are still right. Bump it with
    /// `classifyVersion` only when category matching changes, so a label-only change doesn't
    /// empty the category filter while the library is read again.
    package static let categoriesVersion = 1

    package struct Outcome: Sendable {
        package let categories: [String]
        package let topLabels: [PhotoLabelScore]
        package let classifyMs: Double

        package init(categories: [String], topLabels: [PhotoLabelScore], classifyMs: Double) {
            self.categories = categories
            self.topLabels = topLabels
            self.classifyMs = classifyMs
        }
    }

    package private(set) var isRunning = false
    package private(set) var analysedCount = 0
    package private(set) var totalCount = 0
    /// Set on the transition into running, cleared alongside `isRunning`. SwiftUI reads
    /// `currentActivities` on every body evaluation, so a literal `.now` there would make the
    /// Activity screen's relative timestamp perpetually say "now" — this is computed once per run
    /// instead.
    package private(set) var startedAt: Date?

    /// Fired on the main actor as each photo finishes, so `PhotoMatchStore.markAnalysis` can
    /// republish that one cell's dot (and, under developer overlays, its timing/label) without the
    /// grid polling the store.
    package var onClassified: ((String, PhotoAssetSnapshot) -> Void)?

    @ObservationIgnored private let analysisStore: PhotoAnalysisStore
    @ObservationIgnored private let thermal: any PhotoThermalSource
    @ObservationIgnored private let power: any PhotoPowerSource
    @ObservationIgnored private let candidateProvider: @MainActor () -> [PhotoSweepScheduler.Candidate]
    @ObservationIgnored private let classify:
        @MainActor (PhotoSweepScheduler.Candidate) async throws -> Outcome
    @ObservationIgnored private var isTabActive = false
    @ObservationIgnored private var isSceneActive = true
    /// True while an iOS background task keeps the process running, so the scene gate is bypassed.
    @ObservationIgnored private var isBackgroundExecution = false
    @ObservationIgnored private var isPaused: Bool
    /// The master "Automatic work on this device" switch — distinct from `isPaused` (Settings'
    /// temporary "Pause analysis" toggle within library processing).
    @ObservationIgnored private var isParticipating: Bool
    @ObservationIgnored private var window: PhotoAnalysisWindow
    @ObservationIgnored private var visibleMonthIDs: Set<Date> = []
    @ObservationIgnored private var visibleMonthsTask: Task<Void, Never>?
    @ObservationIgnored package private(set) var runTask: Task<Void, Never>?
    /// Identifies the in-flight `run()` call. `reconcile(force:)` replaces `runTask` and mints a
    /// new token whenever it force-restarts a run (a window change) while a previous run is still
    /// winding down from cancellation; that previous run's completion handler checks this before
    /// touching `isRunning`/`runTask` so it cannot clobber the state of the run that superseded it.
    @ObservationIgnored private var runGeneration = UUID()
    @ObservationIgnored private var replanRequested = false
    @ObservationIgnored private var pendingRecords: [(PhotoSweepScheduler.Candidate, Outcome)] = []
    @ObservationIgnored private var lastRecordFlush = Date.distantPast
    @ObservationIgnored private var systemConditions: PhotoSystemConditionObservation?

    package init(
        analysisStore: PhotoAnalysisStore,
        window: PhotoAnalysisWindow = .thisYear,
        paused: Bool = false,
        isParticipating: Bool = true,
        thermal: any PhotoThermalSource = SystemThermalSource(),
        power: any PhotoPowerSource = SystemPowerSource(),
        candidateProvider: @escaping @MainActor () -> [PhotoSweepScheduler.Candidate],
        classify: @escaping @MainActor (PhotoSweepScheduler.Candidate) async throws -> Outcome
    ) {
        self.analysisStore = analysisStore
        self.window = window
        self.isPaused = paused
        self.isParticipating = isParticipating
        self.thermal = thermal
        self.power = power
        self.candidateProvider = candidateProvider
        self.classify = classify
        systemConditions = PhotoSystemConditionObservation { [weak self] in self?.reconcile() }
    }

    /// Called on Photos-tab appear/disappear (Q4c: runs only while the tab is visible).
    package func setActive(_ active: Bool) {
        isTabActive = active
        reconcile()
    }

    /// The Settings "Pause analysis" toggle.
    package func setPaused(_ paused: Bool) {
        isPaused = paused
        reconcile()
    }

    /// The master "Automatic work on this device" switch.
    package func setParticipating(_ participating: Bool) {
        isParticipating = participating
        reconcile()
    }

    /// The scene phase (foreground/background), separate from tab visibility.
    package func setSceneActive(_ active: Bool) {
        isSceneActive = active
        reconcile()
    }

    package func setBackgroundExecution(_ running: Bool) {
        guard isBackgroundExecution != running else { return }
        isBackgroundExecution = running
        reconcile()
    }

    /// The Settings analysis-window picker.
    package func setWindow(_ window: PhotoAnalysisWindow) {
        guard self.window != window else { return }
        self.window = window
        reconcile(force: true)
    }

    /// Moves the months on screen to the front once scrolling settles, restarting a pass that is
    /// busy elsewhere: it was ordered for the months that were on screen when it began.
    package func updateVisibleMonths(_ ids: some Sequence<Date>) {
        let ids = Set(ids)
        guard ids != visibleMonthIDs else { return }
        visibleMonthIDs = ids
        visibleMonthsTask?.cancel()
        visibleMonthsTask = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(400)) } catch { return }
            self?.reconcile(force: true)
        }
    }

    package static func shouldRun(
        isTabActive: Bool, isSceneActive: Bool, isPaused: Bool, isParticipating: Bool,
        thermalState: ProcessInfo.ThermalState, isLowPowerModeEnabled: Bool
    ) -> Bool {
        isTabActive && isSceneActive && !isPaused && isParticipating && !isLowPowerModeEnabled
            && thermalState.rawValue < ProcessInfo.ThermalState.serious.rawValue
    }

    private var shouldRunNow: Bool {
        Self.shouldRun(
            isTabActive: isTabActive, isSceneActive: isSceneActive || isBackgroundExecution,
            isPaused: isPaused,
            isParticipating: isParticipating, thermalState: thermal.thermalState,
            isLowPowerModeEnabled: power.isLowPowerModeEnabled)
    }

    /// Returns once the current run has ended.
    package func idle() async {
        while !Task.isCancelled, let runTask { await runTask.waitUnlessCancelled() }
    }

    /// Re-evaluates the gates and candidates. `CubbyPhotoPicker` calls this as new months publish;
    /// a running pass takes another snapshot after it finishes.
    package func reconcile(force: Bool = false) {
        guard shouldRunNow else {
            runTask?.cancel()
            replanRequested = false
            isRunning = false
            startedAt = nil
            return
        }
        let previous = runTask
        if let previous, !previous.isCancelled, !force {
            replanRequested = true
            return
        }
        previous?.cancel()
        let token = UUID()
        runGeneration = token
        runTask = Task(priority: .utility) { [weak self] in
            // The previous pass flushes completed classifications even when cancelled.
            // Wait for that write before taking a new snapshot of classified IDs.
            await previous?.value
            await self?.run(token: token)
        }
    }

    private func run(token: UUID) async {
        defer {
            if runGeneration == token {
                isRunning = false
                runTask = nil
                startedAt = nil
            }
        }
        while runGeneration == token, !Task.isCancelled {
            replanRequested = false
            await pass()
            if !replanRequested { return }
        }
    }

    private func pass() async {
        let all = candidateProvider()
        totalCount = all.count
        let alreadyClassified: Set<String>
        do {
            alreadyClassified = try await analysisStore.classifiedLocalIdentifiers(
                classifyVersion: Self.classifyVersion)
        } catch {
            if !Task.isCancelled { Diagnostics.report(error, context: "photos.classifications.read") }
            return
        }
        guard !Task.isCancelled else { return }
        // A previous pass may have retained results after a write failure. Preserve any full
        // analysis or classification that has already committed for those IDs in the meantime.
        pendingRecords.removeAll { alreadyClassified.contains($0.0.localIdentifier) }
        let carriedIDs = Set(pendingRecords.map { $0.0.localIdentifier })
        guard await flushRecords(), !Task.isCancelled else { return }
        let ordered = PhotoSweepScheduler.order(
            candidates: all, visibleMonthIDs: visibleMonthIDs, windowBound: window.bound(),
            alreadyClassified: alreadyClassified.union(carriedIDs))
        analysedCount = all.count - ordered.count
        lastRecordFlush = .now
        guard !ordered.isEmpty else { return }
        isRunning = true
        startedAt = .now
        var iterator = ordered.makeIterator()
        // `classify` is a value of a `@MainActor`-isolated function type — Sendable because
        // running it always hops back to this actor regardless of which executor called it — so
        // child tasks can carry it without ever capturing `self` (a non-Sendable class) directly.
        let classifyFn = classify
        await withTaskGroup(of: (PhotoSweepScheduler.Candidate, Outcome?).self) { group in
            var canWrite = true
            // Cancellation (from `reconcile()`, triggered by a setter or a thermal/power
            // notification) is the only live gate here — `Task.isCancelled` is a plain,
            // unisolated read, unlike `shouldRunNow` (main-actor state this task-group body is
            // not guaranteed to run on).
            func enqueue() {
                guard !Task.isCancelled,
                    let candidate = iterator.next()
                else { return }
                group.addTask {
                    let outcome = try? await classifyFn(candidate)
                    return (candidate, outcome)
                }
            }
            for _ in 0..<Self.concurrentClassifications { enqueue() }
            while let (candidate, outcome) = await group.next() {
                if let outcome {
                    pendingRecords.append((candidate, outcome))
                    if canWrite,
                        pendingRecords.count >= 50 || Date().timeIntervalSince(lastRecordFlush) >= 1
                    {
                        canWrite = await flushRecords()
                        if !canWrite { group.cancelAll() }
                    }
                }
                if canWrite { enqueue() }
            }
        }
        // Whatever the run's end (drained, cancelled, superseded), results already classified
        // are written rather than dropped with the buffer.
        _ = await flushRecords()
    }

    /// Vision classification is the sweep's bottleneck; thermal state and Low Power Mode already
    /// stop the sweep outright (`shouldRun`), so a little more parallelism is safe. The Vision
    /// step itself is further bounded by `PhotoVisionGate.shared`, shared with the review sheet.
    package nonisolated static let concurrentClassifications = 4

    /// Writes buffered results together. Keep an uncommitted batch for the next attempt.
    private func flushRecords() async -> Bool {
        let records = pendingRecords
        lastRecordFlush = Date()
        guard !records.isEmpty else { return true }
        do {
            try await analysisStore.upsertClassifications(
                records.map { candidate, outcome in
                    PhotoClassificationWrite(
                        localIdentifier: candidate.localIdentifier, categories: outcome.categories,
                        topLabels: outcome.topLabels, classifyVersion: Self.classifyVersion,
                        classifyMs: outcome.classifyMs)
                })
        } catch {
            Diagnostics.report(error, context: "photos.classifications.write")
            return false
        }
        pendingRecords = []
        // Published only after the write succeeds, so the UI never counts a photo as analysed
        // that the store does not have. `analysedCount` (and so `statusText`) publishes at most
        // once per flush — i.e. at most once per second or per 50 photos — matching
        // `PhotoMatchStore.classifiedRevision`'s cadence rather than once per photo.
        analysedCount += records.count
        for (candidate, outcome) in records {
            onClassified?(
                candidate.localIdentifier,
                PhotoAssetSnapshot(
                    localIdentifier: candidate.localIdentifier, modificationDate: nil,
                    perceptualHash: nil, hashRevision: 0, categories: outcome.categories,
                    topLabels: outcome.topLabels, classifyVersion: Self.classifyVersion,
                    classifyMs: outcome.classifyMs, classifiedAt: Date(), fullAnalysis: nil,
                    fullAnalysisVersion: nil))
        }
        return true
    }

}

package extension PhotoClassificationSweep {
    /// The production wiring: candidates and classification both read through `PhotoLibraryStore`
    /// and `PhotoLibraryIO`, kept out of the type above so its core scheduling logic has no
    /// PhotoKit/Vision dependency to stub in tests.
    convenience init(
        analysisStore: PhotoAnalysisStore, library: PhotoLibraryStore,
        window: PhotoAnalysisWindow = .thisYear, paused: Bool = false, isParticipating: Bool = true
    ) {
        self.init(
            analysisStore: analysisStore, window: window, paused: paused,
            isParticipating: isParticipating,
            candidateProvider: { [weak library] in
                (library?.months ?? []).flatMap { month in
                    month.items.map {
                        PhotoSweepScheduler.Candidate(
                            localIdentifier: $0.id, creationDate: $0.creationDate,
                            monthID: month.id)
                    }
                }
            },
            classify: { [weak library] candidate in
                guard let asset = library?.asset(for: candidate.localIdentifier) else {
                    throw PhotoLibraryFailure.cloudUnavailable
                }
                let start = Date()
                let thumbnail = try await PhotoLibraryIO.shared.classificationThumbnail(for: asset)
                let fetchMs = Date().timeIntervalSince(start) * 1000
                // Background lane: an open review sheet's analysis takes the next free Vision
                // permit ahead of this. The wait is left out of `classifyMs`.
                let (classifications, visionMs) = try await PhotoVisionGate.shared.withPermit(.background) {
                    let visionStart = Date()
                    let classifications = try await PhotoClassifier.classify(thumbnail)
                    return (classifications, Date().timeIntervalSince(visionStart) * 1000)
                }
                let classifyMs = fetchMs + visionMs
                return Outcome(
                    categories: PhotoCategoryHit.matchedCategories(for: classifications),
                    topLabels: PhotoCategoryHit.topLabels(for: classifications), classifyMs: classifyMs)
            })
    }
}
