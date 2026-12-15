import CubbyAppServices
import CubbyKit
import CubbyPhotoServices
import Foundation

package extension AppModel {
    private var photoImportDirectory: URL {
        URL.applicationSupportDirectory.appendingPathComponent("Cubby/photo-imports", isDirectory: true)
            .appendingPathComponent(baseURL.absoluteString.data(using: .utf8)!.sha256Hex, isDirectory: true)
    }

    /// The signed-in account on this server, as an opaque digest: pending commits and their
    /// journals belong to it, so a sign-out or account switch never sends one account's photos
    /// with another's credential. The client has no stable account id, so the session credential
    /// stands in for it (the same key Camera's recount drafts use).
    private var photoCommitOwner: String {
        let credentialKey: String =
            switch credential {
            case .some(.bearer(let token)), .some(.apiKey(let token)): token
            case nil: "signed-out"
            }
        return "\(baseURL.absoluteString)|\(credentialKey)".data(using: .utf8)!.sha256Hex
    }

    /// The app-owned queue of photo commits waiting out their Undo window or still sending.
    /// It outlives any review sheet, persists under the account's own directory, and recovers on
    /// first access without resending anything whose outcome is unknown.
    var pendingPhotoCommits: PendingPhotoCommitQueue { photoCommits.queue }

    /// Hands assigned photos to `pendingPhotoCommits` from any sheet, tracks their staging and
    /// routes Undo and confirmation back to the manifest that owned them. One per account and
    /// server; switching either retires the previous one.
    var photoCommits: PhotoCommitCoordinator {
        let key = PhotoCommitCoordinatorRegistry.Key(model: ObjectIdentifier(self), owner: photoCommitOwner)
        if let coordinator = PhotoCommitCoordinatorRegistry.coordinators[key] { return coordinator }
        retirePhotoCommits()
        let queue = PendingPhotoCommitQueue(
            client: client,
            store: PendingPhotoCommitStore(
                directory: photoImportDirectory.appendingPathComponent("pending-commits", isDirectory: true)
                    .appendingPathComponent(key.owner, isDirectory: true)),
            attachFollowUp: PhotoCommitCoordinator.followUp(client: client),
            reportError: { error, context in Diagnostics.report(error, context: context) })
        if phase == .signedIn { queue.recover() }
        let coordinator = PhotoCommitCoordinator(queue: queue, appModel: self)
        PhotoCommitCoordinatorRegistry.coordinators[key] = coordinator
        return coordinator
    }

    /// Suspends this model's pending photo commits (sign-out, account or server switch). When
    /// `discardPersisted` is true (explicit sign-out, where the session token is revoked), drops
    /// the revoked session's journals and retained files so they are not stranded on disk.
    func retirePhotoCommits(discardPersisted: Bool = false) {
        let model = ObjectIdentifier(self)
        for (key, coordinator) in PhotoCommitCoordinatorRegistry.coordinators where key.model == model {
            coordinator.suspend(discardPersisted: discardPersisted)
            PhotoCommitCoordinatorRegistry.coordinators.removeValue(forKey: key)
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
        let flow = PhotoImportRunFlow(
            client: client, activityCenter: backgroundActivity,
            checkpointURL: photoImportDirectory.appendingPathComponent("\(UUID().uuidString).json"))
        photoImportFlows.append(flow)
        return flow
    }

    func recoverPhotoImports() {
        do {
            for url in try PhotoImportRunCheckpoint.journals(in: photoImportDirectory) {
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
                ).filter { $0.pathExtension == "selection" }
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
/// model and account-on-server, so no two accounts or servers ever share a queue.
@MainActor
private enum PhotoCommitCoordinatorRegistry {
    struct Key: Hashable {
        let model: ObjectIdentifier
        let owner: String
    }

    static var coordinators: [Key: PhotoCommitCoordinator] = [:]
}
