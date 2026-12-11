import CubbyKitCore
import Foundation
import Synchronization

public enum PhotoImportDuplicateChoice: Sendable, Equatable {
    case automatic
    case reuse(ImageCode)
    case keepBoth
}

public struct PhotoImportBatchItem: Sendable {
    public let clientID: String
    public let file: PhotoFile
    public let analysis: PhotoLocalAnalysis
    public let routeID: String?
    /// `true` for standalone unattached uploads (`{ kind: "unattached" }`).
    public let isUnattached: Bool
    /// `nil` for a `createSelf` draft: there is no source record, and the created record's id is
    /// not known client-side, so the commit payload omits `source` entirely (server: `images[].source`
    /// is present iff the route is not `createSelf`).
    public let sourceEntity: EntityKey?
    public let sourceID: String?
    public let candidateID: String?
    public let createDraftID: String?
    public let createRouteID: String?
    public let createBody: [String: JSONValue]?
    public let createCapturedAt: Date?
    public let replaceConfirmed: Bool
    public let duplicateChoice: PhotoImportDuplicateChoice
    /// Convenience mirror of `analysis.library` — the commit item's `library` sibling of
    /// `analysis` is built from this, not from `analysis` itself (`analysesMatch` in the server's
    /// commit service compares `analysis` by JSON equality across every item resolving to one
    /// image, and per-asset library data must not participate in that comparison).
    public var library: LibraryAssetMetadata? { analysis.library }

    public init(
        clientID: String,
        file: PhotoFile,
        analysis: PhotoLocalAnalysis,
        routeID: String,
        sourceEntity: EntityKey,
        sourceID: String,
        candidateID: String,
        replaceConfirmed: Bool = false,
        duplicateChoice: PhotoImportDuplicateChoice = .automatic
    ) {
        self.clientID = clientID
        self.file = file
        self.analysis = analysis
        self.routeID = routeID
        self.isUnattached = false
        self.sourceEntity = sourceEntity
        self.sourceID = sourceID
        self.candidateID = candidateID
        self.createDraftID = nil
        self.createRouteID = nil
        self.createBody = nil
        self.createCapturedAt = nil
        self.replaceConfirmed = replaceConfirmed
        self.duplicateChoice = duplicateChoice
    }

    /// A create draft's source is optional: `createRelated` drafts carry the referenced record,
    /// a `createSelf` draft (no source) passes `nil` for both.
    public init(
        clientID: String,
        file: PhotoFile,
        analysis: PhotoLocalAnalysis,
        routeID: String,
        sourceEntity: EntityKey?,
        sourceID: String?,
        draftID: String,
        draftRouteID: String,
        draftBody: [String: JSONValue],
        draftCapturedAt: Date?,
        replaceConfirmed: Bool = false,
        duplicateChoice: PhotoImportDuplicateChoice = .automatic
    ) {
        self.clientID = clientID
        self.file = file
        self.analysis = analysis
        self.routeID = routeID
        self.isUnattached = false
        self.sourceEntity = sourceEntity
        self.sourceID = sourceID
        self.candidateID = nil
        self.createDraftID = draftID
        self.createRouteID = draftRouteID
        self.createBody = draftBody
        self.createCapturedAt = draftCapturedAt
        self.replaceConfirmed = replaceConfirmed
        self.duplicateChoice = duplicateChoice
    }

    /// Standalone unattached upload: commits the verified `Image` and sighting without attaching to a record.
    public init(
        clientID: String,
        file: PhotoFile,
        analysis: PhotoLocalAnalysis,
        duplicateChoice: PhotoImportDuplicateChoice = .automatic
    ) {
        self.clientID = clientID
        self.file = file
        self.analysis = analysis
        self.routeID = nil
        self.isUnattached = true
        self.sourceEntity = nil
        self.sourceID = nil
        self.candidateID = nil
        self.createDraftID = nil
        self.createRouteID = nil
        self.createBody = nil
        self.createCapturedAt = nil
        self.replaceConfirmed = false
        self.duplicateChoice = duplicateChoice
    }
}

public enum PhotoImportTransactionProgress: Sendable, Equatable {
    case staging
    case uploading(completed: Int, total: Int)
    case committing
}

/// Runs the import's presign/upload phase and its single atomic commit. Successful staging is
/// retained so an explicit retry after a recoverable staging failure can continue without
/// uploading those bytes again. A commit response is not replayed automatically: if transport
/// fails after the request is sent, the caller must reconcile the staged IDs before deciding
/// whether to retry, especially when reused active images are involved.
public actor PhotoImportTransaction {
    public enum Failure: Error, LocalizedError, Sendable, Equatable {
        case unsupportedContentType(String)
        case stagingFailed([String])
        case invalidStageResponse(String)
        case commitNotApplied([ImageCode])
        case commitOutcomeUncertain([ImageCode])
        case commitInvariant([ImageCode])
        case stagedImagesExpired([ImageCode])

        public var errorDescription: String? {
            switch self {
            case .unsupportedContentType:
                "One or more photos use an unsupported file type."
            case .stagingFailed:
                "Some photos could not be staged. Your successful staged uploads were preserved."
            case .invalidStageResponse:
                "Cubby returned an invalid photo staging response."
            case .commitNotApplied:
                "Nothing was added. The staged photos are intact, so you can explicitly try again."
            case .commitOutcomeUncertain:
                "Cubby could not confirm whether every photo was added. Review the batch before trying again."
            case .commitInvariant:
                "Cubby found a mixed photo-import state and stopped to avoid creating duplicates."
            case .stagedImagesExpired:
                "The staged photos expired before they were added. Try again to stage fresh copies."
            }
        }
    }

    private struct Staged: Sendable {
        let imageID: ImageCode
        let reusedExisting: Bool
    }

    /// `CubbyAPIError.reason` values that mean "the staged image row no longer exists" rather
    /// than a definite rejection of this request's content (the wire `code` for both is the
    /// generic `BAD_REQUEST`/`PRECONDITION_FAILED`, so only `reason` distinguishes them).
    private static let staleStagedImageReasons: Set<String> = [
        "REFERENCED_RECORD_MISSING", "IMAGE_PRECONDITION_FAILED",
    ]

    private let client: CubbyClient
    private let put: PresignedUpload.FilePut
    private let maximumConcurrentUploads: Int
    /// This install's id (`AppInstallationID.current`, lowercased), passed by the caller since
    /// CubbyKit itself has no notion of "this app's installation" — the server resolves it to a
    /// `Device` row and records no sighting when it is `nil` or unresolvable.
    private let deviceID: String?
    private var stagedByClientID: [String: Staged] = [:]
    private var committedClientIDs: [String]?
    public private(set) var createdDestinations: [String: String] = [:]
    public private(set) var committedImageIDs: [String: ImageCode] = [:]

    public init(
        client: CubbyClient,
        maximumConcurrentUploads: Int = 4,
        deviceID: String? = nil,
        put: @escaping PresignedUpload.FilePut = {
            try await PresignedUpload.putFile($0, to: $1, contentType: $2)
        }
    ) {
        self.client = client
        self.maximumConcurrentUploads = max(1, maximumConcurrentUploads)
        self.deviceID = deviceID
        self.put = put
    }

    public func commit(
        _ items: [PhotoImportBatchItem],
        progress: (@Sendable (PhotoImportTransactionProgress) -> Void)? = nil
    ) async throws -> [String] {
        if let committedClientIDs { return committedClientIDs }
        try Task.checkCancellation()
        // A `.reuse` staged entry names an already-UPLOADED image; if the user then switches that
        // item to "keep both", resending the same id with `duplicateDecision: keepBoth` is a
        // guaranteed 412 forever. Drop it so `unstaged` below re-stages a fresh upload instead.
        // One direction only: `.keepBoth → .reuse(id)` is handled by the seed loop overwriting the
        // entry, and a `reusedExisting == false` (freshly uploaded) entry is never dropped here —
        // that would orphan a good staged upload.
        for item in items where item.duplicateChoice == .keepBoth {
            if stagedByClientID[item.clientID]?.reusedExisting == true {
                stagedByClientID.removeValue(forKey: item.clientID)
            }
        }
        for item in items {
            if case .reuse(let imageID) = item.duplicateChoice {
                stagedByClientID[item.clientID] = Staged(
                    imageID: imageID, reusedExisting: true)
            }
        }
        let unstaged = items.filter { stagedByClientID[$0.clientID] == nil }
        if !unstaged.isEmpty {
            progress?(.staging)
            try await stage(unstaged, progress: progress)
        }
        try Task.checkCancellation()
        progress?(.committing)
        let images = try items.map { item -> PhotoImportCommitInputImagesItem in
            guard let staged = stagedByClientID[item.clientID] else {
                throw Failure.invalidStageResponse(item.clientID)
            }
            let source: PhotoImportCommitInputImagesItemSource?
            if let sourceEntity = item.sourceEntity, let sourceID = item.sourceID {
                guard
                    let payloadEntity = PhotoImportCommitInputImagesItemSourceEntity.allCases.first(where: {
                        $0.rawValue == sourceEntity.rawValue
                    })
                else {
                    throw Failure.invalidStageResponse("unsupported source:\(sourceEntity.rawValue)")
                }
                source = PhotoImportCommitInputImagesItemSource(entity: payloadEntity, id: sourceID)
            } else {
                // `createSelf`: no source record exists to name.
                source = nil
            }
            let destination: PhotoImportCommitInputImagesItemDestination
            if item.isUnattached {
                destination = PhotoImportCommitInputImagesItemDestination.unattached(
                    PhotoImportCommitInputImagesItemDestinationVariant3(kind: .unattached))
            } else if let candidateID = item.candidateID {
                destination = PhotoImportCommitInputImagesItemDestination.existing(
                    PhotoImportCommitInputImagesItemDestinationVariant1(
                        kind: .existing, candidateId: candidateID))
            } else if let draftID = item.createDraftID {
                destination = PhotoImportCommitInputImagesItemDestination.create(
                    PhotoImportCommitInputImagesItemDestinationVariant2(kind: .create, draftId: draftID))
            } else {
                throw Failure.invalidStageResponse("missing destination:\(item.clientID)")
            }
            let duplicateDecision: PhotoImportCommitInputImagesItemDuplicateDecision =
                switch item.duplicateChoice {
                case .reuse: .reuse
                case .keepBoth: .keepBoth
                case .automatic: staged.reusedExisting ? .reuse : .keepBoth
                }
            return PhotoImportCommitInputImagesItem(
                clientId: item.clientID,
                imageId: staged.imageID,
                routeId: item.routeID,
                source: source,
                destination: destination,
                duplicateDecision: duplicateDecision,
                replaceConfirmed: item.replaceConfirmed,
                analysis: payload(item.analysis),
                library: item.library.map {
                    LibrarySightingBuilder.reportFields(
                        for: $0, installationID: deviceID ?? "unknown")
                })
        }
        var drafts: [PhotoImportCommitInputCreatesItem] = []
        var seenDrafts = Set<String>()
        for item in items {
            guard let draftID = item.createDraftID, seenDrafts.insert(draftID).inserted else { continue }
            guard let routeID = item.createRouteID, let body = item.createBody else {
                throw Failure.invalidStageResponse("missing draft:\(draftID)")
            }
            drafts.append(
                PhotoImportCommitInputCreatesItem(
                    draftId: draftID,
                    routeId: routeID,
                    capturedAt: item.createCapturedAt,
                    body: body))
        }
        // The result is deliberately derived from the submitted batch rather than from a persisted
        // receipt; the server commit is a one-shot operation and callers must not auto-retry an
        // ambiguous transport response.
        do {
            let result = try await client.commitPhotoImport(
                PhotoImportCommitInput(deviceId: deviceID, images: images, creates: drafts))
            createdDestinations = Dictionary(
                result.createdDestinations.map { ($0.draftId, $0.id) },
                uniquingKeysWith: { first, _ in first })
            committedImageIDs = Dictionary(
                items.compactMap { item in
                    stagedByClientID[item.clientID].map { (item.clientID, $0.imageID) }
                },
                uniquingKeysWith: { first, _ in first })
        } catch let apiError as CubbyAPIError {
            // A rejected 4xx request has a definite outcome: never route it through the full
            // ambiguous-commit reconciliation below, and never return committed ids for it — for
            // an all-reused batch, or a reused image already attached to the same record,
            // `reconcileAfterAmbiguousCommit` would read that as "committed" for a request the
            // server rejected outright.
            if (400..<500).contains(apiError.status) {
                // `REFERENCED_RECORD_MISSING` (400) / `IMAGE_PRECONDITION_FAILED` (412) fire when
                // the staged image row was deleted server-side (culled, or the sheet sat open
                // >24h) — the client would otherwise resend that dead id forever. Any other 4xx
                // (e.g. `CONSTRAINT_VIOLATION`, also `BAD_REQUEST`) is a definite rejection with no
                // dead staged state to clear.
                if let reason = apiError.reason, Self.staleStagedImageReasons.contains(reason) {
                    do {
                        _ = try await reconcileStagedIDs(items)
                    } catch let failure as Failure {
                        // `.stagedImagesExpired` — the ids reconciliation reported missing.
                        throw failure
                    } catch {
                        // Reconciliation itself failed (still offline, decode error, …): keep the
                        // definite 4xx (`apiError`, not this reconcile failure) rather than
                        // replacing it with an ambiguous one.
                        throw apiError
                    }
                }
                throw apiError
            }
            do {
                let reconciled = try await reconcileAfterAmbiguousCommit(items)
                committedClientIDs = reconciled
                return reconciled
            } catch let failure as Failure {
                if case .commitNotApplied = failure { throw apiError }
                throw failure
            }
        } catch {
            let originalError = error
            do {
                let reconciled = try await reconcileAfterAmbiguousCommit(items)
                committedClientIDs = reconciled
                return reconciled
            } catch let failure as Failure {
                if case .commitNotApplied = failure { throw originalError }
                throw failure
            }
        }
        let committed = items.map(\.clientID)
        committedClientIDs = committed
        return committed
    }

    /// Re-checks an ambiguous or offline commit without resending the write, for a caller that
    /// already holds a `.commitOutcomeUncertain`/`.commitInvariant` failure from `commit(_:)` (an
    /// offline "Check status" retry). A successful reconciliation is remembered the same way a
    /// successful `commit(_:)` is, so a later `commit(_:)` call short-circuits instead of
    /// re-POSTing the write.
    public func reconcile(_ items: [PhotoImportBatchItem]) async throws -> [String] {
        if let committedClientIDs { return committedClientIDs }
        let reconciled = try await reconcileAfterAmbiguousCommit(items)
        committedClientIDs = reconciled
        return reconciled
    }

    /// Collects the currently staged image ids for `items`, fetches their server-side
    /// reconciliation, and — when any are reported missing — removes those entries from
    /// `stagedByClientID` (so a later `commit(_:)` re-stages a fresh upload instead of retrying a
    /// dead id forever) and throws `.stagedImagesExpired`. Does not itself catch a failure from
    /// `client.reconcilePhotoImport`: callers disagree on what an unreachable reconcile means (a
    /// 4xx keeps its original error; an ambiguous commit becomes `.commitOutcomeUncertain`).
    private func reconcileStagedIDs(
        _ items: [PhotoImportBatchItem]
    ) async throws -> (
        unique: [String: Staged], imageIDs: [ImageCode], reconciliation: PhotoImportReconcileOutput
    ) {
        let (unique, imageIDs) = stagedImageIDs(for: items)
        let reconciliation = try await client.reconcilePhotoImport(.init(imageIds: imageIDs))
        if !reconciliation.missing.isEmpty {
            let missing = Set(reconciliation.missing)
            for (clientID, staged) in unique where missing.contains(staged.imageID) {
                stagedByClientID.removeValue(forKey: clientID)
            }
            throw Failure.stagedImagesExpired(reconciliation.missing)
        }
        return (unique, imageIDs, reconciliation)
    }

    /// The staged image id for every item that has one, deduplicated. Pure (no network, no
    /// mutation) so it can be recomputed after a failed reconcile without re-deriving state.
    private func stagedImageIDs(
        for items: [PhotoImportBatchItem]
    ) -> (unique: [String: Staged], imageIDs: [ImageCode]) {
        let unique = Dictionary(
            items.map { item in
                (item.clientID, stagedByClientID[item.clientID])
            }.compactMap { clientID, staged in staged.map { (clientID, $0) } },
            uniquingKeysWith: { first, _ in first })
        let imageIDs = Array(Set(unique.values.map(\.imageID))).sorted {
            $0.rawValue < $1.rawValue
        }
        return (unique, imageIDs)
    }

    /// A transport error after the commit request is ambiguous: the server may have committed
    /// before the response was lost. Reconciliation is read-only and never repeats the write.
    private func reconcileAfterAmbiguousCommit(
        _ items: [PhotoImportBatchItem]
    ) async throws -> [String] {
        let unique: [String: Staged]
        let imageIDs: [ImageCode]
        let reconciliation: PhotoImportReconcileOutput
        do {
            (unique, imageIDs, reconciliation) = try await reconcileStagedIDs(items)
        } catch let failure as Failure {
            throw failure
        } catch {
            throw Failure.commitOutcomeUncertain(stagedImageIDs(for: items).imageIDs)
        }
        let details = Dictionary(
            reconciliation.items.map { ($0.imageId, $0) },
            uniquingKeysWith: { first, _ in first })

        let newlyStaged = Set(unique.values.filter { !$0.reusedExisting }.map(\.imageID))
        let newStatuses = newlyStaged.compactMap { details[$0]?.status }
        if !newStatuses.isEmpty, newStatuses.allSatisfy({ $0 == .pending }) {
            throw Failure.commitNotApplied(Array(newlyStaged).sorted { $0.rawValue < $1.rawValue })
        }
        if newStatuses.contains(.pending) || newStatuses.contains(.failed) {
            throw Failure.commitInvariant(imageIDs)
        }

        for item in items {
            guard let staged = unique[item.clientID], let detail = details[staged.imageID] else {
                throw Failure.commitInvariant(imageIDs)
            }
            if item.isUnattached {
                guard detail.status == .uploaded else {
                    throw Failure.commitInvariant(imageIDs)
                }
                continue
            }
            guard let route = PhotoImportCatalog.ingressRoutes.first(where: { $0.id == item.routeID })
            else { throw Failure.commitInvariant(imageIDs) }
            if item.createDraftID != nil, staged.reusedExisting {
                // An already-active image may have an older association of the same entity type;
                // without a receipt or a known created ID, that cannot prove this commit won.
                throw Failure.commitOutcomeUncertain(imageIDs)
            }
            let associationMatches = detail.associations.contains { association in
                guard association.entityKind.rawValue == route.target.rawValue else { return false }
                return item.candidateID.map { association.entityId == $0 } ?? true
            }
            guard detail.status == .uploaded, associationMatches else {
                throw Failure.commitInvariant(imageIDs)
            }
        }
        return items.map(\.clientID)
    }

    private func stage(
        _ items: [PhotoImportBatchItem],
        progress: (@Sendable (PhotoImportTransactionProgress) -> Void)?
    ) async throws {
        let input = try PhotoImportStageInput(
            items: items.map { item in
                guard let contentType = PhotoImportStaging.contentType(for: item.file.contentType)
                else { throw Failure.unsupportedContentType(item.file.contentType) }
                return PhotoImportStageInputItemsItem(
                    clientId: item.clientID,
                    filename: item.file.filename,
                    contentType: contentType,
                    size: item.file.size,
                    width: item.file.width,
                    height: item.file.height,
                    sha256: item.analysis.sha256,
                    perceptualHash: item.analysis.perceptualHash?.hex,
                    sourceFingerprint: item.analysis.sourceFingerprint.map {
                        .init(
                            hash: $0.hash.hex, aspectRatio: $0.aspectRatio)
                    },
                    allowExactReuse: item.duplicateChoice != .keepBoth)
            })
        let response = try await client.stagePhotoImport(input)
        let files = Dictionary(uniqueKeysWithValues: items.map { ($0.clientID, $0.file) })
        let partitioned = try PhotoImportStaging.partition(
            response, filesByID: files, invalidItemError: Failure.invalidStageResponse)
        for existing in partitioned.existing {
            stagedByClientID[existing.id] = Staged(imageID: existing.imageID, reusedExisting: true)
        }
        var failed = partitioned.failed
        let totalUploads = partitioned.uploads.count
        let completed = Mutex(0)
        let uploadResults = await PresignedUpload.putFiles(
            partitioned.uploads, maxConcurrency: maximumConcurrentUploads, put: put
        ) { _ in
            let done = completed.withLock { value -> Int in
                value += 1
                return value
            }
            progress?(.uploading(completed: done, total: totalUploads))
        }
        for result in uploadResults {
            switch result.outcome {
            case .success:
                stagedByClientID[result.id] = Staged(imageID: result.imageID, reusedExisting: false)
            case .failure:
                failed.append(result.id)
            }
        }
        guard failed.isEmpty else { throw Failure.stagingFailed(failed.sorted()) }
    }

    private func payload(_ analysis: PhotoLocalAnalysis) -> PhotoImportCommitInputImagesItemAnalysis {
        PhotoImportCommitInputImagesItemAnalysis(
            analysisVersion: analysis.analysisVersion,
            analyzedAt: analysis.analyzedAt,
            sha256: analysis.sha256,
            capturedAt: analysis.capturedAt,
            contentType: analysis.contentType,
            width: analysis.width,
            height: analysis.height,
            classifications: analysis.classifications.map {
                PhotoImportCommitInputImagesItemAnalysisClassificationsItem(
                    identifier: $0.identifier, confidence: $0.confidence)
            },
            recognizedText: analysis.recognizedText.map {
                PhotoImportCommitInputImagesItemAnalysisRecognizedTextItem(
                    text: $0.text, confidence: $0.confidence)
            },
            featurePrint: PhotoImportCommitInputImagesItemAnalysisFeaturePrint(
                revision: analysis.featurePrint.revision,
                data: analysis.featurePrint.data.base64EncodedString()),
            provenance: PhotoImportCommitInputImagesItemAnalysisProvenance(
                source: .init(rawValue: analysis.provenance.source.rawValue),
                localIdentifier: analysis.provenance.localIdentifier,
                filename: analysis.provenance.filename))
    }
}

/// Shared staging wire helpers used by both bulk run uploads (`PhotoImportRunUploader`) and
/// manifest-backed review commits (`PhotoImportTransaction`).
enum PhotoImportStaging {
    struct Partition: Sendable {
        var existing: [(id: String, imageID: ImageCode)] = []
        var uploads: [PresignedUpload.FileTransfer] = []
        var failed: [String] = []
    }

    static func contentType(for mimeType: String) -> PhotoImportStageInputItemsItemContentType? {
        PhotoImportStageInputItemsItemContentType.allCases.first { $0.rawValue == mimeType }
    }

    static func partition(
        _ response: PhotoImportStageOutput,
        filesByID: [String: PhotoFile],
        invalidItemError: (String) -> any Error
    ) throws -> Partition {
        var result = Partition()
        for item in response.items {
            switch item {
            case .existing(let existing):
                result.existing.append((existing.clientId, existing.imageId))
            case .upload(let upload):
                guard let file = filesByID[upload.clientId], let url = URL(string: upload.uploadUrl)
                else { throw invalidItemError(upload.clientId) }
                result.uploads.append(
                    PresignedUpload.FileTransfer(
                        id: upload.clientId, imageID: upload.imageId, url: url, file: file))
            case .failed(let failure):
                result.failed.append(failure.clientId)
            case .unrecognized(let raw):
                throw UnsupportedNativeResponse(context: "Photo staging", raw: raw)
            }
        }
        return result
    }
}
