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
    var pendingPhotoCommits: PendingPhotoCommitQueue { photoCommits.queue }

    /// Hands assigned photos to `pendingPhotoCommits` from any sheet, tracks their staging and
    /// routes Undo and confirmation back to the manifest that owned them. One per account and
    /// server; switching either retires the previous one.
    var photoCommits: PhotoCommitCoordinator {
        let key = PhotoCommitCoordinatorRegistry.Key(model: ObjectIdentifier(self), owner: workOwner)
        if let coordinator = PhotoCommitCoordinatorRegistry.coordinators[key] { return coordinator }
        retirePhotoCommits()
        let queue = PendingPhotoCommitQueue(
            client: client,
            store: photoCommitStore(owner: key.owner),
            attachFollowUp: PhotoCommitCoordinator.followUp(client: client),
            reportError: { error, context in Diagnostics.report(error, context: context) })
        if phase == .signedIn { queue.recover() }
        let coordinator = PhotoCommitCoordinator(queue: queue, appModel: self)
        PhotoCommitCoordinatorRegistry.coordinators[key] = coordinator
        return coordinator
    }

    /// Suspends this model's pending photo commits (session end, account or server switch) and
    /// returns the queues: each may still finish one journal write, so the next session waits for
    /// `waitUntilStopped()`. `discardPersisted` (the member's own sign-out) also deletes the
    /// journals and retained files; otherwise they wait for the same account.
    @discardableResult
    func retirePhotoCommits(discardPersisted: Bool = false) -> [PendingPhotoCommitQueue] {
        let model = ObjectIdentifier(self)
        return PhotoCommitCoordinatorRegistry.coordinators.filter { $0.key.model == model }
            .map { key, coordinator in
                coordinator.suspend(discardPersisted: discardPersisted)
                PhotoCommitCoordinatorRegistry.coordinators.removeValue(forKey: key)
                return coordinator.queue
            }
    }

    /// Keeps the running coordinator, whose queue has just moved to `owner`'s journals.
    internal func rekeyPhotoCommits(to owner: WorkOwner) {
        let model = ObjectIdentifier(self)
        guard
            let coordinator = PhotoCommitCoordinatorRegistry.coordinators.removeValue(
                forKey: .init(model: model, owner: workOwner))
        else { return }
        PhotoCommitCoordinatorRegistry.coordinators[.init(model: model, owner: owner)] = coordinator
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
        CountDrafts.move(from: from, to: to)
    }

    internal func discardCountDrafts() { CountDrafts.discard(workOwner) }

    /// Import runs kept before owners were recorded belong to the login this app already had. That
    /// is known only the first time this version opens a server; a run found without an owner
    /// after a fresh sign-in could be anyone's, so it stays on disk unsent.
    internal func claimUnownedPhotoImports(from login: CredentialProvider.Login?) {
        let key = "cubby.photo-import-owners.v1.\(Data(baseURL.absoluteString.utf8).sha256Hex)"
        guard !UserDefaults.standard.bool(forKey: key) else { return }
        do {
            if let login {
                let owner =
                    login.accountID.map(accountWork)
                    ?? WorkOwner(server: baseURL, credential: login.credential)
                try PhotoImportOwners(directory: photoImportDirectory).claimUnowned(for: owner.photoKey)
            }
            UserDefaults.standard.set(true, forKey: key)
        } catch {
            Diagnostics.report(error, context: "photos.import.claim")
        }
    }

    var latestPhotoImportFlows: [PhotoImportRunFlow] {
        photoImportFlows.filter { flow in
            guard let runID = flow.session.runID else { return true }
            return photoImportFlows.last(where: { $0.session.runID == runID }) === flow
        }
    }

    var hasPendingPhotoImports: Bool { photoImportFlows.contains { $0.hasPendingWork } }

    func makePhotoImportFlow() -> PhotoImportRunFlow {
        let id = UUID().uuidString
        do {
            try PhotoImportOwners(directory: photoImportDirectory).record(workOwner.photoKey, for: id)
        } catch {
            Diagnostics.report(error, context: "photos.import.owner")
        }
        let flow = PhotoImportRunFlow(
            client: client, activityCenter: backgroundActivity,
            checkpointURL: photoImportDirectory.appendingPathComponent("\(id).json"))
        photoImportFlows.append(flow)
        return flow
    }

    func recoverPhotoImports() {
        let owners = PhotoImportOwners(directory: photoImportDirectory)
        let owner = workOwner.photoKey
        do {
            for url in try PhotoImportRunCheckpoint.journals(in: photoImportDirectory)
            where owners.owner(of: url) == owner {
                let existing = photoImportFlows.first {
                    $0.liveActivityBatchID == url.deletingPathExtension().lastPathComponent
                }
                let flow = PhotoImportRunFlow(
                    client: client, activityCenter: backgroundActivity, checkpointURL: url)
                do {
                    let state = try JSONDecoder().decode(
                        PhotoImportRunCheckpoint.self, from: Data(contentsOf: url))
                    if state.needsCancellationSettlement {
                        guard existing?.session.hasActiveWork != true else { continue }
                        let client = client
                        Task {
                            do {
                                try await PhotoImportRunUploader(client: client, checkpointURL: url)
                                    .settleCancellation()
                            } catch { Diagnostics.report(error, context: "photos.import.settleCancellation") }
                        }
                    } else if state.shouldResume {
                        guard existing == nil else { continue }
                        try flow.recover(state, from: url)
                        photoImportFlows.append(flow)
                    }
                } catch {
                    if existing == nil {
                        flow.noteRecoveryFailure(error)
                        photoImportFlows.append(flow)
                    }
                    Diagnostics.report(error, context: "photos.import.recover")
                }
            }
            if FileManager.default.fileExists(atPath: photoImportDirectory.path) {
                let selections = try FileManager.default.contentsOfDirectory(
                    at: photoImportDirectory, includingPropertiesForKeys: nil
                ).filter { $0.pathExtension == "selection" && owners.owner(of: $0) == owner }
                for url in selections {
                    let checkpoint = url.deletingPathExtension().appendingPathExtension("json")
                    guard !FileManager.default.fileExists(atPath: checkpoint.path),
                        !photoImportFlows.contains(where: {
                            $0.liveActivityBatchID == checkpoint.deletingPathExtension().lastPathComponent
                        })
                    else { continue }
                    let flow = PhotoImportRunFlow(
                        client: client, activityCenter: backgroundActivity, checkpointURL: checkpoint)
                    photoImportFlows.append(flow)
                    Task {
                        do { try await flow.recoverSelection(from: url) } catch {
                            flow.noteRecoveryFailure(error)
                            Diagnostics.report(error, context: "photos.import.recoverSelection")
                        }
                    }
                }
                try owners.sweep(keeping: Set(photoImportFlows.map(\.liveActivityBatchID)))
            }
        } catch {
            Diagnostics.report(error, context: "photos.import.recover")
        }
    }

    func retirePhotoImport(_ flow: PhotoImportRunFlow) {
        Task {
            await flow.session.waitUntilIdle()
            let importedIDs = flow.session.importedPhotoIDs
            photoLibrary.selectedIDs.removeAll { importedIDs.contains($0) }
            if flow.session.phase == .cancelled {
                photoImportFlows.removeAll { $0 === flow }
                return
            }
            guard flow.session.phase == .complete, flow.session.progress.failedIDs.isEmpty else { return }
            guard let runID = flow.session.runID else { return }
            do {
                if try await client.photoRunReview(.init(runId: runID)).lifecycle.phase.isReady {
                    photoImportFlows.removeAll { $0 === flow }
                }
            } catch { Diagnostics.report(error, context: "photos.import.retire") }
        }
    }

    func continuePhotoImports() {
        guard phase == .signedIn else { return }
        recoverPhotoImports()
        for flow in photoImportFlows { flow.continueAutomatically() }
    }

    func waitForPhotoImports() async {
        for flow in photoImportFlows { await flow.session.waitUntilIdle() }
    }

    func interruptPhotoImports() {
        for flow in photoImportFlows { flow.interrupt() }
    }
}

/// Stored storage for `AppModel.photoCommits`, which an extension cannot hold itself. Keyed by
/// model and owner, so no two accounts or servers ever share a queue.
@MainActor
private enum PhotoCommitCoordinatorRegistry {
    struct Key: Hashable {
        let model: ObjectIdentifier
        let owner: WorkOwner
    }

    static var coordinators: [Key: PhotoCommitCoordinator] = [:]
}
