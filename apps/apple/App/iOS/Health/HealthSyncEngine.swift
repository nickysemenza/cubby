import Foundation
import HealthKit
import UIKit
import os

// MARK: - Single-Shot Observer Completion Guard

/// Guarantees every `HKObserverQueryCompletionHandler` is invoked exactly once across all
/// return, error, cancellation, and deallocation paths.
/// Apple's Obj-C typedef `HKObserverQueryCompletionHandler` lacks `NS_SWIFT_SENDABLE`; storing it
/// inside an `OSAllocatedUnfairLock` guarantees mutually exclusive, single-shot execution.
private nonisolated final class ObserverCompletionGuard: @unchecked Sendable {
    private let lock = OSAllocatedUnfairLock()
    private var handler: (() -> Void)?

    init(_ handler: @escaping () -> Void) {
        self.handler = handler
    }

    func complete() {
        lock.lock()
        let current = handler
        handler = nil
        lock.unlock()
        current?()
    }

    deinit {
        complete()
    }
}

// MARK: - UIApplication Lifecycle Bridge

@MainActor
private final class HealthLifecycleObserver {
    private var tokens: [any NSObjectProtocol] = []

    func start(
        onDidBecomeActive: @escaping @Sendable () -> Void,
        onProtectedDataAvailable: @escaping @Sendable () -> Void
    ) {
        stop()
        let center = NotificationCenter.default
        tokens.append(
            center.addObserver(
                forName: UIApplication.didBecomeActiveNotification,
                object: nil,
                queue: .main
            ) { _ in
                onDidBecomeActive()
            }
        )
        tokens.append(
            center.addObserver(
                forName: UIApplication.protectedDataDidBecomeAvailableNotification,
                object: nil,
                queue: .main
            ) { _ in
                onProtectedDataAvailable()
            }
        )
    }

    func stop() {
        let center = NotificationCenter.default
        for token in tokens {
            center.removeObserver(token)
        }
        tokens.removeAll()
    }
}

// MARK: - HealthSyncEngine

/// iOS-only read-only HealthKit collection and sync engine.
///
/// Design guarantees:
/// - **Read-only**: always requests authorization with an empty write set; never writes to HealthKit.
/// - **Scope-isolated**: anchors and checkpoints are segregated by `(origin, loginID, installationID, generation)`.
/// - **Bounded batches**: emits at most 200 samples and 200 deletions per `HealthSyncBatch`.
/// - **Durable checkpoints**: advances `HKQueryAnchor` and snapshot digests ONLY after the injected
///   `HealthBatchUploader` returns without throwing; transient failures replay additions and deletions.
/// - **Recent-first + complete history**: runs a bounded recent-priority pass before draining full
///   anchored history for each newly enabled sample type.
/// - **Observer & lock resilience**: guarantees every `HKObserverQuery` completion handler runs once,
///   defers `HKError.errorDatabaseInaccessible` reads until unlock, and catches up on foreground.
/// - **Zero PHI on disk or in logs**: never persists health values or logs sample payloads; all local
///   checkpoint files are excluded from backup.
public actor HealthSyncEngine {
    public static let shared = HealthSyncEngine()

    private let healthStore: HKHealthStore
    private let configuration: HealthSyncConfiguration
    private let checkpointStore: HealthCheckpointStore

    private var isRunning = false
    private var isRefreshing = false
    private var activeScope: HealthSyncScope?
    private var selectedIdentifiers: [String] = []
    private var uploader: HealthBatchUploader?
    private var callbacks = HealthSyncCallbacks()
    private var pausedReason: String?

    private var checkpoints: [String: HealthTypeCheckpoint] = [:]
    private var activeSyncIdentifiers: Set<String> = []
    private var observerQueries: [String: HKObserverQuery] = [:]
    private var backgroundDeliveryTypes: [String: HKSampleType] = [:]
    private var lifecycleObserver: HealthLifecycleObserver?

    private var retryTask: Task<Void, Never>?
    private var passGeneration = UUID()
    private var activePassTask: Task<Void, Never>?
    /// FIFO so a type re-queued after its turn waits behind every other pending type.
    private var pendingIdentifiers: [String] = []
    private var pendingForceReplayIdentifiers: Set<String> = []
    private var pendingInteractiveIdentifiers: Set<String> = []
    private var passWaiters: [CheckedContinuation<Void, Never>] = []
    private var statusContinuations: [UUID: AsyncStream<HealthSyncSnapshot>.Continuation] = [:]
    private var broadcastTask: Task<Void, Never>?
    private var preferredUnits: [String: String] = [:]
    private var run: RunState?
    /// Bumped when a checkpoint is replaced outside the sync that owns it (grant widened, reset).
    private var checkpointRevisions: [String: Int] = [:]

    /// One coalesced pass loop, from the first scheduled type until the queue drains.
    private struct RunState {
        let startedAt = Date()
        var planned: Set<String> = []
        /// Types with no work left. New Apple Health data takes a type back out.
        var done: Set<String> = []
        /// Types that finished at least once this run. Only grows, so the shown count never drops.
        var checked: Set<String> = []
        var samples = 0
        var deletions = 0
        /// Finished uploads from the last minute, for the live rate.
        var uploads: [(at: Date, samples: Int)] = []
        var typeSeconds: [TimeInterval] = []
    }

    private struct TypeSyncLimits {
        let pageLimit: Int
        let maxPagesPerTurn: Int
        let recentLimit: Int
        let maxBatchSize: Int
    }

    /// Bounds per-type query page size, turn budget, recent-priority window, and batch size so
    /// heavy series and document types (ECG waveforms, GPS routes, heartbeat series, FHIR/CDA)
    /// checkpoint frequently with bounded memory.
    private static func syncLimits(for kind: HealthTypeKind) -> TypeSyncLimits {
        switch kind {
        case .electrocardiogram:
            return TypeSyncLimits(pageLimit: 5, maxPagesPerTurn: 1, recentLimit: 5, maxBatchSize: 5)
        case .workoutRoute, .heartbeatSeries:
            return TypeSyncLimits(pageLimit: 10, maxPagesPerTurn: 1, recentLimit: 10, maxBatchSize: 10)
        case .clinicalRecord:
            return TypeSyncLimits(pageLimit: 50, maxPagesPerTurn: 2, recentLimit: 50, maxBatchSize: 50)
        case .cdaDocument:
            return TypeSyncLimits(pageLimit: 20, maxPagesPerTurn: 1, recentLimit: 20, maxBatchSize: 5)
        default:
            return TypeSyncLimits(
                pageLimit: HealthSyncConfiguration.maxSamplesPerBatch,
                maxPagesPerTurn: 3,
                recentLimit: 1_000,
                maxBatchSize: HealthSyncConfiguration.maxSamplesPerBatch
            )
        }
    }

    public init(
        healthStore: HKHealthStore = HKHealthStore(),
        configuration: HealthSyncConfiguration = HealthSyncConfiguration(),
        checkpointBaseDirectory: URL? = nil
    ) {
        self.healthStore = healthStore
        self.configuration = configuration
        self.checkpointStore = HealthCheckpointStore(baseDirectory: checkpointBaseDirectory)
    }

    // MARK: - Capability & Catalog Queries

    public nonisolated func isHealthDataAvailable() -> Bool {
        HKHealthStore.isHealthDataAvailable()
    }

    public nonisolated func supportsHealthRecords() -> Bool {
        guard HKHealthStore.isHealthDataAvailable() else { return false }
        return healthStore.supportsHealthRecords()
    }

    public nonisolated func catalogCoverageReport() -> HealthCoverageReport {
        HealthKitCatalog.coverageReport()
    }

    // MARK: - Read-Only Authorization

    public func authorizationRequestStatus(
        for identifiers: [String]
    ) async throws -> HealthAuthorizationRequestState {
        guard HKHealthStore.isHealthDataAvailable() else { return .unavailable }
        let resolved = HealthKitCatalog.authorizationReadTypes(
            for: identifiers,
            supportsHealthRecords: healthStore.supportsHealthRecords()
        )
        if resolved.bulkTypes.isEmpty {
            return resolved.perObjectTypes.isEmpty ? .unnecessary : .shouldRequest
        }
        // Empty write set: Cubby never requests write access to HealthKit.
        let status = try await healthStore.statusForAuthorizationRequest(
            toShare: [],
            read: resolved.bulkTypes
        )
        switch status {
        case .unknown:
            return .unknown
        case .shouldRequest:
            return .shouldRequest
        case .unnecessary:
            return resolved.perObjectTypes.isEmpty ? .unnecessary : .shouldRequest
        @unknown default:
            return .unknown
        }
    }

    /// Requests read-only HealthKit authorization for the given catalog identifiers.
    /// Always passes an empty `toShare` set (zero HealthKit writes).
    public func requestAuthorization(
        for identifiers: [String],
        requestPerObjectTypes: Bool = false
    ) async throws -> HealthAuthorizationOutcome {
        guard HKHealthStore.isHealthDataAvailable() else {
            return HealthAuthorizationOutcome(
                requestedIdentifiers: [],
                perObjectIdentifiersNeedingPrompt: [],
                skippedUnavailableIdentifiers: identifiers,
                earliestAuthorizedDates: [:],
                healthRecordsSupported: false
            )
        }

        let healthRecordsOK = healthStore.supportsHealthRecords()
        let resolved = HealthKitCatalog.authorizationReadTypes(
            for: identifiers,
            supportsHealthRecords: healthRecordsOK
        )

        if !resolved.bulkTypes.isEmpty {
            // Strictly read-only: empty write set.
            try await healthStore.requestAuthorization(toShare: [], read: resolved.bulkTypes)
        }

        var remainingPerObject: [String] = []
        if requestPerObjectTypes {
            for objectType in resolved.perObjectTypes {
                do {
                    try await healthStore.requestPerObjectReadAuthorization(
                        for: objectType,
                        predicate: nil
                    )
                } catch {
                    remainingPerObject.append(objectType.identifier)
                }
            }
        } else {
            remainingPerObject = resolved.perObjectTypes.map(\.identifier)
        }

        let earliestDates = await refreshEarliestAuthorizedDates(for: identifiers)

        // Clear any prior `needsAuthorization` flags so the next sync retries cleanly.
        if let scope = activeScope {
            for identifier in identifiers {
                var cp = loadCheckpoint(scope: scope, identifier: identifier)
                if cp.needsAuthorization {
                    cp.needsAuthorization = false
                    cp.lastErrorSummary = nil
                    saveCheckpoint(cp, scope: scope, identifier: identifier)
                }
            }
            if isRunning {
                await reconcileObserversAndBackgroundDelivery(for: selectedIdentifiers)
            }
            broadcastStatus()
        }

        let requestedIDs = identifiers.filter { !resolved.skippedUnavailable.contains($0) }
        return HealthAuthorizationOutcome(
            requestedIdentifiers: requestedIDs,
            perObjectIdentifiersNeedingPrompt: remainingPerObject,
            skippedUnavailableIdentifiers: resolved.skippedUnavailable,
            earliestAuthorizedDates: earliestDates,
            healthRecordsSupported: healthRecordsOK
        )
    }

    /// Requests interactive per-object read authorization when `HKObjectType.requiresPerObjectAuthorization()`
    /// is `true` at runtime, or standard read-only bulk authorization otherwise.
    public func requestPerObjectAuthorization(
        for identifier: String,
        predicate: NSPredicate? = nil
    ) async throws {
        guard HKHealthStore.isHealthDataAvailable() else { return }
        let resolved = HealthKitCatalog.authorizationReadTypes(
            for: [identifier], supportsHealthRecords: healthStore.supportsHealthRecords())
        guard resolved.skippedUnavailable.isEmpty else { return }
        if !resolved.bulkTypes.isEmpty {
            try await healthStore.requestAuthorization(toShare: [], read: resolved.bulkTypes)
        }
        for objectType in resolved.perObjectTypes {
            try await healthStore.requestPerObjectReadAuthorization(for: objectType, predicate: predicate)
        }
        if let scope = activeScope {
            var cp = loadCheckpoint(scope: scope, identifier: identifier)
            cp.needsAuthorization = false
            cp.lastErrorSummary = nil
            saveCheckpoint(cp, scope: scope, identifier: identifier)
            if isRunning {
                await reconcileObserversAndBackgroundDelivery(for: selectedIdentifiers)
            }
            broadcastStatus()
        }
    }

    /// Queries iOS 27 `earliestAuthorizedSampleDate` to discover limited-access lower date bounds
    /// for reporting coverage and clamping recent queries.
    @discardableResult
    public func refreshEarliestAuthorizedDates(for identifiers: [String]? = nil) async -> [String: Date] {
        guard HKHealthStore.isHealthDataAvailable() else { return [:] }
        let requestedScope = activeScope
        let targetIDs = identifiers ?? selectedIdentifiers
        let resolved = HealthKitCatalog.authorizationReadTypes(
            for: targetIDs,
            supportsHealthRecords: healthStore.supportsHealthRecords()
        )
        let queryTypes = resolved.bulkTypes.union(resolved.perObjectTypes)
        guard !queryTypes.isEmpty else { return [:] }

        let datesByType: [HKObjectType: Date]
        do {
            datesByType = try await fetchEarliestAuthorizedSampleDates(for: queryTypes)
        } catch {
            return [:]
        }

        var result: [String: Date] = [:]
        for (objectType, date) in datesByType {
            result[objectType.identifier] = date
        }
        for identifier in targetIDs where result[identifier] == nil {
            let constituents = HealthKitCatalog.constituentReadTypes(for: identifier)
            if let earliestConstituent = constituents.compactMap({ datesByType[$0] }).min() {
                result[identifier] = earliestConstituent
            }
        }

        if let scope = requestedScope, acceptsResult(for: scope) {
            for identifier in targetIDs {
                var cp = loadCheckpoint(scope: scope, identifier: identifier)
                let newDate = result[identifier]
                if cp.earliestAuthorizedDate != newDate {
                    // A wider grant can make older samples visible behind the last saved anchor.
                    if let old = cp.earliestAuthorizedDate, newDate == nil || (newDate ?? old) < old {
                        cp.setAnchor(nil)
                        cp.backfillComplete = false
                        cp.recentPassComplete = false
                    }
                    cp.earliestAuthorizedDate = newDate
                    checkpointRevisions[identifier, default: 0] += 1
                    saveCheckpoint(cp, scope: scope, identifier: identifier)
                }
            }
            broadcastStatus()
        }

        return result
    }

    // MARK: - Start / Update / Stop

    /// Starts the sync engine bound to `scope` (`origin`, `loginID`, `installationID`, `generation`)
    /// and `selectedIdentifiers`. Calling `start` with a new scope cleanly stops the previous scope,
    /// prunes orphaned checkpoints from superseded generations, and switches to the new scope's
    /// isolated checkpoint directory.
    public func start(
        scope: HealthSyncScope,
        selectedIdentifiers: [String],
        uploader: @escaping HealthBatchUploader,
        callbacks: HealthSyncCallbacks = HealthSyncCallbacks(),
        runInitialSync: Bool = true
    ) async {
        let previousScope = activeScope
        let scopeChanged = previousScope != scope
        if isRunning && scopeChanged {
            await teardownRuntime(disableBackgroundDelivery: false)
        }
        checkpointStore.pruneSupersededGenerations(keeping: scope, previousScope: previousScope)

        self.activeScope = scope
        self.uploader = uploader
        self.callbacks = callbacks
        self.pausedReason = nil
        self.isRunning = true

        let ordered = prioritizeIdentifiers(selectedIdentifiers)
        self.selectedIdentifiers = ordered

        // Load persisted checkpoints for the active scope into memory.
        checkpoints.removeAll()
        for identifier in ordered {
            checkpoints[identifier] = checkpointStore.load(scope: scope, identifier: identifier)
        }

        guard HKHealthStore.isHealthDataAvailable() else {
            broadcastStatus()
            return
        }

        await installLifecycleObserversIfNeeded()
        guard acceptsResult(for: scope) else { return }
        await reconcileObserversAndBackgroundDelivery(for: ordered)
        guard acceptsResult(for: scope) else { return }
        _ = await refreshEarliestAuthorizedDates(for: ordered)
        guard acceptsResult(for: scope) else { return }
        broadcastStatus()

        if runInitialSync && !ordered.isEmpty {
            schedulePass(identifiers: ordered, forceFullReplay: false, allowInteractive: false)
        }
    }

    /// Updates the selected identifiers for the active scope without losing anchors for retained types.
    public func updateSelectedIdentifiers(
        _ newIdentifiers: [String],
        syncNewTypes: Bool = true
    ) async {
        guard isRunning, let scope = activeScope else {
            self.selectedIdentifiers = prioritizeIdentifiers(newIdentifiers)
            return
        }

        let previousSet = Set(selectedIdentifiers)
        let ordered = prioritizeIdentifiers(newIdentifiers)
        self.selectedIdentifiers = ordered

        let newlyAdded = ordered.filter { !previousSet.contains($0) }
        for identifier in ordered where checkpoints[identifier] == nil {
            checkpoints[identifier] = checkpointStore.load(scope: scope, identifier: identifier)
        }
        // Drop deselected entries from in-memory map (disk checkpoints remain isolated if re-enabled).
        let currentSet = Set(ordered)
        checkpoints = checkpoints.filter { currentSet.contains($0.key) }

        if HKHealthStore.isHealthDataAvailable() {
            await reconcileObserversAndBackgroundDelivery(for: ordered)
            _ = await refreshEarliestAuthorizedDates(for: newlyAdded)
        }
        broadcastStatus()

        if syncNewTypes && !newlyAdded.isEmpty {
            schedulePass(identifiers: newlyAdded, forceFullReplay: false, allowInteractive: false)
        }
    }

    /// Stops all active observers, cancels in-flight sync work, and releases injected closures.
    public func stop(disableBackgroundDelivery: Bool = false) async {
        await teardownRuntime(disableBackgroundDelivery: disableBackgroundDelivery)
        self.activeScope = nil
        self.selectedIdentifiers = []
        self.uploader = nil
        self.callbacks = HealthSyncCallbacks()
        self.checkpoints.removeAll()
        self.pausedReason = nil
        self.isRunning = false
        broadcastStatus()
    }

    /// Resets anchors/checkpoints for the active scope so the next sync performs a full replay.
    public func resetAnchors(for identifiers: [String]? = nil) async {
        guard let scope = activeScope else { return }
        checkpointStore.resetCheckpoints(scope: scope, identifiers: identifiers)
        let targets = identifiers ?? selectedIdentifiers
        for identifier in targets {
            checkpoints[identifier] = HealthTypeCheckpoint()
            checkpointRevisions[identifier, default: 0] += 1
        }
        pausedReason = nil
        broadcastStatus()
    }

    /// Deletes persisted local checkpoints for `scope` (for example on logout or account removal).
    /// If `scope` is currently active, stops the engine first.
    public func clearLocalState(for scope: HealthSyncScope) async {
        if activeScope == scope {
            await stop(disableBackgroundDelivery: true)
        }
        checkpointStore.clearScope(scope)
    }

    /// Stops the engine, disables background delivery, and deletes all local checkpoint scopes.
    public func clearAllLocalState() async {
        await stop(disableBackgroundDelivery: true)
        checkpointStore.clearAllScopes()
    }

    // MARK: - Explicit Sync & Lifecycle Triggers

    /// Runs a coalesced sync pass for `identifiers` (or all selected identifiers) and awaits completion.
    public func syncNow(
        identifiers: [String]? = nil,
        forceFullReplay: Bool = false,
        allowInteractiveQueries: Bool = false
    ) async {
        guard isRunning, activeScope != nil, uploader != nil, HKHealthStore.isHealthDataAvailable() else {
            return
        }
        pausedReason = nil
        let targets = identifiers.map(prioritizeIdentifiers) ?? selectedIdentifiers
        guard !targets.isEmpty else { return }

        if let scope = activeScope { clearRetryBackoff(targets, scope: scope) }

        await withCheckedContinuation { continuation in
            passWaiters.append(continuation)
            schedulePass(
                identifiers: targets,
                forceFullReplay: forceFullReplay,
                allowInteractive: allowInteractiveQueries
            )
        }
    }

    /// Foreground catch-up hook: clears transient retry backoffs, refreshes limited-access bounds,
    /// retries locked/failed types, and catches up all selected types.
    public func handleAppDidBecomeActive() async {
        guard isRunning, let scope = activeScope, HKHealthStore.isHealthDataAvailable() else {
            return
        }
        pausedReason = nil
        clearRetryBackoff(selectedIdentifiers, scope: scope)
        _ = await refreshEarliestAuthorizedDates(for: selectedIdentifiers)
        guard acceptsResult(for: scope) else { return }
        schedulePass(identifiers: selectedIdentifiers, forceFullReplay: false, allowInteractive: false)
    }

    /// Locked-device unlock hook: retries all types previously deferred due to
    /// `HKError.errorDatabaseInaccessible`.
    public func handleProtectedDataDidBecomeAvailable() async {
        guard isRunning, let scope = activeScope, HKHealthStore.isHealthDataAvailable() else {
            return
        }
        var lockedTypes: [String] = []
        for identifier in selectedIdentifiers {
            var cp = loadCheckpoint(scope: scope, identifier: identifier)
            if cp.waitingForUnlock {
                cp.waitingForUnlock = false
                cp.nextRetryAt = nil
                saveCheckpoint(cp, scope: scope, identifier: identifier)
                lockedTypes.append(identifier)
            }
        }
        if !lockedTypes.isEmpty {
            broadcastStatus()
            schedulePass(identifiers: lockedTypes, forceFullReplay: false, allowInteractive: false)
        }
    }

    private func clearRetryBackoff(_ identifiers: [String], scope: HealthSyncScope) {
        for identifier in identifiers {
            var cp = loadCheckpoint(scope: scope, identifier: identifier)
            guard cp.nextRetryAt != nil else { continue }
            cp.nextRetryAt = nil
            saveCheckpoint(cp, scope: scope, identifier: identifier)
        }
    }

    // MARK: - Status & Observation

    public func currentStatus() -> HealthSyncSnapshot {
        buildSnapshot(now: Date())
    }

    public func statusUpdates() -> AsyncStream<HealthSyncSnapshot> {
        let token = UUID()
        return AsyncStream { continuation in
            statusContinuations[token] = continuation
            continuation.yield(buildSnapshot(now: Date()))
            continuation.onTermination = { [weak self] _ in
                Task { await self?.removeStatusContinuation(token) }
            }
        }
    }

    private func removeStatusContinuation(_ token: UUID) {
        statusContinuations.removeValue(forKey: token)
    }

    // MARK: - Observers & Background Delivery

    private func installLifecycleObserversIfNeeded() async {
        guard configuration.observeApplicationLifecycle else { return }
        if lifecycleObserver == nil {
            let observer = await MainActor.run { HealthLifecycleObserver() }
            lifecycleObserver = observer
            await MainActor.run {
                observer.start(
                    onDidBecomeActive: { [weak self] in
                        Task { await self?.handleAppDidBecomeActive() }
                    },
                    onProtectedDataAvailable: { [weak self] in
                        Task { await self?.handleProtectedDataDidBecomeAvailable() }
                    }
                )
            }
        }
    }

    private func reconcileObserversAndBackgroundDelivery(for identifiers: [String]) async {
        let healthRecordsOK = healthStore.supportsHealthRecords()

        // Determine desired sample-type observers and background-delivery types.
        // Correlations and workout effort relationships observe their authorized constituent
        // sample types rather than registering observers directly on `HKCorrelationType`.
        var desiredObservers: [String: HKSampleType] = [:]
        var desiredBackground: [String: (HKSampleType, HKUpdateFrequency)] = [:]

        for identifier in identifiers {
            guard let descriptor = HealthKitCatalog.descriptor(for: identifier),
                descriptor.availability.isSelectable
            else {
                continue
            }
            if descriptor.availability == .requiresClinicalRecords && !healthRecordsOK {
                continue
            }

            let sampleTypes = HealthKitCatalog.observerSampleTypes(for: identifier)
            for sampleType in sampleTypes {
                desiredObservers[sampleType.identifier] = sampleType
            }

            if descriptor.kind != .correlation && descriptor.kind != .workoutEffortRelationship,
                descriptor.kind != .cdaDocument,
                let sampleType = sampleTypes.first,
                sampleType.identifier == identifier,
                let frequency = descriptor.backgroundCadence.hkFrequency
            {
                desiredBackground[identifier] = (sampleType, frequency)
            }
        }

        // Stop observers no longer needed.
        for (identifier, query) in observerQueries where desiredObservers[identifier] == nil {
            healthStore.stop(query)
            observerQueries.removeValue(forKey: identifier)
        }

        // Disable background delivery for types removed from selection.
        for (identifier, sampleType) in backgroundDeliveryTypes where desiredBackground[identifier] == nil {
            try? await healthStore.disableBackgroundDelivery(for: sampleType)
            backgroundDeliveryTypes.removeValue(forKey: identifier)
        }

        // Install new observer queries.
        for (identifier, sampleType) in desiredObservers where observerQueries[identifier] == nil {
            let query = HKObserverQuery(sampleType: sampleType, predicate: nil) {
                [weak self] activeQuery, completionHandler, error in
                let completionGuard = ObserverCompletionGuard(completionHandler)
                guard let self else {
                    completionGuard.complete()
                    return
                }
                Task {
                    await self.handleObserverCallback(
                        for: identifier,
                        query: activeQuery,
                        error: error,
                        completionGuard: completionGuard
                    )
                }
            }
            observerQueries[identifier] = query
            healthStore.execute(query)
        }

        // Enable background delivery for newly added types.
        for (identifier, entry) in desiredBackground where backgroundDeliveryTypes[identifier] == nil {
            do {
                try await healthStore.enableBackgroundDelivery(for: entry.0, frequency: entry.1)
                backgroundDeliveryTypes[identifier] = entry.0
            } catch {
                // Non-fatal: foreground catch-up and observer queries continue to work.
            }
        }
    }

    private func handleObserverCallback(
        for sourceIdentifier: String,
        query: HKObserverQuery,
        error: (any Error)?,
        completionGuard: ObserverCompletionGuard
    ) async {
        // A first sync may still be paging through years of unrelated data. Acknowledge
        // this wake promptly. The next foreground pass resumes at the last durable anchor.
        let deadline = Task {
            try await Task.sleep(for: .seconds(12))
            completionGuard.complete()
        }
        defer {
            deadline.cancel()
            completionGuard.complete()
        }

        guard isRunning, let scope = activeScope, observerQueries[sourceIdentifier] === query else {
            return
        }

        // Determine selected identifiers affected by this sample type update.
        var affected: [String] = []
        if selectedIdentifiers.contains(sourceIdentifier) {
            affected.append(sourceIdentifier)
        }
        if sourceIdentifier == HKQuantityTypeIdentifier.bloodPressureSystolic.rawValue
            || sourceIdentifier == HKQuantityTypeIdentifier.bloodPressureDiastolic.rawValue,
            selectedIdentifiers.contains(HKCorrelationTypeIdentifier.bloodPressure.rawValue)
        {
            affected.append(HKCorrelationTypeIdentifier.bloodPressure.rawValue)
        }
        if HealthKitCatalog.dietaryQuantityIdentifierStrings.contains(sourceIdentifier),
            selectedIdentifiers.contains(HKCorrelationTypeIdentifier.food.rawValue)
        {
            affected.append(HKCorrelationTypeIdentifier.food.rawValue)
        }
        if sourceIdentifier == HKObjectType.workoutType().identifier
            || sourceIdentifier == HKQuantityTypeIdentifier.workoutEffortScore.rawValue
            || sourceIdentifier == HKQuantityTypeIdentifier.estimatedWorkoutEffortScore.rawValue,
            selectedIdentifiers.contains(HealthSyntheticTypeIdentifier.workoutEffortRelationship)
        {
            affected.append(HealthSyntheticTypeIdentifier.workoutEffortRelationship)
        }
        if sourceIdentifier == HKQuantityTypeIdentifier.activeEnergyBurned.rawValue
            || sourceIdentifier == HKQuantityTypeIdentifier.appleExerciseTime.rawValue
            || sourceIdentifier == HKQuantityTypeIdentifier.appleMoveTime.rawValue
            || sourceIdentifier == HKQuantityTypeIdentifier.appleStandTime.rawValue,
            selectedIdentifiers.contains(HKObjectType.activitySummaryType().identifier)
        {
            affected.append(HKObjectType.activitySummaryType().identifier)
        }

        guard !affected.isEmpty else { return }

        if let error {
            for target in affected {
                handleQueryError(error, scope: scope, identifier: target)
            }
            return
        }

        await withCheckedContinuation { continuation in
            passWaiters.append(continuation)
            schedulePass(identifiers: affected, forceFullReplay: false, allowInteractive: false)
        }
    }

    // MARK: - Coalesced Sync Execution Loop

    private func schedulePass(
        identifiers: [String],
        forceFullReplay: Bool,
        allowInteractive: Bool
    ) {
        enqueue(identifiers)
        if forceFullReplay { pendingForceReplayIdentifiers.formUnion(identifiers) }
        if allowInteractive { pendingInteractiveIdentifiers.formUnion(identifiers) }

        guard activePassTask == nil else { return }
        let generation = passGeneration
        activePassTask = Task { [weak self] in
            await self?.runCoalescedPassLoop(generation)
        }
    }

    private func enqueue(_ identifiers: [String]) {
        for identifier in prioritizeIdentifiers(identifiers) where !pendingIdentifiers.contains(identifier) {
            pendingIdentifiers.append(identifier)
        }
        if run != nil {
            run?.planned.formUnion(identifiers)
            run?.done.subtract(identifiers)
        }
    }

    private func scheduleRetry() {
        retryTask?.cancel()
        guard isRunning, pausedReason == nil, let scope = activeScope,
            let earliest = selectedIdentifiers.compactMap({ checkpoints[$0]?.nextRetryAt }).min()
        else { return }
        let generation = passGeneration
        retryTask = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(max(1, earliest.timeIntervalSinceNow))) } catch { return }
            await self?.retryDueTypes(scope: scope, generation: generation)
        }
    }

    private func retryDueTypes(scope: HealthSyncScope, generation: UUID) {
        guard !Task.isCancelled, generation == passGeneration, isRunning, activeScope == scope,
            pausedReason == nil
        else { return }
        let now = Date()
        let due = selectedIdentifiers.filter { (checkpoints[$0]?.nextRetryAt ?? .distantFuture) <= now }
        if due.isEmpty { scheduleRetry(); return }
        schedulePass(identifiers: due, forceFullReplay: false, allowInteractive: false)
    }

    private func runCoalescedPassLoop(_ generation: UUID) async {
        guard generation == passGeneration else { return }
        isRefreshing = true
        run = RunState(planned: Set(pendingIdentifiers))
        preferredUnits = await loadPreferredUnits(for: selectedIdentifiers)
        broadcastStatus(immediate: true)
        defer {
            if generation == passGeneration {
                scheduleRetry()
                isRefreshing = false
                run = nil
                activeSyncIdentifiers.removeAll()
                activePassTask = nil
                let waiters = passWaiters
                passWaiters.removeAll()
                for waiter in waiters {
                    waiter.resume()
                }
                broadcastStatus(immediate: true)
            }
        }
        guard generation == passGeneration, let scope = activeScope, let uploader else { return }

        // Types run concurrently, interleaving on this actor at HealthKit and upload awaits.
        // Each type keeps at most one task, and every checkpoint write stays actor-isolated.
        await withTaskGroup(of: (String, Bool, TimeInterval).self) { group in
            var running = 0
            while true {
                while running < configuration.typeConcurrency, let identifier = takeNextReady(scope: scope) {
                    let forceReplay = pendingForceReplayIdentifiers.remove(identifier) != nil
                    let allowInteractive = pendingInteractiveIdentifiers.remove(identifier) != nil
                    activeSyncIdentifiers.insert(identifier)
                    running += 1
                    group.addTask {
                        let began = Date()
                        let halt = await self.syncSingleType(
                            identifier: identifier,
                            scope: scope,
                            uploader: uploader,
                            forceFullReplay: forceReplay,
                            allowInteractive: allowInteractive
                        )
                        return (identifier, halt, Date().timeIntervalSince(began))
                    }
                    broadcastStatus()
                }
                guard running > 0, let (identifier, halt, seconds) = await group.next() else { return }
                running -= 1
                guard generation == passGeneration else {
                    group.cancelAll()
                    return
                }
                activeSyncIdentifiers.remove(identifier)
                if !pendingIdentifiers.contains(identifier) {
                    run?.done.insert(identifier)
                    run?.checked.insert(identifier)
                    run?.typeSeconds.append(seconds)
                }
                broadcastStatus()
                if halt || Task.isCancelled || !acceptsResult(for: scope) || pausedReason != nil {
                    group.cancelAll()
                    return
                }
            }
        }
    }

    /// Queued types that are not already running, with those still missing their recent window
    /// first. Otherwise long histories ahead in the queue would delay current readings.
    private func nextQueued() -> String? {
        let queued = pendingIdentifiers.filter { !activeSyncIdentifiers.contains($0) }
        return queued.first(where: needsRecentWindow) ?? queued.first
    }

    private func needsRecentWindow(_ identifier: String) -> Bool {
        if let checkpoint = checkpoints[identifier],
            checkpoint.recentPassComplete || checkpoint.backfillComplete
        {
            return false
        }
        return HealthKitCatalog.sampleType(for: identifier) != nil
    }

    /// Next queued type that is not already running and is not backing off.
    private func takeNextReady(scope: HealthSyncScope) -> String? {
        guard isRunning, activeScope == scope, pausedReason == nil, !Task.isCancelled else { return nil }
        let now = Date()
        while let identifier = nextQueued() {
            pendingIdentifiers.removeAll { $0 == identifier }
            let backingOff =
                (loadCheckpoint(scope: scope, identifier: identifier).nextRetryAt ?? .distantPast) > now
            if backingOff && !pendingForceReplayIdentifiers.contains(identifier) {
                run?.done.insert(identifier)
                run?.checked.insert(identifier)
                continue
            }
            return identifier
        }
        return nil
    }

    /// One `preferredUnits` call per run instead of one per type.
    private func loadPreferredUnits(for identifiers: [String]) async -> [String: String] {
        let types = Set(identifiers.compactMap { HealthKitCatalog.sampleType(for: $0) as? HKQuantityType })
        guard !types.isEmpty, let units = try? await healthStore.preferredUnits(for: types) else {
            return [:]
        }
        return Dictionary(uniqueKeysWithValues: units.map { ($0.key.identifier, $0.value.unitString) })
    }

    // MARK: - Per-Type Sync Dispatch

    /// Returns `true` if a fatal control error (consent revoked / unauthorized / scope superseded)
    /// requires halting the entire pass immediately.
    private func syncSingleType(
        identifier: String,
        scope: HealthSyncScope,
        uploader: HealthBatchUploader,
        forceFullReplay: Bool,
        allowInteractive: Bool
    ) async -> Bool {
        guard let descriptor = HealthKitCatalog.descriptor(for: identifier) else {
            return false
        }

        switch descriptor.availability {
        case .unavailable:
            return false
        case .requiresClinicalRecords:
            guard healthStore.supportsHealthRecords() else { return false }
        case .available, .requiresPerObjectAuthorization:
            break
        }

        if descriptor.kind == .cdaDocument && !allowInteractive {
            // HKDocumentQuery prompts interactively; defer non-interactive passes without
            // stamping `lastAttemptAt`.
            var cp = loadCheckpoint(scope: scope, identifier: identifier)
            if !cp.deferredForInteractiveSync {
                cp.deferredForInteractiveSync = true
                saveCheckpoint(cp, scope: scope, identifier: identifier)
            }
            return false
        }

        // Display-only: persisted with the next real checkpoint write, not on its own.
        var cp = loadCheckpoint(scope: scope, identifier: identifier)
        cp.lastAttemptAt = Date()
        if acceptsResult(for: scope) { checkpoints[identifier] = cp }

        do {
            switch descriptor.kind {
            case .characteristic:
                try await syncCharacteristic(
                    descriptor: descriptor,
                    scope: scope,
                    uploader: uploader,
                    forceFullReplay: forceFullReplay
                )
            case .activitySummary:
                try await syncSnapshotType(
                    descriptor: descriptor,
                    scope: scope,
                    uploader: uploader,
                    forceFullReplay: forceFullReplay
                ) { earliest in
                    let tz = TimeZone(identifier: self.configuration.timeZoneIdentifier) ?? .current
                    return try await HealthSpecializedReaders.readActivitySummaries(
                        healthStore: self.healthStore,
                        earliestDate: earliest,
                        timeZone: tz
                    )
                }
            case .userAnnotatedMedication:
                try await syncSnapshotType(
                    descriptor: descriptor,
                    scope: scope,
                    uploader: uploader,
                    forceFullReplay: forceFullReplay
                ) { _ in
                    try await HealthSpecializedReaders.readUserAnnotatedMedications(
                        healthStore: self.healthStore
                    )
                }
            case .cdaDocument:
                try await syncSnapshotType(
                    descriptor: descriptor,
                    scope: scope,
                    uploader: uploader,
                    forceFullReplay: forceFullReplay
                ) { earliest in
                    try await HealthSpecializedReaders.readCDADocuments(
                        healthStore: self.healthStore,
                        earliestDate: earliest
                    )
                }
            case .workoutEffortRelationship:
                try await syncWorkoutEffortRelationships(
                    descriptor: descriptor,
                    scope: scope,
                    uploader: uploader,
                    forceFullReplay: forceFullReplay
                )
            case .verifiableClinicalRecord:
                return false
            case .quantity, .category, .correlation, .workout, .workoutRoute, .heartbeatSeries,
                .electrocardiogram, .audiogram, .stateOfMind, .scoredAssessment,
                .medicationDoseEvent, .clinicalRecord:
                guard let sampleType = HealthKitCatalog.sampleType(for: identifier) else {
                    return false
                }
                try await syncAnchoredSampleType(
                    descriptor: descriptor,
                    sampleType: sampleType,
                    scope: scope,
                    uploader: uploader,
                    forceFullReplay: forceFullReplay
                )
            }
            return false
        } catch is CancellationError {
            return true
        } catch let controlError as HealthSyncControlError {
            return handleControlError(controlError, scope: scope, identifier: identifier)
        } catch {
            handleQueryError(error, scope: scope, identifier: identifier)
            return false
        }
    }

    // MARK: - Anchored Sample Type Sync (Recent-First + Full Resumable History + Additions/Deletions)

    private func syncAnchoredSampleType(
        descriptor: HealthTypeDescriptor,
        sampleType: HKSampleType,
        scope: HealthSyncScope,
        uploader: HealthBatchUploader,
        forceFullReplay: Bool
    ) async throws {
        let identifier = descriptor.identifier
        var checkpoint = loadCheckpoint(scope: scope, identifier: identifier)

        if forceFullReplay {
            checkpoint.setAnchor(nil)
            checkpoint.backfillComplete = false
            checkpoint.recentPassComplete = false
            checkpoint.drainedCount = 0
            checkpoint.estimatedSampleCount = nil
            saveCheckpoint(checkpoint, scope: scope, identifier: identifier)
        }

        let limits = Self.syncLimits(for: descriptor.kind)
        let preferredUnitString = preferredUnits[sampleType.identifier]
        let revision = checkpointRevisions[identifier, default: 0]

        // Phase A: Fast recent-priority pass so current metrics land before multi-year history drains.
        if !checkpoint.backfillComplete && !checkpoint.recentPassComplete {
            try await runRecentPriorityPass(
                descriptor: descriptor,
                sampleType: sampleType,
                limits: limits,
                scope: scope,
                earliestAuthorizedDate: checkpoint.earliestAuthorizedDate,
                preferredUnitString: preferredUnitString,
                uploader: uploader
            )
            try verifyActiveScope(scope)
            if checkpointReplaced(identifier, since: revision) { return }
            checkpoint = loadCheckpoint(scope: scope, identifier: identifier)
            checkpoint.recentPassComplete = true
            checkpoint.waitingForUnlock = false
            checkpoint.needsAuthorization = false
            checkpoint.consecutiveFailures = 0
            checkpoint.nextRetryAt = nil
            checkpoint.lastErrorSummary = nil
            saveCheckpoint(checkpoint, scope: scope, identifier: identifier)
            // Let every selected type publish its recent window before the historical drain.
            enqueue([identifier])
            return
        }

        // Phase B: Resumable unpredicated HKAnchoredObjectQuery drain with per-kind bounded pages.
        // Captures complete accessible history AND all additions and deletions. The next page is
        // read while the current one uploads; its anchor only commits after that upload succeeds.
        if !checkpoint.backfillComplete && checkpoint.estimatedSampleCount == nil {
            // Size the history once so the ETA has a basis. For a backfill already under way,
            // uploaded samples stand in for what the drain processed.
            checkpoint.estimatedSampleCount = try await estimateHistory(
                sampleType: sampleType, earliestAuthorizedDate: checkpoint.earliestAuthorizedDate)
            checkpoint.drainedCount = max(checkpoint.drainedCount, checkpoint.totalUploadedSampleCount)
            if checkpointReplaced(identifier, since: revision) { return }
            saveCheckpoint(checkpoint, scope: scope, identifier: identifier)
        }
        let pageLimit = limits.pageLimit
        var prefetched: Task<SerializedPage, any Error>?
        defer { prefetched?.cancel() }
        for turn in 0..<limits.maxPagesPerTurn {
            try Task.checkCancellation()
            try verifyActiveScope(scope)

            let page: SerializedPage
            do {
                if let prefetched {
                    page = try await prefetched.value
                } else {
                    page = try await readSerializedPage(
                        descriptor: descriptor, sampleType: sampleType, anchor: checkpoint.decodedAnchor(),
                        limit: pageLimit, preferredUnitString: preferredUnitString)
                }
                prefetched = nil
            } catch let hkError as HKError where hkError.code == .errorNoData {
                if checkpointReplaced(identifier, since: revision) { return }
                // No data is not an error; mark complete if this is initial backfill.
                if !checkpoint.backfillComplete {
                    try await emitBatch(
                        HealthSyncBatch(type: identifier, samples: [], deleted: [], complete: true),
                        scope: scope,
                        uploader: uploader
                    )
                    checkpoint.backfillComplete = true
                }
                if checkpointReplaced(identifier, since: revision) { return }
                checkpoint.lastSuccessAt = Date()
                checkpoint.waitingForUnlock = false
                checkpoint.needsAuthorization = false
                checkpoint.consecutiveFailures = 0
                checkpoint.nextRetryAt = nil
                checkpoint.lastErrorSummary = nil
                saveCheckpoint(checkpoint, scope: scope, identifier: identifier)
                return
            }

            let hasMorePages = page.fetchedCount >= pageLimit
            let isFinalPage = !hasMorePages
            if hasMorePages && turn + 1 < limits.maxPagesPerTurn {
                let next = page.newAnchor
                let store = healthStore
                let expand = configuration.expandQuantitySeries
                prefetched = Task {
                    try await Self.readSerializedPage(
                        store: store, descriptor: descriptor, sampleType: sampleType, anchor: next,
                        limit: pageLimit, preferredUnitString: preferredUnitString,
                        expandQuantitySeries: expand)
                }
            }

            // After the first full backfill, `complete` stays true: catch-up pages refresh
            // freshness without marking imported history incomplete again.
            let counts = try await emitChunkedBatches(
                type: identifier,
                samples: page.samples,
                deleted: page.deleted,
                maxBatchSize: limits.maxBatchSize,
                isFinalPage: isFinalPage,
                historyImported: checkpoint.backfillComplete,
                emitEmptyCompletion: isFinalPage && !checkpoint.backfillComplete,
                scope: scope,
                uploader: uploader
            )

            // A reset while this page uploaded makes its anchor stale: replay from the new checkpoint.
            if checkpointReplaced(identifier, since: revision) { return }
            // Durable checkpoint commit: ONLY reached after every batch in this page succeeded.
            checkpoint.setAnchor(page.newAnchor)
            checkpoint.lastSuccessAt = Date()
            checkpoint.lastUploadedSampleCount = counts.samplesUploaded
            checkpoint.lastDeletedCount = counts.deletionsUploaded
            checkpoint.totalUploadedSampleCount += counts.samplesUploaded
            if !checkpoint.backfillComplete { checkpoint.drainedCount += page.fetchedCount }
            checkpoint.waitingForUnlock = false
            checkpoint.needsAuthorization = false
            checkpoint.consecutiveFailures = 0
            checkpoint.nextRetryAt = nil
            checkpoint.lastErrorSummary = nil
            checkpoint.backfillComplete = checkpoint.backfillComplete || isFinalPage
            saveCheckpoint(checkpoint, scope: scope, identifier: identifier)

            if isFinalPage { return }
        }
        try verifyActiveScope(scope)
        // Round-robin long histories so one high-frequency stream cannot stall other types.
        enqueue([identifier])
    }

    /// True when an authorization change or reset replaced this type's checkpoint while a sync
    /// awaited. The type is queued again so it restarts from the replacement.
    private func checkpointReplaced(_ identifier: String, since revision: Int) -> Bool {
        guard checkpointRevisions[identifier, default: 0] != revision else { return false }
        enqueue([identifier])
        return true
    }

    private struct SerializedPage: Sendable {
        let samples: [HealthSyncSample]
        let deleted: [String]
        let fetchedCount: Int
        let newAnchor: HKQueryAnchor
    }

    private func readSerializedPage(
        descriptor: HealthTypeDescriptor,
        sampleType: HKSampleType,
        anchor: HKQueryAnchor?,
        limit: Int,
        preferredUnitString: String?
    ) async throws -> SerializedPage {
        try await Self.readSerializedPage(
            store: healthStore, descriptor: descriptor, sampleType: sampleType, anchor: anchor, limit: limit,
            preferredUnitString: preferredUnitString, expandQuantitySeries: configuration.expandQuantitySeries
        )
    }

    private static func readSerializedPage(
        store: HKHealthStore,
        descriptor: HealthTypeDescriptor,
        sampleType: HKSampleType,
        anchor: HKQueryAnchor?,
        limit: Int,
        preferredUnitString: String?,
        expandQuantitySeries: Bool
    ) async throws -> SerializedPage {
        let added: [HKSample]
        let deletedObjects: [HKDeletedObject]
        let newAnchor: HKQueryAnchor
        if let correlationType = sampleType as? HKCorrelationType {
            let result = try await HKAnchoredObjectQueryDescriptor(
                predicates: [.correlation(type: correlationType)], anchor: anchor, limit: limit
            ).result(for: store)
            (added, deletedObjects, newAnchor) = (
                result.addedSamples, result.deletedObjects, result.newAnchor
            )
        } else {
            let result = try await HKAnchoredObjectQueryDescriptor(
                predicates: [.sample(type: sampleType)], anchor: anchor, limit: limit
            ).result(for: store)
            (added, deletedObjects, newAnchor) = (
                result.addedSamples, result.deletedObjects, result.newAnchor
            )
        }
        let samples: [HealthSyncSample]
        do {
            samples = try await HealthSpecializedReaders.serializePage(
                added, descriptor: descriptor, healthStore: store,
                preferredUnitString: preferredUnitString, expandQuantitySeries: expandQuantitySeries)
        } catch let hkError as HKError where hkError.code == .errorNoData {
            // Only an empty anchored query means "no data". Here the page has samples, so retry.
            throw HealthSpecializedReaders.HealthSeriesReadError.sampleVanished
        }
        return SerializedPage(
            samples: samples,
            deleted: deletedObjects.map { $0.uuid.uuidString },
            fetchedCount: added.count + deletedObjects.count,
            newAnchor: newAnchor
        )
    }

    private func fetchRecentSamples(
        sampleType: HKSampleType,
        predicate: NSPredicate,
        limit: Int,
        ascending: Bool = false
    ) async throws -> [HKSample] {
        let order: SortOrder = ascending ? .forward : .reverse
        if let correlationType = sampleType as? HKCorrelationType {
            let queryDescriptor = HKSampleQueryDescriptor(
                predicates: [.correlation(type: correlationType, predicate: predicate)],
                sortDescriptors: [SortDescriptor(\.startDate, order: order)],
                limit: limit
            )
            return try await queryDescriptor.result(for: healthStore)
        }
        let queryDescriptor = HKSampleQueryDescriptor(
            predicates: [.sample(type: sampleType, predicate: predicate)],
            sortDescriptors: [SortDescriptor(\.startDate, order: order)],
            limit: limit
        )
        return try await queryDescriptor.result(for: healthStore)
    }

    /// Uploads the recent window.
    private func runRecentPriorityPass(
        descriptor: HealthTypeDescriptor,
        sampleType: HKSampleType,
        limits: TypeSyncLimits,
        scope: HealthSyncScope,
        earliestAuthorizedDate: Date?,
        preferredUnitString: String?,
        uploader: HealthBatchUploader
    ) async throws {
        let recentSamples = try await readRecentWindow(
            sampleType: sampleType, limit: limits.recentLimit, earliestAuthorizedDate: earliestAuthorizedDate)
        guard !recentSamples.isEmpty else { return }

        let encoded = try await HealthSpecializedReaders.serializePage(
            recentSamples, descriptor: descriptor, healthStore: healthStore,
            preferredUnitString: preferredUnitString, expandQuantitySeries: configuration.expandQuantitySeries
        )

        // Always `complete: false` because Phase B anchored drain still needs to complete full history.
        _ = try await emitChunkedBatches(
            type: descriptor.identifier,
            samples: encoded,
            deleted: [],
            maxBatchSize: limits.maxBatchSize,
            isFinalPage: false,
            historyImported: false,
            emitEmptyCompletion: false,
            scope: scope,
            uploader: uploader
        )
    }

    /// Newest samples in the recent window.
    private func readRecentWindow(
        sampleType: HKSampleType, limit: Int, earliestAuthorizedDate: Date?
    ) async throws -> [HKSample] {
        let now = Date()
        let windowStart = now.addingTimeInterval(-Double(configuration.recentPriorityDays) * 86_400)
        let effectiveStart = max(windowStart, earliestAuthorizedDate ?? windowStart)
        do {
            return try await fetchRecentSamples(
                sampleType: sampleType,
                predicate: HKQuery.predicateForSamples(withStart: effectiveStart, end: now, options: []),
                limit: limit)
        } catch let hkError as HKError where hkError.code == .errorNoData {
            return []
        }
    }

    /// History size for the ETA. Splits the readable span evenly and reads the start of each part,
    /// because recording density changes with devices and habits. A failure returns nil: an
    /// estimate must never stop a sync.
    private func estimateHistory(
        sampleType: HKSampleType, earliestAuthorizedDate: Date?
    ) async throws -> Int? {
        let now = Date()
        let parts = 12
        let limit = 2_000
        // HealthKit may report an empty span as an error. One empty part must not void the rest.
        func read(from start: Date?, to end: Date, limit: Int) async throws -> [HKSample] {
            do {
                return try await fetchRecentSamples(
                    sampleType: sampleType,
                    predicate: HKQuery.predicateForSamples(
                        withStart: start, end: end, options: .strictStartDate),
                    limit: limit, ascending: true)
            } catch let hkError as HKError where hkError.code == .errorNoData {
                return []
            }
        }
        do {
            guard
                let oldest = try await read(from: earliestAuthorizedDate, to: now, limit: 1).first?.startDate
            else { return 0 }
            let length = max(now.timeIntervalSince(oldest), 1) / Double(parts)
            var total = 0.0
            for part in 0..<parts {
                try Task.checkCancellation()
                let start = oldest.addingTimeInterval(Double(part) * length)
                let end = start.addingTimeInterval(length)
                let samples = try await read(from: start, to: end, limit: limit)
                total += Self.estimatePartSize(
                    count: samples.count, last: samples.last?.startDate, start: start, end: end, limit: limit)
            }
            return Int(total.rounded())
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            return nil
        }
    }

    /// Below the limit the count is exact. At the limit, the density up to the last sample read
    /// covers the rest of the part.
    static func estimatePartSize(count: Int, last: Date?, start: Date, end: Date, limit: Int) -> Double {
        guard count >= limit, let last, last > start else { return Double(count) }
        return Double(count) * end.timeIntervalSince(start) / last.timeIntervalSince(start)
    }

    // MARK: - Workout Effort Relationships (Anchored)

    private func syncWorkoutEffortRelationships(
        descriptor: HealthTypeDescriptor,
        scope: HealthSyncScope,
        uploader: HealthBatchUploader,
        forceFullReplay: Bool
    ) async throws {
        let identifier = descriptor.identifier
        var checkpoint = loadCheckpoint(scope: scope, identifier: identifier)
        if forceFullReplay {
            checkpoint.setAnchor(nil)
            checkpoint.backfillComplete = false
            saveCheckpoint(checkpoint, scope: scope, identifier: identifier)
        }
        let revision = checkpointRevisions[identifier, default: 0]

        try Task.checkCancellation()
        try verifyActiveScope(scope)

        let samples: [HealthSyncSample]
        let newAnchor: HKQueryAnchor
        do {
            (samples, newAnchor) = try await HealthSpecializedReaders.readWorkoutEffortRelationships(
                healthStore: healthStore,
                anchor: checkpoint.decodedAnchor()
            )
        } catch let hkError as HKError where hkError.code == .errorNoData {
            if !checkpoint.backfillComplete {
                try await emitBatch(
                    HealthSyncBatch(type: identifier, samples: [], deleted: [], complete: true),
                    scope: scope,
                    uploader: uploader
                )
                checkpoint.backfillComplete = true
            }
            if checkpointReplaced(identifier, since: revision) { return }
            checkpoint.recentPassComplete = true
            checkpoint.lastSuccessAt = Date()
            checkpoint.lastUploadedSampleCount = 0
            checkpoint.lastDeletedCount = 0
            checkpoint.waitingForUnlock = false
            checkpoint.needsAuthorization = false
            checkpoint.consecutiveFailures = 0
            checkpoint.nextRetryAt = nil
            checkpoint.lastErrorSummary = nil
            saveCheckpoint(checkpoint, scope: scope, identifier: identifier)
            return
        }

        let counts = try await emitChunkedBatches(
            type: identifier,
            samples: samples,
            deleted: [],
            maxBatchSize: Self.syncLimits(for: descriptor.kind).maxBatchSize,
            isFinalPage: true,
            historyImported: checkpoint.backfillComplete,
            emitEmptyCompletion: !checkpoint.backfillComplete,
            scope: scope,
            uploader: uploader
        )

        if checkpointReplaced(identifier, since: revision) { return }
        checkpoint.setAnchor(newAnchor)
        checkpoint.backfillComplete = true
        checkpoint.recentPassComplete = true
        checkpoint.lastSuccessAt = Date()
        checkpoint.lastUploadedSampleCount = counts.samplesUploaded
        checkpoint.lastDeletedCount = 0
        checkpoint.totalUploadedSampleCount += counts.samplesUploaded
        checkpoint.waitingForUnlock = false
        checkpoint.needsAuthorization = false
        checkpoint.consecutiveFailures = 0
        checkpoint.nextRetryAt = nil
        checkpoint.lastErrorSummary = nil
        saveCheckpoint(checkpoint, scope: scope, identifier: identifier)
    }

    // MARK: - Characteristics & Non-Anchored Snapshot Types

    private func syncCharacteristic(
        descriptor: HealthTypeDescriptor,
        scope: HealthSyncScope,
        uploader: HealthBatchUploader,
        forceFullReplay: Bool
    ) async throws {
        try await syncSnapshotType(
            descriptor: descriptor,
            scope: scope,
            uploader: uploader,
            forceFullReplay: forceFullReplay
        ) { _ in
            if let sample = try HealthSpecializedReaders.readCharacteristic(
                identifier: descriptor.identifier,
                healthStore: self.healthStore
            ) {
                return [sample]
            }
            return []
        }
    }

    /// Syncs a non-anchored snapshot type (characteristics, activity summaries, tracked medications,
    /// CDA documents) using deterministic UUIDs and non-PHI SHA-256 digests. Missing reads NEVER
    /// emit deletions.
    private func syncSnapshotType(
        descriptor: HealthTypeDescriptor,
        scope: HealthSyncScope,
        uploader: HealthBatchUploader,
        forceFullReplay: Bool,
        read: (Date?) async throws -> [HealthSyncSample]
    ) async throws {
        let identifier = descriptor.identifier
        let includeTimestampsInDigest =
            descriptor.kind != .characteristic && descriptor.kind != .userAnnotatedMedication
        var checkpoint = loadCheckpoint(scope: scope, identifier: identifier)
        if forceFullReplay {
            checkpoint.snapshotDigests.removeAll()
            checkpoint.backfillComplete = false
            saveCheckpoint(checkpoint, scope: scope, identifier: identifier)
        }
        let revision = checkpointRevisions[identifier, default: 0]

        let samples: [HealthSyncSample]
        do {
            samples = try await read(checkpoint.earliestAuthorizedDate)
        } catch let hkError as HKError where hkError.code == .errorNoData {
            samples = []
        }

        // Filter to changed/new snapshots using non-PHI content digests.
        var toUpload: [(HealthSyncSample, String)] = []
        for sample in samples {
            let digest = sampleDigest(sample, includeTimestamps: includeTimestampsInDigest)
            if forceFullReplay || checkpoint.snapshotDigests[sample.uuid] != digest {
                toUpload.append((sample, digest))
            }
        }

        let maxPerBatch = Self.syncLimits(for: descriptor.kind).maxBatchSize
        var totalUploaded = 0

        if toUpload.isEmpty {
            if !checkpoint.backfillComplete {
                try await emitBatch(
                    HealthSyncBatch(type: identifier, samples: [], deleted: [], complete: true),
                    scope: scope,
                    uploader: uploader
                )
            }
        } else {
            var startIndex = 0
            while startIndex < toUpload.count {
                try Task.checkCancellation()
                try verifyActiveScope(scope)

                let endIndex = min(startIndex + maxPerBatch, toUpload.count)
                let slice = toUpload[startIndex..<endIndex]
                let isLast = endIndex == toUpload.count
                let batch = HealthSyncBatch(
                    type: identifier,
                    samples: slice.map(\.0),
                    deleted: [],
                    complete: isLast || checkpoint.backfillComplete,
                    historyImported: checkpoint.backfillComplete
                )
                try await emitBatch(batch, scope: scope, uploader: uploader)
                if checkpointReplaced(identifier, since: revision) { return }

                // Commit each durably uploaded chunk's digests immediately so partial failures resume cleanly.
                for (sample, digest) in slice {
                    checkpoint.snapshotDigests[sample.uuid] = digest
                }
                totalUploaded += slice.count
                checkpoint.totalUploadedSampleCount += slice.count
                checkpoint.lastUploadedSampleCount = slice.count
                checkpoint.lastSuccessAt = Date()
                checkpoint.waitingForUnlock = false
                checkpoint.needsAuthorization = false
                checkpoint.deferredForInteractiveSync = false
                checkpoint.consecutiveFailures = 0
                checkpoint.nextRetryAt = nil
                checkpoint.lastErrorSummary = nil
                if isLast {
                    checkpoint.backfillComplete = true
                    checkpoint.recentPassComplete = true
                }
                saveCheckpoint(checkpoint, scope: scope, identifier: identifier)

                startIndex = endIndex
            }
        }

        if checkpointReplaced(identifier, since: revision) { return }
        checkpoint.backfillComplete = true
        checkpoint.recentPassComplete = true
        checkpoint.lastSuccessAt = Date()
        checkpoint.lastUploadedSampleCount = totalUploaded
        checkpoint.lastDeletedCount = 0
        checkpoint.waitingForUnlock = false
        checkpoint.needsAuthorization = false
        checkpoint.deferredForInteractiveSync = false
        checkpoint.consecutiveFailures = 0
        checkpoint.nextRetryAt = nil
        checkpoint.lastErrorSummary = nil
        saveCheckpoint(checkpoint, scope: scope, identifier: identifier)
    }

    // MARK: - Bounded Batch Emission (<= 200 samples & <= 200 deletions per batch)

    private struct BatchEmitCounts {
        let batchesEmitted: Int
        let samplesUploaded: Int
        let deletionsUploaded: Int
    }

    private func emitChunkedBatches(
        type: String,
        samples: [HealthSyncSample],
        deleted: [String],
        maxBatchSize: Int = HealthSyncConfiguration.maxSamplesPerBatch,
        isFinalPage: Bool,
        historyImported: Bool,
        emitEmptyCompletion: Bool,
        scope: HealthSyncScope,
        uploader: HealthBatchUploader
    ) async throws -> BatchEmitCounts {
        let sampleLimit = min(max(1, maxBatchSize), HealthSyncConfiguration.maxSamplesPerBatch)
        let deleteLimit = HealthSyncConfiguration.maxDeletionsPerBatch

        let sampleSlices = chunkArray(samples, size: sampleLimit)
        let deleteSlices = chunkArray(deleted, size: deleteLimit)
        let totalBatches = max(sampleSlices.count, deleteSlices.count)

        if totalBatches == 0 {
            if emitEmptyCompletion {
                try await emitBatch(
                    HealthSyncBatch(type: type, samples: [], deleted: [], complete: isFinalPage),
                    scope: scope,
                    uploader: uploader
                )
                return BatchEmitCounts(batchesEmitted: 1, samplesUploaded: 0, deletionsUploaded: 0)
            }
            return BatchEmitCounts(batchesEmitted: 0, samplesUploaded: 0, deletionsUploaded: 0)
        }

        var samplesSent = 0
        var deletesSent = 0
        for index in 0..<totalBatches {
            try Task.checkCancellation()
            try verifyActiveScope(scope)

            let s = index < sampleSlices.count ? sampleSlices[index] : []
            let d = index < deleteSlices.count ? deleteSlices[index] : []
            let isLastBatch = index == totalBatches - 1
            let batch = HealthSyncBatch(
                type: type,
                samples: s,
                deleted: d,
                complete: historyImported || (isFinalPage && isLastBatch),
                historyImported: historyImported
            )
            try await emitBatch(batch, scope: scope, uploader: uploader)
            samplesSent += s.count
            deletesSent += d.count
        }

        return BatchEmitCounts(
            batchesEmitted: totalBatches,
            samplesUploaded: samplesSent,
            deletionsUploaded: deletesSent
        )
    }

    private func emitBatch(
        _ batch: HealthSyncBatch,
        scope: HealthSyncScope,
        uploader: HealthBatchUploader
    ) async throws {
        try verifyActiveScope(scope)
        try await uploader(batch)
        try verifyActiveScope(scope)
        if run != nil {
            run?.samples += batch.samples.count
            run?.deletions += batch.deleted.count
            let uploadedAt = Date()
            run?.uploads.removeAll { uploadedAt.timeIntervalSince($0.at) > 60 }
            run?.uploads.append((uploadedAt, batch.samples.count))
        }
        callbacks.onBatchUploaded?(
            HealthSyncBatchSummary(
                type: batch.type,
                sampleCount: batch.samples.count,
                deletedCount: batch.deleted.count,
                complete: batch.complete,
                uploadedAt: Date()
            )
        )
    }

    // MARK: - Error Classification & Backoff (Strictly Non-PHI)

    private func handleControlError(
        _ error: HealthSyncControlError,
        scope: HealthSyncScope,
        identifier: String
    ) -> Bool {
        guard acceptsResult(for: scope) else { return true }
        var cp = loadCheckpoint(scope: scope, identifier: identifier)
        let event: HealthSyncErrorEvent

        switch error {
        case .consentRevoked:
            pausedReason = "consentRevoked"
            cp.lastErrorSummary = "consentRevoked"
            event = HealthSyncErrorEvent(
                typeIdentifier: identifier,
                category: .consentRevoked,
                domain: "HealthSyncControlError",
                code: 1,
                retryable: false
            )
            saveCheckpoint(cp, scope: scope, identifier: identifier)
            callbacks.onError?(event)
            broadcastStatus()
            return true

        case .unauthorized:
            pausedReason = "unauthorized"
            cp.lastErrorSummary = "unauthorized"
            event = HealthSyncErrorEvent(
                typeIdentifier: identifier,
                category: .unauthorized,
                domain: "HealthSyncControlError",
                code: 2,
                retryable: false
            )
            saveCheckpoint(cp, scope: scope, identifier: identifier)
            callbacks.onError?(event)
            broadcastStatus()
            return true

        case .scopeSuperseded:
            pausedReason = "scopeSuperseded"
            cp.lastErrorSummary = "scopeSuperseded"
            event = HealthSyncErrorEvent(
                typeIdentifier: identifier,
                category: .scopeSuperseded,
                domain: "HealthSyncControlError",
                code: 3,
                retryable: false
            )
            saveCheckpoint(cp, scope: scope, identifier: identifier)
            callbacks.onError?(event)
            broadcastStatus()
            return true

        case .temporarilyUnavailable(let retryAfterSeconds):
            cp.consecutiveFailures += 1
            let delay: TimeInterval =
                if let retryAfterSeconds, retryAfterSeconds.isFinite, retryAfterSeconds >= 0 {
                    min(configuration.maxRetryBackoffSeconds, retryAfterSeconds)
                } else {
                    backoffInterval(failures: cp.consecutiveFailures)
                }
            cp.nextRetryAt = Date().addingTimeInterval(delay)
            cp.lastErrorSummary = "uploadFailed:temporarilyUnavailable"
            saveCheckpoint(cp, scope: scope, identifier: identifier)
            callbacks.onError?(
                HealthSyncErrorEvent(
                    typeIdentifier: identifier,
                    category: .uploadFailed,
                    domain: "HealthSyncControlError",
                    code: 503,
                    retryable: true
                )
            )
            broadcastStatus()
            return false
        }
    }

    private func handleQueryError(
        _ error: any Error,
        scope: HealthSyncScope,
        identifier: String
    ) {
        guard acceptsResult(for: scope) else { return }
        let nsError = error as NSError
        var cp = loadCheckpoint(scope: scope, identifier: identifier)

        if let hkError = error as? HKError {
            switch hkError.code {
            case .errorDatabaseInaccessible:
                cp.waitingForUnlock = true
                cp.lastErrorSummary = "databaseInaccessible:\(nsError.domain)#\(nsError.code)"
                saveCheckpoint(cp, scope: scope, identifier: identifier)
                callbacks.onError?(
                    HealthSyncErrorEvent(
                        typeIdentifier: identifier,
                        category: .databaseInaccessible,
                        domain: nsError.domain,
                        code: nsError.code,
                        retryable: true
                    )
                )
                broadcastStatus()
                return

            case .errorAuthorizationDenied, .errorAuthorizationNotDetermined,
                .errorRequiredAuthorizationDenied:
                cp.needsAuthorization = true
                cp.lastErrorSummary = "authorizationRequired:\(nsError.domain)#\(nsError.code)"
                saveCheckpoint(cp, scope: scope, identifier: identifier)
                callbacks.onError?(
                    HealthSyncErrorEvent(
                        typeIdentifier: identifier,
                        category: .authorizationRequired,
                        domain: nsError.domain,
                        code: nsError.code,
                        retryable: false
                    )
                )
                broadcastStatus()
                return

            case .errorHealthDataUnavailable, .errorHealthDataRestricted:
                cp.lastErrorSummary = "healthDataUnavailable:\(nsError.domain)#\(nsError.code)"
                saveCheckpoint(cp, scope: scope, identifier: identifier)
                callbacks.onError?(
                    HealthSyncErrorEvent(
                        typeIdentifier: identifier,
                        category: .healthDataUnavailable,
                        domain: nsError.domain,
                        code: nsError.code,
                        retryable: false
                    )
                )
                broadcastStatus()
                return

            default:
                break
            }
        }

        // Transient query or upload failure: keep anchor untouched and back off.
        let isHKDomain = nsError.domain == HKErrorDomain
        let category: HealthSyncErrorCategory = isHKDomain ? .queryFailed : .uploadFailed
        cp.consecutiveFailures += 1
        let delay = backoffInterval(failures: cp.consecutiveFailures)
        cp.nextRetryAt = Date().addingTimeInterval(delay)
        cp.lastErrorSummary = "\(category.rawValue):\(nsError.domain)#\(nsError.code)"
        saveCheckpoint(cp, scope: scope, identifier: identifier)
        callbacks.onError?(
            HealthSyncErrorEvent(
                typeIdentifier: identifier,
                category: category,
                domain: nsError.domain,
                code: nsError.code,
                retryable: true
            )
        )
        broadcastStatus()
    }

    private func backoffInterval(failures: Int) -> TimeInterval {
        let exponent = min(max(0, failures - 1), 10)
        let candidate = configuration.initialRetryBackoffSeconds * pow(2.0, Double(exponent))
        return min(configuration.maxRetryBackoffSeconds, candidate)
    }

    // MARK: - Teardown & Helpers

    private func teardownRuntime(disableBackgroundDelivery: Bool) async {
        passGeneration = UUID()
        retryTask?.cancel()
        retryTask = nil
        broadcastTask?.cancel()
        broadcastTask = nil
        run = nil
        activePassTask?.cancel()
        activePassTask = nil
        pendingIdentifiers.removeAll()
        pendingForceReplayIdentifiers.removeAll()
        pendingInteractiveIdentifiers.removeAll()
        activeSyncIdentifiers.removeAll()

        let waiters = passWaiters
        passWaiters.removeAll()
        for waiter in waiters {
            waiter.resume()
        }

        if let observer = lifecycleObserver {
            await MainActor.run { observer.stop() }
            lifecycleObserver = nil
        }

        for query in observerQueries.values {
            healthStore.stop(query)
        }
        observerQueries.removeAll()

        if disableBackgroundDelivery {
            if HKHealthStore.isHealthDataAvailable() {
                try? await healthStore.disableAllBackgroundDelivery()
            }
            backgroundDeliveryTypes.removeAll()
        }
    }

    // HealthKit and network callbacks can finish after teardown. The in-memory
    // checkpoint map is keyed only by type, so reject superseded work before touching it.
    private func acceptsResult(for scope: HealthSyncScope) -> Bool {
        isRunning && activeScope == scope && !Task.isCancelled
    }

    private func verifyActiveScope(_ expected: HealthSyncScope) throws {
        guard acceptsResult(for: expected), pausedReason == nil else {
            throw HealthSyncControlError.scopeSuperseded
        }
    }

    private func loadCheckpoint(scope: HealthSyncScope, identifier: String) -> HealthTypeCheckpoint {
        guard acceptsResult(for: scope) else { return HealthTypeCheckpoint() }
        if let cached = checkpoints[identifier] {
            return cached
        }
        let loaded = checkpointStore.load(scope: scope, identifier: identifier)
        checkpoints[identifier] = loaded
        return loaded
    }

    private func saveCheckpoint(
        _ checkpoint: HealthTypeCheckpoint,
        scope: HealthSyncScope,
        identifier: String
    ) {
        guard acceptsResult(for: scope), checkpoints[identifier] != checkpoint else { return }
        checkpoints[identifier] = checkpoint
        checkpointStore.save(checkpoint, scope: scope, identifier: identifier)
    }

    private func fetchEarliestAuthorizedSampleDates(
        for types: Set<HKObjectType>
    ) async throws -> [HKObjectType: Date] {
        try await withCheckedThrowingContinuation { continuation in
            healthStore.getEarliestAuthorizedSampleDate(for: types) { dates, error in
                if let error {
                    continuation.resume(throwing: error)
                } else {
                    continuation.resume(returning: dates ?? [:])
                }
            }
        }
    }

    private func prioritizeIdentifiers(_ identifiers: [String]) -> [String] {
        var seen: Set<String> = []
        let deduplicated = identifiers.filter { seen.insert($0).inserted }
        let coreOrder = Dictionary(
            uniqueKeysWithValues: HealthKitCatalog.defaultCoreIdentifiers.enumerated().map { ($1, $0) }
        )
        return deduplicated.sorted { lhs, rhs in
            let leftRank = coreOrder[lhs] ?? Int.max
            let rightRank = coreOrder[rhs] ?? Int.max
            if leftRank != rightRank { return leftRank < rightRank }
            return lhs < rhs
        }
    }

    private func sampleDigest(_ sample: HealthSyncSample, includeTimestamps: Bool) -> String {
        let valueStr: String =
            if let value = sample.value, value.isFinite {
                String(value == 0 ? 0.0 : value)
            } else {
                ""
            }
        let timePart = includeTimestamps ? "\(sample.start)\u{0}\(sample.end)\u{0}" : ""
        let canonical =
            "\(sample.uuid)\u{0}\(timePart)\(sample.source)\u{0}\(sample.unit ?? "")\u{0}\(valueStr)\u{0}\(sample.label ?? "")\u{0}\(sample.detail)"
        return HealthDeterministicUUID.sha256Hex(canonical)
    }

    private func chunkArray<T>(_ array: [T], size: Int) -> [[T]] {
        guard !array.isEmpty, size > 0 else { return [] }
        var chunks: [[T]] = []
        chunks.reserveCapacity((array.count + size - 1) / size)
        var index = 0
        while index < array.count {
            let end = min(index + size, array.count)
            chunks.append(Array(array[index..<end]))
            index = end
        }
        return chunks
    }

    // MARK: - Snapshot Construction

    private func buildSnapshot(now: Date) -> HealthSyncSnapshot {
        let available = HKHealthStore.isHealthDataAvailable()
        let clinicalOK = available && healthStore.supportsHealthRecords()
        var typeStatuses: [HealthTypeSyncStatus] = []
        typeStatuses.reserveCapacity(selectedIdentifiers.count)

        var latestSuccess: Date?
        var anyStale = false
        var waitingLocked = 0
        var failedCount = 0
        var gapCount = 0

        for identifier in selectedIdentifiers {
            let descriptor = HealthKitCatalog.descriptor(for: identifier)
            let cp = checkpoints[identifier] ?? HealthTypeCheckpoint()

            if let s = cp.lastSuccessAt, latestSuccess == nil || s > latestSuccess! {
                latestSuccess = s
            }

            let state: HealthTypeSyncState
            var hasGap = false
            var gapReason: String?

            if let descriptor, !descriptor.availability.isSelectable {
                state = .unavailable
                hasGap = true
                gapReason = descriptor.availability.unavailableReason ?? "unavailable"
            } else if descriptor?.availability == .requiresClinicalRecords && !clinicalOK {
                state = .unavailable
                hasGap = true
                gapReason = "clinicalRecordsUnavailable"
            } else if pausedReason != nil {
                state = .pausedForConsent
                hasGap = true
                gapReason = pausedReason
            } else if activeSyncIdentifiers.contains(identifier) {
                state = .syncing
                if !cp.backfillComplete {
                    hasGap = true
                    gapReason = "backfillIncomplete"
                }
            } else if cp.waitingForUnlock {
                state = .waitingForUnlock
                waitingLocked += 1
                hasGap = true
                gapReason = "deviceLocked"
            } else if cp.needsAuthorization {
                state = .needsAuthorization
                hasGap = true
                gapReason = "authorizationRequired"
            } else if cp.consecutiveFailures > 0 {
                state = .failed
                failedCount += 1
                hasGap = true
                gapReason = cp.lastErrorSummary ?? "uploadFailed"
            } else if descriptor?.kind == .cdaDocument
                && (cp.deferredForInteractiveSync || cp.lastSuccessAt == nil)
            {
                if let lastSuccess = cp.lastSuccessAt {
                    if now.timeIntervalSince(lastSuccess) > configuration.staleAfterSeconds {
                        state = .possiblyStale
                        anyStale = true
                        hasGap = true
                        gapReason = "interactiveSyncRequired"
                    } else {
                        state = .upToDate
                    }
                } else {
                    state = .idle
                    hasGap = true
                    gapReason = "interactiveSyncRequired"
                }
            } else if !cp.backfillComplete
                && (cp.lastSuccessAt != nil || cp.recentPassComplete || cp.anchorData != nil)
            {
                state = .possiblyStale
                anyStale = true
                hasGap = true
                gapReason = "backfillIncomplete"
            } else if let lastSuccess = cp.lastSuccessAt {
                if now.timeIntervalSince(lastSuccess) > configuration.staleAfterSeconds {
                    state = .possiblyStale
                    anyStale = true
                } else {
                    state = .upToDate
                }
            } else {
                state = .idle
            }

            if !hasGap, cp.earliestAuthorizedDate != nil {
                hasGap = true
                gapReason = "limitedAuthorizationHistory"
            }
            if hasGap { gapCount += 1 }

            typeStatuses.append(
                HealthTypeSyncStatus(
                    identifier: identifier,
                    state: state,
                    backfillComplete: cp.backfillComplete,
                    recentPassComplete: cp.recentPassComplete,
                    earliestAuthorizedDate: cp.earliestAuthorizedDate,
                    lastAttemptAt: cp.lastAttemptAt,
                    lastSuccessAt: cp.lastSuccessAt,
                    lastUploadedSampleCount: cp.lastUploadedSampleCount,
                    lastDeletedCount: cp.lastDeletedCount,
                    totalUploadedSampleCount: cp.totalUploadedSampleCount,
                    hasGap: hasGap,
                    gapReason: gapReason,
                    lastErrorSummary: cp.lastErrorSummary,
                    nextRetryAt: cp.nextRetryAt
                )
            )
        }

        return HealthSyncSnapshot(
            isRunning: isRunning,
            isRefreshing: isRefreshing,
            isHealthDataAvailable: available,
            supportsHealthRecords: clinicalOK,
            scope: activeScope,
            selectedIdentifiers: selectedIdentifiers,
            lastSuccessAt: latestSuccess,
            hasPossiblyStaleTypes: anyStale,
            waitingForUnlockCount: waitingLocked,
            failedCount: failedCount,
            gapCount: gapCount,
            pausedReason: pausedReason,
            types: typeStatuses,
            run: buildRunProgress(now: now, types: typeStatuses, lastSuccessAt: latestSuccess)
        )
    }

    /// Phase, counts, and ETA for the current run. History coverage counts durable backfill
    /// only, so re-checking a finished type never lowers it.
    private func buildRunProgress(
        now: Date, types: [HealthTypeSyncStatus], lastSuccessAt: Date?
    ) -> HealthSyncRunProgress {
        let automatic = types.filter { row in
            row.state != .unavailable
                && !(row.gapReason == "interactiveSyncRequired" && row.lastSuccessAt == nil)
        }
        let historyComplete = automatic.filter { $0.backfillComplete && $0.lastSuccessAt != nil }.count
        let nextRetryAt = types.compactMap(\.nextRetryAt).filter { $0 > now }.min()
        let waiting = types.contains { $0.state == .waitingForUnlock }
        let next = nextQueued()
        let active = prioritizeIdentifiers(Array(activeSyncIdentifiers))

        guard let run, isRefreshing else {
            let phase: HealthSyncRunPhase = pausedReason != nil || waiting ? .paused : .idle
            return HealthSyncRunProgress(
                phase: phase, startedAt: nil, typesPlanned: 0, typesDone: 0,
                historyComplete: historyComplete, historyTotal: automatic.count, samples: 0, deletions: 0,
                samplesPerSecond: nil, etaLowSeconds: nil, etaHighSeconds: nil, etaIsLowerBound: false,
                active: [], next: nil, pausedReason: pausedReason ?? (waiting ? "deviceLocked" : nil),
                nextRetryAt: nextRetryAt, lastSuccessAt: lastSuccessAt)
        }

        let remaining = run.planned.subtracting(run.done)
        let remainingCheckpoints = remaining.compactMap { checkpoints[$0] }
        let recentRemaining = remaining.filter(needsRecentWindow)
        // Count the same types as the history bar, unless this run only covers others.
        let automaticPlanned = run.planned.intersection(automatic.map(\.identifier))
        let counted = automaticPlanned.isEmpty ? run.planned : automaticPlanned
        let phase: HealthSyncRunPhase
        if pausedReason != nil {
            phase = .paused
        } else if !recentRemaining.isEmpty {
            phase = .recent
        } else if remainingCheckpoints.contains(where: { !$0.backfillComplete }) {
            phase = .history
        } else {
            phase = .catchUp
        }

        let rate = Self.uploadRate(run.uploads, now: now)

        var etaLow: Double?
        var etaHigh: Double?
        var lowerBound = false
        let unfinished = remainingCheckpoints.filter { !$0.backfillComplete }
        // Wait until every unfinished type is sized, or the first figures would be far too low.
        let sized = unfinished.allSatisfy { $0.estimatedSampleCount != nil }
        if phase == .history, sized, let rate {
            // Samples left, from each type's estimated size. A type past its estimate with more
            // pages pending makes the figure a floor.
            var left = 0
            for checkpoint in unfinished {
                let estimate = checkpoint.estimatedSampleCount ?? 0
                if checkpoint.drainedCount >= estimate {
                    lowerBound = true
                    left += HealthSyncConfiguration.maxSamplesPerBatch
                } else {
                    left += estimate - checkpoint.drainedCount
                }
            }
            let eta = Double(left) / rate
            etaLow = eta * 0.5
            etaHigh = eta * 2
        } else if phase == .recent || phase == .catchUp, run.typeSeconds.count >= 3 {
            // The median ignores a type that was suspended partway.
            let typical = run.typeSeconds.sorted()[run.typeSeconds.count / 2]
            let count = phase == .recent ? recentRemaining.count : remaining.count
            let eta = Double(count) * typical / Double(configuration.typeConcurrency)
            etaLow = eta * 0.7
            etaHigh = eta * 1.6
        }

        return HealthSyncRunProgress(
            phase: phase, startedAt: run.startedAt, typesPlanned: counted.count,
            typesDone: Self.typesDone(
                counted: counted, checked: run.checked, remaining: remaining),
            historyComplete: historyComplete, historyTotal: automatic.count,
            samples: run.samples, deletions: run.deletions, samplesPerSecond: rate,
            etaLowSeconds: etaLow, etaHighSeconds: etaHigh, etaIsLowerBound: lowerBound,
            active: Array(active.prefix(16)), next: next, pausedReason: pausedReason,
            nextRetryAt: nextRetryAt, lastSuccessAt: lastSuccessAt)
    }

    /// Samples per second over the last minute of uploads. A gap means iOS suspended the app, so
    /// only uploads after it count, and the rate is unknown until uploads resume.
    static func uploadRate(_ uploads: [(at: Date, samples: Int)], now: Date) -> Double? {
        let gap: TimeInterval = 30
        guard let last = uploads.last, now.timeIntervalSince(last.at) < gap else { return nil }
        var start = uploads.count - 1
        while start > 0, uploads[start].at.timeIntervalSince(uploads[start - 1].at) < gap { start -= 1 }
        let seconds = last.at.timeIntervalSince(uploads[start].at)
        // The first upload only marks when the clock starts.
        let samples = uploads[(start + 1)...].reduce(0) { $0 + $1.samples }
        return seconds >= 3 && samples > 0 ? Double(samples) / seconds : nil
    }

    /// Types checked at least once this run. A type queued again for new data stays counted, but
    /// the count holds one short of the total until no work is left.
    static func typesDone(counted: Set<String>, checked: Set<String>, remaining: Set<String>) -> Int {
        let done = counted.intersection(checked).count
        return counted.isDisjoint(with: remaining) ? done : min(done, counted.count - 1)
    }

    /// While a run is busy, coalesce updates to four a second. Every snapshot rebuilds all
    /// selected types, and each one re-renders the Health screen.
    private func broadcastStatus(immediate: Bool = false) {
        guard immediate || !isRefreshing else {
            guard broadcastTask == nil else { return }
            broadcastTask = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(250))
                await self?.flushBroadcast()
            }
            return
        }
        broadcastTask?.cancel()
        broadcastTask = nil
        publishStatus()
    }

    private func flushBroadcast() {
        guard broadcastTask != nil else { return }
        broadcastTask = nil
        publishStatus()
    }

    private func publishStatus() {
        let snapshot = buildSnapshot(now: Date())
        callbacks.onStatusChange?(snapshot)
        for continuation in statusContinuations.values {
            continuation.yield(snapshot)
        }
    }
}
