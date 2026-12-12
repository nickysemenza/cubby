import ActivityKit
import CubbyAppCore
import CubbyAppServices
import CubbyKit
import CubbyPhotoServices
import Foundation
import Observation

/// One coordinator owns device work and device-started imports. Local progress stays separate
/// from per-batch ActivityKit pushes, which update sealed imports while the app is asleep.
///
/// Starts follow `LiveActivityRequestPolicy`: only from an active scene, and a refused start (the
/// per-app quota, a backgrounding race) backs off instead of retrying on every 5-second tick, so
/// one refusal is one request, not hundreds of requests and Sentry events.
@MainActor
final class DeviceWorkLiveActivityCoordinator {
    static let shared = DeviceWorkLiveActivityCoordinator()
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
    private var lastPublished: DeviceWorkAttributes.ContentState?
    private var lastUpdate = Date.distantPast
    private var progressETA = DeviceWorkProgressETA()
    private var localStartBackoff = LiveActivityRequestPolicy.Backoff()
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
            _ = model?.backgroundActivity.visibleActivities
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
        guard loop == nil else { return }
        loop = Task { [weak self] in
            guard let self else { return }
            repeat {
                await reconcile()
                guard !Task.isCancelled else { break }
                guard model?.phase == .signedIn else { break }
                let hasWork = !(model?.backgroundActivity.visibleActivities.isEmpty ?? true)
                let hasLiveActivity = await Self.hasRunningWorkOrImportActivity()
                let hasImports = model?.hasPendingPhotoImports ?? false
                if !hasWork && !hasLiveActivity && !hasImports { break }
                try? await Task.sleep(for: .seconds(5))
            } while !Task.isCancelled
            loop = nil
        }
    }

    private func reconcile() async {
        guard let model, model.phase != .restoring else { return }
        await reconcileImports(model: model, foreground: foreground)
        await reconcileLocalWork(model: model)
    }

    private func reconcileLocalWork(model: AppModel) async {
        guard model.phase == .signedIn else {
            await Self.endAllLocalActivities()
            lastPublished = nil
            progressETA.record(nil, at: .now)
            return
        }
        let uploadsWithRunActivity = await Self.activePhotoRunIDs()
        let handledLocally = Set(
            model.photoImportFlows.filter {
                $0.session.runID.map(uploadsWithRunActivity.contains) ?? false
            }.flatMap { $0.currentActivities.map(\.id) })
        let snapshot = DeviceWorkLiveSelection.select(
            model.backgroundActivity.visibleActivities.filter { !handledLocally.contains($0.id) }, at: .now)
        progressETA.record(snapshot, at: .now)
        let activityIDs = await Self.activeLocalActivityIDs()
        for id in activityIDs.dropFirst() { await Self.endLocalActivity(id) }
        guard let snapshot else {
            if let id = activityIDs.first { await Self.endLocalActivity(id) }
            lastPublished = nil
            return
        }
        let state = snapshot.contentState(
            // The queue detail already carries the server's pace. Local percentage changes use
            // a frozen waiting baseline and must not be extrapolated into a second ETA.
            estimatedRemaining: snapshot.id == DeviceWorkIdentity.imageQueueActivityID
                ? nil : progressETA.remaining(at: .now).map(PhotoStageETA.format))
        if let id = activityIDs.first {
            let changedTask = lastPublished?.localActivityID != state.localActivityID
            let due = Date.now.timeIntervalSince(lastUpdate) >= 15
            guard changedTask || (due && state != lastPublished) else { return }
            await Self.updateLocalActivity(id, state: state)
        } else {
            guard foreground, LiveActivityRequestPolicy.canRequest, localStartBackoff.allows(at: .now)
            else { return }
            switch await Self.startLocalActivity(state: state) {
            case .started:
                localStartBackoff.succeeded()
            case .disabled:
                return
            case .refused:
                localStartBackoff.refused(at: .now)
                return
            case .failed(let error):
                localStartBackoff.refused(at: .now)
                Diagnostics.report(error, context: "deviceWork.liveActivity.start")
                return
            }
        }
        lastPublished = state
        lastUpdate = .now
    }

    private func reconcileImports(model: AppModel, foreground: Bool) async {
        guard model.phase == .signedIn else {
            for task in tokenTasks.values { task.cancel() }
            tokenTasks.removeAll()
            trackedActivities.removeAll()
            lastStates.removeAll()
            startedBatches.removeAll()
            activityBatches.removeAll()
            UserDefaults.standard.removeObject(forKey: "photoRunActivityBatches")
            await Self.endAllPhotoRunActivities()
            return
        }
        let flows = model.latestPhotoImportFlows
        defer { UserDefaults.standard.set(activityBatches, forKey: "photoRunActivityBatches") }
        var active = await Self.activePhotoRunActivities()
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
                    let lifecycle = try await model.client.photoRunReview(.init(runId: runID)).lifecycle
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
                        await end(activityID: activity.id, runID: runID, state: state, client: model.client)
                    } else if lastStates[runID] != state {
                        await Self.updateActivity(activity.id, state: state)
                        lastStates[runID] = state
                    }
                } catch { Diagnostics.report(error, context: "photos.import.liveActivity.refresh") }
            }
            active = await Self.activePhotoRunActivities()
        }
        for flow in flows {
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
                    await end(activityID: activity.id, runID: runID, state: state, client: model.client)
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
            for previous in allForRun
            where activityBatches[previous.id] != flow.liveActivityBatchID {
                await Self.endRunActivityImmediate(previous.id)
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
                    await Self.updateActivity(existing.id, state: state)
                }
            } else {
                guard foreground, flow.isBusy, uploading, !startedBatches.contains(flow.liveActivityBatchID),
                    LiveActivityRequestPolicy.canRequest, importStartBackoff.allows(at: .now)
                else { continue }
                switch await Self.startPhotoRunActivity(runID: runID, state: state) {
                case .started(let newID):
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
            startedBatches.insert(flow.liveActivityBatchID)
            trackedActivities[runID] = activityID
            activityBatches[activityID] = flow.liveActivityBatchID
            UserDefaults.standard.set(activityBatches, forKey: "photoRunActivityBatches")
            lastStates[runID] = state
            if tokenTasks[runID] == nil {
                let client = model.client
                tokenTasks[runID] = Task {
                    await Self.observePhotoRunPushTokens(activityID: activityID, runID: runID, client: client)
                }
            }
        }
    }

    private func end(
        activityID: String, runID: String,
        state: PhotoRunActivityAttributes.ContentState, client: CubbyClient
    ) async {
        tokenTasks.removeValue(forKey: runID)?.cancel()
        trackedActivities.removeValue(forKey: runID)
        lastStates.removeValue(forKey: runID)
        activityBatches.removeValue(forKey: activityID)
        await Self.endRunActivity(activityID, state: state)
        do { _ = try await client.endPhotoRunLiveActivity(.init(runId: runID)) } catch {
            Diagnostics.report(error, context: "photos.import.liveActivity.end")
        }
    }

    // ActivityKit's synchronous XPC calls (`activities`, `areActivitiesEnabled`, `request`) and
    // non-Sendable `Activity` handles stay off the main actor so a slow daemon reply never blocks UI.
    @concurrent private static func hasRunningWorkOrImportActivity() async -> Bool {
        Activity<DeviceWorkAttributes>.activities.contains {
            $0.activityState == .active || $0.activityState == .stale
        }
            || Activity<PhotoRunActivityAttributes>.activities.contains {
                $0.activityState == .active || $0.activityState == .stale
            }
    }

    @concurrent private static func activeLocalActivityIDs() async -> [String] {
        Activity<DeviceWorkAttributes>.activities
            .filter { $0.activityState == .active || $0.activityState == .stale }
            .map(\.id)
    }

    @concurrent private static func endAllLocalActivities() async {
        for activity in Activity<DeviceWorkAttributes>.activities {
            await activity.end(nil, dismissalPolicy: .immediate)
        }
    }

    @concurrent private static func startLocalActivity(
        state: DeviceWorkAttributes.ContentState
    ) async -> LiveActivityStartOutcome {
        LiveActivityStartOutcome.run(areEnabled: ActivityAuthorizationInfo().areActivitiesEnabled) {
            try Activity.request(
                attributes: DeviceWorkAttributes(sessionID: UUID().uuidString),
                content: ActivityContent(
                    state: state, staleDate: Date.now.addingTimeInterval(90)),
                pushType: nil
            ).id
        }
    }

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

    @concurrent private static func endAllPhotoRunActivities() async {
        for activity in Activity<PhotoRunActivityAttributes>.activities {
            await activity.end(nil, dismissalPolicy: .immediate)
        }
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
        activityID: String, runID: String, client: CubbyClient
    ) async {
        guard
            let activity = Activity<PhotoRunActivityAttributes>.activities.first(where: {
                $0.id == activityID
            })
        else { return }
        for await token in activity.pushTokenUpdates {
            guard !Task.isCancelled else { break }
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

    @concurrent private static func endLocalActivity(_ id: String) async {
        guard let activity = Activity<DeviceWorkAttributes>.activities.first(where: { $0.id == id })
        else { return }
        await activity.end(
            ActivityContent(state: activity.content.state.ending(), staleDate: nil),
            dismissalPolicy: .immediate)
    }

    @concurrent private static func updateLocalActivity(
        _ id: String, state: DeviceWorkAttributes.ContentState
    ) async {
        guard let activity = Activity<DeviceWorkAttributes>.activities.first(where: { $0.id == id })
        else { return }
        await activity.update(ActivityContent(state: state, staleDate: Date.now.addingTimeInterval(90)))
    }

    @concurrent private static func endRunActivity(
        _ id: String, state: PhotoRunActivityAttributes.ContentState
    ) async {
        guard let activity = Activity<PhotoRunActivityAttributes>.activities.first(where: { $0.id == id })
        else { return }
        await activity.end(
            ActivityContent(state: state, staleDate: nil),
            dismissalPolicy: .after(state.dismissalDate(at: .now)))
    }

    @concurrent private static func endRunActivityImmediate(_ id: String) async {
        guard let activity = Activity<PhotoRunActivityAttributes>.activities.first(where: { $0.id == id })
        else { return }
        await activity.end(nil, dismissalPolicy: .immediate)
    }

    @concurrent private static func updateActivity(
        _ id: String, state: PhotoRunActivityAttributes.ContentState
    ) async {
        guard let activity = Activity<PhotoRunActivityAttributes>.activities.first(where: { $0.id == id })
        else { return }
        await activity.update(ActivityContent(state: state, staleDate: nil))
    }

}
