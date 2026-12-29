import CubbyAppServices
import CubbyKit
import SwiftUI
import Synchronization
import UserNotifications

/// The upload policy for the run being uploaded, shared with the uploader's condition and PUT
/// closures (created before the batch size is known).
private nonisolated final class PhotoImportRunPolicy: Sendable {
    private let value = Mutex(PhotoImportConditions.Policy.background)
    var current: PhotoImportConditions.Policy { value.withLock { $0 } }
    func set(_ policy: PhotoImportConditions.Policy) { value.withLock { $0 = policy } }
}

/// The state behind the bulk "Add to import run" flow: pick or start a `photo_inventory` run,
/// materialize the selection, then hand it to `PhotoImportRunSession`. There is no per-photo
/// destination step — `preparedPhotos` goes into the run in picker order and that is the entire
/// decision the user makes here, matching the "select photos and that's it" requirement this
/// flow exists for, up to `SharedConstants.photoRunImageLimit` per run (the manifest-based
/// `PhotoImportManifest` owns per-photo routing).
@MainActor
@Observable
package final class PhotoImportRunFlow {
    package enum Step: Equatable {
        case choosingRun
        case preparing(completed: Int, total: Int)
        case preparationNeedsAttention
        case running
    }

    package private(set) var step: Step = .choosingRun
    package private(set) var openRuns: [EntityRow] = []
    package private(set) var loadingRuns = false
    package private(set) var prepareError: String?
    package private(set) var preparingWaitingReason: String?
    package private(set) var failedPreparationItems: [PhotoSelectionItem] = []
    package private(set) var preparationErrors: [String: String] = [:]
    package private(set) var unavailablePreparationItems: [PhotoImportSelectionCheckpoint.Unavailable] = []

    package var notes = ""
    package var usesExternalProcessor = false
    package private(set) var notifyWhenReady = false
    package private(set) var notificationError: String?
    /// What the system allows now; `notifyWhenReady` keeps the member's choice either way.
    package private(set) var notificationPermission: UNAuthorizationStatus?
    package var selectedOwnerID: LedgerPartyShortcode?
    package var selectedLocationID: LocationCode?
    package var ownsItemsNow = true

    package let session: PhotoImportRunSession
    private var preparedPhotos: [PhotoImportRunPhoto] = []
    private var flowTask: Task<Void, Never>?
    private var interrupted = false
    private var userCancelled = false
    private var selectedItems: [PhotoSelectionItem] = []
    private var selectedRunID: RunShortcode?
    private var selectedCreateRun: PhotoImportCreateRunInput?
    /// Injected for tests; otherwise the shared conditions under this run's policy.
    private let injectedPreparationWait: PhotoImportConditions.Wait?
    private var waitForPreparationConditions: PhotoImportConditions.Wait {
        if let injectedPreparationWait { return injectedPreparationWait }
        let policy = policy
        return { changed in
            try await PhotoImportConditions.shared.wait(policy: policy.current, report: changed)
        }
    }
    private let materializePhoto: @MainActor (PhotoSelectionItem) async throws -> PhotoFile
    private let activityID = "photo-run-upload-\(UUID().uuidString)"
    private let policy = PhotoImportRunPolicy()
    /// Files and analyses another flow already prepared (a manifest handing its selection over).
    private var seededPhotos: [String: (file: PhotoFile, analysis: PhotoLocalAnalysis)] = [:]
    private var seededStaging: [String: PhotoStagedImage] = [:]
    private var startedAt: Date?
    private let checkpointURL: URL?
    private var selectionCheckpointURL: URL? {
        checkpointURL?.deletingPathExtension().appendingPathExtension("selection")
    }

    package init(
        client: CubbyClient, activityCenter: BackgroundActivityCenter? = nil, checkpointURL: URL? = nil,
        notificationPreferences: NotificationPreferences = .shared,
        waitForPreparationConditions: PhotoImportConditions.Wait? = nil,
        materializePhoto: @escaping @MainActor (PhotoSelectionItem) async throws -> PhotoFile = {
            try await $0.materialize()
        }
    ) {
        self.checkpointURL = checkpointURL
        self.injectedPreparationWait = waitForPreparationConditions
        self.materializePhoto = materializePhoto
        // A small run (≤ `Policy.maximumInteractiveItems`) is something the member is watching:
        // it uploads in the foreground session, cellular allowed. Larger runs keep waiting for
        // unmetered, non-low-power conditions and use the background session.
        let policy = policy
        session = PhotoImportRunSession(
            uploader: PhotoImportRunUploader(
                client: client, checkpointURL: checkpointURL,
                selectionCheckpointURL: checkpointURL?.deletingPathExtension().appendingPathExtension(
                    "selection"),
                waitForConditions: { changed in
                    try await PhotoImportConditions.shared.wait(policy: policy.current, report: changed)
                },
                waitingReason: { PhotoImportConditions.shared.waitingReason(for: policy.current) },
                systemConditionsFavorable: {
                    PhotoImportConditions.shared.waitingReason(for: policy.current) == nil
                },
                cancelUploads: { await PhotoImportBackgroundUpload.shared.cancel(files: $0) },
                put: { file, url, contentType in
                    if policy.current.allowsCellular {
                        try await PresignedUpload.putFile(file, to: url, contentType: contentType)
                    } else {
                        try await PhotoImportBackgroundUpload.shared.put(
                            file: file, to: url, contentType: contentType)
                    }
                }), reportDiagnostic: { error in Diagnostics.report(error, context: "photos.import.upload") })
        activityCenter?.register(self)
        notifyWhenReady = notificationPreferences.importNotificationsEnabled
    }

    package func setNotificationPreference(_ enabled: Bool) {
        notifyWhenReady = enabled
        notificationError = nil
        guard enabled else { return }
        Task {
            do {
                _ = try await NotificationSystemPermission.request()
                await refreshNotificationPermission()
            } catch {
                await refreshNotificationPermission()
                // A refusal the system already records shows in the permission row instead.
                guard notificationPermission != .denied else { return }
                Diagnostics.report(error, context: "photos.import.notification.permission")
                notificationError = error.userMessage
                notifyWhenReady = false
            }
        }
    }

    package func refreshNotificationPermission() async {
        notificationPermission = await NotificationSystemPermission.status()
    }

    package func recover(from checkpointURL: URL) throws {
        try recover(
            JSONDecoder().decode(PhotoImportRunCheckpoint.self, from: Data(contentsOf: checkpointURL)),
            from: checkpointURL)
    }

    package func recover(_ state: PhotoImportRunCheckpoint, from checkpointURL: URL) throws {
        let recoveredPhotos = try state.materializedPhotos(at: checkpointURL)
        notifyWhenReady = state.notificationsRequested
        preparedPhotos = recoveredPhotos
        selectedRunID = state.runID
        selectedCreateRun = state.createRun
        prepareError = nil
        policy.set(.forBatch(count: preparedPhotos.count))
        step = .running
        startedAt = .now
        session.start(
            preparedPhotos, runID: state.runID, createRun: state.createRun,
            notificationsRequested: notifyWhenReady)
    }

    package func interrupt() {
        interrupted = true
        flowTask?.cancel()
        session.interrupt()
    }

    package func continueAutomatically() {
        guard interrupted, !userCancelled, flowTask == nil, !session.hasActiveWork else { return }
        interrupted = false
        if session.phase != .idle, !preparedPhotos.isEmpty {
            retryFailedUploads()
        } else if !selectedItems.isEmpty {
            begin(
                items: selectedItems, runID: selectedRunID, createRun: selectedCreateRun,
                persistSelection: false
            ) { [self] in
                session.start(
                    preparedPhotos, runID: selectedRunID, createRun: selectedCreateRun,
                    notificationsRequested: notifyWhenReady)
            }
        }
    }

    package var preparedPhotoIDs: [String] { preparedPhotos.map(\.id) }
    package func waitForPreparation() async {
        while let flowTask { await flowTask.value }
    }

    package var liveActivityBatchID: String {
        checkpointURL?.deletingPathExtension().lastPathComponent ?? activityID
    }

    package var selectedPhotos: [PhotoSelectionItem] { selectedItems }
    package var needsAttention: Bool {
        guard !userCancelled else { return false }
        if step == .preparationNeedsAttention { return true }
        if case .failed = session.phase { return true }
        return false
    }
    package var canContinuePreparation: Bool { !preparedPhotos.isEmpty }

    /// Hands over photos another flow already materialized, analyzed or staged (the review
    /// manifest's `preparedPhotos` and `stagedImages()`), so the run neither re-reads nor
    /// re-uploads them. Call before `startNewRun`/`useExistingRun`.
    package func seed(
        prepared: [String: (file: PhotoFile, analysis: PhotoLocalAnalysis)],
        staged: [String: PhotoStagedImage] = [:]
    ) {
        seededPhotos.merge(prepared) { _, new in new }
        seededStaging.merge(staged) { _, new in new }
    }

    private func materialize(_ item: PhotoSelectionItem) async throws -> PhotoImportRunPhoto {
        try Task.checkCancellation()
        if let seeded = seededPhotos[item.id] {
            return PhotoImportRunPhoto(
                id: item.id, file: seeded.file,
                provenance: PhotoAnalysisProvenance(
                    source: item.provenanceSource,
                    localIdentifier: item.localIdentifier, filename: seeded.file.filename),
                library: item.importLibraryFields(file: seeded.file), analysis: seeded.analysis,
                staged: seededStaging[item.id].map {
                    PhotoImportRunPhoto.Staged(imageID: $0.imageID, sha256: seeded.analysis.sha256)
                })
        }
        preparingWaitingReason = PhotoImportConditions.shared.waitingReason(for: policy.current)
        do {
            defer { preparingWaitingReason = nil }
            try await waitForPreparationConditions { reason in
                await MainActor.run { self.preparingWaitingReason = reason }
            }
        }
        let file = try await materializePhoto(item)
        try Task.checkCancellation()
        return PhotoImportRunPhoto(
            id: item.id, file: file,
            provenance: PhotoAnalysisProvenance(
                source: item.provenanceSource,
                localIdentifier: item.localIdentifier, filename: file.filename),
            library: item.importLibraryFields(file: file))
    }

    package func retryPreparation(_ id: String? = nil) {
        guard flowTask == nil, !session.hasActiveWork, !userCancelled else { return }
        let failures = failedPreparationItems.filter { id == nil || $0.id == id }
        guard !failures.isEmpty else { return }
        step = .preparing(completed: preparedPhotos.count, total: selectedItems.count)
        flowTask = Task { [self] in
            for item in failures {
                do {
                    preparedPhotos.append(try await materialize(item))
                    failedPreparationItems.removeAll { $0.id == item.id }
                    preparationErrors.removeValue(forKey: item.id)
                } catch is CancellationError {
                    flowTask = nil
                    step = .preparationNeedsAttention
                    return
                } catch {
                    Diagnostics.report(error, context: "photos.import.retryPreparation")
                    preparationErrors[item.id] = error.userMessage
                }
            }
            flowTask = nil
            if !Task.isCancelled, failedPreparationItems.isEmpty, unavailablePreparationItems.isEmpty {
                startPreparedSelection()
            } else {
                step = .preparationNeedsAttention
            }
        }
    }

    package func continueWithoutPreparationFailures() {
        guard flowTask == nil, !session.hasActiveWork, !userCancelled, canContinuePreparation else { return }
        startPreparedSelection()
    }

    private func startPreparedSelection() {
        preparedPhotos = selectedItems.compactMap { item in preparedPhotos.first { $0.id == item.id } }
        step = .running
        selectedCreateRun?.imageCount = preparedPhotos.count
        session.start(
            preparedPhotos, runID: selectedRunID, createRun: selectedCreateRun,
            notificationsRequested: notifyWhenReady)
    }

    package var hasPendingWork: Bool { isBusy || (interrupted && !userCancelled) }

    package var isBusy: Bool {
        if flowTask != nil { return true }
        return step == .running && session.hasActiveWork
    }

    /// Best-effort: an empty or failed list still leaves "start a new run" available.
    package func loadOpenRuns(client: CubbyClient) async {
        loadingRuns = true
        defer { loadingRuns = false }
        var filters = EntityFilterState()
        filters.set(
            [RunStatus.running, .needsReview, .completed].map(\.rawValue),
            for: EntityKey.run.filterParameter("status"))
        filters.set([RunPurpose.photoInventory.rawValue], for: EntityKey.run.filterParameter("purpose"))
        do {
            openRuns = try await client.list(EntityCatalog[.run], pageSize: 50, filters: filters).items
        } catch {
            openRuns = []
            Diagnostics.report(error, context: "photos.import.openRuns")
        }
    }

    package func startNewRun(items: [PhotoSelectionItem], client: CubbyClient) {
        let createRun = PhotoImportCreateRunInput(
            ledgerPartyId: selectedOwnerID, notes: notes.isEmpty ? nil : notes,
            defaults: .init(stockIntent: ownsItemsNow ? .receive : .evidence, locationId: selectedLocationID),
            processor: usesExternalProcessor ? .external : .cubby,
            clientBatchId: checkpointURL?.deletingPathExtension().lastPathComponent ?? UUID().uuidString,
            imageCount: items.count)
        begin(items: items, createRun: createRun) { [self] in
            session.start(preparedPhotos, createRun: createRun, notificationsRequested: notifyWhenReady)
        }
    }

    package func useExistingRun(_ id: RunShortcode, items: [PhotoSelectionItem]) {
        begin(items: items, runID: id) { [self] in
            session.start(preparedPhotos, runID: id, notificationsRequested: notifyWhenReady)
        }
    }

    package func noteRecoveryFailure(_ error: any Error) {
        prepareError = error.userMessage
        step = .preparationNeedsAttention
    }

    package func retryRecovery() {
        guard flowTask == nil, !session.hasActiveWork, !userCancelled else { return }
        flowTask = Task { [self] in
            var ownsTask = true
            defer { if ownsTask { flowTask = nil } }
            do {
                try Task.checkCancellation()
                if let checkpointURL, FileManager.default.fileExists(atPath: checkpointURL.path) {
                    try recover(from: checkpointURL)
                } else if let url = selectionCheckpointURL {
                    let archive = try readSelection(from: url)
                    guard !archive.cancelled else { return }
                    let restored = await archive.selection()
                    try Task.checkCancellation()
                    // Applying the selection can replace recovery with a preparation task.
                    ownsTask = false
                    flowTask = nil
                    applyRecoveredSelection(archive, restored: restored)
                }
            } catch is CancellationError {
            } catch {
                Diagnostics.report(error, context: "photos.import.retryRecovery")
                noteRecoveryFailure(error)
            }
        }
    }

    private func readSelection(from url: URL) throws -> PhotoImportSelectionCheckpoint {
        try JSONDecoder().decode(PhotoImportSelectionCheckpoint.self, from: Data(contentsOf: url))
    }

    package func recoverSelection(from url: URL) async throws {
        guard flowTask == nil, !session.hasActiveWork, !userCancelled else { return }
        let archive = try readSelection(from: url)
        guard !archive.cancelled else { return }
        let restored = await archive.selection()
        try Task.checkCancellation()
        guard flowTask == nil, !session.hasActiveWork, !userCancelled else { return }
        applyRecoveredSelection(archive, restored: restored)
    }

    private func applyRecoveredSelection(
        _ archive: PhotoImportSelectionCheckpoint, restored: PhotoImportSelectionCheckpoint.Recovery
    ) {
        notifyWhenReady = archive.notificationsRequested
        prepareError = nil
        var available = Dictionary(
            restored.items.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let retainedIDs = Set(
            preparedPhotos.filter {
                FileManager.default.fileExists(atPath: $0.file.url.path)
            }.map(\.id))
        for item in selectedItems where retainedIDs.contains(item.id) && available[item.id] == nil {
            available[item.id] = item
        }
        unavailablePreparationItems = restored.unavailable.filter { available[$0.id] == nil }
        let items = archive.entries.compactMap { available[$0.id] }
        let recoveredIDs = Set(items.map(\.id))
        preparedPhotos.removeAll { !recoveredIDs.contains($0.id) || !retainedIDs.contains($0.id) }
        selectedRunID = archive.runID
        selectedCreateRun = archive.createRun
        if items.isEmpty {
            selectedItems = []
            failedPreparationItems = []
            preparationErrors = [:]
            step = .preparationNeedsAttention
            return
        }
        begin(items: items, runID: archive.runID, createRun: archive.createRun, persistSelection: false) {
            [self] in
            session.start(
                preparedPhotos, runID: archive.runID, createRun: archive.createRun,
                notificationsRequested: notifyWhenReady)
        }
    }

    /// Retries the retained selection; confirmed photos keep their original server identifiers.
    package func retryFailedUploads() {
        guard !preparedPhotos.isEmpty, flowTask == nil, !session.hasActiveWork, !userCancelled else { return }
        step = .running
        session.start(
            preparedPhotos, runID: selectedRunID, createRun: selectedCreateRun,
            notificationsRequested: notifyWhenReady)
    }

    /// Stops whichever phase is in flight: the materialize loop below checks `Task.isCancelled`
    /// per photo, and `PhotoImportRunSession.cancel()` stops further upload chunks (already
    /// finalized ones stay finalized — the server has them).
    package func cancel() {
        userCancelled = true
        if let url = selectionCheckpointURL {
            do {
                var archive = try JSONDecoder().decode(
                    PhotoImportSelectionCheckpoint.self, from: Data(contentsOf: url))
                archive.cancelled = true
                try JSONEncoder().encode(archive).write(to: url, options: .atomic)
            } catch { Diagnostics.report(error, context: "photos.import.cancelSelection") }
        }
        let preparationTask = flowTask
        preparationTask?.cancel()
        session.cancel()
        if let url = selectionCheckpointURL {
            Task { [session] in
                await preparationTask?.value
                await session.waitUntilIdle()
                // Keep the selection and its source files if the run journal could not be read.
                guard session.phase == .cancelled else { return }
                let files = url.deletingPathExtension().appendingPathExtension("files")
                do {
                    if FileManager.default.fileExists(atPath: files.path) {
                        try FileManager.default.removeItem(at: files)
                    }
                    if FileManager.default.fileExists(atPath: url.path) {
                        try FileManager.default.removeItem(at: url)
                    }
                } catch { Diagnostics.report(error, context: "photos.import.cancelSelection.cleanup") }
            }
        }
    }

    private func begin(
        items: [PhotoSelectionItem], runID: RunShortcode? = nil, createRun: PhotoImportCreateRunInput? = nil,
        persistSelection: Bool = true, start: @escaping () -> Void
    ) {
        // A run or checkpoint is only ever made for a nonempty selection.
        guard flowTask == nil, !session.hasActiveWork, !userCancelled, !items.isEmpty else { return }
        if persistSelection, let url = selectionCheckpointURL {
            do {
                _ = try PhotoImportSelectionCheckpoint.prepare(
                    items: items, runID: runID, createRun: createRun,
                    notificationsRequested: notifyWhenReady, at: url)
            } catch {
                Diagnostics.report(error, context: "photos.import.persistSelection")
                // device-error-ok: the photo library
                prepareError = error.localizedDescription
                return
            }
        }
        selectedItems = items
        selectedRunID = runID
        selectedCreateRun = createRun
        policy.set(.forBatch(count: items.count))
        startedAt = .now
        step = .preparing(completed: 0, total: items.count)
        prepareError = nil
        flowTask = Task { [self] in
            var prepared = preparedPhotos
            failedPreparationItems = []
            preparationErrors = [:]
            for (index, item) in items.enumerated() {
                if Task.isCancelled {
                    preparedPhotos = prepared
                    failedPreparationItems = items.filter { item in !prepared.contains { $0.id == item.id } }
                    step = .preparationNeedsAttention
                    flowTask = nil
                    return
                }
                if prepared.contains(where: { $0.id == item.id }) { continue }
                do {
                    prepared.append(try await materialize(item))
                    step = .preparing(completed: index + 1, total: items.count)
                } catch is CancellationError {
                    preparedPhotos = prepared
                    failedPreparationItems = items.filter { item in !prepared.contains { $0.id == item.id } }
                    step = .preparationNeedsAttention
                    flowTask = nil
                    return
                } catch {
                    Diagnostics.report(error, context: "photos.import.prepare")
                    failedPreparationItems.append(item)
                    preparationErrors[item.id] = error.userMessage
                    step = .preparing(completed: index + 1, total: items.count)
                }
            }
            preparedPhotos = prepared
            if Task.isCancelled {
                step = .preparationNeedsAttention
                flowTask = nil
                return
            }
            if failedPreparationItems.isEmpty && unavailablePreparationItems.isEmpty {
                step = .running
                start()
            } else {
                step = .preparationNeedsAttention
            }
            flowTask = nil
        }
    }
}

extension PhotoImportRunFlow: BackgroundActivitySource {
    package var currentActivities: [BackgroundActivity] {
        let progress: Double?
        let detail: String
        switch step {
        case .choosingRun, .preparationNeedsAttention:
            return []
        case .preparing(let completed, let total):
            progress = total > 0 ? 0.2 * Double(completed) / Double(total) : nil
            detail = preparingWaitingReason ?? "Preparing \(completed) of \(total)"
        case .running:
            guard session.hasActiveWork else { return [] }
            let state = session.progress
            progress =
                state.total > 0
                ? 0.2 + 0.8 * Double(state.transferred + state.analyzed) / Double(2 * state.total)
                : nil
            detail =
                state.waitingReason
                ?? "Transferred \(state.transferred), imported \(state.uploaded) of \(state.total)"
        }
        return [
            BackgroundActivity(
                id: activityID, kind: .upload, title: "Adding photos to run", phase: .running,
                progress: progress, detail: detail, startedAt: startedAt ?? .now,
                link: .localActivity(activityID), isUserInitiated: true, isCancellable: false)
        ]
    }
}
