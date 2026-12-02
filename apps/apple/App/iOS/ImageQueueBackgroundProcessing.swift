import BackgroundTasks
import CubbyKit
import Foundation

/// A background launch may arrive hours after its requested earliest date.
enum BackgroundQuietHours {
    static func end(at date: Date = .now) -> Date? {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: SharedConstants.householdTimeZoneIdentifier)!
        let hour = calendar.component(.hour, from: date)
        guard hour < SharedConstants.quietHoursEnd || hour >= SharedConstants.quietHoursStart else {
            return nil
        }
        return calendar.nextDate(
            after: date, matching: DateComponents(hour: SharedConstants.quietHoursEnd, minute: 0),
            matchingPolicy: .nextTime)
    }
}

@MainActor
final class ImageQueueBackgroundProcessing {
    static let shared = ImageQueueBackgroundProcessing()
    static let overnightIdentifier = AppleBackgroundTask.imageQueue
    private var isRunning = false

    static func register() {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: overnightIdentifier, using: .main) { task in
            guard let task = task as? BGProcessingTask else { return }
            Task { @MainActor in await shared.handle(task) }
        }
    }

    static func scheduleIfNeeded(model: AppModel, earliestBeginDate: Date? = nil) {
        guard model.phase == .signedIn, model.participation.automaticWork else {
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: overnightIdentifier)
            return
        }
        submit(earliest: earliestBeginDate ?? .now)
    }

    private static func submit(earliest: Date) {
        let request = BGProcessingTaskRequest(identifier: overnightIdentifier)
        request.earliestBeginDate = BackgroundQuietHours.end(at: earliest) ?? earliest
        request.requiresExternalPower = true
        request.requiresNetworkConnectivity = true
        do { try BGTaskScheduler.shared.submit(request) } catch {
            Diagnostics.report(error, context: "images.background.schedule")
        }
    }

    private func handle(_ task: BGTask) async {
        if let morning = BackgroundQuietHours.end() {
            Self.submit(earliest: morning)
            task.setTaskCompleted(success: true)
            return
        }
        guard !isRunning, let model = AppModel.active else {
            task.setTaskCompleted(success: false)
            return
        }
        isRunning = true
        defer { isRunning = false }
        let worker = Task { @MainActor in
            if model.phase == .restoring { await model.restoreSession() }
            guard model.phase == .signedIn, model.participation.automaticWork else { return false }
            return await model.runCompanionJobsInBackground()
        }
        task.expirationHandler = {
            worker.cancel()
        }
        let more = await worker.value
        task.expirationHandler = nil
        task.setTaskCompleted(success: !worker.isCancelled && !more)
        if more { Self.scheduleIfNeeded(model: model, earliestBeginDate: .now.addingTimeInterval(3600)) }
    }
}
