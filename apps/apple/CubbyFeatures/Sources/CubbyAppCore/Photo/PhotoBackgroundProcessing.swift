#if os(iOS)
    import BackgroundTasks
    import CubbyAppServices
    import CubbyKit
    import CubbyPhotoServices
    import Foundation

    /// iOS grants this work opportunistically. The SQLite match cache is the checkpoint, so an
    /// expiration or process death loses at most the current 32-photo batch.
    @MainActor
    package enum PhotoBackgroundProcessing {
        package static let identifier = AppleBackgroundTask.photoMatching

        package static func register() {
            // The launch closure inherits MainActor; nil would deliver it on a background queue.
            BGTaskScheduler.shared.register(forTaskWithIdentifier: identifier, using: .main) { task in
                guard let task = task as? BGProcessingTask else { return }
                Task { @MainActor in await handle(task) }
            }
        }

        package static func scheduleIfNeeded(model: AppModel) {
            guard model.phase == .signedIn,
                (model.participation.automaticWork || model.hasPendingPhotoImports),
                (model.photoLibrary.hasPendingMatching || model.photoLibrary.isLoadingLibrary)
            else { return }
            // At most one pending request for the resumable scan.
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: identifier)
            let request = BGProcessingTaskRequest(identifier: identifier)
            request.earliestBeginDate = model.hasPendingPhotoImports ? nil : BackgroundQuietHours.end()
            request.requiresNetworkConnectivity = true
            do {
                try BGTaskScheduler.shared.submit(request)
            } catch {
                Diagnostics.report(error, context: "photos.background.schedule")
            }
        }

        package static func cancel() {
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: identifier)
        }

        private static func handle(_ task: BGProcessingTask) async {
            guard let model = AppModel.active else {
                task.setTaskCompleted(success: false)
                return
            }
            if !model.hasPendingPhotoImports && BackgroundQuietHours.end() != nil {
                let request = BGProcessingTaskRequest(identifier: identifier)
                request.earliestBeginDate = BackgroundQuietHours.end()
                request.requiresNetworkConnectivity = true
                do { try BGTaskScheduler.shared.submit(request) } catch {
                    Diagnostics.report(error, context: "photos.background.schedule")
                }
                task.setTaskCompleted(success: true)
                return
            }
            if model.phase == .restoring { await model.restoreSession() }
            guard model.phase == .signedIn,
                (model.participation.automaticWork || model.hasPendingPhotoImports)
            else {
                task.setTaskCompleted(success: true)
                return
            }
            let checkedBefore = model.photoLibrary.checked.count
            model.continuePhotoImports()
            if BackgroundQuietHours.end() != nil {
                await model.waitForPhotoImports()
                if model.photoLibrary.hasPendingMatching { scheduleIfNeeded(model: model) }
                task.setTaskCompleted(success: true)
                return
            }
            let worker = Task { @MainActor in
                await model.startAutomaticPhotoMatching()
                await model.photoLibrary.waitForMatching()
            }
            task.expirationHandler = {
                worker.cancel()
                Task { @MainActor in model.photoLibrary.interruptMatching() }
            }
            await worker.value
            if worker.isCancelled { model.photoLibrary.interruptMatching() }
            task.expirationHandler = nil
            task.setTaskCompleted(success: !worker.isCancelled)
            // Avoid repeatedly relaunching for photos that failed without making progress.
            if model.photoLibrary.hasPendingMatching,
                (worker.isCancelled || model.photoLibrary.checked.count > checkedBefore)
            {
                scheduleIfNeeded(model: model)
            }
        }
    }

    /// Resumes the hash scan and library sighting sync while the device charges. A separate identifier
    /// from photo matching so that task's scheduling is unchanged. The SQLite match cache and the
    /// sent-sighting ledger are the checkpoints, so expiration loses at most one page.
    @MainActor
    package enum LibrarySyncBackgroundProcessing {
        package static let identifier = AppleBackgroundTask.librarySync

        package static func register() {
            // The launch closure inherits MainActor; nil would deliver it on a background queue.
            BGTaskScheduler.shared.register(forTaskWithIdentifier: identifier, using: .main) { task in
                guard let task = task as? BGProcessingTask else { return }
                Task { @MainActor in await handle(task) }
            }
        }

        package static func scheduleIfNeeded(model: AppModel) {
            guard model.phase == .signedIn,
                (model.participation.automaticWork || model.hasPendingPhotoImports)
            else { return }
            submit(memberRequested: model.hasPendingPhotoImports)
        }

        private static func submit(memberRequested: Bool) {
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: identifier)
            let request = BGProcessingTaskRequest(identifier: identifier)
            request.requiresExternalPower = !memberRequested
            request.earliestBeginDate = memberRequested ? nil : BackgroundQuietHours.end()
            request.requiresNetworkConnectivity = true
            do {
                try BGTaskScheduler.shared.submit(request)
            } catch {
                Diagnostics.report(error, context: "photos.librarySync.schedule")
            }
        }

        private static func handle(_ task: BGProcessingTask) async {
            guard let model = AppModel.active else {
                task.setTaskCompleted(success: false)
                return
            }
            if !model.hasPendingPhotoImports && BackgroundQuietHours.end() != nil {
                submit(memberRequested: false)
                task.setTaskCompleted(success: true)
                return
            }
            if model.phase == .restoring { await model.restoreSession() }
            guard model.phase == .signedIn,
                (model.participation.automaticWork || model.hasPendingPhotoImports)
            else {
                task.setTaskCompleted(success: true)
                return
            }
            model.continuePhotoImports()
            let worker = Task { @MainActor in
                async let imports: Void = model.waitForPhotoImports()
                guard model.participation.automaticWork, BackgroundQuietHours.end() == nil else {
                    await imports
                    return model.hasPendingPhotoImports
                }
                async let companionHasMore = model.runCompanionJobsInBackground()
                await model.startAutomaticPhotoMatching()
                await model.photoLibrary.waitForMatching()
                await model.libraryMetadataSync?.runInBackground()
                await imports
                return await companionHasMore
            }
            task.expirationHandler = {
                worker.cancel()
                Task { @MainActor in
                    model.photoLibrary.interruptMatching()
                    model.libraryMetadataSync?.endBackgroundRun()
                    model.interruptPhotoImports()
                }
            }
            let companionHasMore = await worker.value
            let expired = worker.isCancelled
            task.expirationHandler = nil
            task.setTaskCompleted(success: !expired)
            // Reschedule only when the window ended early or the scan is unfinished, so a fully
            // synced library does not relaunch on every background transition's behalf.
            if expired || companionHasMore || model.photoLibrary.hasPendingMatching
                || model.hasPendingPhotoImports
            {
                scheduleIfNeeded(model: model)
            }
        }
    }
#endif
