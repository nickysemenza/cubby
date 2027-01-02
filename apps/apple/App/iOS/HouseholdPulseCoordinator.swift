import ActivityKit
import CubbyAppCore
import CubbyAppServices
import CubbyKit
import CubbyRecords
import Foundation
import ImageIO
import Observation
import UIKit
import WidgetKit

/// Reads `observability.householdPulse` for the Home Screen widget and the consolidated
/// "Out for delivery" Live Activity. The widget extension has no session, so the app stores each
/// read in `HouseholdPulseSnapshotStore` and small delivery thumbnails in
/// `HouseholdPulseThumbnailStore`, then reloads the widget.
///
/// ActivityKit push tokens (`pushToStartTokenUpdates` + per-activity `pushTokenUpdates`) are
/// observed from process launch so push-to-start wakes can register update tokens and refresh
/// thumbnails even before the UI appears.
///
/// Overnight the server serves only its retained snapshot: a cold snapshot (`data == nil`) or a
/// 503 keeps the stored pulse, and only a fresh pulse may start or end the delivery Activity, so a
/// quiet night never ends an Activity for a parcel that is still on the truck.
///
/// Reconciles run one at a time and coalesce: a burst of reads and foregroundings reconciles the
/// newest snapshot once, so two passes can never both see no Activity and both request one
/// (`targetMaximumExceeded`). Every ActivityKit, Keychain and WidgetKit call runs off the main
/// actor; the main actor only compares small values and schedules.
@MainActor
final class HouseholdPulseCoordinator {
    static let shared = HouseholdPulseCoordinator()

    private let store: HouseholdPulseSnapshotStore
    private let thumbnailStore: HouseholdPulseThumbnailStore
    private weak var model: AppModel?
    private var foreground = false
    private var observing = false
    private var backgroundObserversInstalled = false
    private var refreshing: Task<Void, Never>?
    private var applying: Task<Void, Never>?
    private var clearing: Task<Void, Never>?
    private var session: Int?
    private static let ownerKey = "cubby.householdPulse.owner"
    private var pendingDeliverySnapshot: HouseholdPulseSnapshot?
    private var lastRead = Date.distantPast
    private var latestAppliedRead: ContinuousClock.Instant?
    private var reconciling: Task<Void, Never>?
    private var queuedSnapshot: HouseholdPulseSnapshot?
    private var startBackoff = LiveActivityRequestPolicy.Backoff()

    // Buffered ActivityKit token & lifecycle events (populated from process launch before sign-in).
    private var pushToStartTask: Task<Void, Never>?
    private var activityUpdatesTask: Task<Void, Never>?
    private var activityObserverTasks: [String: Task<Void, Never>] = [:]
    private var locallyStartedSessions: Set<String> = []
    private var registry = DeliveryActivityRegistry()
    private var pendingPushToStartToken: String?
    private var lastRegisteredPushToStartToken: String?
    private var registrationFlushTask: Task<Void, Never>?
    private var registrationRetryTask: Task<Void, Never>?
    private var registrationRetryAttempt = 0
    private var backgroundRestoreTask: Task<Void, Never>?
    private var lastActiveSemanticState: DeliveryActivityAttributes.ContentState?
    private var dismissedSemanticState: DeliveryActivityAttributes.ContentState?
    private var preSignOutCleared = false

    init(
        store: HouseholdPulseSnapshotStore = .shared,
        thumbnailStore: HouseholdPulseThumbnailStore = .shared
    ) {
        self.store = store
        self.thumbnailStore = thumbnailStore
    }

    /// Install ActivityKit push-to-start and lifecycle observers at process launch (before
    /// `RootView.onAppear`) so iOS background wakes from push-to-start immediately capture tokens.
    func installBackgroundObservers() {
        guard !backgroundObserversInstalled else { return }
        backgroundObserversInstalled = true

        pushToStartTask = Task {
            await Self.observePushToStartTokens { [weak self] tokenHex in
                Task { @MainActor [weak self] in
                    self?.handlePushToStartToken(tokenHex)
                }
            }
        }

        activityUpdatesTask = Task {
            // Enumerate any Activity already running when the process launched.
            for existing in await Self.runningActivities() {
                await MainActor.run {
                    self.attachActivityObserver(
                        activityID: existing.id, sessionID: existing.sessionID)
                }
            }
            await Self.observeActivityUpdates { [weak self] activityID, sessionID in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    let pushStarted = !self.locallyStartedSessions.contains(sessionID)
                    self.attachActivityObserver(activityID: activityID, sessionID: sessionID)
                    if pushStarted {
                        // A push-to-start wake gives brief background runtime to cache thumbnails.
                        self.refresh()
                    }
                }
            }
        }
    }

    func start(model: AppModel, foreground: Bool) {
        installBackgroundObservers()
        self.model = model
        self.foreground = foreground
        if !observing {
            observing = true
            armObservation()
        }
        flushPendingRegistrations()
        refresh()
    }

    func setForeground(_ foreground: Bool) {
        self.foreground = foreground
        synchronizeSession()
        guard foreground, clearing == nil else { return }
        registrationRetryAttempt = 0
        registrationRetryTask?.cancel()
        registrationRetryTask = nil
        flushPendingRegistrations()
        if let pending = pendingDeliverySnapshot, model?.phase == .signedIn {
            pendingDeliverySnapshot = nil
            scheduleReconcile(pending)
        }
        refresh()
    }

    /// Called by `AppModel.signOut()` while credentials are still valid so the server removes
    /// this install's ActivityKit tokens before session revocation. Retains `pendingPushToStartToken`
    /// because ActivityKit does not re-emit the install's push-to-start token on re-login in the
    /// same process.
    func stop(client: CubbyClient) async {
        registrationFlushTask?.cancel()
        registrationFlushTask = nil
        registrationRetryTask?.cancel()
        registrationRetryTask = nil
        registrationRetryAttempt = 0
        lastRegisteredPushToStartToken = nil
        registry.signedOut()
        lastActiveSemanticState = nil
        dismissedSemanticState = nil
        preSignOutCleared = true
        for active in await Self.runningActivities() {
            registry.discard(active.id)
            await DeliveryActivityAttributes.end(active.id)
        }
        _ = try? await client.clearDeliveryLiveActivity()
    }

    /// Activation and Today's refreshes. Unforced reads wait five minutes; forced reads ten seconds.
    func refresh() {
        synchronizeSession()
        guard let model, model.phase == .signedIn, refreshing == nil, clearing == nil else { return }
        let beganAt = Date.now
        guard beganAt.timeIntervalSince(lastRead) >= 10 else { return }
        lastRead = beganAt
        let client = model.client
        let session = model.sessionGeneration
        let readStartedAt = ContinuousClock.now
        refreshing = Task {
            defer { if self.session == session { refreshing = nil } }
            let result: Result<HouseholdPulse, any Error>
            do {
                result = .success(try await client.householdPulse(.init()))
            } catch {
                if error.isCancellation { return }
                result = .failure(error)
            }
            guard isCurrent(session) else { return }
            await apply(
                result, now: .now, readStartedAt: readStartedAt, session: session, reportErrors: true)
        }
    }

    /// Shares the pulse read that began with Today's batch.
    func ingest(
        _ result: Result<HouseholdPulse, any Error>, now: Date,
        readStartedAt: ContinuousClock.Instant
    ) async {
        synchronizeSession()
        guard let model, model.phase == .signedIn else { return }
        let session = model.sessionGeneration
        await clearing?.value
        guard isCurrent(session) else { return }
        lastRead = max(lastRead, now)
        await apply(result, now: now, readStartedAt: readStartedAt, session: session, reportErrors: false)
    }

    private func handlePushToStartToken(_ tokenHex: String) {
        pendingPushToStartToken = tokenHex
        flushNewRegistration()
    }

    private func handleActivityToken(_ tokenHex: String, activityID: String) {
        registry.recordToken(tokenHex, for: activityID)
        flushNewRegistration()
    }

    private func handleActivityEnded(activityID: String, sessionID: String, dismissed: Bool) {
        activityObserverTasks.removeValue(forKey: activityID)?.cancel()
        locallyStartedSessions.remove(sessionID)
        if registry.end(activityID, dismissed: dismissed) {
            dismissedSemanticState = lastActiveSemanticState
        }
        if registry.hasPendingAmbiguousDismissal, let session = model?.sessionGeneration {
            Task { [weak self] in
                _ = await self?.settlePrimaryActivity(session: session)
            }
        }
        flushNewRegistration()
    }

    private func attachActivityObserver(activityID: String, sessionID: String) {
        guard registry.attach(activityID: activityID, sessionID: sessionID),
            activityObserverTasks[activityID] == nil
        else { return }
        activityObserverTasks[activityID] = Task {
            await Self.observeActivityLifecycle(
                activityID: activityID,
                onToken: { [weak self] tokenHex in
                    Task { @MainActor [weak self] in
                        self?.handleActivityToken(tokenHex, activityID: activityID)
                    }
                },
                onEnded: { [weak self] dismissed in
                    Task { @MainActor [weak self] in
                        self?.handleActivityEnded(
                            activityID: activityID, sessionID: sessionID, dismissed: dismissed)
                    }
                }
            )
        }
    }

    /// The one Activity deliveries may occupy. Any other running Activity is retired before it
    /// ends, and whatever that changes for the server is sent at once.
    private func settlePrimaryActivity(session: Int) async -> RunningActivity? {
        while true {
            let attached = registry.attachedActivityIDs
            let readEpoch = registry.dismissalEpoch
            let running = await Self.runningActivities()
            guard isCurrent(session) else { return nil }
            // Discard a stale ActivityKit snapshot taken before a newer dismissal epoch and re-read.
            if readEpoch < registry.dismissalEpoch {
                continue
            }
            let reported = registry.pendingReport
            let wasDismissed = registry.hasPendingDismissal
            let wasAmbiguous = registry.hasPendingAmbiguousDismissal
            let primaryID = registry.settle(
                running: running.map { ($0.id, $0.sessionID) },
                attachedBefore: attached, readEpoch: readEpoch)
            let primary = running.first { $0.id == primaryID }
            if let primary {
                attachActivityObserver(activityID: primary.id, sessionID: primary.sessionID)
            }
            if !wasDismissed, registry.hasPendingDismissal {
                dismissedSemanticState = lastActiveSemanticState
            }
            if registry.pendingReport != reported
                || (wasAmbiguous && !registry.hasPendingAmbiguousDismissal)
            {
                flushNewRegistration()
            }
            for duplicate in running where duplicate.id != primaryID {
                await DeliveryActivityAttributes.end(duplicate.id)
            }
            return primary
        }
    }

    private static var currentApnsEnvironment: ApnsEnvironment {
        #if DEBUG
            return .development
        #else
            return .production
        #endif
    }

    /// Registers a new token or dismissal at once instead of waiting out an earlier retry.
    private func flushNewRegistration() {
        registrationRetryAttempt = 0
        registrationRetryTask?.cancel()
        registrationRetryTask = nil
        flushPendingRegistrations()
    }

    /// The next request the server needs, or `nil` when it is up to date. An ended session goes
    /// out alone: a start token beside it could start an Activity before the report that follows.
    /// Holds all registrations while an ambiguous dismissal awaits settlement.
    private var pendingRegistration: PendingRegistration? {
        if registry.hasPendingAmbiguousDismissal { return nil }
        let report = registry.pendingReport
        if case .ended = report { return PendingRegistration(pushToStartToken: nil, report: report) }
        let start = pendingPushToStartToken == lastRegisteredPushToStartToken ? nil : pendingPushToStartToken
        return start == nil && report == nil
            ? nil : PendingRegistration(pushToStartToken: start, report: report)
    }

    private func flushPendingRegistrations() {
        guard let model, clearing == nil, let attempt = pendingRegistration else { return }

        // On a cold background push-to-start wake (before SwiftUI attaches a foreground scene),
        // restore Keychain credentials so the new Activity update token registers immediately.
        if model.phase == .restoring {
            if backgroundRestoreTask == nil {
                backgroundRestoreTask = Task { [weak self, weak model] in
                    defer { self?.backgroundRestoreTask = nil }
                    guard let model else { return }
                    await HealthSyncCoordinator.shared.restoreLaunchSession(model)
                    self?.flushPendingRegistrations()
                }
            }
            return
        }
        guard model.phase == .signedIn else { return }
        guard registrationFlushTask == nil else { return }

        let client = model.client
        let session = model.sessionGeneration
        registrationFlushTask = Task {
            var succeeded = false
            defer {
                // Whoever cancels this task clears the slot, which may already hold a newer flush.
                if !Task.isCancelled { registrationFlushTask = nil }
                if isCurrent(session) {
                    // After a failure only something newer goes out now; the rest waits for its retry.
                    if succeeded || pendingRegistration != attempt { flushPendingRegistrations() }
                }
            }
            do {
                try await Self.send(attempt, client: client)
                guard isCurrent(session) else { return }
                if let start = attempt.pushToStartToken { lastRegisteredPushToStartToken = start }
                if let report = attempt.report { registry.acknowledge(report) }
                registrationRetryAttempt = 0
                registrationRetryTask?.cancel()
                registrationRetryTask = nil
                succeeded = true
            } catch {
                if !error.isCancellation {
                    Diagnostics.report(error, context: "shipments.liveActivity.register")
                    scheduleRegistrationRetry(session: session)
                }
            }
        }
    }

    private static func send(_ attempt: PendingRegistration, client: CubbyClient) async throws {
        var activityToken = NativeField<String?>.absent
        var activitySessionID = NativeField<String?>.absent
        var dismissedSessionID: String?
        switch attempt.report {
        case .ended(let sessionID):
            // Registers rather than clears: this retires the session even when the server has no
            // registration for the install yet.
            activityToken = .value(nil)
            activitySessionID = .value(sessionID)
        case .active(let registration):
            activityToken = .value(registration.token)
            activitySessionID = .value(registration.sessionID)
        case .dismissed(let sessionID): dismissedSessionID = sessionID
        case nil: break
        }
        _ = try await client.registerDeliveryLiveActivity(
            DeliveryLiveActivityRegisterInput(
                pushToStartToken: attempt.pushToStartToken,
                activityToken: activityToken,
                activitySessionId: activitySessionID,
                dismissedSessionId: dismissedSessionID,
                environment: currentApnsEnvironment,
                appIdentity: AppleAppIdentity.current == .development ? .development : .production))
    }

    private func scheduleRegistrationRetry(session: Int) {
        let backoffSeconds: [UInt64] = [5, 15, 60, 300]
        guard registrationRetryAttempt < backoffSeconds.count else { return }
        let delay = backoffSeconds[registrationRetryAttempt]
        registrationRetryAttempt += 1
        registrationRetryTask?.cancel()
        registrationRetryTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard let self, self.isCurrent(session) else { return }
            self.registrationRetryTask = nil
            self.flushPendingRegistrations()
        }
    }

    private func armObservation() {
        withObservationTracking {
            _ = model?.phase
            _ = model?.sessionGeneration
        } onChange: { [weak self] in
            Task { @MainActor [weak self] in
                guard let self else { return }
                armObservation()
                synchronizeSession()
                flushPendingRegistrations()
                refresh()
            }
        }
    }

    private func isCurrent(_ session: Int) -> Bool {
        !Task.isCancelled && model?.phase == .signedIn && model?.sessionGeneration == session
    }

    private func synchronizeSession() {
        guard let model, session != model.sessionGeneration else { return }
        if session == nil, model.phase == .restoring { return }
        let previousSession = session
        let generation = model.sessionGeneration
        session = generation
        // A cold launch can reuse yesterday's snapshot for the verified owner.
        if previousSession == nil, model.phase == .signedIn,
            UserDefaults.standard.string(forKey: Self.ownerKey) == owner(for: model)
        {
            return
        }
        UserDefaults.standard.removeObject(forKey: Self.ownerKey)
        let previousClear = clearing
        let read = refreshing
        let apply = applying
        let reconcile = reconciling
        let flush = registrationFlushTask
        read?.cancel()
        apply?.cancel()
        reconcile?.cancel()
        flush?.cancel()
        refreshing = nil
        applying = nil
        reconciling = nil
        registrationFlushTask = nil
        registrationRetryTask?.cancel()
        registrationRetryTask = nil
        registrationRetryAttempt = 0
        pendingDeliverySnapshot = nil
        queuedSnapshot = nil
        lastRegisteredPushToStartToken = nil
        registry.signedOut()
        lastActiveSemanticState = nil
        dismissedSemanticState = nil
        startBackoff.succeeded()
        lastRead = .distantPast
        latestAppliedRead = nil
        let alreadyCleared = preSignOutCleared
        preSignOutCleared = false
        let clearClient = previousSession != nil && !alreadyCleared ? model.client : nil
        clearing = Task {
            await previousClear?.value
            await read?.value
            await apply?.value
            await reconcile?.value
            await flush?.value
            await Self.saveSnapshot(nil, to: store)
            await Self.saveThumbnails([:], to: thumbnailStore)
            await Self.reloadWidget()
            for active in await Self.runningActivities() {
                registry.discard(active.id)
                await DeliveryActivityAttributes.end(active.id)
            }
            if let clearClient {
                _ = try? await clearClient.clearDeliveryLiveActivity()
            }
            if self.session == generation {
                clearing = nil
                flushPendingRegistrations()
                refresh()
            }
        }
    }

    private func apply(
        _ result: Result<HouseholdPulse, any Error>,
        now: Date, readStartedAt: ContinuousClock.Instant, session: Int, reportErrors: Bool
    ) async {
        let earlier = applying
        let task = Task {
            await earlier?.value
            guard isCurrent(session),
                latestAppliedRead.map({ $0 <= readStartedAt }) ?? true
            else { return }
            latestAppliedRead = readStartedAt
            let previous = await Self.loadSnapshot(from: store)
            guard isCurrent(session) else { return }
            let outcome = HouseholdPulseRefresh.resolve(result, previous: previous, now: now)
            if reportErrors, case .failed = outcome, case .failure(let error) = result {
                Diagnostics.report(error, context: "observability.householdPulse")
            }
            if let snapshot = outcome.snapshot, snapshot != previous {
                await Self.saveSnapshot(snapshot, to: store)
                await Self.reloadWidget()
            }
            guard isCurrent(session) else { return }
            if outcome.snapshot != nil, let model {
                UserDefaults.standard.set(owner(for: model), forKey: Self.ownerKey)
            }
            if case .fresh(let snapshot) = outcome { scheduleReconcile(snapshot) }
        }
        applying = task
        await task.value
        if applying == task { applying = nil }
    }

    private func owner(for model: AppModel) -> String {
        "\(model.baseURL.absoluteString)|\(model.workOwner.draftNamespace)"
    }

    /// Reconciles `snapshot` after any pass already running; a newer snapshot replaces one still
    /// waiting, so a burst costs one extra pass at most.
    private func scheduleReconcile(_ snapshot: HouseholdPulseSnapshot) {
        guard let session = model?.sessionGeneration, isCurrent(session) else { return }
        queuedSnapshot = snapshot
        guard reconciling == nil else { return }
        reconciling = Task {
            while isCurrent(session), let next = queuedSnapshot {
                queuedSnapshot = nil
                await reconcileDeliveries(next, session: session)
            }
            if self.session == session { reconciling = nil }
        }
    }

    private func reconcileDeliveries(_ snapshot: HouseholdPulseSnapshot, session: Int) async {
        let primary = await settlePrimaryActivity(session: session)
        guard isCurrent(session) else { return }
        if let primary {
            lastActiveSemanticState = primary.state.semanticCopy
        }
        let now = Date.now
        let plan = DeliveryActivityPlan.plan(for: snapshot, hasRunningActivity: primary != nil, now: now)

        switch plan {
        case .none:
            pendingDeliverySnapshot = nil
            await Self.clearThumbnailsIfNeeded(in: thumbnailStore)
        case .endImmediate:
            pendingDeliverySnapshot = nil
            if let primary {
                registry.retire(activityID: primary.id, sessionID: primary.sessionID)
                flushNewRegistration()
                await DeliveryActivityAttributes.end(primary.id)
            }
            await Self.clearThumbnailsIfNeeded(in: thumbnailStore)
        case .endDelivered(let summary):
            pendingDeliverySnapshot = nil
            let cached = await Self.syncThumbnails(for: summary.items, store: thumbnailStore)
            guard isCurrent(session) else { return }
            if cached.changed { await Self.reloadWidget() }
            guard isCurrent(session) else { return }
            if let primary {
                let state = DeliveryActivityAttributes.ContentState(
                    summary, thumbnailKeys: cached.keys, now: now)
                registry.retire(activityID: primary.id, sessionID: primary.sessionID)
                flushNewRegistration()
                // A delivered summary stays on the Lock Screen briefly; cleared deliveries leave at once.
                await DeliveryActivityAttributes.end(
                    primary.id, state: state, until: state.dismissalDate(at: .now))
            }
        case .update(let summary):
            pendingDeliverySnapshot = nil
            let cached = await Self.syncThumbnails(for: summary.items, store: thumbnailStore)
            guard isCurrent(session) else { return }
            if cached.changed { await Self.reloadWidget() }
            guard isCurrent(session) else { return }
            if let primary {
                let state = DeliveryActivityAttributes.ContentState(
                    summary, thumbnailKeys: cached.keys, now: now)
                lastActiveSemanticState = state.semanticCopy
                if primary.state != state {
                    await DeliveryActivityAttributes.update(
                        primary.id, state: state, staleDate: Date.now.addingTimeInterval(4 * 60 * 60))
                }
            }
        case .start(let summary):
            let cached = await Self.syncThumbnails(for: summary.items, store: thumbnailStore)
            guard isCurrent(session) else { return }
            if cached.changed { await Self.reloadWidget() }
            guard isCurrent(session) else { return }
            let state = DeliveryActivityAttributes.ContentState(
                summary, thumbnailKeys: cached.keys, now: now)
            // Respect user dismissal until the semantic delivery state actually changes.
            if let dismissed = dismissedSemanticState {
                if dismissed == state.semanticCopy {
                    pendingDeliverySnapshot = nil
                    return
                }
                dismissedSemanticState = nil
            }
            // Re-check in case an APNs push-to-start Activity arrived while thumbnails downloaded.
            if let existing = await settlePrimaryActivity(session: session) {
                guard isCurrent(session) else { return }
                pendingDeliverySnapshot = nil
                lastActiveSemanticState = state.semanticCopy
                if existing.state != state {
                    await DeliveryActivityAttributes.update(
                        existing.id, state: state, staleDate: Date.now.addingTimeInterval(4 * 60 * 60))
                }
                return
            }
            guard isCurrent(session) else { return }
            // Activity.request requires an active scene (`visibility` otherwise), and a refused
            // start waits out its backoff; either way the next foregrounding retries.
            guard foreground, LiveActivityRequestPolicy.canRequest, startBackoff.allows(at: now) else {
                pendingDeliverySnapshot = snapshot
                return
            }
            pendingDeliverySnapshot = nil
            let sessionID = UUID().uuidString
            locallyStartedSessions.insert(sessionID)
            let outcome = await Self.startActivity(sessionID: sessionID, state: state, now: now)
            guard isCurrent(session) else {
                if case .started(let id) = outcome {
                    registry.discard(id)
                    await DeliveryActivityAttributes.end(id)
                }
                return
            }
            switch outcome {
            case .started(let id):
                startBackoff.succeeded()
                lastActiveSemanticState = state.semanticCopy
                attachActivityObserver(activityID: id, sessionID: sessionID)
            case .disabled:
                locallyStartedSessions.remove(sessionID)
            case .refused:
                locallyStartedSessions.remove(sessionID)
                startBackoff.refused(at: .now)
                pendingDeliverySnapshot = snapshot
            case .failed(let error):
                locallyStartedSessions.remove(sessionID)
                startBackoff.refused(at: .now)
                Diagnostics.report(error, context: "shipments.liveActivity.start")
            }
        }
    }

    /// WidgetKit's reload is an XPC round trip; it never waits on the main actor.
    @concurrent private static func reloadWidget() async {
        WidgetCenter.shared.reloadTimelines(ofKind: HouseholdPulseSnapshot.widgetKind)
    }

    /// ActivityKit's synchronous XPC calls (`activities`, `areActivitiesEnabled`, `request`) and
    /// Keychain IPC run off the main actor so a slow daemon reply never blocks the UI thread.
    @concurrent private static func loadSnapshot(
        from store: HouseholdPulseSnapshotStore
    ) async -> HouseholdPulseSnapshot? {
        store.load()
    }

    @concurrent private static func saveSnapshot(
        _ snapshot: HouseholdPulseSnapshot?, to store: HouseholdPulseSnapshotStore
    ) async {
        store.save(snapshot)
    }

    @concurrent private static func saveThumbnails(
        _ thumbnails: [String: Data], to store: HouseholdPulseThumbnailStore
    ) async {
        store.save(thumbnails)
    }

    @concurrent private static func clearThumbnailsIfNeeded(
        in store: HouseholdPulseThumbnailStore
    ) async {
        if !store.load().isEmpty { store.save([:]) }
    }

    /// Keeps cached 88px thumbnails for the visible delivery items in `store`, keyed by
    /// shipment shortcode + cover URL identity so cover edits or removals invalidate stale bytes
    /// and prune shipments no longer shown.
    @concurrent static func syncThumbnails(
        for items: [HouseholdPulseSnapshot.Delivery],
        store: HouseholdPulseThumbnailStore,
        fetch: @Sendable (URL) async -> Data? = HouseholdPulseCoordinator.fetchThumbnailData
    ) async -> (keys: [String: String], changed: Bool) {
        let existing = store.load()
        var next: [String: Data] = [:]
        var keysByShipment: [String: String] = [:]
        for item in items {
            if Task.isCancelled { return ([:], false) }
            guard let raw = item.resolvedThumbnailURL, !raw.isEmpty,
                let url = URL(string: raw),
                let cacheKey = item.thumbnailKey
            else { continue }
            if let cached = existing[cacheKey], !cached.isEmpty {
                next[cacheKey] = cached
                keysByShipment[item.shipmentShortcode] = cacheKey
                continue
            }
            if let data = await fetch(url), !data.isEmpty {
                next[cacheKey] = data
                keysByShipment[item.shipmentShortcode] = cacheKey
            }
        }
        guard !Task.isCancelled else { return ([:], false) }
        let changed = next != existing
        if changed, !store.save(next) {
            // If Keychain refused the write, report once and do not advertise unread keys.
            Diagnostics.report(
                NSError(
                    domain: "Cubby.LiveActivity", code: 1,
                    userInfo: [
                        NSLocalizedDescriptionKey: "Failed to persist delivery thumbnails to shared Keychain."
                    ]),
                context: "shipments.liveActivity.thumbnails")
            return ([:], false)
        }
        return (keysByShipment, changed)
    }

    /// Fetches the public cover image (Cloudflare-transformed rung first, canonical URL fallback)
    /// and downscales it via ImageIO to ~88px for Keychain widget sharing.
    nonisolated private static func fetchThumbnailData(from url: URL) async -> Data? {
        let transformed = ImageTransform.transformed(url, renderedWidth: 44)
        let candidates = transformed == url ? [url] : [transformed, url]
        for candidate in candidates {
            var request = URLRequest(url: candidate)
            request.timeoutInterval = 8
            guard let (data, response) = try? await URLSession.shared.data(for: request),
                let http = response as? HTTPURLResponse,
                (200..<300).contains(http.statusCode),
                let encoded = encodeThumbnailJPEG(from: data)
            else { continue }
            return encoded
        }
        return nil
    }

    nonisolated static func encodeThumbnailJPEG(from data: Data, maxPixelSize: Int = 88) -> Data? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
        ]
        guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
        else { return nil }
        let alpha = cgImage.alphaInfo
        let hasAlpha =
            alpha == .first || alpha == .last || alpha == .premultipliedFirst
            || alpha == .premultipliedLast
        if hasAlpha, let png = UIImage(cgImage: cgImage).pngData() {
            return png
        }
        return UIImage(cgImage: cgImage).jpegData(compressionQuality: 0.72)
    }

    private nonisolated struct RunningActivity: Sendable {
        let id: String
        let sessionID: String
        let state: DeliveryActivityAttributes.ContentState
    }

    private struct PendingRegistration: Equatable {
        let pushToStartToken: String?
        let report: DeliveryActivityRegistry.Report?
    }

    // ActivityKit's Activity handles are not Sendable. Resolve each handle in the concurrent
    // operation instead of sending an actor-owned handle across executors.
    @concurrent private static func runningActivities() async -> [RunningActivity] {
        Activity<DeliveryActivityAttributes>.activities
            .filter { $0.activityState == .active || $0.activityState == .stale }
            .map { .init(id: $0.id, sessionID: $0.attributes.sessionID, state: $0.content.state) }
    }

    @concurrent private static func observePushToStartTokens(
        onToken: @Sendable @escaping (String) -> Void
    ) async {
        if let existing = Activity<DeliveryActivityAttributes>.pushToStartToken {
            onToken(existing.map { String(format: "%02x", $0) }.joined())
        }
        for await token in Activity<DeliveryActivityAttributes>.pushToStartTokenUpdates {
            guard !Task.isCancelled else { break }
            onToken(token.map { String(format: "%02x", $0) }.joined())
        }
    }

    @concurrent private static func observeActivityUpdates(
        onActivity: @Sendable @escaping (_ activityID: String, _ sessionID: String) -> Void
    ) async {
        for await activity in Activity<DeliveryActivityAttributes>.activityUpdates {
            guard !Task.isCancelled else { break }
            if activity.activityState == .active || activity.activityState == .stale {
                onActivity(activity.id, activity.attributes.sessionID)
            }
        }
    }

    @concurrent private static func observeActivityLifecycle(
        activityID: String,
        onToken: @Sendable @escaping (String) -> Void,
        onEnded: @Sendable @escaping (_ dismissed: Bool) -> Void
    ) async {
        await withTaskGroup(of: Void.self) { group in
            group.addTask {
                await observeActivityTokens(activityID: activityID, onToken: onToken)
            }
            // The token stream can finish first; only the state stream reports a dismissal.
            await observeActivityState(activityID: activityID, onEnded: onEnded)
            group.cancelAll()
        }
    }

    @concurrent private static func observeActivityTokens(
        activityID: String,
        onToken: @Sendable @escaping (String) -> Void
    ) async {
        guard
            let activity = Activity<DeliveryActivityAttributes>.activities.first(where: {
                $0.id == activityID
            })
        else { return }
        if (activity.activityState == .active || activity.activityState == .stale),
            let existingToken = activity.pushToken
        {
            onToken(existingToken.map { String(format: "%02x", $0) }.joined())
        }
        for await token in activity.pushTokenUpdates {
            guard !Task.isCancelled else { break }
            guard activity.activityState == .active || activity.activityState == .stale else {
                break
            }
            onToken(token.map { String(format: "%02x", $0) }.joined())
        }
    }

    @concurrent private static func observeActivityState(
        activityID: String,
        onEnded: @Sendable @escaping (_ dismissed: Bool) -> Void
    ) async {
        guard
            let activity = Activity<DeliveryActivityAttributes>.activities.first(where: {
                $0.id == activityID
            })
        else {
            // Already gone from ActivityKit, so no state update will ever report its end.
            onEnded(false)
            return
        }
        for await state in activity.activityStateUpdates {
            guard !Task.isCancelled else { break }
            if state == .dismissed || state == .ended {
                onEnded(state == .dismissed)
                break
            }
        }
    }

    /// Starts the consolidated delivery Activity off the main actor with `pushType: .token` so
    /// APNs can deliver background updates and ends. Quota and visibility refusals come back as
    /// `.refused` (the caller backs off), never as reportable failures.
    @concurrent static func startActivity(
        sessionID: String = UUID().uuidString,
        state: DeliveryActivityAttributes.ContentState, now: Date,
        areEnabled: @Sendable () -> Bool = { ActivityAuthorizationInfo().areActivitiesEnabled },
        request: (@Sendable (DeliveryActivityAttributes.ContentState, Date) throws -> String)? = nil
    ) async -> LiveActivityStartOutcome {
        LiveActivityStartOutcome.run(areEnabled: areEnabled()) {
            if let request {
                return try request(state, now)
            }
            return try Activity.request(
                attributes: DeliveryActivityAttributes(sessionID: sessionID),
                content: ActivityContent(
                    state: state, staleDate: now.addingTimeInterval(4 * 60 * 60)),
                pushType: .token
            ).id
        }
    }
}

/// Which delivery Activity this device shows and what the server still needs to hear about it.
///
/// ActivityKit events arrive late and out of order, and a push-started Activity can briefly
/// coexist with a local one. Every event updates this value, and `pendingReport` compares the
/// result with what the server acknowledged. Only the active Activity is ever registered.
///
/// Every session that ends is reported, either as ended or as dismissed, and stays pending until
/// acknowledged. Ended sessions go first, so the server has retired a session before it hears
/// about its successor and can ignore anything that session sent late.
nonisolated struct DeliveryActivityRegistry {
    struct Registration: Equatable {
        let sessionID: String
        let token: String
    }

    enum Report: Equatable {
        case ended(sessionID: String)
        case active(Registration)
        case dismissed(sessionID: String)
    }

    private struct Entry {
        let activityID: String
        let sessionID: String
        var token: String?
    }

    /// Live Activities in the order they were seen. Each keeps its latest token because ActivityKit
    /// does not emit it again when that Activity later becomes the active one.
    private var live: [Entry] = []
    /// Activities ActivityKit no longer lists but whose end event is still due. The event decides
    /// whether the member dismissed them, unless another Activity attaches first and retires them.
    private var vanished: [Entry] = []
    /// Activities that ended, so a late event cannot bring one back.
    private var retired: Set<String> = []
    private var acknowledged: Registration?
    private var endedSessionIDs: [String] = []
    private var dismissedSessionID: String?
    /// A dismissal observed while another entry was still in `live`. Held out of `endedSessionIDs`
    /// until settlement confirms whether those other entries are actually running (demotes to
    /// `.ended`) or had already vanished (promotes to `.dismissed`).
    private var pendingAmbiguousDismissal: String?
    /// Incremented whenever an ambiguous dismissal is recorded so reads started earlier cannot
    /// demote it based on a stale ActivityKit snapshot.
    private(set) var dismissalEpoch: UInt64 = 0
    private(set) var activeActivityID: String?

    private var active: Entry? { live.first { $0.activityID == activeActivityID } }
    var attachedActivityIDs: Set<String> { Set(live.map(\.activityID)) }
    var hasPendingDismissal: Bool { dismissedSessionID != nil }
    var hasPendingAmbiguousDismissal: Bool { pendingAmbiguousDismissal != nil }

    /// The one thing to tell the server next. A pending dismissal never travels with a token, and
    /// an ambiguous dismissal holds back reports until settlement confirms what is still running.
    var pendingReport: Report? {
        if pendingAmbiguousDismissal != nil { return nil }
        if let ended = endedSessionIDs.first { return .ended(sessionID: ended) }
        if let active, let token = active.token {
            let registration = Registration(sessionID: active.sessionID, token: token)
            return registration == acknowledged ? nil : .active(registration)
        }
        return dismissedSessionID.map { .dismissed(sessionID: $0) }
    }

    /// Returns `false` for an Activity that already ended.
    @discardableResult
    mutating func attach(activityID: String, sessionID: String) -> Bool {
        guard !retired.contains(activityID),
            !vanished.contains(where: { $0.activityID == activityID })
        else { return false }
        if !live.contains(where: { $0.activityID == activityID }) {
            live.append(Entry(activityID: activityID, sessionID: sessionID))
            demoteAmbiguousDismissal()
            for entry in vanished {
                retire(activityID: entry.activityID, sessionID: entry.sessionID)
            }
        }
        if active == nil { activeActivityID = activityID }
        return true
    }

    mutating func recordToken(_ token: String, for activityID: String) {
        guard let index = live.firstIndex(where: { $0.activityID == activityID }) else { return }
        live[index].token = token
        if activityID == activeActivityID { supersedeDismissal() }
    }

    /// Reconciles with the Activities ActivityKit lists. Keeps the active one if it still runs,
    /// otherwise adopts the first that does, and retires every other Activity, listed or not.
    /// Returns the survivor's id. Retiring any forgets the acknowledgement so the survivor's token
    /// is registered again.
    ///
    /// `attachedBefore` holds the Activities attached before `running` was read; one attached since
    /// is missing from the list only because the list is older.
    mutating func settle(
        running: [(activityID: String, sessionID: String)],
        attachedBefore: Set<String>? = nil,
        readEpoch: UInt64? = nil
    ) -> String? {
        // Discard any snapshot started before the latest ambiguous dismissal so stale reads
        // cannot mutate live/vanished/dismissed state before a fresh read runs.
        if let readEpoch, readEpoch < dismissalEpoch {
            return activeActivityID
        }
        let candidates = running.filter { !retired.contains($0.activityID) }
        let listed = Set(candidates.map(\.activityID))
        let known = attachedBefore ?? attachedActivityIDs
        let missing = live.filter {
            known.contains($0.activityID) && !listed.contains($0.activityID)
        }
        guard
            let survivor = candidates.first(where: { $0.activityID == activeActivityID })
                ?? candidates.first
        else {
            // Capture before bulk removal so promoting another missing entry never clears it.
            let candidate = pendingAmbiguousDismissal
            pendingAmbiguousDismissal = nil
            for entry in missing { remove(entry.activityID) }
            if live.isEmpty {
                if let candidate {
                    for entry in missing {
                        retire(activityID: entry.activityID, sessionID: entry.sessionID)
                    }
                    supersedeDismissal()
                    dismissedSessionID = candidate
                } else {
                    // Nothing replaced them, so their end events may still turn out to be a dismissal.
                    vanished += missing
                }
            } else {
                if let candidate { endedSessionIDs.append(candidate) }
                for entry in missing {
                    retire(activityID: entry.activityID, sessionID: entry.sessionID)
                }
            }
            return nil
        }
        demoteAmbiguousDismissal()
        attach(activityID: survivor.activityID, sessionID: survivor.sessionID)
        activate(survivor.activityID)
        let others =
            candidates.filter { $0.activityID != survivor.activityID }
            + missing.map { ($0.activityID, $0.sessionID) }
        for other in others {
            retire(activityID: other.activityID, sessionID: other.sessionID)
            acknowledged = nil
        }
        return survivor.activityID
    }

    /// Call before the app itself ends an Activity, so its end is never read as a dismissal.
    mutating func retire(activityID: String, sessionID: String) {
        guard !retired.contains(activityID) else { return }
        discard(activityID)
        endedSessionIDs.append(sessionID)
    }

    /// Forgets an Activity without reporting it, for a sign-out that deletes the registration.
    mutating func discard(_ activityID: String) {
        retired.insert(activityID)
        vanished.removeAll { $0.activityID == activityID }
        remove(activityID)
    }

    /// Records an end reported by ActivityKit. Returns `true` when the member dismissed the last
    /// delivery Activity; dismissing one of several leaves the other active.
    mutating func end(_ activityID: String, dismissed: Bool) -> Bool {
        guard let entry = (live + vanished).first(where: { $0.activityID == activityID }) else {
            return false
        }
        discard(activityID)
        guard dismissed, live.isEmpty else {
            if dismissed {
                // Defer sending `.ended` until settlement confirms another Activity is truly live.
                demoteAmbiguousDismissal()
                pendingAmbiguousDismissal = entry.sessionID
                dismissalEpoch &+= 1
                return false
            }
            endedSessionIDs.append(entry.sessionID)
            if live.isEmpty, let candidate = pendingAmbiguousDismissal {
                pendingAmbiguousDismissal = nil
                supersedeDismissal()
                dismissedSessionID = candidate
                return true
            }
            return false
        }
        demoteAmbiguousDismissal()
        supersedeDismissal()
        dismissedSessionID = entry.sessionID
        return true
    }

    /// Records that the server accepted `report`. A token whose Activity ended while it was in
    /// flight is not recorded; that session's own end is already pending.
    mutating func acknowledge(_ report: Report) {
        switch report {
        case .ended(let sessionID):
            endedSessionIDs.removeAll { $0 == sessionID }
        case .active(let registration):
            if live.contains(where: { $0.sessionID == registration.sessionID }) {
                acknowledged = registration
            }
        case .dismissed(let sessionID):
            if dismissedSessionID == sessionID { dismissedSessionID = nil }
        }
    }

    /// Forgets everything known about the previous member's Activities and registrations.
    mutating func signedOut() {
        for entry in live + vanished { discard(entry.activityID) }
        acknowledged = nil
        endedSessionIDs = []
        dismissedSessionID = nil
        pendingAmbiguousDismissal = nil
    }

    private mutating func demoteAmbiguousDismissal() {
        guard let candidate = pendingAmbiguousDismissal else { return }
        pendingAmbiguousDismissal = nil
        endedSessionIDs.append(candidate)
    }

    private mutating func activate(_ activityID: String) {
        activeActivityID = activityID
        if active?.token != nil { supersedeDismissal() }
    }

    private mutating func remove(_ activityID: String) {
        guard let index = live.firstIndex(where: { $0.activityID == activityID }) else { return }
        let entry = live.remove(at: index)
        if acknowledged?.sessionID == entry.sessionID { acknowledged = nil }
        guard activityID == activeActivityID else { return }
        activeActivityID = nil
        if let next = live.first { activate(next.activityID) }
    }

    /// A newer Activity makes an unsent dismissal moot, but its session is still over.
    private mutating func supersedeDismissal() {
        guard let sessionID = dismissedSessionID else { return }
        dismissedSessionID = nil
        endedSessionIDs.append(sessionID)
    }
}

nonisolated extension DeliveryActivityAttributes.ContentState {
    private static let maxActivityKitBytes = 3800

    /// Semantic state without freshness timestamp for dismissal and deduplication comparisons.
    var semanticCopy: Self {
        Self(
            items: items,
            totalCount: totalCount,
            outForDeliveryCount: outForDeliveryCount,
            deliveredCount: deliveredCount,
            delayedCount: delayedCount,
            allDelivered: allDelivered,
            updatedAtEpoch: nil)
    }

    private func replacingItems(_ nextItems: [DeliveryActivityAttributes.Item]) -> Self {
        Self(
            items: nextItems,
            totalCount: totalCount,
            outForDeliveryCount: outForDeliveryCount,
            deliveredCount: deliveredCount,
            delayedCount: delayedCount,
            allDelivered: allDelivered,
            updatedAtEpoch: updatedAtEpoch)
    }

    /// Mirrors server `fitApnsPayload` so locally started or updated Activities never exceed
    /// ActivityKit's 4 KB ContentState ceiling.
    func fittedForActivityKit(maxBytes: Int = maxActivityKitBytes) -> Self {
        let encoder = JSONEncoder()
        let fits: (Self) -> Bool = { candidate in
            (try? encoder.encode(candidate).count) ?? 0 <= maxBytes
        }
        var state = self
        if fits(state) { return state }

        // Step 1: drop optional box contents lines.
        state = state.replacingItems(
            state.items.map { $0.trimmed(dropContents: true, maxLength: nil) })
        if fits(state) { return state }

        // Step 2: cap titles and subtitles cleanly.
        state = state.replacingItems(
            state.items.map { $0.trimmed(dropContents: true, maxLength: 60) })
        if fits(state) { return state }

        // Step 3: trim visible rows down to 1 if still over budget.
        while state.items.count > 1, !fits(state) {
            state = state.replacingItems(Array(state.items.dropLast()))
        }
        return state
    }

    init(_ summary: DeliveryActivityPlan.Summary, thumbnailKeys: [String: String], now: Date) {
        let ownRows: [DeliveryActivityAttributes.Item] = summary.items.map { item in
            var row = DeliveryActivityAttributes.Item(
                item, thumbnailKey: thumbnailKeys[item.shipmentShortcode], now: now)
            if summary.items.contains(where: { $0.id != item.id && $0.displayTitle == item.displayTitle }) {
                row.trackingSuffix = item.trackingSuffix
            }
            return row
        }
        let householdRows = summary.householdDelivered.map {
            DeliveryActivityAttributes.Item(household: $0)
        }
        // Preserve canonical Crisp Ledger order: out -> own delivered -> household delivered -> delayed -> due.
        let outAndDelivered = ownRows.filter { $0.outForDelivery == true || $0.delivered }
        let delayedAndDue = ownRows.filter { $0.outForDelivery != true && !$0.delivered }
        let combined = Array(
            (outAndDelivered + householdRows + delayedAndDue).prefix(DeliveryActivityPlan.maxVisible))
        self = Self(
            items: combined,
            totalCount: summary.totalCount,
            outForDeliveryCount: summary.outForDeliveryCount,
            deliveredCount: summary.deliveredCount,
            delayedCount: summary.delayedCount,
            allDelivered: summary.allDelivered,
            updatedAtEpoch: floor(now.timeIntervalSince1970)
        ).fittedForActivityKit()
    }
}

nonisolated extension DeliveryActivityAttributes.Item {
    func trimmed(dropContents: Bool, maxLength: Int?) -> Self {
        let nextTitle = maxLength.map { String(title.prefix($0)) } ?? title
        let nextSubtitle =
            maxLength.flatMap { limit in subtitle.map { String($0.prefix(limit)) } } ?? subtitle
        return Self(
            shipmentShortcode: shipmentShortcode,
            title: nextTitle,
            trackingSuffix: trackingSuffix,
            subtitle: nextSubtitle,
            statusText: statusText,
            statusPill: statusPill,
            statusTone: statusTone,
            carrierCode: carrierCode,
            delivered: delivered,
            outForDelivery: outForDelivery,
            delayed: delayed,
            anonymized: anonymized,
            contents: dropContents ? nil : contents,
            windowStartEpoch: windowStartEpoch,
            windowEndEpoch: windowEndEpoch,
            thumbnailKey: thumbnailKey,
            isLogoThumbnail: isLogoThumbnail,
            destination: destination)
    }

    private static func householdClock(_ date: Date?) -> String? {
        guard let date else { return nil }
        var style = Date.FormatStyle(date: .omitted, time: .shortened)  // display-format-ok: household clock
        style.timeZone = TimeZone(identifier: SharedConstants.householdTimeZoneIdentifier) ?? .current
        return date.formatted(style)
    }

    init(household item: HouseholdPulseSnapshot.HouseholdDelivery) {
        let clock = Self.householdClock(item.deliveredAt)
        let carrier = item.carrier?.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanCarrier = carrier?.isEmpty == false ? carrier : nil
        let subtitle = ["Delivered", cleanCarrier].compactMap { $0 }.joined(separator: " · ")
        self.init(
            shipmentShortcode: item.id,
            title: "Package for \(item.recipientFirstName)",
            trackingSuffix: nil,
            subtitle: subtitle,
            statusText: "Delivered",
            statusPill: clock ?? "Delivered",
            statusTone: "delivered",
            carrierCode: HouseholdPulseSnapshot.Delivery.normalizeCarrierCode(cleanCarrier),
            delivered: true,
            outForDelivery: false,
            delayed: false,
            anonymized: true,
            contents: nil,
            windowStartEpoch: nil,
            windowEndEpoch: nil,
            thumbnailKey: nil,
            isLogoThumbnail: false,
            destination: "cubby://today")
    }

    /// Crisp Ledger row projection mirroring `buildOwnActivityItem` on the server.
    init(_ item: HouseholdPulseSnapshot.Delivery, thumbnailKey: String?, now: Date) {
        let day = { (value: String) in DatePresentation.format(day: value, as: .weekdayMonthDay) }
        let today = HouseholdDay.string(for: now)
        let isLogo = thumbnailKey != nil && item.thumbnailIsLogo
        let vendor = item.displayVendorContext
        let rawCarrier = item.carrier?.trimmingCharacters(in: .whitespacesAndNewlines)
        let carrierName: String? =
            if let rawCarrier, !rawCarrier.isEmpty,
                rawCarrier.caseInsensitiveCompare(item.displayTitle) != .orderedSame
            {
                rawCarrier
            } else {
                nil
            }
        let window = item.delivered ? nil : item.compactEtaWindow
        let deliveredClock = item.delivered ? Self.householdClock(item.deliveredAt) : nil
        let location = item.latestLocation?.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanLocation = location?.isEmpty == false ? location : nil

        let statusPill: String
        let statusTone: String
        let subtitleCandidates: [String?]

        if item.delivered {
            statusPill =
                item.receivableCount > 0
                ? "Receive \(item.receivableCount)" : (deliveredClock ?? "Delivered")
            statusTone = "delivered"
            subtitleCandidates = [
                vendor,
                item.receivableCount > 0 && deliveredClock != nil
                    ? "Delivered \(deliveredClock!)" : "Delivered",
                vendor == nil ? carrierName : nil,
            ]
        } else if item.delayed {
            let delayDay =
                if let until = item.etaDate, until != today, let formatted = day(until) {
                    formatted
                } else {
                    String?.none
                }
            statusPill = delayDay ?? "Delayed"
            statusTone = "delayed"
            subtitleCandidates = [
                vendor ?? carrierName,
                item.delayReason ?? "Delayed",
            ]
        } else if item.outForDelivery {
            statusPill = window ?? "Out today"
            statusTone = "active"
            subtitleCandidates = [
                vendor ?? carrierName,
                "Out for delivery",
                cleanLocation,
            ]
        } else {
            let etaDay =
                if let until = item.etaDate, until != today, let formatted = day(until) {
                    formatted
                } else {
                    String?.none
                }
            statusPill = window ?? etaDay ?? item.statusDisplayLabel
            statusTone = "muted"
            subtitleCandidates = [
                vendor ?? carrierName,
                item.statusDisplayLabel,
                cleanLocation,
            ]
        }

        var subtitleParts: [String] = []
        for candidate in subtitleCandidates {
            guard let text = candidate?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty,
                text.caseInsensitiveCompare(item.displayTitle) != .orderedSame,
                !subtitleParts.contains(where: { $0.caseInsensitiveCompare(text) == .orderedSame })
            else { continue }
            subtitleParts.append(text)
        }

        let validWindow: (Double, Double)? =
            if !item.delivered, !item.delayed,
                let start = item.etaWindowStart, let end = item.etaWindowEnd,
                start < end
            {
                (floor(start.timeIntervalSince1970), floor(end.timeIntervalSince1970))
            } else {
                nil
            }

        self.init(
            shipmentShortcode: item.shipmentShortcode,
            title: item.displayTitle,
            subtitle: subtitleParts.isEmpty ? nil : subtitleParts.joined(separator: " · "),
            statusText: item.statusDisplayLabel,
            statusPill: statusPill,
            statusTone: statusTone,
            carrierCode: item.carrierCode,
            delivered: item.delivered,
            outForDelivery: item.outForDelivery,
            delayed: item.delayed,
            anonymized: false,
            contents: item.boxContentsLine,
            windowStartEpoch: validWindow?.0,
            windowEndEpoch: validWindow?.1,
            thumbnailKey: thumbnailKey,
            isLogoThumbnail: isLogo,
            destination: CubbyLink.entity(.shipment, id: item.shipmentShortcode).url.absoluteString)
    }
}
