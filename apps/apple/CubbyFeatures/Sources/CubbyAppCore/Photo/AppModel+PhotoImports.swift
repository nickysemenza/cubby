import CubbyAppServices
import CubbyKit
import CubbyPhotoServices
import Foundation

package extension AppModel {
    private var photoImportDirectory: URL { photoImportDirectory(baseURL) }

    private func photoImportDirectory(_ server: URL) -> URL {
        URL.applicationSupportDirectory.appendingPathComponent("Cubby/photo-imports", isDirectory: true)
            .appendingPathComponent(Data(server.absoluteString.utf8).sha256Hex, isDirectory: true)
    }

    /// Whose unsent work this session reads and writes. Another account on the same device and
    /// server never sees it, so one person's photos are never sent as another's.
    var workOwner: WorkOwner {
        accountID.map(accountWork) ?? WorkOwner(server: baseURL, credential: credential)
    }

    internal func accountWork(_ account: String) -> WorkOwner {
        WorkOwner(server: baseURL, accountID: account)
    }

    internal func photoCommitStore(owner: WorkOwner) -> PendingPhotoCommitStore {
        PendingPhotoCommitStore(
            directory: photoImportDirectory(owner.server)
                .appendingPathComponent("pending-commits", isDirectory: true)
                .appendingPathComponent(owner.photoKey, isDirectory: true))
    }

    /// The count drafts' namespace for as long as this session lasts, then nil: progress a count
    /// saves late never lands under whoever signed in next.
    var sessionDraftNamespace: @MainActor () -> String? {
        let session = sessionGeneration
        return { [weak self] in
            guard let self, self.sessionGeneration == session else { return nil }
            return self.workOwner.draftNamespace
        }
    }

    /// The app-owned queue of photo commits waiting out their Undo window or still sending.
    /// It outlives any review sheet, persists under the account's own directory, and recovers on
    /// first access without resending anything whose outcome is unknown.
    /// Hands assigned photos to `photoCommits.queue` from any sheet, tracks their staging and
    /// routes Undo and confirmation back to the manifest that owned them. One per account and
    /// server; switching either retires the previous one.
    var photoCommits: PhotoCommitCoordinator {
        let owner = workOwner
        if let current = photoCommitCoordinator, current.owner == owner { return current.coordinator }
        retirePhotoCommits()
        let queue = PendingPhotoCommitQueue(
            client: client,
            store: photoCommitStore(owner: owner),
            attachFollowUp: PhotoCommitCoordinator.followUp(client: client),
            reportError: { error, context in Diagnostics.report(error, context: context) })
        if canContinuePhotoImports { queue.recover() }
        let coordinator = PhotoCommitCoordinator(queue: queue, appModel: self)
        photoCommitCoordinator = (owner, coordinator)
        return coordinator
    }

    /// Suspends this model's pending photo commits (session end, account or server switch) and
    /// returns the queues: each may still finish one journal write, so the next session waits for
    /// `waitUntilStopped()`. `discardPersisted` (the member's own sign-out) also deletes the
    /// journals and retained files; otherwise they wait for the same account.
    @discardableResult
    func retirePhotoCommits(discardPersisted: Bool = false) -> [PendingPhotoCommitQueue] {
        guard let current = photoCommitCoordinator else { return [] }
        photoCommitCoordinator = nil
        current.coordinator.suspend(discardPersisted: discardPersisted)
        return [current.coordinator.queue]
    }

    /// Keeps the running coordinator, whose queue has just moved to `owner`'s journals.
    internal func rekeyPhotoCommits(to owner: WorkOwner) {
        guard let current = photoCommitCoordinator, current.owner == workOwner else { return }
        photoCommitCoordinator = (owner, current.coordinator)
    }

    /// Moves everything kept under one owner to another.
    internal func adoptWork(from: WorkOwner, to: WorkOwner) {
        do {
            try photoCommitStore(owner: to).adopt(photoCommitStore(owner: from))
            try PhotoImportOwners(directory: photoImportDirectory(from.server))
                .replace(from.photoKey, with: to.photoKey)
        } catch {
            // Whatever did not move stays under the credential and is tried again next time.
            Diagnostics.report(error, context: "photos.commitQueue.adopt")
        }
        CountDrafts.move(from: from, to: to, in: defaults)
    }

    /// Whether signing out will discard unsent photo commits on this device.
    var hasUnsentPhotoCommitsForSignOut: Bool {
        guard let current = photoCommitCoordinator else { return false }
        return !current.coordinator.uploads.isEmpty || !current.coordinator.queue.jobs.isEmpty
    }

    /// Whether signing out will discard saved recount or photo-pass drafts on this device.
    var hasCountDraftsForSignOut: Bool {
        CountDrafts.hasDrafts(workOwner, in: defaults)
    }

    internal func discardCountDrafts() { CountDrafts.discard(workOwner, in: defaults) }

    /// Import runs kept before owners were recorded belong to the login this app already had. That
    /// is known only the first time this version opens a server; a run found without an owner
    /// after a fresh sign-in could be anyone's, so it stays on disk unsent.
    internal func claimUnownedPhotoImports(from login: CredentialProvider.Login?) {
        let key = "cubby.photo-import-owners.v1.\(Data(baseURL.absoluteString.utf8).sha256Hex)"
        guard !defaults.bool(forKey: key) else { return }
        do {
            if let login {
                let owner =
                    login.accountID.map(accountWork)
                    ?? WorkOwner(server: baseURL, credential: login.credential)
                try PhotoImportOwners(directory: photoImportDirectory).claimUnowned(for: owner.photoKey)
            }
            defaults.set(true, forKey: key)
        } catch {
            Diagnostics.report(error, context: "photos.import.claim")
        }
    }

    var latestPhotoImportFlows: [PhotoImportRunFlow] {
        var seen = Set<RunShortcode>()
        let newest = photoImportFlows.reversed().filter { flow in
            guard let runID = flow.session.runID else { return true }
            return seen.insert(runID).inserted
        }
        return Array(newest.reversed())
    }

    var hasPendingPhotoImports: Bool {
        !photoImportRecoveryTasks.isEmpty || photoImportFlows.contains { $0.hasPendingWork }
    }

    func makePhotoImportFlow() throws -> PhotoImportRunFlow {
        guard canContinuePhotoImports else { throw CancellationError() }
        let id = UUID().uuidString
        try PhotoImportOwners(directory: photoImportDirectory).record(workOwner.photoKey, for: id)
        let flow = PhotoImportRunFlow(
            client: client, activityCenter: backgroundActivity,
            checkpointURL: photoImportDirectory.appendingPathComponent("\(id).json"))
        photoImportFlows.append(flow)
        return flow
    }

    func recoverPhotoImports() {
        guard canContinuePhotoImports else { return }
        let owners = PhotoImportOwners(directory: photoImportDirectory)
        let owner = workOwner.photoKey
        do {
            guard FileManager.default.fileExists(atPath: photoImportDirectory.path) else { return }
            let selections = try FileManager.default.contentsOfDirectory(
                at: photoImportDirectory, includingPropertiesForKeys: nil
            ).filter { $0.pathExtension == "selection" }
            let selectionURLs = Set(selections)
            for url in try PhotoImportRunCheckpoint.journals(in: photoImportDirectory) {
                do {
                    guard try owners.owner(of: url) == owner else { continue }
                } catch {
                    Diagnostics.report(error, context: "photos.import.owner")
                    continue
                }
                let existing = photoImportFlows.first {
                    $0.liveActivityBatchID == url.deletingPathExtension().lastPathComponent
                }
                var recovered: PhotoImportRunFlow?
                do {
                    let state = try JSONDecoder().decode(
                        PhotoImportRunCheckpoint.self, from: Data(contentsOf: url))
                    let selectionURL = url.deletingPathExtension().appendingPathExtension("selection")
                    if state.needsCancellationSettlement {
                        guard existing?.isBusy != true, existing?.session.hasActiveWork != true,
                            photoImportRecoveryTasks[url] == nil
                        else { continue }
                        let uploader = PhotoImportRunUploader(
                            client: client, checkpointURL: url, selectionCheckpointURL: selectionURL,
                            cancelUploads: { await PhotoImportBackgroundUpload.shared.cancel(files: $0) })
                        recoverPhotoImport(at: url) {
                            try Task.checkCancellation()
                            try await uploader.settleCancellation()
                        }
                    } else if state.shouldResume, existing == nil {
                        let flow = PhotoImportRunFlow(
                            client: client, activityCenter: backgroundActivity, checkpointURL: url)
                        recovered = flow
                        try flow.recover(state, from: url)
                        photoImportFlows.append(flow)
                    } else if !state.shouldResume, !selectionURLs.contains(selectionURL),
                        existing?.isBusy != true, existing?.session.hasActiveWork != true
                    {
                        try state.removeSettledFiles(at: url)
                    }
                } catch {
                    if existing == nil {
                        let flow =
                            recovered
                            ?? PhotoImportRunFlow(
                                client: client, activityCenter: backgroundActivity, checkpointURL: url)
                        flow.noteRecoveryFailure(error)
                        photoImportFlows.append(flow)
                    }
                    Diagnostics.report(error, context: "photos.import.recover")
                }
            }
            for url in selections {
                do {
                    guard try owners.owner(of: url) == owner else { continue }
                } catch {
                    Diagnostics.report(error, context: "photos.import.owner")
                    continue
                }
                let checkpoint = url.deletingPathExtension().appendingPathExtension("json")
                guard photoImportRecoveryTasks[url] == nil,
                    !FileManager.default.fileExists(atPath: checkpoint.path),
                    !photoImportFlows.contains(where: {
                        $0.liveActivityBatchID == checkpoint.deletingPathExtension().lastPathComponent
                    })
                else { continue }
                let flow = PhotoImportRunFlow(
                    client: client, activityCenter: backgroundActivity, checkpointURL: checkpoint)
                photoImportFlows.append(flow)
                let session = sessionGeneration
                recoverPhotoImport(at: url) { [weak self] in
                    do {
                        try await flow.recoverSelection(from: url)
                    } catch {
                        if Task.isCancelled {
                            if let self, self.sessionGeneration == session {
                                self.photoImportFlows.removeAll { $0 === flow }
                            }
                        } else {
                            flow.noteRecoveryFailure(error)
                        }
                        throw error
                    }
                }
            }
            try owners.sweep(keeping: Set(photoImportFlows.map(\.liveActivityBatchID)))
        } catch {
            Diagnostics.report(error, context: "photos.import.recover")
        }
    }

    private func recoverPhotoImport(at url: URL, work: @escaping @MainActor () async throws -> Void) {
        guard photoImportRecoveryTasks[url] == nil else { return }
        let session = sessionGeneration
        photoImportRecoveryTasks[url] = Task { [weak self] in
            defer {
                if let self, self.sessionGeneration == session { self.photoImportRecoveryTasks[url] = nil }
            }
            do {
                try await work()
            } catch {
                if !Task.isCancelled { Diagnostics.report(error, context: "photos.import.recover") }
            }
        }
    }

    func retirePhotoImport(_ flow: PhotoImportRunFlow) {
        let session = sessionGeneration
        Task {
            await flow.session.waitUntilIdle()
            guard session == sessionGeneration, photoImportFlows.contains(where: { $0 === flow }) else {
                return
            }
            let importedIDs = flow.session.importedPhotoIDs
            photoLibrary.selectedIDs.removeAll { importedIDs.contains($0) }
            if flow.session.phase == .cancelled {
                photoImportFlows.removeAll { $0 === flow }
                return
            }
            guard flow.session.phase == .complete, flow.session.progress.failedIDs.isEmpty else { return }
            guard let runID = flow.session.runID else { return }
            do {
                if try await client.photoRunReview(.init(runId: runID)).lifecycle.phase.isReady,
                    session == sessionGeneration
                {
                    photoImportFlows.removeAll { $0 === flow }
                }
            } catch { Diagnostics.report(error, context: "photos.import.retire") }
        }
    }

    func continuePhotoImports() {
        guard canContinuePhotoImports else { return }
        recoverPhotoImports()
        for flow in photoImportFlows { flow.continueAutomatically() }
    }

    func waitForPhotoImports() async {
        let session = sessionGeneration
        let recoveries = Array(photoImportRecoveryTasks.values)
        for task in recoveries { await task.value }
        guard session == sessionGeneration else { return }
        for flow in photoImportFlows {
            await flow.waitForPreparation()
            await flow.session.waitUntilIdle()
        }
    }

    func interruptPhotoImports() {
        for task in photoImportRecoveryTasks.values { task.cancel() }
        for flow in photoImportFlows { flow.interrupt() }
    }

    internal func detachPhotoImports() -> Task<Void, Never> {
        interruptPhotoImports()
        let recoveries = Array(photoImportRecoveryTasks.values)
        let flows = photoImportFlows
        photoImportRecoveryTasks.removeAll()
        photoImportFlows.removeAll()
        return Task {
            for task in recoveries { await task.value }
            for flow in flows {
                await flow.waitForPreparation()
                await flow.session.waitUntilIdle()
            }
        }
    }
}
