import ActivityKit
import CubbyAppCore
import CubbyAppServices
import CubbyKit
import CubbyPhotoServices
import Foundation
import Observation

/// Owns the Live Activities of photo imports the member starts. ActivityKit pushes update sealed
/// imports while the app is asleep. Everything else this device syncs shares the system activity
/// `DeviceSyncCoordinator` requests.
///
/// Starts follow `LiveActivityRequestPolicy`: only from an active scene, and a refused start (the
/// per-app quota, a backgrounding race) backs off instead of retrying on every 5-second tick, so
/// one refusal is one request, not hundreds of requests and Sentry events.
@MainActor
final class PhotoImportLiveActivityCoordinator {
    static let shared = PhotoImportLiveActivityCoordinator()
    private var tokenTasks: [String: Task<Void, Never>] = [:]
    private var trackedActivities: [String: String] = [:]
    private var startedBatches: Set<String> = []
    private var activityBatches: [String: String] =
        UserDefaults.standard.dictionary(
            forKey: "photoRunActivityBatches") as? [String: String] ?? [:]
    private var lastStates: [String: PhotoRunActivityAttributes.ContentState] = [:]

    private weak var model: AppModel?
    private var foreground = false
    private var loop: Task<Void, Never>?
    private var observing = false
    private var dirty = false
    private var session: Int?
    private static let ownerKey = "photoRunActivityOwner"
    private var importStartBackoff = LiveActivityRequestPolicy.Backoff()

    func start(model: AppModel, foreground: Bool) {
        self.model = model
        self.foreground = foreground
        if !observing {
            observing = true
            armObservation()
        }
        ensureLoop()
    }

    func setForeground(_ foreground: Bool) {
        self.foreground = foreground
        ensureLoop()
    }

    private func armObservation() {
        withObservationTracking {
            _ = model?.phase
            _ = model?.sessionGeneration
            _ = model?.photoImportFlows
            for flow in model?.latestPhotoImportFlows ?? [] {
                _ = flow.isBusy
                _ = flow.needsAttention
                _ = flow.session.phase
                _ = flow.session.progress
                _ = flow.session.runID
            }
        } onChange: { [weak self] in
            Task { @MainActor [weak self] in
                self?.armObservation()
                self?.ensureLoop()
            }
        }
    }

    private func ensureLoop() {
        dirty = true
        guard loop == nil else { return }
        loop = Task { [weak self] in
            guard let self else { return }
            while !Task.isCancelled {
                dirty = false
                await reconcile()
                if dirty { continue }
                guard model?.phase == .signedIn else { break }
                let hasLiveActivity = await !Self.activePhotoRunIDs().isEmpty
                if dirty { continue }
                guard hasLiveActivity || model?.hasPendingPhotoImports == true else { break }
                do { try await Task.sleep(for: .seconds(5)) } catch { break }
            }
            loop = nil
        }
    }

    private func clearActivities() async {
        for task in tokenTasks.values { task.cancel() }
        tokenTasks.removeAll()
        trackedActivities.removeAll()
        lastStates.removeAll()
        startedBatches.removeAll()
        activityBatches.removeAll()
        UserDefaults.standard.removeObject(forKey: Self.ownerKey)
        UserDefaults.standard.removeObject(forKey: "photoRunActivityBatches")
        await PhotoRunActivityAttributes.endAll()
    }

    private func reconcile() async {
        guard let model else { return }
        let generation = model.sessionGeneration
        if session == nil, model.phase == .restoring { return }
        if session != generation {
            let previous = session
            session = generation
            let owner = "\(model.baseURL.absoluteString)|\(model.workOwner.draftNamespace)"
            if previous != nil || model.phase != .signedIn
                || UserDefaults.standard.string(forKey: Self.ownerKey) != owner
            {
                await clearActivities()
            }
            guard model.sessionGeneration == generation, model.phase == .signedIn else { return }
        }
        guard model.phase == .signedIn else { return }
        let isCurrent: @MainActor @Sendable () -> Bool = { [weak model] in
            guard let model else { return false }
            return model.sessionGeneration == generation && model.phase == .signedIn
        }
        await reconcileImports(model: model, foreground: foreground, isCurrent: isCurrent)
    }

    private func reconcileImports(
        model: AppModel, foreground: Bool, isCurrent: @escaping @MainActor @Sendable () -> Bool
    ) async {
        let client = model.client
        let flows = model.latestPhotoImportFlows
        defer { UserDefaults.standard.set(activityBatches, forKey: "photoRunActivityBatches") }
        var active = await Self.activePhotoRunActivities()
        guard isCurrent() else { return }
        for (runID, id) in trackedActivities {
            if !active.contains(where: { $0.id == id }) {
                tokenTasks.removeValue(forKey: runID)?.cancel()
                trackedActivities.removeValue(forKey: runID)
                lastStates.removeValue(forKey: runID)
                activityBatches.removeValue(forKey: id)
            }
        }
        if foreground {
            for activity in active {
                guard isCurrent() else { return }
                let runID = activity.runID
                if let latest = flows.first(where: { $0.session.runID == runID }),
                    activityBatches[activity.id] != latest.liveActivityBatchID
                {
                    continue
                }
                guard
                    !model.photoImportFlows.contains(where: {
                        $0.session.runID == runID
                            && ($0.isBusy || $0.needsAttention || $0.session.phase == .cancelled)
                    })
                else { continue }
                do {
                    let lifecycle = try await client.photoRunReview(.init(runId: runID)).lifecycle
                    guard isCurrent() else { return }
                    let phase = lifecycle.phase
                    let title =
                        switch phase {
                        case .completed: "Photo import complete"
                        case .needsAttention: "Photo import needs attention"
                        case .readyForReview, .readyForHandoff: "Photo import ready"
                        case .waitingForUpload, .describing, .grouping, .unrecognized: "Processing photos"
                        }
                    let state = PhotoRunActivityAttributes.ContentState(
                        phase: phase.rawValue,
                        title: title,
                        detail: lifecycle.dispatchError
                            ?? "Described \(lifecycle.describedImageCount) of \(lifecycle.finalizedImageCount)",
                        completed: lifecycle.describedImageCount, total: lifecycle.finalizedImageCount,
                        needsAttention: phase == .needsAttention)
                    if state.shouldEnd {
                        await end(
                            activityID: activity.id, runID: runID, state: state,
                            client: client, isCurrent: isCurrent)
                    } else if lastStates[runID] != state {
                        await PhotoRunActivityAttributes.update(activity.id, state: state)
                        lastStates[runID] = state
                    }
                } catch { Diagnostics.report(error, context: "photos.import.liveActivity.refresh") }
            }
            active = await Self.activePhotoRunActivities()
        }
        for flow in flows {
            guard isCurrent() else { return }
            guard let runID = flow.session.runID else { continue }
            let batchID = flow.liveActivityBatchID
            let ownedActivityIDs = Set(activityBatches.filter { $0.value == batchID }.map(\.key))
            let progress = flow.session.progress
            let uploading = progress.uploaded < progress.total
            if flow.needsAttention || flow.session.phase == .cancelled {
                let state = PhotoRunActivityAttributes.ContentState(
                    phase: flow.needsAttention ? "failed" : "cancelled",
                    title: flow.needsAttention ? "Photo import needs attention" : "Photo import cancelled",
                    detail: "Open Cubby for import details",
                    completed: progress.transferred, total: progress.total,
                    needsAttention: flow.needsAttention)
                for activity in active
                where activity.runID == runID && ownedActivityIDs.contains(activity.id) {
                    await end(
                        activityID: activity.id, runID: runID, state: state,
                        client: client, isCurrent: isCurrent)
                    // Only an explicit retry may create another Activity for this failed batch.
                    startedBatches.remove(batchID)
                }
                continue
            }
            guard flow.isBusy || flow.session.phase == .complete else { continue }
            let state = PhotoRunActivityAttributes.ContentState(
                phase: uploading ? "uploading" : "describing",
                title: "Importing photos",
                detail: progress.waitingReason
                    ?? (uploading
                        ? "Transferred \(progress.transferred) of \(progress.total)"
                        : "Photos imported; processing continues"),
                completed: progress.transferred, total: progress.total, needsAttention: false)
            // An active prior batch can still receive its late APNs end. Give this batch
            // a distinct Activity/token and never let a retained older flow update it.
            let allForRun = await Self.allPhotoRunActivities(for: runID)
            guard isCurrent() else { return }
            for previous in allForRun
            where activityBatches[previous.id] != flow.liveActivityBatchID {
                await PhotoRunActivityAttributes.end(previous.id)
                guard isCurrent() else { return }
                tokenTasks.removeValue(forKey: runID)?.cancel()
                trackedActivities.removeValue(forKey: runID)
                lastStates.removeValue(forKey: runID)
                activityBatches.removeValue(forKey: previous.id)
                active.removeAll { $0.id == previous.id }
            }
            let activityID: String
            if let existing = active.first(where: {
                $0.runID == runID && ownedActivityIDs.contains($0.id)
            }) {
                activityID = existing.id
                if uploading, lastStates[runID] != state {
                    await PhotoRunActivityAttributes.update(existing.id, state: state)
                }
            } else {
                guard foreground, flow.isBusy, uploading, !startedBatches.contains(flow.liveActivityBatchID),
                    LiveActivityRequestPolicy.canRequest, importStartBackoff.allows(at: .now)
                else { continue }
                switch await Self.startPhotoRunActivity(runID: runID, state: state) {
                case .started(let newID):
                    guard isCurrent() else {
                        await PhotoRunActivityAttributes.end(newID)
                        return
                    }
                    importStartBackoff.succeeded()
                    activityID = newID
                    active.append((id: newID, runID: runID))
                case .disabled:
                    continue
                case .refused(let error):
                    importStartBackoff.refused(at: .now)
                    // A full quota frees no slot by retrying: this batch shows its progress in
                    // the app and its notification instead of asking again every tick.
                    if LiveActivityRequestPolicy.isQuotaRefusal(error) {
                        startedBatches.insert(flow.liveActivityBatchID)
                    }
                    continue
                case .failed(let error):
                    importStartBackoff.refused(at: .now)
                    startedBatches.insert(flow.liveActivityBatchID)
                    Diagnostics.report(error, context: "photos.import.liveActivity.start")
                    continue
                }
            }
            guard isCurrent() else { return }
            startedBatches.insert(flow.liveActivityBatchID)
            trackedActivities[runID] = activityID
            activityBatches[activityID] = flow.liveActivityBatchID
            UserDefaults.standard.set(activityBatches, forKey: "photoRunActivityBatches")
            UserDefaults.standard.set(
                "\(model.baseURL.absoluteString)|\(model.workOwner.draftNamespace)", forKey: Self.ownerKey)
            lastStates[runID] = state
            if tokenTasks[runID] == nil {
                tokenTasks[runID] = Task {
                    await Self.observePhotoRunPushTokens(
                        activityID: activityID, runID: runID, client: client, isCurrent: isCurrent)
                }
            }
        }
    }

    private func end(
        activityID: String, runID: String,
        state: PhotoRunActivityAttributes.ContentState, client: CubbyClient,
        isCurrent: @MainActor @Sendable () -> Bool
    ) async {
        tokenTasks.removeValue(forKey: runID)?.cancel()
        trackedActivities.removeValue(forKey: runID)
        lastStates.removeValue(forKey: runID)
        activityBatches.removeValue(forKey: activityID)
        await PhotoRunActivityAttributes.end(
            activityID, state: state, until: state.dismissalDate(at: .now))
        guard isCurrent() else { return }
        do { _ = try await client.endPhotoRunLiveActivity(.init(runId: runID)) } catch {
            Diagnostics.report(error, context: "photos.import.liveActivity.end")
        }
    }

    // ActivityKit's synchronous XPC calls (`activities`, `areActivitiesEnabled`, `request`) and
    // non-Sendable `Activity` handles stay off the main actor so a slow daemon reply never blocks UI.
    @concurrent private static func activePhotoRunIDs() async -> Set<String> {
        Set(
            Activity<PhotoRunActivityAttributes>.activities
                .filter { $0.activityState == .active || $0.activityState == .stale }
                .map { $0.attributes.runId })
    }

    @concurrent private static func activePhotoRunActivities() async -> [(id: String, runID: String)] {
        Activity<PhotoRunActivityAttributes>.activities
            .filter { $0.activityState == .active || $0.activityState == .stale }
            .map { (id: $0.id, runID: $0.attributes.runId) }
    }

    @concurrent private static func allPhotoRunActivities(
        for runID: String
    ) async -> [(id: String, runID: String)] {
        Activity<PhotoRunActivityAttributes>.activities
            .filter { $0.attributes.runId == runID }
            .map { (id: $0.id, runID: $0.attributes.runId) }
    }

    @concurrent private static func startPhotoRunActivity(
        runID: String, state: PhotoRunActivityAttributes.ContentState
    ) async -> LiveActivityStartOutcome {
        LiveActivityStartOutcome.run(areEnabled: ActivityAuthorizationInfo().areActivitiesEnabled) {
            try Activity.request(
                attributes: PhotoRunActivityAttributes(runId: runID),
                content: ActivityContent(state: state, staleDate: nil), pushType: .token
            ).id
        }
    }

    @concurrent private static func observePhotoRunPushTokens(
        activityID: String, runID: String, client: CubbyClient,
        isCurrent: @MainActor @Sendable () -> Bool
    ) async {
        guard
            let activity = Activity<PhotoRunActivityAttributes>.activities.first(where: {
                $0.id == activityID
            })
        else { return }
        for await token in activity.pushTokenUpdates {
            guard !Task.isCancelled, await isCurrent() else { break }
            do {
                var input = PhotoRunLiveActivityRegisterInput(
                    runId: runID, pushToken: token.map { String(format: "%02x", $0) }.joined(),
                    apnsEnvironment: .production,
                    appIdentity: AppleAppIdentity.current == .development
                        ? .development : .production)
                #if DEBUG
                    input.apnsEnvironment = .development
                #endif
                _ = try await client.registerPhotoRunLiveActivity(input)
            } catch {
                Diagnostics.report(error, context: "photos.import.liveActivity.register")
            }
        }
    }
}
