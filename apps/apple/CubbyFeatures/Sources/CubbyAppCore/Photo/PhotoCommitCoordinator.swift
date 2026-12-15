import CoreGraphics
import CubbyAppServices
import CubbyKit
import CubbyPhotoServices
import Foundation
import Observation

/// The app-owned bridge between a photo surface and `PendingPhotoCommitQueue`. A sheet hands
/// assigned photos here and can dismiss at once: staging finishes in the background, the job
/// then waits out its Undo window, and confirmation reaches whichever manifest is still alive.
/// Undo restores the photos to their manifest (and, for the Photos tab, its selection).
@MainActor
@Observable
package final class PhotoCommitCoordinator {
    /// A hand-off still staging, before its job reaches the queue.
    package struct Upload: Identifiable, Equatable {
        package let id: UUID
        package let title: String
        package let photoIDs: [String]
        package var progress: Double?
    }

    /// A hand-off that failed before its job was queued; nothing was committed.
    package struct Failure: Identifiable, Equatable {
        package let id = UUID()
        package let title: String
        package let message: String
    }

    /// The latest confirmed single-record attach, for follow-ups such as Location item detection.
    package struct Attached: Identifiable, Equatable {
        package let id: String
        package let entity: EntityKey
        package let recordID: String
        package let title: String
        package let imageID: ImageCode?
    }

    package let queue: PendingPhotoCommitQueue
    package private(set) var uploads: [Upload] = []
    package var failure: Failure?
    package var lastAttached: Attached?

    @ObservationIgnored private var handOffs: [String: HandOff] = [:]
    @ObservationIgnored private weak var appModel: AppModel?

    private struct HandOff {
        weak var manifest: PhotoImportManifest?
        let photoIDs: Set<String>
        let pendingLocalIDs: [String]
        let onUndo: (@MainActor () -> Void)?
    }

    init(queue: PendingPhotoCommitQueue, appModel: AppModel) {
        self.queue = queue
        self.appModel = appModel
        queue.onCommitted = { [weak self] job, result in self?.committed(job, result: result) }
    }

    /// Library ids of every photo still staging, for the grid's upload badge.
    package var uploadingPhotoIDs: Set<String> { Set(uploads.flatMap(\.photoIDs)) }

    /// Freezes `photoIDs` of `manifest` (each must already have a destination) into a queued group
    /// commit. Returns at once; the photos are locked in the manifest while they stage.
    package func handOff(
        manifest: PhotoImportManifest, photoIDs: Set<String>, title: String,
        onUndo: (@MainActor () -> Void)? = nil
    ) {
        stage(manifest: manifest, photoIDs: photoIDs, title: title, pendingLocalIDs: [], onUndo: onUndo) {
            .group($0)
        }
    }

    /// Commits every pending photo of `manifest` (already assigned to `target`) as a single-record
    /// attach, showing each photo on the record right away while it uploads. `makeCover` moves the
    /// first photo to the front of the record's images once the attach is confirmed.
    package func attach(
        manifest: PhotoImportManifest, target: EntityRef, title: String, makeCover: Bool,
        onUndo: (@MainActor () -> Void)? = nil
    ) {
        let photoIDs = Set(manifest.pendingPhotoIDs)
        var pendingLocalIDs: [String] = []
        for item in manifest.items where photoIDs.contains(item.id) {
            let id = "photo-attach-\(item.id)"
            pendingLocalIDs.append(id)
            appModel?.addPendingLocalPhoto(
                PendingLocalPhoto(
                    id: id, entity: target.entity, entityID: target.id, image: item.preview,
                    statusLabel: "Uploading…"))
        }
        let cover = makeCover ? manifest.items.first(where: { photoIDs.contains($0.id) })?.id : nil
        stage(
            manifest: manifest, photoIDs: photoIDs, title: "Added to \(title)",
            pendingLocalIDs: pendingLocalIDs,
            onUndo: onUndo
        ) { payload in
            .attach(
                PhotoRecordAttachPayload(
                    payload: payload, entity: target.entity, recordID: target.id, coverClientID: cover))
        }
    }

    /// Cancels a job still inside its Undo window and gives its photos back to their manifest.
    @discardableResult
    package func undo(jobID: String) -> Bool {
        guard queue.undo(jobID: jobID) else { return false }
        if let handOff = handOffs.removeValue(forKey: jobID) {
            handOff.manifest?.restoreHandedOff(handOff.photoIDs)
            for id in handOff.pendingLocalIDs { appModel?.removePendingLocalPhoto(id: id) }
            handOff.onUndo?()
        }
        return true
    }

    private func stage(
        manifest: PhotoImportManifest, photoIDs: Set<String>, title: String, pendingLocalIDs: [String],
        onUndo: (@MainActor () -> Void)?, work: @escaping (PhotoImportCommitPayload) -> PendingPhotoCommitWork
    ) {
        guard let appModel, !photoIDs.isEmpty else { return }
        let upload = Upload(id: UUID(), title: title, photoIDs: Array(photoIDs), progress: nil)
        uploads.append(upload)
        let client = appModel.client
        let sink: @MainActor (PhotoImportTransactionProgress) -> Void = { [weak self] progress in
            self?.report(progress, for: upload.id)
        }
        Task { [weak self] in
            defer { self?.uploads.removeAll { $0.id == upload.id } }
            do {
                let payload = try await manifest.makePendingCommit(photoIDs: photoIDs, client: client) {
                    progress in
                    Task { @MainActor in sink(progress) }
                }
                guard let self else { return }
                let jobID = queue.enqueue(work(payload), title: title)
                handOffs[jobID] = HandOff(
                    manifest: manifest, photoIDs: photoIDs, pendingLocalIDs: pendingLocalIDs, onUndo: onUndo)
            } catch {
                for id in pendingLocalIDs { self?.appModel?.removePendingLocalPhoto(id: id) }
                self?.failure = Failure(title: title, message: error.userMessage)
                Diagnostics.report(error, context: "photos.commit.handOff")
            }
        }
    }

    private func report(_ progress: PhotoImportTransactionProgress, for id: UUID) {
        guard let index = uploads.firstIndex(where: { $0.id == id }) else { return }
        switch progress {
        case .staging: uploads[index].progress = nil
        case .uploading(let completed, let total):
            uploads[index].progress = total > 0 ? Double(completed) / Double(total) : nil
        case .committing: uploads[index].progress = 1
        }
    }

    private func committed(_ job: PendingPhotoCommitQueue.Job, result: PhotoImportCommitResult) {
        let handOff = handOffs.removeValue(forKey: job.id)
        handOff?.manifest?.markCommitted(result)
        for id in handOff?.pendingLocalIDs ?? [] { appModel?.removePendingLocalPhoto(id: id) }
        guard let appModel else { return }
        appModel.recordEntityMutation(keys: PhotoImportManifest.affectedKeys(of: job.work.payload))
        if case .attach(let attach) = job.work {
            lastAttached = Attached(
                id: job.id, entity: attach.entity, recordID: attach.recordID,
                title: job.title,
                imageID: result.committedClientIDs.first.flatMap { result.committedImageIDs[$0] })
        }
        let committed = Set(result.committedClientIDs)
        let matches = appModel.photoMatches
        let client = appModel.client
        Task { await matches.refresh(client: client, priorityIDs: committed) }
    }

    /// Applied once an attach's images are committed: moves the cover photo to the front.
    nonisolated static func followUp(client: CubbyClient) -> PendingPhotoCommitQueue.AttachFollowUp {
        { attach, result in
            if let cover = attach.coverClientID, let imageID = result.committedImageIDs[cover] {
                let existing = try await client.imageIDs(entity: attach.entity, id: attach.recordID)
                    .filter { $0 != imageID }
                try await client.setImageOrder(
                    [imageID] + existing, entity: attach.entity, id: attach.recordID)
            }
            let lifted = attach.coverClientID ?? result.committedClientIDs.first
            if let lift = attach.subjectLift, lift.removesBackground,
                let imageID = lifted.flatMap({ result.committedImageIDs[$0] })
            {
                try await client.update(
                    EntityCatalog[.image], id: imageID.rawValue,
                    patch: EntityPatch(values: ["useOriginal": .bool(false)]))
            }
        }
    }
}
