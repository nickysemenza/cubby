import CoreGraphics
import CubbyAppServices
import CubbyKit
import CubbyPhotoServices
import Foundation
import Observation

/// What the server confirmed for one hand-off: the photos and where they actually landed (a
/// raised-bed Location's photos may land on a Garden entry).
package struct PhotoCommitConfirmation: Equatable, Sendable {
    package let photoIDs: Set<String>
    package let destination: EntityRef?
    package let isComplete: Bool
}

/// The app-owned bridge between a photo surface and `PendingPhotoCommitQueue`. A sheet hands
/// assigned photos here and can dismiss at once: staging finishes in the background, the job
/// then waits out its Undo window, and confirmation reaches whichever manifest is still alive.
///
/// Each hand-off owns its photos until the server confirms them. Every other ending — a staging
/// failure, a cancelled upload, Undo, Discard — runs the same cleanup: the photos are unlocked in
/// their manifest, optimistic previews are removed and the caller's `onReturned` gets them back.
@MainActor
@Observable
package final class PhotoCommitCoordinator {
    /// A hand-off still staging, before its job reaches the queue.
    package struct Upload: Identifiable, Equatable {
        package let id: UUID
        /// Where the photos are going, as in "Adding to <title>".
        package let title: String
        package let photoIDs: [String]
    }

    /// A hand-off the server just confirmed, shown briefly.
    package struct Added: Equatable {
        package let id: String
        package let title: String
    }

    /// A hand-off that failed before its job was queued; nothing was committed.
    package struct Failure: Identifiable, Equatable {
        package let id = UUID()
        package let title: String
        package let message: String
    }

    /// The latest confirmed single-record attach, for follow-ups such as Location item detection.
    /// `entity`/`recordID` are where the photos actually landed, not the record that was tapped.
    package struct Attached: Identifiable, Equatable {
        package let id: String
        package let entity: EntityKey
        package let recordID: String
        package let title: String
        package let imageID: ImageCode?
    }

    package struct LinkUndo: Identifiable, Equatable {
        package let id: String
        package let deadline: Date
    }

    package let queue: PendingPhotoCommitQueue
    package private(set) var linkUndos: [LinkUndo] = []
    package var linkFailure: Bool { failedLink != nil }
    private var failedLink: MealLinkRestaurantInput?
    package private(set) var uploads: [Upload] = []
    package var failure: Failure?
    package var lastAttached: Attached?
    package private(set) var added: Added?

    @ObservationIgnored private var links: [String: LinkWork] = [:]

    private struct LinkWork {
        let task: Task<Void, Never>
        let onReturned: @MainActor () -> Void
    }

    @ObservationIgnored private var handOffs: [String: HandOff] = [:]
    @ObservationIgnored private var staging: [UUID: (handOff: HandOff, task: Task<Void, Never>?)] = [:]
    @ObservationIgnored private weak var appModel: AppModel?
    /// Mounted toast hosts, innermost presentation last; only the last one draws the toast.
    package private(set) var toastHosts: [UUID] = []

    private struct HandOff {
        weak var manifest: PhotoImportManifest?
        let photoIDs: Set<String>
        /// Optimistic preview id per photo.
        let pendingLocalIDs: [String: String]
        let onReturned: (@MainActor (Set<String>) -> Void)?
        let onConfirmed: (@MainActor (PhotoCommitConfirmation) -> Void)?
    }

    init(queue: PendingPhotoCommitQueue, appModel: AppModel) {
        self.queue = queue
        self.appModel = appModel
        queue.onCommitted = { [weak self] job, result in self?.committed(job, result: result, complete: true)
        }
        queue.onPartiallyCommitted = { [weak self] job, result in
            self?.committed(job, result: result, complete: false)
        }
    }

    /// Library ids of every photo still staging, for the grid's upload badge.
    package var uploadingPhotoIDs: Set<String> { Set(uploads.flatMap(\.photoIDs)) }

    /// The share of `upload`'s bytes sent, from the same meter the Assign sheet shows, so a
    /// hand-off carries its progress over instead of starting again. `nil` until sizes are known.
    package func progress(of upload: Upload) -> Double? {
        staging[upload.id]?.handOff.manifest?.uploads.fraction(of: upload.photoIDs)
    }

    /// Freezes `photoIDs` of `manifest` (each must already have a destination) into a queued group
    /// commit. Returns at once; the photos are locked in the manifest while they stage. `title`
    /// names the destination alone ("4 meals"); the toast words it.
    package func handOff(
        manifest: PhotoImportManifest, photoIDs: Set<String>, title: String,
        onReturned: (@MainActor (Set<String>) -> Void)? = nil,
        onConfirmed: (@MainActor (PhotoCommitConfirmation) -> Void)? = nil
    ) {
        stage(
            manifest: manifest, photoIDs: photoIDs, title: title, uploadID: UUID(), pendingLocalIDs: [:],
            onReturned: onReturned, onConfirmed: onConfirmed
        ) { .group($0) }
    }

    /// Commits every pending photo of `manifest` (already assigned to `target`) as a single-record
    /// attach, showing each photo on the record right away while it uploads. `makeCover` moves the
    /// first photo to the front of the record's images once the attach is confirmed.
    /// `onConfirmed` runs only once the server confirms the attach.
    package func attach(
        manifest: PhotoImportManifest, target: EntityRef, title: String, makeCover: Bool,
        onReturned: (@MainActor (Set<String>) -> Void)? = nil,
        onConfirmed: (@MainActor (PhotoCommitConfirmation) -> Void)? = nil
    ) {
        let photoIDs = Set(manifest.pendingPhotoIDs)
        let uploadID = UUID()
        var pendingLocalIDs: [String: String] = [:]
        for item in manifest.items where photoIDs.contains(item.id) {
            // Unique per hand-off: the same library photo may be attached to two records.
            let id = "photo-attach-\(uploadID.uuidString)-\(item.id)"
            pendingLocalIDs[item.id] = id
            appModel?.addPendingLocalPhoto(
                PendingLocalPhoto(
                    id: id, entity: target.entity, entityID: target.id, image: item.preview,
                    statusLabel: "Uploading…"))
        }
        let cover = makeCover ? manifest.items.first(where: { photoIDs.contains($0.id) })?.id : nil
        stage(
            manifest: manifest, photoIDs: photoIDs, title: title, uploadID: uploadID,
            pendingLocalIDs: pendingLocalIDs, onReturned: onReturned, onConfirmed: onConfirmed
        ) { payload in
            .attach(
                PhotoRecordAttachPayload(
                    payload: payload, entity: target.entity, recordID: target.id, coverClientID: cover))
        }
    }

    /// Link-only cards share the photo toast and its delay. Their photos are already on the meal.
    @discardableResult
    package func linkMeal(
        _ input: MealLinkRestaurantInput, afterUndo: Bool,
        onReturned: @escaping @MainActor () -> Void = {}
    ) -> Bool {
        let id = input.mealId
        guard let appModel, appModel.canContinuePhotoImports, links[id] == nil else { return false }
        if failedLink?.mealId == id { failedLink = nil }
        let session = appModel.sessionGeneration
        let client = appModel.client
        let delay = afterUndo ? queue.undoWindow : .zero
        if afterUndo {
            let seconds = Double(delay.components.seconds) + Double(delay.components.attoseconds) / 1e18
            linkUndos.append(.init(id: id, deadline: Date.now.addingTimeInterval(seconds)))
        }
        let task = PhotoMealLinkDelay.schedule(wait: { try await Task.sleep(for: delay) }) {
            [weak self, weak appModel] in
            guard let self else { return }
            linkUndos.removeAll { $0.id == id }
            defer { links[id] = nil }
            guard let appModel, appModel.sessionGeneration == session, appModel.canContinuePhotoImports
            else { return }
            do {
                _ = try await client.linkMealRestaurant(input)
                guard !Task.isCancelled, appModel.sessionGeneration == session else { return }
                appModel.recordEntityMutation(keys: [.meal, .place])
            } catch {
                // The card can be used again. Do not expose charge or location data in an error.
                guard !Task.isCancelled, appModel.sessionGeneration == session else { return }
                onReturned()
                if afterUndo { failedLink = input }
            }
        }
        links[id] = .init(task: task, onReturned: onReturned)
        return true
    }

    package func retryLink() {
        guard let failedLink else { return }
        linkMeal(failedLink, afterUndo: true)
    }

    package func dismissLinkFailure() { failedLink = nil }

    package func undoLink(_ id: String) {
        guard linkUndos.contains(where: { $0.id == id }), let work = links.removeValue(forKey: id)
        else { return }
        linkUndos.removeAll { $0.id == id }
        work.task.cancel()
        work.onReturned()
    }

    /// Cancels a job still inside its Undo window and gives its photos back.
    @discardableResult
    package func undo(jobID: String) -> Bool {
        guard queue.undo(jobID: jobID) else { return false }
        if let handOff = handOffs.removeValue(forKey: jobID) { returnPhotos(handOff.photoIDs, of: handOff) }
        return true
    }

    /// Drops a failed, interrupted or partly confirmed job. Confirmed photos stay committed; the
    /// rest go back to their manifest.
    package func discard(jobID: String) {
        let confirmed = queue.confirmedClientIDs(of: jobID)
        queue.discard(jobID: jobID)
        guard queue.job(jobID) == nil, let handOff = handOffs.removeValue(forKey: jobID) else { return }
        for id in confirmed {
            if let local = handOff.pendingLocalIDs[id] { appModel?.removePendingLocalPhoto(id: local) }
        }
        returnPhotos(handOff.photoIDs.subtracting(confirmed), of: handOff)
    }

    /// Stops a hand-off that is still staging; nothing reaches the queue.
    package func cancelUpload(_ id: UUID) {
        staging[id]?.task?.cancel()
        staging[id]?.handOff.manifest?.endUploadHandOff(id)
    }

    /// Retires the coordinator (sign-out, account or server switch): nothing more is sent, any
    /// optimistic previews are cleared, and journals wait on disk unless `discardPersisted` is set.
    package func suspend(discardPersisted: Bool = false) {
        for (id, entry) in staging {
            entry.task?.cancel()
            // Nothing may keep uploading for this session, sheet open or not.
            entry.handOff.manifest?.endUploadHandOff(id)
            entry.handOff.manifest?.cancelEagerStaging()
            for local in entry.handOff.pendingLocalIDs.values { appModel?.removePendingLocalPhoto(id: local) }
        }
        for handOff in handOffs.values {
            for local in handOff.pendingLocalIDs.values { appModel?.removePendingLocalPhoto(id: local) }
        }
        for work in links.values { work.task.cancel() }
        links = [:]
        linkUndos = []
        failedLink = nil
        staging = [:]
        uploads = []
        handOffs = [:]
        failure = nil
        lastAttached = nil
        added = nil
        queue.suspend(discardPersisted: discardPersisted)
    }

    // MARK: Toast hosts

    package func registerToastHost(_ id: UUID) {
        toastHosts.removeAll { $0 == id }
        toastHosts.append(id)
    }

    package func unregisterToastHost(_ id: UUID) {
        toastHosts.removeAll { $0 == id }
    }

    // MARK: Staging

    private func stage(
        manifest: PhotoImportManifest, photoIDs: Set<String>, title: String, uploadID: UUID,
        pendingLocalIDs: [String: String], onReturned: (@MainActor (Set<String>) -> Void)?,
        onConfirmed: (@MainActor (PhotoCommitConfirmation) -> Void)?,
        work: @escaping (PhotoImportCommitPayload) -> PendingPhotoCommitWork
    ) {
        let handOff = HandOff(
            manifest: manifest, photoIDs: photoIDs, pendingLocalIDs: pendingLocalIDs, onReturned: onReturned,
            onConfirmed: onConfirmed)
        guard let appModel, appModel.canContinuePhotoImports, !photoIDs.isEmpty else {
            removePendingLocalPhotos(photoIDs, of: handOff)
            return
        }
        let session = appModel.sessionGeneration
        // Before the caller can close its sheet, which stops uploads nothing else is using.
        manifest.beginUploadHandOff(uploadID)
        uploads.append(Upload(id: uploadID, title: title, photoIDs: Array(photoIDs)))
        let client = appModel.client
        staging[uploadID] = (handOff, nil)
        // Runs up to its first wait before this returns, so the photos are already locked: a second
        // tap can't hand them off twice and a late suggestion can't move them.
        let task = Task.immediate { [weak self] in
            var acquired = false
            do {
                let pending = try await manifest.makePendingCommit(photoIDs: photoIDs, client: client)
                acquired = true
                try Task.checkCancellation()
                guard let self, self.appModel?.sessionGeneration == session,
                    self.staging[uploadID] != nil
                else { throw CancellationError() }
                let jobID = try self.queue.enqueuePersisted(
                    work(pending.payload), title: title, files: pending.files)
                self.handOffs[jobID] = handOff
                self.finishStaging(uploadID)
            } catch {
                if acquired { manifest.restoreHandedOff(photoIDs) }
                guard let self, self.appModel?.sessionGeneration == session,
                    self.staging[uploadID] != nil
                else { return }
                self.finishStaging(uploadID)
                self.removePendingLocalPhotos(photoIDs, of: handOff)
                let returned = photoIDs.intersection(manifest.pendingPhotoIDs)
                if !returned.isEmpty { handOff.onReturned?(returned) }
                guard !error.isCancellation else { return }
                self.failure = Failure(title: title, message: error.userMessage)
                Diagnostics.report(error, context: "photos.commit.handOff")
            }
        }
        staging[uploadID]?.task = task
    }

    private func finishStaging(_ id: UUID) {
        staging.removeValue(forKey: id)?.handOff.manifest?.endUploadHandOff(id)
        uploads.removeAll { $0.id == id }
    }

    /// The one cleanup for photos a hand-off gives back uncommitted.
    private func returnPhotos(_ photoIDs: Set<String>, of handOff: HandOff) {
        guard !photoIDs.isEmpty else { return }
        handOff.manifest?.restoreHandedOff(photoIDs)
        removePendingLocalPhotos(photoIDs, of: handOff)
        handOff.onReturned?(photoIDs)
    }

    private func removePendingLocalPhotos(_ photoIDs: Set<String>, of handOff: HandOff) {
        for id in photoIDs {
            if let local = handOff.pendingLocalIDs[id] { appModel?.removePendingLocalPhoto(id: local) }
        }
    }

    private func announceAdded(_ job: PendingPhotoCommitQueue.Job) {
        let added = Added(id: job.id, title: job.title)
        self.added = added
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(3))
            if self?.added == added { self?.added = nil }
        }
    }

    private func committed(
        _ job: PendingPhotoCommitQueue.Job, result: PhotoImportCommitResult, complete: Bool
    ) {
        let handOff = complete ? handOffs.removeValue(forKey: job.id) : handOffs[job.id]
        let confirmed = Set(result.committedClientIDs)
        handOff?.manifest?.markCommitted(result)
        for id in confirmed {
            if let local = handOff?.pendingLocalIDs[id] { appModel?.removePendingLocalPhoto(id: local) }
        }
        let destination = Self.resolvedDestination(of: job.work.payload, result: result)
        if !confirmed.isEmpty {
            handOff?.onConfirmed?(
                PhotoCommitConfirmation(
                    photoIDs: confirmed, destination: destination, isComplete: complete))
        }
        guard let appModel else { return }
        if complete { announceAdded(job) }
        appModel.recordEntityMutation(keys: PhotoImportManifest.affectedKeys(of: job.work.payload))
        if complete, case .attach = job.work, let destination {
            lastAttached = Attached(
                id: job.id, entity: destination.entity, recordID: destination.id,
                title: job.title,
                imageID: result.committedClientIDs.first.flatMap { result.committedImageIDs[$0] })
        }
        let matches = appModel.photoMatches
        let client = appModel.client
        Task { await matches.refresh(client: client, priorityIDs: confirmed) }
    }

    /// Where the first confirmed photo of `payload` landed: an existing destination, or the
    /// record its create draft made.
    package nonisolated static func resolvedDestination(
        of payload: PhotoImportCommitPayload, result: PhotoImportCommitResult
    ) -> EntityRef? {
        let confirmed = Set(result.committedClientIDs)
        for item in payload.items where confirmed.contains(item.clientID) {
            guard let routeID = item.routeID,
                let route = PhotoImportCatalog.ingressRoutes.first(where: { $0.id == routeID })
            else { continue }
            switch item.destination {
            case .existing(let candidateID):
                return EntityRef(entity: route.target, id: candidateID)
            case .create(let draftID):
                if let created = result.createdDestinations[draftID] {
                    return EntityRef(entity: route.target, id: created)
                }
            case .unattached:
                continue
            }
        }
        return nil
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

/// The wait can be driven by a test. Cancellation is checked even when the wait has just elapsed.
@MainActor
enum PhotoMealLinkDelay {
    static func schedule(
        wait: @escaping @MainActor () async throws -> Void,
        send: @escaping @MainActor () async -> Void
    ) -> Task<Void, Never> {
        Task {
            do {
                try await wait()
                try Task.checkCancellation()
                await send()
            } catch {}
        }
    }
}
