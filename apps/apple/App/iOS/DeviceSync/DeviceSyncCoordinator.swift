import BackgroundTasks
import CubbyAppCore
import CubbyAppServices
import CubbyKit
import CubbyPhotoServices
import Foundation
import Observation
import UIKit

/// Keeps everything this iPhone syncs running after the member leaves Cubby: the Apple Health
/// import, photo matching, library sync and image analysis. One iOS task and one system Live
/// Activity cover all of it, with no action from the member, and only while the iPhone charges.
///
/// The jobs run themselves. This keeps the process alive, reports their combined progress and
/// lifts the gates that stop photo work off screen. Each job resumes from its own checkpoints, so
/// ending early loses at most one batch. Work left over runs later in a `BGProcessingTask`.
@MainActor @Observable
final class DeviceSyncCoordinator {
    static let shared = DeviceSyncCoordinator()
    /// How long automatic photo work must last before it earns a Live Activity.
    static let automaticWorkDelay: TimeInterval = 10

    private(set) var isContinuing = false
    private(set) var isCharging: Bool
    @ObservationIgnored private weak var model: AppModel?
    @ObservationIgnored private var isRequesting = false
    /// Set when the member or iOS ends the task, or iOS refuses it. Cleared when Cubby next opens.
    @ObservationIgnored private var isStopped = false
    @ObservationIgnored private var recheck: Task<Void, Never>?
    @ObservationIgnored private var imageWork: Task<Void, Never>?
    @ObservationIgnored private var offeredImageWork = false

    private init() {
        UIDevice.current.isBatteryMonitoringEnabled = true
        isCharging = Self.readCharging()
    }

    private static func readCharging() -> Bool {
        let state = UIDevice.current.batteryState
        return state == .charging || state == .full
    }

    func start(model: AppModel) {
        guard self.model == nil else { return }
        self.model = model
        model.backgroundActivity.register(HealthActivitySource.shared)
        observe(UIDevice.batteryStateDidChangeNotification) {
            $0.isCharging = Self.readCharging()
            $0.evaluate()
        }
        observe(UIApplication.willEnterForegroundNotification) {
            $0.isStopped = false
            $0.isRequesting = false
        }
        observe(UIApplication.didBecomeActiveNotification) { $0.evaluate() }
        armObservation()
        evaluate()
    }

    private func observe(
        _ name: Notification.Name, _ action: @escaping @MainActor @Sendable (DeviceSyncCoordinator) -> Void
    ) {
        NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { action(Self.shared) }
        }
    }

    private func armObservation() {
        withObservationTracking {
            _ = model?.phase
            _ = model?.backgroundActivity.visibleActivities
        } onChange: { [weak self] in
            Task { @MainActor [weak self] in
                self?.armObservation()
                self?.evaluate()
            }
        }
    }

    // MARK: Continuing after Cubby leaves the screen

    /// iOS only accepts a request while Cubby is on screen, so this asks ahead of time.
    private func evaluate() {
        recheck?.cancel()
        recheck = nil
        guard let model, model.phase == .signedIn, isCharging, !isContinuing, !isRequesting, !isStopped,
            UIApplication.shared.applicationState == .active
        else { return }
        let work = model.backgroundActivity.slice(BackgroundActivity.Kind.deviceSync)
        guard let start = Self.startDate(for: work.activities) else { return }
        if start <= .now {
            request(work)
        } else {
            recheck = Task {
                try? await Task.sleep(for: .seconds(start.timeIntervalSinceNow))
                guard !Task.isCancelled else { return }
                evaluate()
            }
        }
    }

    /// A Health import starts at once. Automatic work waits, so brief jobs never show an activity.
    static func startDate(for activities: [BackgroundActivity]) -> Date? {
        activities.map {
            $0.isUserInitiated ? $0.startedAt : $0.startedAt.addingTimeInterval(automaticWorkDelay)
        }.min()
    }

    private func request(_ work: BackgroundActivityCenter.Slice) {
        isRequesting = true
        // Each request needs its own identifier: registering one twice ends the app.
        let identifier = "\(Bundle.main.bundleIdentifier ?? "").continued-sync.\(UUID().uuidString)"
        let registered = BGTaskScheduler.shared.register(forTaskWithIdentifier: identifier, using: .main) {
            task in
            guard let task = task as? BGContinuedProcessingTask else { return }
            Task { @MainActor in await Self.shared.run(task) }
        }
        guard registered else {
            isRequesting = false
            isStopped = true
            return
        }
        let label = DeviceSyncLabel(work)
        Task {
            do {
                try await Self.submit(identifier, label)
            } catch {
                isRequesting = false
                isStopped = true
                if !Self.isExpectedRefusal(error) {
                    Diagnostics.report(error, context: "deviceSync.continue")
                }
            }
        }
    }

    /// Apple says not to submit from the main thread.
    @concurrent private nonisolated static func submit(_ identifier: String, _ label: DeviceSyncLabel)
        async throws
    {
        let request = BGContinuedProcessingTaskRequest(
            identifier: identifier, title: label.title, subtitle: label.subtitle)
        request.strategy = .fail
        try await BGTaskScheduler.shared.submitTaskRequest(request)
    }

    /// Background App Refresh is off, this is a simulator, or iOS is too busy to start now.
    private static func isExpectedRefusal(_ error: any Error) -> Bool {
        guard let code = (error as? BGTaskScheduler.Error)?.code else { return false }
        return code == .unavailable || code == .immediateRunIneligible
    }

    private func run(_ task: BGContinuedProcessingTask) async {
        isRequesting = false
        isContinuing = true
        model?.setBackgroundExecution(true)
        let work = Task { await follow(task) }
        task.expirationHandler = { @Sendable in work.cancel() }
        let finished = await work.value
        task.expirationHandler = nil
        // The member's cancel and an iOS timeout look the same. Neither should restart at once.
        if work.isCancelled { isStopped = true }
        model?.setBackgroundExecution(false)
        imageWork?.cancel()
        await imageWork?.value
        offeredImageWork = false
        isContinuing = false
        task.setTaskCompleted(success: finished)
        evaluate()
    }

    /// Reports progress until no work is left. Returns false if it stopped first.
    private func follow(_ task: BGContinuedProcessingTask) async -> Bool {
        var progress = DeviceSyncProgress()
        var idleSince: Date?
        while !Task.isCancelled {
            guard let model, model.phase == .signedIn else { return false }
            guard isCharging else {
                task.updateTitle("Syncing Cubby", subtitle: "Paused. Charge your iPhone and open Cubby.")
                return false
            }
            continueImageWork(model)
            let work = model.backgroundActivity.slice(BackgroundActivity.Kind.deviceSync)
            progress.record(work.activities)
            task.progress.totalUnitCount = max(progress.total, 1)
            task.progress.completedUnitCount = progress.completed
            if work.isEmpty && imageWork == nil {
                // One job often starts the next, so wait a moment before ending.
                let since = idleSince ?? .now
                idleSince = since
                if Date.now.timeIntervalSince(since) > 6 { return true }
            } else {
                idleSince = nil
                let label = DeviceSyncLabel(work)
                if task.title != label.title || task.subtitle != label.subtitle {
                    task.updateTitle(label.title, subtitle: label.subtitle)
                }
            }
            try? await Task.sleep(for: .seconds(1))
        }
        return false
    }

    /// The image worker's connection closes when Cubby leaves the screen. Its background window
    /// takes over until the queue is empty or Cubby is back.
    private func continueImageWork(_ model: AppModel) {
        guard UIApplication.shared.applicationState == .background else {
            imageWork?.cancel()
            offeredImageWork = false
            return
        }
        guard !offeredImageWork, imageWork == nil else { return }
        offeredImageWork = true
        imageWork = Task {
            _ = await model.runCompanionJobsInBackground()
            imageWork = nil
        }
    }

    // MARK: Catching up later

    static func register() {
        // Requests left by builds that scheduled each job separately have no handler any more.
        for retired in ["photo-matching", "library-sync", "image-queue"] {
            BGTaskScheduler.shared.cancel(
                taskRequestWithIdentifier: "\(AppleAppIdentity.production.bundleIdentifier).\(retired)")
        }
        // The launch closure inherits MainActor; nil would deliver it on a background queue.
        BGTaskScheduler.shared.register(
            forTaskWithIdentifier: AppleBackgroundTask.deviceSync, using: .main
        ) { task in
            guard let task = task as? BGProcessingTask else { return }
            Task { @MainActor in await shared.catchUp(task) }
        }
    }

    /// Photo work left when Cubby closes. A photo import the member started may run on battery and
    /// at night; automatic work waits for a charger and for quiet hours to end.
    func scheduleCatchUp(model: AppModel, after delay: TimeInterval = 0) {
        guard model.phase == .signedIn, model.participation.automaticWork || model.hasPendingPhotoImports
        else { return }
        let request = BGProcessingTaskRequest(identifier: AppleBackgroundTask.deviceSync)
        request.requiresNetworkConnectivity = true
        if !model.hasPendingPhotoImports {
            let earliest = Date.now.addingTimeInterval(delay)
            request.requiresExternalPower = true
            request.earliestBeginDate = BackgroundQuietHours.end(at: earliest) ?? earliest
        }
        do {
            try BGTaskScheduler.shared.submit(request)
        } catch {
            if !Self.isExpectedRefusal(error) { Diagnostics.report(error, context: "deviceSync.schedule") }
        }
    }

    private func catchUp(_ task: BGProcessingTask) async {
        guard let model = AppModel.active else {
            task.setTaskCompleted(success: false)
            return
        }
        if model.phase == .restoring { await model.restoreSession() }
        guard model.phase == .signedIn, model.participation.automaticWork || model.hasPendingPhotoImports
        else {
            task.setTaskCompleted(success: true)
            return
        }
        let runsAutomaticWork =
            model.participation.automaticWork && BackgroundQuietHours.end() == nil && isCharging
            && !isContinuing
        let checkedBefore = model.photoLibrary.checked.count
        model.continuePhotoImports()
        let worker = Task {
            async let imports: Void = model.waitForPhotoImports()
            guard runsAutomaticWork else {
                await imports
                return false
            }
            async let imagesLeft = model.runCompanionJobsInBackground()
            await model.startAutomaticPhotoMatching()
            await model.photoLibrary.waitForMatching()
            await model.libraryMetadataSync?.runInBackground()
            await imports
            return await imagesLeft
        }
        task.expirationHandler = { @Sendable in
            worker.cancel()
            Task { @MainActor in
                model.interruptPhotoImports()
                guard runsAutomaticWork else { return }
                model.photoLibrary.interruptMatching()
                model.setBackgroundExecution(false)
            }
        }
        let imagesLeft = await worker.value
        task.expirationHandler = nil
        task.setTaskCompleted(success: !worker.isCancelled)
        // Photos that failed without any progress wait for Cubby to open, not another launch.
        let matchingLeft =
            model.photoLibrary.hasPendingMatching
            && (!runsAutomaticWork || model.photoLibrary.checked.count > checkedBefore)
        if worker.isCancelled || matchingLeft || model.hasPendingPhotoImports {
            scheduleCatchUp(model: model)
        } else if imagesLeft || !runsAutomaticWork {
            scheduleCatchUp(model: model, after: 3600)
        }
    }
}
